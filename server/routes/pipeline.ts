// Levac fork: /api/v1/pipeline, where requests really are and what can be done
// about it. This file checks ids, types and bodies; who may do what is decided
// in server/lib/pipelineControl.ts, titleLibraries.ts and showEpisodes.ts, on
// every call. Nothing from the browser becomes part of a pipeline address.
import { MediaType } from '@server/constants/media';
import type { User } from '@server/entity/User';
import { MAX_EPISODES, MAX_NUMBER } from '@server/lib/episodeRemovals';
import { FanoutError } from '@server/lib/fanout';
import { PipelineError, type EpisodePick } from '@server/lib/pipelineClient';
import {
  askAi,
  cancelRequest,
  grabRelease,
  imdbScores,
  recheckRequest,
  requestDetail,
  requestList,
  searchReleases,
  statusesFor,
  titlePipeline,
} from '@server/lib/pipelineControl';
import { askForEpisodes, showEpisodes } from '@server/lib/showEpisodes';
import {
  EPISODE_NAME,
  changeLibraries,
  deleteEpisodes,
  deleteStatus,
  deleteTitle,
  episodeDelete,
  libraryTitles,
  setShowFollow,
  showFollow,
  titleLibraries,
} from '@server/lib/titleLibraries';
import logger from '@server/logger';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';

const pipelineRoutes = Router();

const bad = (message: string) => new PipelineError(400, message);

function id(value: unknown, what: string): number {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d{1,10}$/.test(value)
        ? Number(value)
        : NaN;
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2_147_483_647)
    throw bad(`Invalid ${what}.`);
  return n;
}

function mediaType(value: unknown): MediaType {
  if (value === 'movie') return MediaType.MOVIE;
  if (value === 'tv') return MediaType.TV;
  throw bad('The type must be movie or tv.');
}

const MAX_IMDB_TITLES = 60;

/** "tv:1396,movie:603" as titles, each once. */
function imdbTitles(value: unknown) {
  const listed = typeof value === 'string' ? value.split(',') : [];
  if (!listed.length || listed.length > MAX_IMDB_TITLES)
    throw bad(`titles must list 1 to ${MAX_IMDB_TITLES} titles.`);
  return [...new Set(listed)].map((entry) => {
    const [, type, tmdbId] = /^(tv|movie):([1-9]\d{0,9})$/.exec(entry) ?? [];
    return { type: mediaType(type), tmdbId: id(tmdbId, 'title ID') };
  });
}

function flag(value: unknown): boolean {
  return value === '1' || value === 'true' || value === true;
}

function body(req: Request): Record<string, unknown> {
  const b: unknown = req.body;
  if (b === undefined || b === null) return {};
  if (typeof b !== 'object' || Array.isArray(b)) throw bad('Invalid body.');
  return b as Record<string, unknown>;
}

function ownerName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100)
    throw bad('Invalid library.');
  return value;
}

const optionalUser = (value: unknown) =>
  value === undefined || value === null || value === ''
    ? undefined
    : id(value, 'user ID');

/** Seasons and episodes to ask for, as whole positive numbers. */
function episodeAsk(b: Record<string, unknown>) {
  const { seasons = [], episodes = [] } = b;
  const whole = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 10_000;
  if (
    !Array.isArray(seasons) ||
    !Array.isArray(episodes) ||
    seasons.length > 200 ||
    episodes.length > 2_000 ||
    !seasons.every(whole) ||
    !episodes.every(
      (e) => Array.isArray(e) && e.length === 2 && whole(e[0]) && whole(e[1])
    )
  )
    throw bad('Invalid seasons or episodes.');
  if (!seasons.length && !episodes.length)
    throw bad('Pick a season or an episode.');
  return { seasons, episodes: episodes as [number, number][] };
}

/** A season or episode number; 0 is the specials' season. */
function count(value: unknown, what: string): number {
  const n =
    typeof value === 'string' && /^\d{1,5}$/.test(value)
      ? Number(value)
      : value;
  if (
    typeof n !== 'number' ||
    !Number.isSafeInteger(n) ||
    n < 0 ||
    n > MAX_NUMBER
  )
    throw bad(`Invalid ${what}.`);
  return n;
}

