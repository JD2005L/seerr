// Levac fork: "Request Now Available" when it's in the requester's own library.
//
// Seerr's status is global: it says available once anyone has the title, and a
// request for a title somebody else has is completed at once, long before the
// requester's copy is made. With the Media Pipeline configured, upstream's
// messages for that are off (MediaRequestSubscriber.afterUpdate and
// MediaRequest.notifyApprovedOrDeclined) and this sends them instead, from a
// job that runs every minute and reads the pipeline's list once. Without the
// pipeline nothing here does anything and upstream's messages stay.
//
// In the library: what the tracker shows as "In library" (inLibrary in
// pipelineStatus.ts). A request the pipeline doesn't list (4K, or older than
// its list goes back) has to be in the requester's own Plex library.
//
// Once: a request is written to request_available_notice before anything is
// sent, so a crash can lose a message but never repeat one. Row 0 is the last
// time the pipeline could be read. No row 0 is the first run: whatever is
// finished by then is recorded and nobody is told.
//
// Hung: TMDB and Plex are asked without a timeout, so a check and each title in
// it have a time limit. What is given up can't be stopped and may still wake up
// later: it may read, but looks at its signal right before it writes or claims.
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import { MediaRequest } from '@server/entity/MediaRequest';
import { currentOwner } from '@server/lib/fanout';
import {
  freshLibraryIndex,
  titleKeys,
  type LibraryIndex,
} from '@server/lib/libraryAccess';
import {
  FOLLOWED,
  inLibrary,
  pipelineRows,
  pipelineSources,
} from '@server/lib/pipelineStatus';
import logger from '@server/logger';
import { MediaRequestSubscriber } from '@server/subscriber/MediaRequestSubscriber';
import { In } from 'typeorm';

const LABEL = 'Available Notice';
/** Not read for longer than this: what arrived before it is old news. */
const LONG_MS = 24 * 60 * 60_000;
const STAMP_MS = 10 * 60_000;
/** How often Plex's libraries are read for requests the pipeline doesn't list. */
const LIBRARY_MS = 10 * 60_000;
const SETTLE_MS = 10_000;
/** A whole check; long enough for a slow read of big Plex libraries. */
const CHECK_LIMIT_MS = 5 * 60_000;
/** Telling about one title, which is one question to TMDB. */
const TITLE_LIMIT_MS = 30_000;

const LAST_READ = 0;

type Outcome = 'before' | 'late' | 'told';

interface Arrival {
  id: number;
  /** When it got there, in ms, if known. */
  at: number | null;
}

class GaveUp extends Error {}

/**
 * Waits for [work] for at most [ms], then throws GaveUp. The work itself goes
 * on; its signal is aborted by then, and how it ends is ignored.
 */
