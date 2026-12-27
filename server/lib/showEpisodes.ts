// Levac fork: a show an episode at a time, as the Levac TV app does it.
//
// Seerr asks for whole seasons. The Media Pipeline keeps a plan of which
// episodes of a request are wanted and has Sonarr fetch only those. So a season
// nobody of this person's requests covers is first requested in Seerr, exactly
// as the Request button would (permission, quota, approval, destination), and
// only then are its episodes passed on. Episodes of a season they already
// requested add to that request: it was approved and counted as a season.
//
// Approval also goes by the season. The pipeline acts on the episodes it is told
// about without asking whether their request was approved, so it only hears of
// seasons whose request was; one that needs approval can only be asked for whole.
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import {
  BlocklistedMediaError,
  DuplicateMediaRequestError,
  MediaRequest,
  NoSeasonsAvailableError,
  QuotaRestrictedError,
  RequestPermissionError,
} from '@server/entity/MediaRequest';
import { User } from '@server/entity/User';
import type {
  EpisodeState,
  ShowEpisodes,
  ShowEpisodesAnswer,
} from '@server/interfaces/api/pipelineInterfaces';
import {
  FanoutError,
  applyDestination,
  currentOwner,
} from '@server/lib/fanout';
import { ownerFromPath } from '@server/lib/libraryAccess';
import { noSearchAmong, rememberEpisodes } from '@server/lib/noSearch';
import {
  PipelineError,
  pipelineClient,
  requireAction,
  type RawEpisodes,
} from '@server/lib/pipelineClient';
import {
  autoApproved,
  logAction,
  managesRequests,
  mayRequestShows,
  ownerLabel,
} from '@server/lib/pipelineControl';
import { expirePipelineRows, pipelineRows } from '@server/lib/pipelineStatus';
import AsyncLock from '@server/utils/asyncLock';

const lock = new AsyncLock();

const STATES: EpisodeState[] = ['plex', 'downloading', 'asked', 'none'];

export interface EpisodeAsk {
  seasons: number[];
  episodes: [season: number, episode: number][];
}

/** Who it's for: themselves, or someone else when a request manager says so. */
export async function actingFor(user: User, userId?: number): Promise<User> {
  if (userId === undefined || userId === user.id) return user;
  if (!managesRequests(user))
    throw new PipelineError(403, 'You can only ask for yourself.');
  const target = await getRepository(User).findOne({ where: { id: userId } });
  if (!target) throw new PipelineError(404, 'User not found.');
  return target;
}

function requireShowRequests(target: User) {
  if (!mayRequestShows(target))
    throw new PipelineError(
      403,
      'You do not have permission to make series requests.'
    );
}

/** Their requests for the show that still stand, newest first. */
async function requestsOf(target: User, tmdbId: number) {
  const all = await getRepository(MediaRequest).find({
    where: {
      requestedBy: { id: target.id },
      media: { tmdbId, mediaType: MediaType.TV },
      is4k: false,
    },
    order: { id: 'DESC' },
  });
  return all.filter(
    (r) =>
      r.status !== MediaRequestStatus.DECLINED &&
      r.status !== MediaRequestStatus.FAILED
  );
}

/** The library it goes to: where their last request for it went, else their own. */
const libraryOf = (target: User, requests: MediaRequest[]) =>
  requests.map((r) => ownerFromPath(r.rootFolder)).find(Boolean) ??
  (currentOwner(target) || null);

const seasonsOf = (r: MediaRequest) => r.seasons.map((s) => s.seasonNumber);

/** Seasons whose request (the newest one asking for them) was approved. */
function approvedSeasons(requests: MediaRequest[]): Set<number> {
  const newest = new Map<number, MediaRequest>();
  for (const r of requests)
    for (const s of seasonsOf(r))
      if ((newest.get(s)?.id ?? 0) < r.id) newest.set(s, r);
  return new Set(
    [...newest]
      .filter(([, r]) => r.status !== MediaRequestStatus.PENDING)
      .map(([s]) => s)
  );
}

/** Whether a new request by [user] waits for a manager. */
const needsApproval = (user: User) => !autoApproved(user, MediaType.TV);

