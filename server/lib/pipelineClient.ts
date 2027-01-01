// Levac fork: calls to the Media Pipeline, for the controls on the pages.
//
// The pipeline trusts the control key completely, so nothing here takes a path
// or a body from a browser: every call is one of the functions below, with
// numbers and enums the routes have already checked. Who may do what is decided
// in pipelineControl.ts. The keys never leave the server.
//
// Without a controlKey, or with a pipeline too old to have /api/capabilities,
// pipelineActions() is empty and the pages show the status line only.
import { MediaType } from '@server/constants/media';
import {
  pipelineSources,
  plainText,
  type PipelineRow,
} from '@server/lib/pipelineStatus';
import logger from '@server/logger';
import axios from 'axios';

const LABEL = 'Pipeline Control';

export const PIPELINE_ACTIONS = [
  'recheck',
  'alert',
  'releases',
  'grab',
  'cancel',
  'episodes',
  'follow',
  'delete',
  'deleteEpisodes',
  'libraries',
  'imdb',
] as const;
export type PipelineAction = (typeof PIPELINE_ACTIONS)[number];

/** Something the person should read: the pipeline's own sentence when it gave one. */
export class PipelineError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: Record<string, unknown>
  ) {
    super(message);
  }
}

export const UNREACHABLE =
  "Couldn't reach the request tracker. Try again in a moment.";
const TOO_SLOW =
  'The request tracker took too long to answer. It may still go through: check again in a moment.';

/** How long each call may take, in ms. Changed in tests. */
export const pipelineTimeouts = {
  capabilities: 5_000,
  read: 10_000,
  // These wait on Plex, Radarr, Sonarr or the seedbox.
  slow: 90_000,
  // Radarr/Sonarr's interactive search asks every indexer.
  search: 190_000,
};

/** What to tell the person when a call to the pipeline failed. */
export function pipelineFailure(e: unknown, path: string): PipelineError {
  if (axios.isAxiosError(e) && e.response) {
    const { status } = e.response;
    const data: unknown = e.response.data;
    const body =
      data && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : undefined;
    const said = plainText(body?.error) ?? plainText(body?.reason);
    if (status === 401 || status === 403) {
      logger.warn(`The pipeline refused the control key for ${path}`, {
        label: LABEL,
      });
      return new PipelineError(503, "The request tracker isn't set up right.");
    }
    if (status === 400 || status === 404 || status === 409)
      return new PipelineError(
        status,
        said && said.toLowerCase() !== 'not found'
          ? said
          : status === 404
            ? "The request tracker doesn't know about this one."
            : "That can't be done right now.",
        body
      );
    logger.warn(`The pipeline answered ${status} for ${path}`, {
      label: LABEL,
    });
    // 503 rather than 502: proxies replace a 502's body with their own page.
    return new PipelineError(503, said ?? UNREACHABLE, body);
  }
  const code = (e as { code?: string })?.code;
  logger.warn(
    `The pipeline did not answer ${path}: ${(e as Error)?.message ?? e}`,
    { label: LABEL }
  );
  return new PipelineError(
    503,
    code === 'ECONNABORTED' || code === 'ETIMEDOUT' ? TOO_SLOW : UNREACHABLE
  );
}

interface CallOptions {
  body?: Record<string, unknown>;
  params?: Record<string, string | number>;
  timeout?: number;
}

async function call<T>(
  method: 'GET' | 'POST',
  path: string,
  { body, params, timeout = pipelineTimeouts.slow }: CallOptions = {}
): Promise<T> {
  const config = pipelineSources.config();
  if (!config?.controlKey)
    throw new PipelineError(404, "That isn't available here yet.");
  try {
    const res = await axios.request<T>({
      method,
      url: `${config.url.replace(/\/+$/, '')}${path}`,
      headers: { 'X-Api-Key': config.controlKey },
      data: body,
      params,
      timeout,
      maxRedirects: 0,
    });
    return res.data;
  } catch (e) {
    throw pipelineFailure(e, `${method} ${path}`);
  }
}

// ---------------------------------------------------------------- capabilities

const CAPABILITIES_MS = 5 * 60_000;
const NO_CAPABILITIES_MS = 60_000;
const RETRY_MS = 15_000;
const KEEP_MS = 60 * 60_000;
const NONE: ReadonlySet<PipelineAction> = new Set();

let known: { actions: ReadonlySet<PipelineAction>; at: number } | null = null;
let nextCheck = 0;
let checking: Promise<void> | null = null;

export function resetPipelineCapabilities(): void {
  known = null;
  nextCheck = 0;
  checking = null;
}