/** A season, or one episode of it. An empty episode is a mistake, not a season. */
const pickOf = (from: Record<string, unknown>): EpisodePick => ({
  season: count(from.season, 'season'),
  episode:
    from.episode === undefined || from.episode === null
      ? null
      : count(from.episode, 'episode'),
});

function episodeNames(value: unknown, what: string): string[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_EPISODES ||
    !value.every((e) => typeof e === 'string' && EPISODE_NAME.test(e)) ||
    new Set(value).size !== value.length
  )
    throw bad(`${what} must list episodes like S02E01, each once.`);
  return value;
}

/** What they were told would be deleted, and which of it for good. */
function toldOf(b: Record<string, unknown>) {
  const episodes = episodeNames(b.episodes, 'episodes');
  if (!episodes.length) throw bad('episodes must name at least one episode.');
  const goes = b.goes === null ? null : episodeNames(b.goes, 'goes');
  if (goes?.some((e) => !episodes.includes(e)))
    throw bad('goes names an episode that episodes does not.');
  return { episodes, goes };
}

/** Runs one route: its answer as JSON, or the sentence that says why not. */
const answer =
  (run: (user: User, req: Request) => Promise<unknown>, status = 200) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!req.user) throw new PipelineError(401, 'You must be logged in.');
      return res.status(status).json(await run(req.user, req));
    } catch (e) {
      if (e instanceof PipelineError || e instanceof FanoutError)
        return next({ status: e.status, message: e.message });
      logger.error(`${req.method} ${req.path} failed: ${e?.message}`, {
        label: 'Pipeline Control',
      });
      return next({
        status: 500,
        message: 'Something went wrong. Try again in a moment.',
      });
    }
  };

// ?requestIds=1,2,3 narrows the list; without it, every open request the
// caller can see (the pages share one copy of that).
pipelineRoutes.get('/', async (req, res) => {
  try {
    let ids: number[] | undefined;
    if (typeof req.query.requestIds === 'string' && req.query.requestIds) {
      ids = req.query.requestIds
        .split(',')
        .map(Number)
        .filter((n) => Number.isSafeInteger(n) && n > 0)
        .slice(0, 500);
    }
    if (!req.user)
      return res.status(200).json({ available: false, statuses: [] });
    return res.status(200).json(await statusesFor(req.user, ids));
  } catch (e) {
    logger.error(`Pipeline status failed: ${e.message}`, {
      label: 'Pipeline Status',
    });
    return res.status(200).json({ available: false, statuses: [] });
  }
});

// The next three are for the Levac TV app (fork/TV-API.md).
pipelineRoutes.get(
  '/requests',
  answer((user) => requestList(user))
);

pipelineRoutes.get(
  '/libraries',
  answer((user) => libraryTitles(user))
);

// ?titles=tv:1396,movie:603, by TMDB id.
pipelineRoutes.get(
  '/imdb',
  answer((_user, req) => imdbScores(imdbTitles(req.query.titles)))
);

// ---------------------------------------------------------------- one request

pipelineRoutes.get(
  '/requests/:requestId',
  answer((user, req) =>
    requestDetail(user, id(req.params.requestId, 'request ID'))
  )
);

pipelineRoutes.post(
  '/requests/:requestId/recheck',
  answer((user, req) =>
    recheckRequest(user, id(req.params.requestId, 'request ID'))
  )
);

pipelineRoutes.post(
  '/requests/:requestId/alert',
  answer(async (user, req) => {
    await askAi(user, id(req.params.requestId, 'request ID'));
    return { ok: true };
  })
);

pipelineRoutes.post(
  '/requests/:requestId/cancel',
  answer(async (user, req) => {
    await cancelRequest(user, id(req.params.requestId, 'request ID'));
    return { ok: true };
  })
);

// ?fresh=1 searches the indexers again; ?poll=1 waits on a search under way.
pipelineRoutes.get(
  '/requests/:requestId/releases',
  answer((user, req) =>
    searchReleases(user, id(req.params.requestId, 'request ID'), {
      again: flag(req.query.fresh),
      polling: flag(req.query.poll),
    })
  )
);

