// Levac fork: who may do what to a request on its way to Plex, and doing it.
//
// This server is the only gate in front of the Media Pipeline, so every rule is
// checked here on each call, whatever the page showed:
//   see, check again, ask the AI   anyone who can see the request
//   choose a download              the requester or a request manager, whose
//                                  requests of that type are auto-approved
//                                  (it bypasses the quality rules)
//   cancel                         the requester or a request manager
// Titles (libraries, delete, tracking) are in titleLibraries.ts and episodes in
// showEpisodes.ts.
import { MediaRequestStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import { MediaRequest } from '@server/entity/MediaRequest';
import type { User } from '@server/entity/User';
import type {
  ImdbScore,
  ImdbScores,
  PipelineRelease,
  PipelineReleaseSearch,
  PipelineRequestActions,
  PipelineRequestDetail,
  PipelineRequestInfo,
  PipelineRequestList,
  PipelineResult,
  PipelineTitle,
} from '@server/interfaces/api/pipelineInterfaces';
import { markJoined } from '@server/lib/joinedRequest';
import { libraryAccess, ownerFromPath } from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';
import {
  PipelineError,
  imdbKey,
  pipelineActions,
  pipelineClient,
  pipelineFailure,
  requireAction,
  type PipelineAction,
  type RawRelease,
} from '@server/lib/pipelineClient';
import {
  FOLLOWED,
  aiNote,
  canSeeRequest,
  expirePipelineRows,
  pipelineRows,
  pipelineSources,
  pipelineStatusesFor,
  plainText,
  rememberPipelineRow,
  trim,
  type PipelineRow,
} from '@server/lib/pipelineStatus';
import logger from '@server/logger';
import { createHash } from 'crypto';
import { In, Not } from 'typeorm';

const LABEL = 'Pipeline Control';

export function managesRequests(user: User): boolean {
  return user.hasPermission(Permission.MANAGE_REQUESTS);
}

/** "robin" -> "Robin". */
export const ownerLabel = (owner: string) =>
  owner.charAt(0).toUpperCase() + owner.slice(1);

/** Who did what, for the log. */
export function logAction(
  user: User,
  action: string,
  details: Record<string, unknown>
) {
  logger.info(`${user.displayName} (user ${user.id}): ${action}`, {
    label: LABEL,
    ...details,
  });
}

function ownsOrManages(user: User, request: MediaRequest): boolean {
  return managesRequests(user) || request.requestedBy?.id === user.id;
}

/** Whether this person's own requests of that kind go through without a manager. */
export function autoApproved(
  user: User,
  type: MediaType,
  is4k = false
): boolean {
  const movie = type === MediaType.MOVIE;
  return user.hasPermission(
    is4k
      ? [
          Permission.AUTO_APPROVE_4K,
          movie
            ? Permission.AUTO_APPROVE_4K_MOVIE
            : Permission.AUTO_APPROVE_4K_TV,
          Permission.MANAGE_REQUESTS,
        ]
      : [
          Permission.AUTO_APPROVE,
          movie ? Permission.AUTO_APPROVE_MOVIE : Permission.AUTO_APPROVE_TV,
          Permission.MANAGE_REQUESTS,
        ],
    { type: 'or' }
  );
}

const mayChoose = (user: User, request: MediaRequest) =>
  ownsOrManages(user, request) &&
  autoApproved(user, request.type, request.is4k) &&
  // One download, picked by whoever's request is having it fetched.
  !request.joined &&
  // Picking a copy for a request nobody approved would skip the approval.
  FOLLOWED.includes(request.status);

const CANCELLABLE = ['requested', 'found', 'downloading'];

/** The buttons for one request: the Levac TV app's conditions plus the rules above. */
export function requestActions(
  user: User,
  request: MediaRequest,
  row: PipelineRow,
  can: ReadonlySet<PipelineAction>
): PipelineRequestActions {
  const declined =
    !!row.declined || request.status === MediaRequestStatus.DECLINED;
  const problem = !!row.problem?.text;
  const inLibrary =
    !declined && row.stage === 'library' && (!!row.ratingKey || !!row.done);
  const waiting = !declined && (problem || !inLibrary);
  const ai = row.hermes?.state;
  const outdated = row.hermesOutdated === true;
  // Not while the AI is looking into it, fixing it, or says it needs James;
  // a run that broke off, or a fix that didn't hold, can be asked again
  // whatever it said before.
  const askable =
    !ai || ai === 'resolved' || outdated || row.ai?.phase === 'failed';
  return {
    recheck: can.has('recheck') && waiting,
    askAi:
      can.has('alert') && problem && !declined && askable
        ? !ai && !outdated && !row.hermesTold && !row.ai?.phase
          ? 'first'
          : 'again'
        : null,
    chooseDownload:
      can.has('releases') &&
      can.has('grab') &&
      waiting &&
      !row.chooseHeld &&
      mayChoose(user, request),
    cancel:
      can.has('cancel') &&
      !declined &&
      !inLibrary &&
      !row.done &&
      // Leaving somebody else's download stops nothing, so that's always possible.
      (request.joined ||
        (CANCELLABLE.includes(row.stage ?? 'requested') && !row.cancelHeld)) &&
      ownsOrManages(user, request),
  };
}

export async function statusesFor(
  user: User,
  requestIds?: number[]
): Promise<PipelineResult> {
  const [access, can] = await Promise.all([
    libraryAccess(user),
    pipelineActions(),
  ]);
  return pipelineStatusesFor(user, access, requestIds, (request, row) =>
    requestActions(user, request, row, can)
  );
}

/** The request, if this person can see it; otherwise a 404 that doesn't say which. */
export async function visibleRequest(
  user: User,
  id: number
): Promise<MediaRequest> {
  const request = await getRepository(MediaRequest).findOne({ where: { id } });
  if (
    !request ||
    !canSeeRequest(
      {
        requestedById: request.requestedBy?.id,
        rootFolder: request.rootFolder,
      },
      user,
      await libraryAccess(user)
    )
  )
    throw new PipelineError(404, 'Request not found.');
  await markJoined([request]);
  return request;
}

// ---------------------------------------------------------------- title pages

const DETAIL_MS = 4_000;
const MAX_TRACKED = 6;
const details = new Map<number, { at: number; row: Promise<PipelineRow> }>();

export function resetPipelineControl(): void {
  details.clear();
  searches.clear();
}

/** One request with its history, read at most every few seconds for everyone. */
function detail(id: number): Promise<PipelineRow> {
  const now = Date.now();
  for (const [key, hit] of details)
    if (now - hit.at > 60_000) details.delete(key);
  const hit = details.get(id);
  if (hit && now - hit.at < DETAIL_MS) return hit.row;
  const row = pipelineSources.fetchRow(id);
  details.set(id, { at: now, row });
  row.catch(() => details.delete(id));
  return row;
}

const APPROVAL: Record<MediaRequestStatus, PipelineRequestInfo['approval']> = {
  [MediaRequestStatus.PENDING]: 'pending',
  [MediaRequestStatus.APPROVED]: 'approved',
  [MediaRequestStatus.COMPLETED]: 'approved',
  [MediaRequestStatus.DECLINED]: 'declined',
  [MediaRequestStatus.FAILED]: 'failed',
};

function toInfo(
  user: User,
  request: MediaRequest,
  row: PipelineRow,
  can: ReadonlySet<PipelineAction>
): PipelineRequestInfo {
  const owner = ownerFromPath(request.rootFolder) ?? row.owner ?? null;
  // Others who can see the library learn whose it is, not who asked.
  const theirs = ownsOrManages(user, request);
  return {
    ...trim(row, requestActions(user, request, row, can)),
    type: request.type === MediaType.MOVIE ? 'movie' : 'tv',
    tmdbId: request.media?.tmdbId ?? null,
    mine: request.requestedBy?.id === user.id,
    approval: APPROVAL[request.status],
    library: owner ? ownerLabel(owner) : null,
    requestedBy: (theirs && request.requestedBy?.displayName) || null,
    ratingKey: (theirs && row.ratingKey) || null,
  };
}

function toDetail(
  user: User,
  request: MediaRequest,
  row: PipelineRow,
  can: ReadonlySet<PipelineAction>
): PipelineRequestDetail {
  return {
    ...toInfo(user, request, row, can),
    aiLog: (row.hermesLog ?? []).flatMap((n) => aiNote(n) ?? []),
    timeline: (row.timeline ?? []).flatMap((e) => {
      const text = plainText(e?.text);
      return text ? [{ at: e.at ?? null, kind: e.kind ?? '', text }] : [];
    }),
  };
}

/** A score with nothing else in it; undefined when it isn't one. */
function imdbScore(raw: unknown): ImdbScore | null | undefined {
  if (raw === null) return null;
  const { imdbId, rating, votes } = (raw ?? {}) as Record<string, unknown>;
  return typeof imdbId === 'string' &&
    /^tt\d{1,12}$/.test(imdbId) &&
    typeof rating === 'number' &&
    typeof votes === 'number'
    ? { imdbId, rating, votes }
    : undefined;
}

/**
 * IMDb's scores for these titles, the same for everybody. They are an extra on
 * the TV's pages, so a pipeline that can't give them is an answer, not an error.
 */
export async function imdbScores(
  titles: { type: MediaType; tmdbId: number }[]
): Promise<ImdbScores> {
  try {
    await requireAction('imdb');
    const got = (await pipelineClient.imdb(titles))?.scores;
    if (!got || typeof got !== 'object')
      return { available: false, scores: {} };
    const scores: ImdbScores['scores'] = {};
    for (const { type, tmdbId } of titles) {
      const key = imdbKey(type, tmdbId);
      const score = imdbScore(got[key]);
      if (score !== undefined) scores[key] = score;
    }
    return { available: true, scores };
  } catch (e) {
    if (e instanceof PipelineError) return { available: false, scores: {} };
    throw e;
  }
}

/** The trackers for one title: every request of it this person can see. */
export async function titlePipeline(
  user: User,
  type: MediaType,
  tmdbId: number
): Promise<PipelineTitle> {
  const [access, can, got, found] = await Promise.all([
    libraryAccess(user),
    pipelineActions(),
    pipelineRows(),
    getRepository(MediaRequest)
      .createQueryBuilder('request')
      .leftJoinAndSelect('request.media', 'media')
      .leftJoinAndSelect('request.requestedBy', 'requestedBy')
      .where('media.tmdbId = :tmdbId AND media.mediaType = :type', {
        tmdbId,
        type,
      })
      .orderBy('request.id', 'DESC')
      .getMany(),
  ]);
  const tools = {
    episodes:
      type === MediaType.TV && can.has('episodes') && mayRequestShows(user),
    follow: type === MediaType.TV && can.has('follow') && can.has('libraries'),
  };
  if (!got) return { available: false, requests: [], tools };
  const byId = new Map(got.rows.map((r) => [r.id, r]));
  const visible = found.filter(
    (r) =>
      (FOLLOWED.includes(r.status) ||
        r.status === MediaRequestStatus.PENDING) &&
      canSeeRequest(
        { requestedById: r.requestedBy?.id, rootFolder: r.rootFolder },
        user,
        access
      ) &&
      // The list goes back 90 days. Older ones are only worth a look unfinished.
      (byId.has(r.id) || r.status !== MediaRequestStatus.COMPLETED)
  );
  await markJoined(visible);
  const rows = await Promise.all(
    visible.slice(0, MAX_TRACKED).map(async (request) => ({
      request,
      row: await detail(request.id).catch(() => byId.get(request.id)),
    }))
  );
  return {
    available: true,
    requests: rows.flatMap(({ request, row }) =>
      row && row.id === request.id && !row.declined
        ? [toDetail(user, request, row, can)]
        : []
    ),
    tools,
  };
}

/** Every request the pipeline knows (90 days) that this person can see, newest first. */
export async function requestList(user: User): Promise<PipelineRequestList> {
  const [access, can, got] = await Promise.all([
    libraryAccess(user),
    pipelineActions(),
    pipelineRows(),
  ]);
  if (!got) return { available: false, requests: [] };
  const rows = new Map(
    got.rows
      .filter((r) => Number.isSafeInteger(r.id) && !r.declined)
      .map((r) => [r.id, r])
  );
  const found = await getRepository(MediaRequest).find({
    where: {
      id: In([...rows.keys()]),
      status: In([...FOLLOWED, MediaRequestStatus.PENDING]),
    },
    order: { id: 'DESC' },
  });
  await markJoined(found);
  return {
    available: true,
    stale: got.stale,
    requests: found.flatMap((request) => {
      const row = rows.get(request.id);
      return row &&
        canSeeRequest(
          {
            requestedById: request.requestedBy?.id,
            rootFolder: request.rootFolder,
          },
          user,
          access
        )
        ? [toInfo(user, request, row, can)]
        : [];
    }),
  };
}

/** One request with its history. To have it looked at again first: recheckRequest. */
export async function requestDetail(
  user: User,
  id: number
): Promise<PipelineRequestDetail> {
  const request = await visibleRequest(user, id);
  if (!pipelineSources.config())
    throw new PipelineError(404, "That isn't available here yet.");
  const can = await pipelineActions();
  let row: PipelineRow | undefined;
  try {
    row = await detail(id);
  } catch (e) {
    // The list may still have it, without the history.
    row = (await pipelineRows())?.rows.find((r) => r.id === id);
    if (!row) throw pipelineFailure(e, `GET /api/requests/${id}`);
  }
  return toDetail(user, request, row, can);
}

export function mayRequestShows(user: User): boolean {
  return user.hasPermission([Permission.REQUEST, Permission.REQUEST_TV], {
    type: 'or',
  });
}

// ---------------------------------------------------------------- actions

function changed(id: number, row?: PipelineRow) {
  details.delete(id);
  if (row?.id === id) rememberPipelineRow(row);
  expirePipelineRows();
}

const rechecks = new Map<number, Promise<PipelineRow>>();

export async function recheckRequest(user: User, id: number) {
  await visibleRequest(user, id);
  await requireAction('recheck');
  logAction(user, 'check again', { requestId: id });
  // Two people pressing at once share one check.
  let running = rechecks.get(id);
  if (!running) {
    running = pipelineClient.recheck(id).finally(() => rechecks.delete(id));
    rechecks.set(id, running);
  }
  const row = await running;
  changed(id, row);
  return {
    headline: plainText(row?.headline),
    problem: plainText(row?.problem?.text),
  };
}

export async function askAi(user: User, id: number) {
  await visibleRequest(user, id);
  await requireAction('alert');
  try {
    await pipelineClient.alert(id);
    logAction(user, 'ask the AI', { requestId: id });
  } finally {
    // The pipeline notes a refusal on the request too.
    changed(id);
  }
}

export async function cancelRequest(user: User, id: number) {
  const request = await visibleRequest(user, id);
  if (!ownsOrManages(user, request))
    throw new PipelineError(
      403,
      'Only the person who asked for it can cancel it.'
    );
  await requireAction('cancel');
  logAction(user, 'cancel request', {
    requestId: id,
    mediaType: request.type,
    tmdbId: request.media?.tmdbId,
    requestedBy: request.requestedBy?.id,
  });
  try {
    await pipelineClient.cancel(id);
  } finally {
    changed(id);
  }
}

/** Whether the pipeline still has something to bring for a request; yes when it can't say. */
async function stillWaits(request: MediaRequest): Promise<boolean> {
  const row = await pipelineClient.request(request.id).catch(() => null);
  if (!row) return true;
  return !(
    row.done ||
    row.declined ||
    (request.type === MediaType.MOVIE && row.stage === 'library')
  );
}

/**
 * Delete Request for a title somebody else is waiting for too: the pipeline
 * cancels it, which makes a running download theirs, and deletes the request
 * here itself. True when it did.
 *
 * False when that is not for the pipeline to do: nobody else waits for it, the
 * pipeline can't be asked, doesn't know the request, or says it can't be moved
 * or is too late (404, 409: it left everything as it was). A plain delete is
 * right then: the download goes on, and the others keep their requests.
 *
 * Throws when the pipeline stopped part way or didn't answer in time. The
 * request may be half handed over then, so it stays, to be deleted again.
 *
 * Never call this with a request or title lock held: the pipeline deletes the
 * request through the same route before it answers.
 */
export async function handOverRequest(
  user: User,
  request: MediaRequest
): Promise<boolean> {
  // The pipeline doesn't follow 4K requests.
  if (request.status !== MediaRequestStatus.APPROVED || request.is4k)
    return false;
  const seasons = request.seasons.map((s) => s.seasonNumber);
  const others = (
    await getRepository(MediaRequest).find({
      where: {
        media: { id: request.media.id },
        is4k: false,
        status: MediaRequestStatus.APPROVED,
        id: Not(request.id),
      },
    })
  ).filter(
    (r) =>
      r.type === MediaType.MOVIE ||
      r.seasons.some((s) => seasons.includes(s.seasonNumber))
  );
  if (!others.length || !(await pipelineActions()).has('cancel')) return false;
  if (!(await Promise.all(others.map(stillWaits))).includes(true)) return false;

  logAction(user, 'delete request, for others to carry on', {
    requestId: request.id,
    mediaType: request.type,
    tmdbId: request.media.tmdbId,
    requestedBy: request.requestedBy?.id,
  });
  try {
    await pipelineClient.cancel(request.id);
    return true;
  } catch (e) {
    if (e instanceof PipelineError && [404, 409].includes(e.status)) {
      logger.info(
        `Request ${request.id} is deleted without a hand-over: ${e.message}`,
        { label: LABEL }
      );
      return false;
    }
    throw e;
  } finally {
    changed(request.id);
  }
}

// ---------------------------------------------------------------- choosing a download
//
// A search asks every indexer and can take three minutes, longer than some
// proxies wait. It runs here, shared by whoever asks for that request; the page
// is told "searching" and asks again. A download can only be started from the
// results of that request's own search, by our id for the result: the indexers'
// links, which can hold account keys, stay on the server.

const RESULTS_MS = 10 * 60_000;
const FRESH_AFTER_MS = 30_000;
const ERROR_MS = 60_000;

/** How long a page waits before it is told "still searching". Changed in tests. */
export const releaseWait = { ms: 20_000 };

interface Search {
  startedAt: number;
  running: Promise<void> | null;
  found?: { at: number; byId: Map<string, RawRelease> };
  failed?: { at: number; error: PipelineError };
}
const searches = new Map<number, Search>();

const releaseId = (r: RawRelease) =>
  createHash('sha256')
    .update(`${r.guid}|${r.indexerId}`)
    .digest('hex')
    .slice(0, 24);

function startSearch(id: number, fresh: boolean): Search {
  const search: Search = {
    startedAt: Date.now(),
    running: null,
    // Until the new results are in, the last ones can still be picked.
    found: searches.get(id)?.found,
  };
  search.running = pipelineClient
    .releases(id, fresh)
    .then((res) => {
      const rows = (res?.releases ?? []).filter(
        (r) => typeof r?.guid === 'string' && Number.isSafeInteger(r.indexerId)
      );
      search.found = {
        at: Date.now(),
        byId: new Map(rows.map((r) => [releaseId(r), r])),
      };
    })
    .catch((error) => {
      search.failed = { at: Date.now(), error };
    })
    .finally(() => {
      search.running = null;
    });
  searches.set(id, search);
  return search;
}

const toRelease = ([id, r]: [string, RawRelease]): PipelineRelease => ({
  id,
  title: r.title ?? '',
  indexer: r.indexer ?? null,
  size: r.size ?? 0,
  seeders: r.seeders ?? null,
  leechers: r.leechers ?? null,
  quality: r.quality ?? null,
  ageHours: r.ageHours ?? null,
  rejected: !!r.rejected,
  rejections: (r.rejections ?? []).flatMap((x) => plainText(x) ?? []),
  what: r.what ?? null,
});

async function choosableRequest(user: User, id: number) {
  const request = await visibleRequest(user, id);
  if (!mayChoose(user, request))
    throw new PipelineError(
      403,
      "You can't choose the download for this request."
    );
  await requireAction('releases', 'grab');
  return request;
}

/** [again]: search the indexers anew; [polling]: the page is waiting on a search. */
export async function searchReleases(
  user: User,
  id: number,
  { again = false, polling = false } = {}
): Promise<PipelineReleaseSearch> {
  await choosableRequest(user, id);
  const now = Date.now();
  for (const [key, s] of searches)
    if (!s.running && now - s.startedAt > RESULTS_MS * 2) searches.delete(key);
  let search = searches.get(id);
  const age = search?.found ? now - search.found.at : Infinity;
  const usable =
    search &&
    (search.running ||
      (search.failed && polling && now - search.failed.at < ERROR_MS) ||
      (!search.failed && age < (again ? FRESH_AFTER_MS : RESULTS_MS)));
  if (!search || !usable) {
    logAction(user, 'search for downloads', { requestId: id, again });
    search = startSearch(id, again);
  }
  if (search.running) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      search.running,
      new Promise((resolve) => {
        timer = setTimeout(resolve, releaseWait.ms);
      }),
    ]);
    clearTimeout(timer);
  }
  if (search.running)
    return {
      searching: true,
      startedAt: new Date(search.startedAt).toISOString(),
    };
  if (search.failed) throw search.failed.error;
  if (!search.found) throw new PipelineError(503, 'The search broke off.');
  return {
    searching: false,
    searchedAt: new Date(search.found.at).toISOString(),
    releases: [...search.found.byId].map(toRelease),
  };
}

export async function grabRelease(user: User, id: number, release: string) {
  await choosableRequest(user, id);
  const found = searches.get(id)?.found;
  const pick =
    found && Date.now() - found.at < RESULTS_MS
      ? found.byId.get(release)
      : undefined;
  if (!pick)
    throw new PipelineError(409, 'That result has expired. Search again.');
  logAction(user, 'choose a download', {
    requestId: id,
    release: pick.title,
    indexer: pick.indexer,
  });
  try {
    await pipelineClient.grab(id, pick.guid, pick.indexerId);
  } finally {
    changed(id);
  }
  return { title: pick.title ?? '' };
}