async function checkCapabilities(): Promise<void> {
  try {
    const res = await call<{ actions?: unknown }>('GET', '/api/capabilities', {
      timeout: pipelineTimeouts.capabilities,
    });
    const listed = Array.isArray(res?.actions) ? res.actions : [];
    known = {
      actions: new Set(PIPELINE_ACTIONS.filter((a) => listed.includes(a))),
      at: Date.now(),
    };
    nextCheck = Date.now() + CAPABILITIES_MS;
  } catch (e) {
    const status = (e as PipelineError).status;
    if (status === 404 || status === 400) {
      // An older pipeline: nothing to control, look again in a minute.
      known = { actions: NONE, at: Date.now() };
      nextCheck = Date.now() + NO_CAPABILITIES_MS;
    } else {
      // Down or busy: keep what it could do last time, for up to an hour.
      if (known && Date.now() - known.at > KEEP_MS) known = null;
      nextCheck = Date.now() + RETRY_MS;
    }
  }
}

/** What this pipeline can be asked to do; empty when it can't be controlled. */
export async function pipelineActions(): Promise<ReadonlySet<PipelineAction>> {
  if (!pipelineSources.config()?.controlKey) return NONE;
  if (Date.now() >= nextCheck) {
    checking ??= checkCapabilities().finally(() => {
      checking = null;
    });
    await checking;
  }
  return known?.actions ?? NONE;
}

export async function requireAction(...wanted: PipelineAction[]) {
  const actions = await pipelineActions();
  if (!wanted.every((a) => actions.has(a)))
    throw new PipelineError(404, "That isn't available here yet.");
}

// ---------------------------------------------------------------- calls

export interface RawRelease {
  guid: string;
  indexerId: number;
  title?: string;
  indexer?: string | null;
  size?: number;
  seeders?: number | null;
  leechers?: number | null;
  quality?: string | null;
  ageHours?: number | null;
  rejected?: boolean;
  rejections?: unknown[];
  what?: string | null;
}

export interface RawTitleLibrary {
  owner: string;
  label?: string;
  has: boolean;
  state?: string;
  note?: string | null;
  canAdd?: boolean;
  canRemove?: boolean;
  why?: string | null;
  /**
   * Episodes only this library holds; 0 for movies. Null when that couldn't be
   * checked, and left out by a pipeline from before it.
   */
  onlyHere?: number | null;
}

export interface RawTitleLibraries {
  title?: string | null;
  copies?: number;
  libraries: RawTitleLibrary[];
}

export interface RawDeleteJob {
  title?: string | null;
  state?: string;
  step?: string | null;
  error?: string | null;
  whole?: boolean;
  owner?: string | null;
  library?: string | null;
  /** What of a show is being deleted; null, or left out, for a whole title. */
  season?: number | null;
  episode?: number | null;
  /** "S02E01", with what shares a file with it. */
  episodes?: string[] | null;
}

/** Nothing of it is taken on trust: episodeAnswer in titleLibraries.ts checks it. */
export type RawEpisodeDelete = Partial<
  Record<
    | 'owner'
    | 'library'
    | 'season'
    | 'episode'
    | 'episodes'
    | 'goes'
    | 'wholeShow'
    | 'canDelete'
    | 'why',
    unknown
  >
>;

/** A season, or one episode of it. */
export interface EpisodePick {
  season: number;
  episode: number | null;
}

export interface RawEpisodes {
  owner?: string | null;
  seasons?: {
    season: number;
    whole?: boolean;
    packOnly?: boolean;
    episodes?: {
      episode: number;
      name?: string | null;
      airDate?: string | null;
      aired?: boolean;
      state?: string;
    }[];
  }[];
}

export interface RawLibraryIndex {
  titles?: {
    type?: string;
    tmdb?: number | null;
    owners?: string[];
    follow?: string | null;
  }[];
}

export interface RawImdbScores {
  ready?: boolean;
  /** By title, "tv:1396". Null: IMDb has no score; left out: ask again later. */
  scores?: Record<
    string,
    { imdbId?: unknown; rating?: unknown; votes?: unknown } | null
  >;
}

/** A title as the IMDb call names it: "tv:1396" or "movie:603". */
export const imdbKey = (type: MediaType, tmdbId: number) =>
  `${type === MediaType.MOVIE ? 'movie' : 'tv'}:${tmdbId}`;

const title = (type: MediaType, tmdbId: number) =>
  `/api/title/${type === MediaType.MOVIE ? 'movie' : 'tv'}/${tmdbId}`;
const picked = ({ season, episode }: EpisodePick) => ({
  season,
  ...(episode === null ? {} : { episode }),
});
const libraries = (type: MediaType, tmdbId: number) =>
  `/api/libraries/${type === MediaType.MOVIE ? 'movie' : 'tv'}/${tmdbId}`;

