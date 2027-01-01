// Levac fork: seasons and episodes deleted from one library while the rest of
// the show stays there.
//
// One row in media_episode_removal per library owner, show and episode:
//   remove_pending  the copy worker is to delete it from that library
//   removed         it's gone, and stays gone until its owner asks for it again
//   error           the worker couldn't, or wouldn't; lastError says why
//
// The worker reads and writes the table in the SQLite file itself, so the names
// of the columns are an agreement with it, like media_fanout_intent's. So is
// requestedAt, the moment of the yes: an old one counts for nothing there.
// lossAllowed is that yes for one episode: 1 when somebody who may was told that
// its files go for good.
//
// The Media Pipeline writes the rows through the two routes for request managers.
// Seerr only ever deletes them, when the owner asks for the episodes again.
import { MediaType } from '@server/constants/media';
import type { MediaRequest } from '@server/entity/MediaRequest';
import type { User } from '@server/entity/User';
import {
  FanoutError,
  currentOwner,
  fanoutQuery,
  isoTime,
  mediaFor,
  normalizeOwner,
  parseMediaId,
} from '@server/lib/fanout';
import { ownerFromPath } from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';
import type { EntityManager } from 'typeorm';

export interface EpisodeRemoval {
  owner: string;
  tmdbId: number;
  tvdbId: number | null;
  season: number;
  episode: number;
  status: 'remove_pending' | 'removed' | 'error';
  lossAllowed: 0 | 1;
  lastError: string | null;
  requestedAt: string | null;
  updatedAt: string | null;
}

type Episode = [season: number, episode: number];

/** The most episodes one call may name, and the highest season or episode number. */
export const MAX_EPISODES = 2_000;
export const MAX_NUMBER = 10_000;
const MAX_ID = 2_147_483_647;

// A season and its episode as one number, to name many of them in one statement.
const KEY = 'season * 100000 + episode';
const keyOf = ([season, episode]: Episode) => season * 100_000 + episode;

const marks = (list: unknown[]) => list.map(() => '?').join(',');

export async function ensureEpisodeRemovalTable(
  manager?: EntityManager
): Promise<void> {
  await fanoutQuery(
    `create table if not exists media_episode_removal
    (owner text not null, tmdbId integer not null, tvdbId integer,
    season integer not null, episode integer not null, status text not null,
    lossAllowed integer not null default 0, lastError text,
    requestedAt timestamp, updatedAt timestamp default CURRENT_TIMESTAMP,
    primary key (owner, tmdbId, season, episode))`,
    [],
    manager
  );
}

// ---------------------------------------------------------------- for request managers

function requireManager(user: User | undefined): void {
  if (!user?.hasPermission(Permission.MANAGE_REQUESTS))
    throw new FanoutError(
      403,
      'Only someone who manages requests can see or change removed episodes.'
    );
}

function ownerOf(value: unknown): string {
  const owner =
    typeof value === 'string' && value.length <= 100
      ? normalizeOwner(value)
      : '';
  if (!owner) throw new FanoutError(400, 'owner must name a library.');
  return owner;
}

const isWhole = (value: unknown, least: number, most: number) =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= least &&
  value <= most;

/** Pairs of season and episode, each once. Season 0 has the specials. */
function episodeList(value: unknown, what: string): Episode[] {
  if (
    !Array.isArray(value) ||
    value.length > MAX_EPISODES ||
    !value.every(
      (e) =>
        Array.isArray(e) &&
        e.length === 2 &&
        e.every((n) => isWhole(n, 0, MAX_NUMBER))
    )
  )
    throw new FanoutError(
      400,
      `${what} must be at most ${MAX_EPISODES} pairs of a season and an episode number.`
    );
  if (new Set(value.map(keyOf)).size !== value.length)
    throw new FanoutError(400, `${what} names an episode twice.`);
  return value;
}

/** The rows of a show, in every library or in [owner]'s. */
async function rowsOf(
  tmdbId: number,
  owner?: string
): Promise<EpisodeRemoval[]> {
  const rows: EpisodeRemoval[] = await fanoutQuery(
    `select owner, tmdbId as "tmdbId", tvdbId as "tvdbId", season, episode,
      status, lossAllowed as "lossAllowed", lastError as "lastError",
      requestedAt as "requestedAt", updatedAt as "updatedAt"
    from media_episode_removal where tmdbId = ? ${owner ? 'and owner = ?' : ''}
    order by owner, season, episode`,
    owner ? [tmdbId, owner] : [tmdbId]
  );
  return rows.map((row) => ({
    ...row,
    requestedAt: isoTime(row.requestedAt),
    updatedAt: isoTime(row.updatedAt),
  }));
}

/** GET /request/fanout/episodes; without an owner, every library's. */
export async function episodeRemovals(
  user: User | undefined,
  tmdbId: unknown,
  owner?: unknown
): Promise<EpisodeRemoval[]> {
  requireManager(user);
  const show = parseMediaId(tmdbId);
  if (!show) throw new FanoutError(400, 'tmdbId is required.');
  const of = owner === undefined ? undefined : ownerOf(owner);
  await ensureEpisodeRemovalTable();
  return rowsOf(show, of);
}

/**
 * POST /request/fanout/episodes. The pipeline calls this in the middle of a
 * delete it was asked for here, so it waits for no lock. Every change is one
 * statement, which is all of it or nothing: a transaction around several would
 * share SQLite's only connection with whatever else is being saved
 * (utils/nestedTransaction.ts).
 */