pipelineRoutes.post(
  '/requests/:requestId/grab',
  answer((user, req) => {
    const { release } = body(req);
    if (typeof release !== 'string' || !/^[0-9a-f]{24}$/.test(release))
      throw bad('Pick one of the results.');
    return grabRelease(user, id(req.params.requestId, 'request ID'), release);
  })
);

// ---------------------------------------------------------------- one title

pipelineRoutes.get(
  '/title/:mediaType/:tmdbId',
  answer((user, req) =>
    titlePipeline(
      user,
      mediaType(req.params.mediaType),
      id(req.params.tmdbId, 'title ID')
    )
  )
);

pipelineRoutes.get(
  '/title/tv/:tmdbId/episodes',
  answer((user, req) =>
    showEpisodes(
      user,
      id(req.params.tmdbId, 'title ID'),
      optionalUser(req.query.userId)
    )
  )
);

pipelineRoutes.post(
  '/title/tv/:tmdbId/episodes',
  answer((user, req) => {
    const b = body(req);
    return askForEpisodes(
      user,
      id(req.params.tmdbId, 'title ID'),
      episodeAsk(b),
      optionalUser(b.userId)
    );
  })
);

pipelineRoutes.get(
  '/title/tv/:tmdbId/follow',
  answer(async (user, req) => ({
    follow: await showFollow(user, id(req.params.tmdbId, 'title ID')),
  }))
);

pipelineRoutes.post(
  '/title/tv/:tmdbId/follow',
  answer(async (user, req) => {
    const { follow } = body(req);
    if (typeof follow !== 'boolean') throw bad('follow must be true or false.');
    return {
      follow: await setShowFollow(
        user,
        id(req.params.tmdbId, 'title ID'),
        follow
      ),
    };
  })
);

pipelineRoutes.get(
  '/title/:mediaType/:tmdbId/libraries',
  answer((user, req) =>
    titleLibraries(
      user,
      mediaType(req.params.mediaType),
      id(req.params.tmdbId, 'title ID'),
      flag(req.query.fresh)
    )
  )
);

// {want: "add"|"remove", owners?: ["robin", ...]}; without owners, their own.
pipelineRoutes.post(
  '/title/:mediaType/:tmdbId/libraries',
  answer(async (user, req) => {
    const { want, owners } = body(req);
    if (want !== 'add' && want !== 'remove')
      throw bad('want must be add or remove.');
    if (owners !== undefined && (!Array.isArray(owners) || owners.length > 50))
      throw bad('Invalid libraries.');
    return {
      results: await changeLibraries(
        user,
        mediaType(req.params.mediaType),
        id(req.params.tmdbId, 'title ID'),
        want,
        owners?.map(ownerName)
      ),
    };
  })
);

pipelineRoutes.get(
  '/title/:mediaType/:tmdbId/delete',
  answer((user, req) =>
    deleteStatus(
      user,
      mediaType(req.params.mediaType),
      id(req.params.tmdbId, 'title ID')
    )
  )
);

// {whole, owner?}: whole is whether the person was told the files go too.
pipelineRoutes.post(
  '/title/:mediaType/:tmdbId/delete',
  answer((user, req) => {
    const { owner, whole } = body(req);
    if (typeof whole !== 'boolean') throw bad('whole must be true or false.');
    return deleteTitle(
      user,
      mediaType(req.params.mediaType),
      id(req.params.tmdbId, 'title ID'),
      whole,
      owner === undefined ? undefined : ownerName(owner)
    );
  }, 202)
);

// ?season=2 or ?season=2&episode=5, and ?owner= for managers: what would go.
pipelineRoutes.get(
  '/title/tv/:tmdbId/delete/episodes',
  answer((user, req) =>
    episodeDelete(
      user,
      id(req.params.tmdbId, 'title ID'),
      pickOf(req.query),
      req.query.owner === undefined ? undefined : ownerName(req.query.owner)
    )
  )
);

// {season, episode?, episodes, goes, owner?}: the lists as the GET gave them.
pipelineRoutes.post(
  '/title/tv/:tmdbId/delete/episodes',
  answer((user, req) => {
    const b = body(req);
    return deleteEpisodes(
      user,
      id(req.params.tmdbId, 'title ID'),
      pickOf(b),
      toldOf(b),
      b.owner === undefined ? undefined : ownerName(b.owner)
    );
  }, 202)
);

export default pipelineRoutes;