export const pipelineClient = {
  request: (id: number) =>
    call<PipelineRow>('GET', `/api/requests/${id}`, {
      timeout: pipelineTimeouts.read,
    }),

  /** A Plex scan and a fresh look at every system. */
  recheck: (id: number) =>
    call<PipelineRow>('POST', `/api/requests/${id}/recheck`),

  /** Hands the problem to the AI; a 409 says why it wasn't sent. */
  alert: (id: number) =>
    call<Record<string, unknown>>('POST', `/api/requests/${id}/alert`),

  cancel: (id: number) =>
    call<Record<string, unknown>>('POST', `/api/requests/${id}/cancel`),

  releases: (id: number, fresh: boolean) =>
    call<{ searchedAt?: string; releases?: RawRelease[] }>(
      'GET',
      `/api/requests/${id}/releases`,
      {
        params: fresh ? { fresh: 1 } : undefined,
        timeout: pipelineTimeouts.search,
      }
    ),

  grab: (id: number, guid: string, indexerId: number) =>
    call<Record<string, unknown>>('POST', `/api/requests/${id}/grab`, {
      body: { guid, indexerId },
    }),

  episodes: (tmdbId: number, user: number, owner: string | null) =>
    call<RawEpisodes>('GET', `${title(MediaType.TV, tmdbId)}/episodes`, {
      params: { user, ...(owner ? { owner } : {}) },
    }),

  askEpisodes: (
    tmdbId: number,
    ask: {
      user: number;
      owner: string | null;
      seasons: number[];
      episodes: [number, number][];
      requestIds: number[];
    }
  ) =>
    call<RawEpisodes>('POST', `${title(MediaType.TV, tmdbId)}/episodes`, {
      body: ask,
    }),

  follow: (tmdbId: number, follow: boolean, owner: string | null) =>
    call<{ follow?: string | null }>(
      'POST',
      `${title(MediaType.TV, tmdbId)}/follow`,
      { body: { follow, ...(owner ? { owner } : {}) } }
    ),

  /** Every title on Plex with whose libraries hold it, and each show's follow state. */
  libraryIndex: () => call<RawLibraryIndex>('GET', '/api/libraries'),

  /** IMDb's scores for up to 60 titles at once. */
  imdb: (titles: { type: MediaType; tmdbId: number }[]) =>
    call<RawImdbScores>('GET', '/api/imdb', {
      params: {
        titles: titles.map((t) => imdbKey(t.type, t.tmdbId)).join(','),
      },
      timeout: pipelineTimeouts.read,
    }),

  libraries: (type: MediaType, tmdbId: number, fresh: boolean) =>
    call<RawTitleLibraries>('GET', libraries(type, tmdbId), {
      params: fresh ? { fresh: 1 } : undefined,
    }),

  changeLibrary: (
    type: MediaType,
    tmdbId: number,
    owner: string,
    want: 'add' | 'remove'
  ) =>
    call<RawTitleLibraries>('POST', libraries(type, tmdbId), {
      body: { owner, want },
    }),

  /**
   * [whole]: the person was told that files go for good, because no other
   * library has the title or some of its episodes are only in this one.
   * If that isn't so, a 409 says why and nothing is deleted.
   */
  deleteTitle: (
    type: MediaType,
    tmdbId: number,
    owner: string,
    whole: boolean
  ) =>
    call<RawDeleteJob>('POST', `${title(type, tmdbId)}/delete`, {
      body: { owner, whole },
    }),

  /** Null when nothing is being deleted. */
  async deleteJob(type: MediaType, tmdbId: number) {
    try {
      return await call<RawDeleteJob>('GET', `${title(type, tmdbId)}/delete`, {
        timeout: pipelineTimeouts.read,
      });
    } catch (e) {
      if (e instanceof PipelineError && e.status === 404) return null;
      throw e;
    }
  },

  /** What deleting a season or an episode from [owner]'s library would do. */
  episodeDelete: (tmdbId: number, owner: string, pick: EpisodePick) =>
    call<RawEpisodeDelete>(
      'GET',
      `${title(MediaType.TV, tmdbId)}/delete/episodes`,
      { params: { owner, ...picked(pick) } }
    ),

  /**
   * [episodes] and [goes], those whose files go for good, are what the person
   * was told. When that is no longer so, a 409 says why and nothing is deleted.
   */
  deleteEpisodes: (
    tmdbId: number,
    owner: string,
    pick: EpisodePick,
    episodes: string[],
    goes: string[]
  ) =>
    call<RawDeleteJob>(
      'POST',
      `${title(MediaType.TV, tmdbId)}/delete/episodes`,
      { body: { owner, ...picked(pick), episodes, goes } }
    ),
};