export async function changeEpisodeRemovals(
  user: User | undefined,
  body: Record<string, unknown> | undefined
): Promise<EpisodeRemoval[]> {
  requireManager(user);
  const { tmdbId, tvdbId, desiredState, done = false } = body ?? {};
  const owner = ownerOf(body?.owner);
  if (!isWhole(tmdbId, 1, MAX_ID))
    throw new FanoutError(400, 'tmdbId must be a whole number.');
  if (tvdbId !== undefined && tvdbId !== null && !isWhole(tvdbId, 1, MAX_ID))
    throw new FanoutError(400, 'tvdbId must be a whole number.');
  if (desiredState !== 'present' && desiredState !== 'absent')
    throw new FanoutError(400, 'desiredState must be present or absent.');
  if (typeof done !== 'boolean')
    throw new FanoutError(400, 'done must be true or false.');
  const episodes = episodeList(body?.episodes, 'episodes');
  if (!episodes.length)
    throw new FanoutError(400, 'episodes must name at least one episode.');
  const named = new Set(episodes.map(keyOf));
  const goes = new Set(
    (body?.goes === undefined ? [] : episodeList(body.goes, 'goes')).map(keyOf)
  );
  if ([...goes].some((key) => !named.has(key)))
    throw new FanoutError(400, 'goes names an episode that episodes does not.');

  const show = tmdbId as number;
  await ensureEpisodeRemovalTable();
  if (desiredState === 'present')
    await fanoutQuery(
      `delete from media_episode_removal
      where owner = ? and tmdbId = ? and ${KEY} in (${marks(episodes)})`,
      [owner, show, ...named]
    );
  else {
    const tvdb =
      tvdbId ?? (await mediaFor(MediaType.TV, show, null))?.tvdbId ?? null;
    const status = done ? 'removed' : 'remove_pending';
    await fanoutQuery(
      `insert into media_episode_removal
      (owner, tmdbId, tvdbId, season, episode, status, lossAllowed, lastError, requestedAt, updatedAt)
      values ${episodes
        .map(() => '(?,?,?,?,?,?,?,NULL,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)')
        .join(',')}
      on conflict (owner, tmdbId, season, episode) do update set
      tvdbId = coalesce(excluded.tvdbId, media_episode_removal.tvdbId),
      status = excluded.status, lossAllowed = excluded.lossAllowed, lastError = NULL,
      requestedAt = excluded.requestedAt, updatedAt = excluded.updatedAt`,
      episodes.flatMap((e) => [
        owner,
        show,
        tvdb,
        ...e,
        status,
        goes.has(keyOf(e)) ? 1 : 0,
      ])
    );
  }
  return rowsOf(show, owner);
}

// ---------------------------------------------------------------- what Seerr goes by

/**
 * Whether episodes of the show are on their way out of a library, or didn't get
 * out. They are nobody's backup, so nothing else of it is deleted meanwhile.
 * The pipeline takes back an error nobody is working on when it's asked about
 * the show: ask it first, and this after.
 */
export async function episodesLeaving(tmdbId: number): Promise<boolean> {
  await ensureEpisodeRemovalTable();
  const rows: unknown[] = await fanoutQuery(
    `select 1 from media_episode_removal
    where tmdbId = ? and status in ('remove_pending', 'error') limit 1`,
    [tmdbId]
  );
  return rows.length > 0;
}

interface Show {
  tmdbId?: number | null;
  tvdbId?: number | null;
}

async function forget(
  owner: string,
  { tmdbId = null, tvdbId = null }: Show,
  seasons?: number[],
  manager?: EntityManager
): Promise<void> {
  if (!owner || (!tmdbId && !tvdbId) || seasons?.length === 0) return;
  await ensureEpisodeRemovalTable(manager);
  await fanoutQuery(
    `delete from media_episode_removal
    where owner = ? and (tmdbId = ? or tvdbId = ?)
    ${seasons ? `and season in (${marks(seasons)})` : ''}`,
    [owner, tmdbId, tvdbId, ...(seasons ?? [])],
    manager
  );
}

/**
 * Seasons of the show with an episode in the ledger for [library], whatever
 * became of it. Throws when that can't be read.
 */
export async function seasonsDeleted(
  library: string,
  { tmdbId = null, tvdbId = null }: Show
): Promise<number[]> {
  await ensureEpisodeRemovalTable();
  const rows: { season: number }[] = await fanoutQuery(
    `select distinct season from media_episode_removal
    where owner = ? and (tmdbId = ? or tvdbId = ?)`,
    [library, tmdbId, tvdbId]
  );
  return rows.map((row) => row.season);
}

/** The whole show is copied into this library again, whatever was deleted from it. */
export async function showCopiedAgain(
  owner: string,
  tmdbId: number | null,
  tvdbId: number | null = null
): Promise<void> {
  const media = await mediaFor(MediaType.TV, tmdbId, tvdbId);
  await forget(owner, {
    tmdbId: tmdbId ?? media?.tmdbId,
    tvdbId: tvdbId ?? media?.tvdbId,
  });
}

/** The library a request goes to: its folder's, or else the requester's own. */
export const requestLibrary = (
  request: Partial<Pick<MediaRequest, 'rootFolder' | 'requestedBy'>>
) => ownerFromPath(request.rootFolder) ?? currentOwner(request.requestedBy);

/**
 * Somebody asks for these seasons of a show in [library], with a request. Not
 * for one made with skipSearch: that is for single episodes, and the pipeline
 * clears those when it gets them. Nor for what a watchlist asks for by itself
 * (isAutoRequest), also once approved: only for seasons a person adds to it.
 */
export async function seasonsAskedAgain(
  library: string,
  { type, media }: Pick<MediaRequest, 'type' | 'media'>,
  seasons: number[],
  manager?: EntityManager
): Promise<void> {
  if (type === MediaType.TV) await forget(library, media, seasons, manager);
}