async function within(
  ms: number,
  work: (signal: AbortSignal) => Promise<void>
): Promise<void> {
  const limit = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work(limit.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new GaveUp(`not finished in ${ms / 1000} seconds`);
          limit.abort(e);
          reject(e);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Every value put into the statements below is one of our own integers or
// words, so they need no parameters and read the same on SQLite and Postgres.
// Lower case matters: TypeORM returns no rows for an "INSERT" on SQLite.

const idList = (ids: number[]) =>
  [LAST_READ, ...ids.filter((id) => Number.isSafeInteger(id))].join(',');

async function ensureTable(): Promise<void> {
  await datasource.query(
    `create table if not exists request_available_notice
    (request_id integer primary key, outcome text not null, noted_at bigint not null)`
  );
}

async function lastRead(): Promise<number | null> {
  const rows: { at: number | string }[] = await datasource.query(
    `select noted_at as at from request_available_notice where request_id = ${LAST_READ}`
  );
  return rows.length ? Number(rows[0].at) : null;
}

/** Approved or completed requests nobody was told about yet. */
async function waitingIds(): Promise<number[]> {
  const rows: { id: number }[] = await datasource.query(
    `select r.id as id from media_request r
    where r.status in (${FOLLOWED.join(',')}) and not exists
    (select 1 from request_available_notice n where n.request_id = r.id)
    order by r.id`
  );
  return rows.map((r) => Number(r.id));
}

/**
 * Finishes these requests without telling anyone, and notes that the pipeline
 * was read, never an earlier time than is there. One statement, so the two
 * can't come apart.
 */
async function recordQuietly(
  ids: number[],
  outcome: Outcome,
  now: number,
  orCompleted = false
): Promise<void> {
  const completed = orCompleted
    ? ` or r.status = ${MediaRequestStatus.COMPLETED}`
    : '';
  await datasource.query(
    `insert into request_available_notice (request_id, outcome, noted_at)
    select r.id, '${outcome}', ${now} from media_request r
    where r.id in (${idList(ids)})${completed}
    union all select ${LAST_READ}, 'read', ${now} where 1 = 1
    on conflict (request_id) do update set noted_at = excluded.noted_at
    where request_available_notice.request_id = ${LAST_READ}
    and request_available_notice.noted_at < excluded.noted_at`
  );
}

/**
 * SQLite has one connection, so a write can land in a transaction somebody else
 * has open and go away with it. True once none is open.
 */
async function settled(): Promise<boolean> {
  const until = Date.now() + SETTLE_MS;
  while (datasource.createQueryRunner().isTransactionActive) {
    if (Date.now() > until) return false;
    await new Promise((ok) => setTimeout(ok, 25));
  }
  return true;
}

/**
 * Takes the one message this request gets. False when another check has it, or
 * when the request was declined or deleted in the meantime.
 */
async function claim(id: number): Promise<boolean> {
  const taken: unknown[] = await datasource.query(
    `insert into request_available_notice (request_id, outcome, noted_at)
    select r.id, 'told', ${Date.now()} from media_request r
    where r.id = ${id} and r.status in (${FOLLOWED.join(',')})
    on conflict (request_id) do nothing returning request_id`
  );
  if (!taken.length || !(await settled())) return false;
  const kept: unknown[] = await datasource.query(
    `select request_id from request_available_notice where request_id = ${id}`
  );
  return kept.length > 0;
}

// ---------------------------------------------------------------- not in the pipeline's list

/** Seerr has everything asked for, for somebody. */
function availableSomewhere(request: MediaRequest): boolean {
  const key = request.is4k ? 'status4k' : 'status';
  if (request.type === MediaType.MOVIE)
    return request.media[key] === MediaStatus.AVAILABLE;
  const available = new Set(
    request.media.seasons
      .filter((s) => s[key] === MediaStatus.AVAILABLE)
      .map((s) => s.seasonNumber)
  );
  return (
    request.seasons.length > 0 &&
    request.seasons.every((s) => available.has(s.seasonNumber))
  );
}

/**
 * When the title got into the requester's own library, in ms; null when it
 * isn't there. Plex's list has whole shows and no quality, so a show or a 4K
 * request only counts if the title arrived after it was asked for: they may
 * have had other seasons, or the ordinary copy, all along.
 */
function arrivedInOwn(
  request: MediaRequest,
  index: LibraryIndex
): number | null {
  const owner = currentOwner(request.requestedBy);
  const own = new Set(
    index.sections.filter((s) => s.owner === owner).map((s) => s.key)
  );
  const wanted = titleKeys({
    type: request.type,
    tmdbId: request.media.tmdbId,
    tvdbId: request.media.tvdbId,
  });
  const times = index.entries
    .filter(
      (e) =>
        own.has(e.section) && titleKeys(e).some((key) => wanted.includes(key))
    )
    .map((e) => e.addedAt * 1000);
  if (!times.length) return null;
  const at = Math.max(...times);
  const certain = request.type === MediaType.MOVIE && !request.is4k;
  return certain || at > request.createdAt.getTime() ? at : null;
}

let libraryAt = 0;

async function unlistedArrivals(
  ids: number[],
  now: number,
  signal: AbortSignal
) {
  if (!ids.length || now - libraryAt < LIBRARY_MS) return [];
  const requests = (
    await getRepository(MediaRequest).find({ where: { id: In(ids) } })
  ).filter(availableSomewhere);
  if (!requests.length) return [];
  signal.throwIfAborted();
  // Before the read, so one that hangs isn't started again by the next run,
  // which would keep the requests in the pipeline's list waiting too.
  libraryAt = now;
  const index = await freshLibraryIndex();
  if (!index) return [];
  return requests.flatMap((request): Arrival[] => {
    const at = arrivedInOwn(request, index);
    return at === null ? [] : [{ id: request.id, at }];
  });
}

// ---------------------------------------------------------------- the check

/** When telling about a request was last given up, by request id. */
const gaveUpAt = new Map<number, number>();

/** [signals]: the check's and this title's. Once claimed, it is sent. */
async function tell(id: number, signals: AbortSignal[]): Promise<void> {
  const request = await getRepository(MediaRequest).findOne({ where: { id } });
  if (!request || !FOLLOWED.includes(request.status)) return;
  await new MediaRequestSubscriber().notifyInLibrary(
    request,
    async () => !signals.some((s) => s.aborted) && claim(id)
  );
}

async function check(signal: AbortSignal): Promise<void> {
  if (!pipelineSources.config()) return;
  await ensureTable();
  const now = Date.now();
  const last = await lastRead();
  const waiting = await waitingIds();
  const nothingToAsk =
    last === null
      ? !(await getRepository(MediaRequest).count())
      : !waiting.length;
  if (nothingToAsk) {
    signal.throwIfAborted();
    if (last === null || now - last > STAMP_MS)
      await recordQuietly([], 'before', now);
    return;
  }

  const got = await pipelineRows();
  // An empty list is a pipeline that's still starting, not one with no requests.
  if (!got || got.stale || !got.rows.length) return;
  const listed = new Map(got.rows.map((r) => [r.id, r]));
  const unlisted = waiting.filter((id) => !listed.has(id));

  if (last === null) {
    const finished = unlisted.length
      ? (
          await getRepository(MediaRequest).find({
            where: { id: In(unlisted) },
          })
        ).filter(availableSomewhere)
      : [];
    signal.throwIfAborted();
    await recordQuietly(
      [...got.rows.filter(inLibrary), ...finished].map((r) => r.id),
      'before',
      now,
      true
    );
    logger.info('First run: finished requests recorded, nobody was told', {
      label: LABEL,
    });
    return;
  }

  const arrived: Arrival[] = [
    ...waiting.flatMap((id): Arrival[] => {
      const row = listed.get(id);
      if (!row || !inLibrary(row)) return [];
      const at = Date.parse(
        row.steps?.find((s) => s.key === 'library')?.at ?? ''
      );
      return [{ id, at: Number.isNaN(at) ? null : at }];
    }),
    ...(await unlistedArrivals(unlisted, now, signal)),
  ];
  signal.throwIfAborted();
  const oldNews = (a: Arrival) =>
    now - last > LONG_MS && (a.at === null || now - a.at > LONG_MS);
  const late = arrived.filter(oldNews).map((a) => a.id);
  if (late.length || now - last > STAMP_MS)
    await recordQuietly(late, 'late', now);
  if (late.length)
    logger.info(
      `Not read for over a day: ${late.length} older arrival(s) recorded, nobody was told`,
      { label: LABEL, requestIds: late }
    );

  // Titles that hung go last, longest ago first, so they can't use up every
  // check's time before the others had their turn.
  const turn = ({ id }: Arrival) => gaveUpAt.get(id) ?? 0;
  const news = arrived
    .filter((a) => !oldNews(a))
    .sort((a, b) => turn(a) - turn(b));
  for (const { id } of news) {
    signal.throwIfAborted();
    try {
      await within(TITLE_LIMIT_MS, (title) => tell(id, [signal, title]));
      gaveUpAt.delete(id);
    } catch (e) {
      if (e instanceof GaveUp) gaveUpAt.set(id, Date.now());
      logger.error(`Could not tell the requester: ${(e as Error)?.message}`, {
        label: LABEL,
        requestId: id,
      });
    }
  }
}

let running: Promise<void> | null = null;

export function resetAvailableNotice(): void {
  libraryAt = 0;
  gaveUpAt.clear();
  running = null;
}

/**
 * The job; a check that's still going is shared, not started again, until its
 * time is up. Then the next run starts over with whatever wasn't claimed.
 */
export function runAvailableNotice(): Promise<void> {
  running ??= within(CHECK_LIMIT_MS, check)
    .catch((e) => {
      logger.error(
        `Check ${e instanceof GaveUp ? 'given up, the next run starts over' : 'failed'}: ${(e as Error)?.message}`,
        { label: LABEL }
      );
    })
    .finally(() => {
      running = null;
    });
  return running;
}