export function toShow(
  raw: RawEpisodes,
  owner: string | null,
  wholeSeasonOnly: (season: number) => boolean = () => false
): ShowEpisodes {
  const seasons = (raw?.seasons ?? [])
    .filter((s) => Number.isSafeInteger(s?.season))
    .map((s) => ({
      season: s.season,
      whole: !!s.whole,
      packOnly: !!s.packOnly,
      episodes: (s.episodes ?? [])
        .filter((e) => Number.isSafeInteger(e?.episode))
        .map((e) => ({
          episode: e.episode,
          name: e.name ?? null,
          airDate: e.airDate ?? null,
          aired: !!e.aired,
          state: STATES.find((x) => x === e.state) ?? 'none',
        }))
        .sort((a, b) => a.episode - b.episode),
    }))
    .sort((a, b) => a.season - b.season);
  const all = seasons.flatMap((s) =>
    s.episodes.map((e) => ({ season: s.season, ...e }))
  );
  const packOnly = seasons
    .filter((s) => s.packOnly && !s.whole)
    .map((s) => s.season);
  const wholeOnly = seasons
    .map((s) => s.season)
    .filter((season) => wholeSeasonOnly(season));
  const last = all.findLastIndex((e) => e.state !== 'none');
  // Only whole seasons exist for what was asked: offer that, not an episode that won't come.
  const next =
    last < 0
      ? undefined
      : all.slice(last + 1).find((e) => e.state === 'none' && e.aired);
  return {
    library: owner ? ownerLabel(owner) : null,
    seasons,
    started: last >= 0,
    next:
      next &&
      !packOnly.includes(next.season) &&
      !wholeOnly.includes(next.season)
        ? { season: next.season, episode: next.episode }
        : null,
    packOnly,
    wholeOnly,
    more: all.some((e) => e.state === 'none'),
  };
}

export async function showEpisodes(
  user: User,
  tmdbId: number,
  userId?: number
): Promise<ShowEpisodes> {
  const target = await actingFor(user, userId);
  requireShowRequests(target);
  await requireAction('episodes');
  const requests = await requestsOf(target, tmdbId);
  const owner = libraryOf(target, requests);
  return toShow(
    await pipelineClient.episodes(tmdbId, target.id, owner),
    owner,
    wholeOnlyFor(user, requests)
  );
}

function wholeOnlyFor(user: User, requests: MediaRequest[]) {
  const approved = approvedSeasons(requests);
  const pending = new Set(requests.flatMap(seasonsOf));
  return (season: number) =>
    !approved.has(season) && (needsApproval(user) || pending.has(season));
}

const seasonList = (seasons: number[]) =>
  seasons.length === 1
    ? `season ${seasons[0]}`
    : `seasons ${seasons.slice(0, -1).join(', ')} and ${seasons.at(-1)}`;

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * Seerr counts seasons. One that is on a request counted in the current window
 * is paid for; any other, new or from an older request, needs room.
 */
async function checkQuota(
  target: User,
  requests: MediaRequest[],
  asked: number[]
) {
  const { tv } = await target.getQuota();
  if (!tv.limit) return;
  const since = new Date();
  since.setDate(since.getDate() - (tv.days ?? 0));
  const paid = new Set(
    requests
      .filter((r) => r.ignoreQuota || !tv.days || r.createdAt > since)
      .flatMap(seasonsOf)
  );
  if (asked.filter((s) => !paid.has(s)).length > (tv.remaining ?? 0))
    throw new PipelineError(403, 'Series Quota exceeded.');
}

interface Made {
  requests: MediaRequest[];
  /** Why some seasons couldn't be requested. */
  failed: PipelineError | null;
}

/** Requests the seasons in Seerr; those wanted for single episodes without Seerr's own search. */
async function requestSeasons(
  user: User,
  target: User,
  tmdbId: number,
  need: number[],
  single: Set<number>
): Promise<Made> {
  const made: Made = { requests: [], failed: null };
  for (const skipSearch of [true, false]) {
    const seasons = need.filter((s) => single.has(s) === skipSearch);
    if (!seasons.length) continue;
    try {
      made.requests.push(
        await MediaRequest.request(
          await applyDestination({
            mediaType: MediaType.TV,
            mediaId: tmdbId,
            seasons,
            ...(target.id === user.id ? {} : { userId: target.id }),
            ...(skipSearch ? { skipSearch } : {}),
          }),
          user
        )
      );
    } catch (e) {
      if (
        e instanceof RequestPermissionError ||
        e instanceof QuotaRestrictedError ||
        e instanceof BlocklistedMediaError
      )
        made.failed = new PipelineError(403, e.message);
      else if (e instanceof FanoutError)
        made.failed = new PipelineError(e.status, e.message);
      else if (
        e instanceof NoSeasonsAvailableError ||
        e instanceof DuplicateMediaRequestError
      )
        made.failed = null; // told below, by season
      else throw e;
    }
  }
  return made;
}

export async function askForEpisodes(
  user: User,
  tmdbId: number,
  ask: EpisodeAsk,
  userId?: number
): Promise<ShowEpisodesAnswer> {
  const target = await actingFor(user, userId);
  requireShowRequests(target);
  await requireAction('episodes');
  return lock.dispatch(`${target.id}:${tmdbId}`, async () => {
    let seasons = [...new Set(ask.seasons)];
    let episodes = ask.episodes.filter(([s]) => !seasons.includes(s));
    const single = new Set(episodes.map(([s]) => s));
    const asked = [...seasons, ...single].sort((a, b) => a - b);
    const requests = await requestsOf(target, tmdbId);
    if (requests[0]?.media?.status === MediaStatus.BLOCKLISTED)
      throw new PipelineError(403, 'This media is blocklisted.');
    const wholeOnly = wholeOnlyFor(user, requests);
    const unapproved = [...single].filter(wholeOnly).sort((a, b) => a - b);
    if (unapproved.length)
      throw new PipelineError(
        403,
        `${capital(seasonList(unapproved))} ${unapproved.length === 1 ? 'needs' : 'need'} approval, which goes by the season: ask for the whole season instead.`
      );
    await checkQuota(target, requests, asked);

    const covered = new Set(requests.flatMap(seasonsOf));
    const need = asked.filter((s) => !covered.has(s));
    const made = await requestSeasons(user, target, tmdbId, need, single);
    const madeSeasons = new Set(made.requests.flatMap(seasonsOf));
    const left = need.filter((s) => !madeSeasons.has(s));
    let note: string | null = null;
    if (left.length) {
      const why =
        made.failed?.message ??
        `${capital(seasonList(left))} ${left.length === 1 ? 'is' : 'are'} already asked for or on Plex.`;
      seasons = seasons.filter((s) => !left.includes(s));
      episodes = episodes.filter(([s]) => !left.includes(s));
      if (!seasons.length && !episodes.length)
        throw made.failed ?? new PipelineError(409, why);
      note = why;
    }

    logAction(user, 'ask for episodes', {
      tmdbId,
      seasons,
      episodes: episodes.map(([s, e]) => `S${s}E${e}`),
      for: target.id,
      newRequests: made.requests.map((r) => r.id),
    });
    const now = [...made.requests, ...requests];
    const owner = libraryOf(target, now);
    const approved = approvedSeasons(now);
    // Whatever still waits for approval stays in Seerr until it has it.
    seasons = seasons.filter((s) => approved.has(s));
    if (!seasons.length && !episodes.length) {
      expirePipelineRows();
      return {
        ...toShow(
          await pipelineClient.episodes(tmdbId, target.id, owner),
          owner,
          wholeOnlyFor(user, now)
        ),
        note: note ?? 'Asked for. It downloads once someone approves it.',
      };
    }
    const pass = async (requestIds: number[]) =>
      pipelineClient.askEpisodes(tmdbId, {
        user: target.id,
        owner,
        seasons,
        episodes,
        requestIds,
      });
    const fresh = [
      ...made.requests
        .filter((r) => r.status !== MediaRequestStatus.PENDING)
        .map((r) => r.id),
      ...(await unplanned(
        requests.filter((r) => r.status !== MediaRequestStatus.PENDING)
      )),
    ];
    let raw: RawEpisodes;
    try {
      try {
        raw = await pass(fresh);
      } catch (e) {
        const unknown = needsRequest(e);
        if (!unknown.length) throw e;
        // Seerr has the request but the pipeline hasn't seen it yet: reading it
        // there makes it look.
        await Promise.all(
          now
            .filter((r) => seasonsOf(r).some((s) => unknown.includes(s)))
            .slice(0, 5)
            .map((r) => pipelineClient.request(r.id).catch(() => undefined))
        );
        raw = await pass(fresh);
      }
    } catch (e) {
      if (needsRequest(e).length)
        throw new PipelineError(
          409,
          "Seerr hasn't passed the request on yet. Try again in a moment."
        );
      throw e;
    } finally {
      expirePipelineRows();
    }
    await noteEpisodes(now, seasons, episodes);
    return {
      ...toShow(raw, owner, wholeOnlyFor(user, now)),
      note,
    };
  });
}

/** Which episodes each request made for single ones is for (rememberEpisodes). */
async function noteEpisodes(
  requests: MediaRequest[],
  seasons: number[],
  episodes: [number, number][]
) {
  const single = await noSearchAmong(requests.map((r) => r.id));
  const all = [...seasons.map((s): [number, number] => [s, 0]), ...episodes];
  for (const r of requests.filter((x) => single.includes(x.id))) {
    const theirs = all.filter(([s]) => seasonsOf(r).includes(s));
    if (theirs.length) await rememberEpisodes(r.id, theirs);
  }
}

/** Seasons the pipeline says nobody has requested yet. */
function needsRequest(e: unknown): number[] {
  const need = e instanceof PipelineError && e.body?.needsRequest;
  return Array.isArray(need) ? need.filter((n) => Number.isSafeInteger(n)) : [];
}

/**
 * Requests made for single episodes whose episodes never reached the pipeline
 * (it was down just then). Until they do, nothing is searched for: they go
 * along with the next ask.
 */
async function unplanned(requests: MediaRequest[]): Promise<number[]> {
  const ids = await noSearchAmong(requests.map((r) => r.id));
  if (!ids.length) return [];
  const rows = (await pipelineRows())?.rows ?? [];
  return ids.filter((id) => rows.some((r) => r.id === id && r.plan === null));
}
