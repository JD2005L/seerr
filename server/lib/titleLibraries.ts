// Levac fork: whose libraries have a title, copying it in, taking it out,
// deleting it, and tracking a show's new episodes. One place for all of it.
//
//   see            your own library and the ones libraryAccess lets you see
//   copy, take out your own library, or anyone's with MANAGE_REQUESTS; to copy
//                  a title in, it has to be in a library you can see; the last
//                  copy is never taken out, only deleted
//   last copy      no other library keeps the title, or some of a show's
//                  episodes are only in this one (lossOf)
//   delete         the same libraries, but the last copy (its files go for
//                  good) only with MANAGE_REQUESTS, or your own when
//                  levac-deletes.json names you (levacDeletes.ts)
//   season or      the same as delete, for the episodes chosen: deleteEpisodes.
//   episode        While any is on its way out of a library, nothing else of
//                  that show is deleted or taken out (episodeRemovals.ts)
//   track          MANAGE_REQUESTS, or the owner of a library the show is in
//
// The Media Pipeline does the work when it can. Until it offers "libraries"
// (no controlKey, or an older version) the same list comes from Seerr's own
// Plex index and the copy worker's ledger (fanout.ts), without Delete.
import {
  fanoutReason,
  fanoutStage,
  helpIsOpen,
} from '@server/constants/fanout';
import { MediaType } from '@server/constants/media';
import type { User } from '@server/entity/User';
import type {
  EpisodeDelete,
  FollowState,
  IndexedTitle,
  TitleDeleteJob,
  TitleLibraries,
  TitleLibrary,
} from '@server/interfaces/api/pipelineInterfaces';
import { episodesLeaving, showCopiedAgain } from '@server/lib/episodeRemovals';
import {
  FanoutError,
  currentOwner,
  fanoutStatus,
  libraryLedger,
  normalizeOwner,
  toggleFanout,
} from '@server/lib/fanout';
import { mayDeleteOwnLastCopy } from '@server/lib/levacDeletes';
import {
  freshLibraryIndex,
  libraryAccess,
  libraryIndex,
  titleKeys,
  type LibraryAccess,
} from '@server/lib/libraryAccess';
import {
  PipelineError,
  pipelineActions,
  pipelineClient,
  requireAction,
  type EpisodePick,
  type PipelineAction,
  type RawDeleteJob,
  type RawEpisodeDelete,
  type RawLibraryIndex,
} from '@server/lib/pipelineClient';
import {
  logAction,
  managesRequests,
  ownerLabel,
} from '@server/lib/pipelineControl';
import { plainText } from '@server/lib/pipelineStatus';
import logger from '@server/logger';
import AsyncLock from '@server/utils/asyncLock';

type Ledger = Awaited<ReturnType<typeof libraryLedger>>;
type LedgerRow = Ledger['owners'][number];

type Line = Pick<
  TitleLibrary,
  | 'owner'
  | 'label'
  | 'has'
  | 'state'
  | 'note'
  | 'canAdd'
  | 'canRemove'
  | 'why'
  | 'onlyHere'
>;

// One change to a title's copies at a time, so two people can't each delete
// "their" copy because the other one still had theirs.
const titleLock = new AsyncLock();
const lockKey = (type: MediaType, tmdbId: number) => `${type}:${tmdbId}`;

const SETTLING_MS = 10 * 60_000;
const ONLY_COPY = "It's the only copy on Plex.";
const CANT_CHECK_EPISODES =
  "Couldn't check which episodes only this library has, so it can't be taken out or deleted. Try again in a moment.";
const OTHER_LEAVING =
  "Another library's copy is being taken out right now, so this one has to stay. Try again in a few minutes.";
const EPISODES_LEAVING =
  "Episodes of it are being deleted, or couldn't be. Try again in a few minutes.";
const NOBODY: ReadonlySet<string> = new Set();

// ---------------------------------------------------------------- reading

interface Holding {
  lines: Line[];
  /** False when the list doesn't add up: more, or fewer, copies than it names. */
  complete: boolean;
}

/** Episodes only this library has, or null when the pipeline doesn't say. */
function onlyHereOf(type: MediaType, has: boolean, value: unknown) {
  if (type !== MediaType.TV || !has) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

async function pipelineLines(
  type: MediaType,
  tmdbId: number,
  fresh: boolean
): Promise<Holding> {
  const res = await pipelineClient.libraries(type, tmdbId, fresh);
  if (!Array.isArray(res?.libraries))
    throw new PipelineError(503, "Couldn't read the libraries. Try again.");
  const lines = res.libraries
    .filter((l) => typeof l?.owner === 'string' && l.owner)
    .map(
      (l): Line => ({
        owner: normalizeOwner(l.owner),
        label: l.label || ownerLabel(l.owner),
        has: l.has === true,
        state:
          l.state === 'adding' || l.state === 'removing' || l.state === 'failed'
            ? l.state
            : 'none',
        note: plainText(l.note),
        canAdd: !!l.canAdd,
        canRemove: !!l.canRemove,
        why: plainText(l.why),
        onlyHere: onlyHereOf(type, l.has === true, l.onlyHere),
      })
    );
  return { lines, complete: res.copies === lines.filter((l) => l.has).length };
}

/** The same list without the pipeline: Plex for who has it, the ledger for what's under way. */
async function ownLines(
  type: MediaType,
  tmdbId: number,
  ledger: Ledger,
  fresh: boolean
): Promise<Line[]> {
  const index = await (fresh ? freshLibraryIndex() : libraryIndex());
  if (!index)
    throw new PipelineError(
      503,
      "Couldn't read the Plex libraries. Try again in a moment."
    );
  const keys = new Set(titleKeys({ type, tmdbId, tvdbId: ledger.tvdbId }));
  const holding = new Set(
    index.entries
      .filter((e) => titleKeys(e).some((k) => keys.has(k)))
      .map((e) => e.section)
  );
  const holders = new Set(
    index.sections.filter((s) => holding.has(s.key)).map((s) => s.owner)
  );
  const asked = new Map(ledger.owners.map((o) => [o.owner, o]));
  return [...new Set(index.sections.map((s) => s.owner))]
    .filter((owner) => asked.has(owner) || holders.has(owner))
    .sort()
    .map((owner) => {
      const row = asked.get(owner);
      const has = holders.has(owner);
      const stage = row ? fanoutStage(row) : 'none';
      const settling =
        !!row?.requestedAt &&
        Date.now() - Date.parse(row.requestedAt) < SETTLING_MS;
      let state: Line['state'] = 'none';
      if (row?.status === 'remove_pending') state = 'removing';
      else if (row?.status === 'pending' || row?.status === 'queued')
        state = 'adding';
      else if (stage === 'failed') state = 'failed';
      // Done on disk; Plex is still catching up.
      else if (row?.status === 'fulfilled' && !has && settling)
        state = 'adding';
      else if (row?.status === 'removed' && has && settling) state = 'removing';
      const busy = state === 'adding' || state === 'removing';
      return {
        owner,
        label:
          index.sections
            .find((s) => s.owner === owner && s.title?.includes('-'))
            ?.title?.split('-')
            .slice(1)
            .join('-')
            .trim() || ownerLabel(owner),
        has,
        state,
        note:
          state === 'failed'
            ? fanoutReason(row?.lastError)
            : stage === 'slow'
              ? 'Taking longer than usual.'
              : null,
        canAdd: !!row && !has && !busy && holders.size > 0,
        canRemove: !!row && has && !busy && holders.size > 1,
        why: !row
          ? "No request account, so copies can't be made here."
          : has && holders.size <= 1
            ? ONLY_COPY
            : null,
        // Plex's index has titles, not episodes.
        onlyHere: onlyHereOf(type, has, null),
      };
    });
}

/** "S02E01", as the pipeline names an episode. */
export const EPISODE_NAME = /^S(\d{2,5})E(\d{2,5})$/;

/** Names of episodes, each once. */
const areEpisodes = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((e) => typeof e === 'string' && EPISODE_NAME.test(e)) &&
  new Set(value).size === value.length;

const numberOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) ? value : null;

function toJob(raw: RawDeleteJob | null): TitleDeleteJob | null {
  if (!raw) return null;
  const owner = raw.owner || raw.library;
  return {
    state:
      raw.state === 'done' || raw.state === 'failed' ? raw.state : 'deleting',
    step: plainText(raw.step),
    error: plainText(raw.error),
    whole: raw.whole !== false,
    owner: owner ? normalizeOwner(owner) : null,
    library: raw.library || (owner ? ownerLabel(owner) : null),
    season: numberOf(raw.season),
    episode: numberOf(raw.episode),
    episodes: areEpisodes(raw.episodes) ? raw.episodes : null,
  };
}

/** Whether it deletes some of a show, not a library's whole copy. */
const isPartial = (job: TitleDeleteJob) =>
  job.season !== null || job.episodes !== null;

/** How a delete is going is for the library's owner and request managers. */
const ownJob = (user: User, job: TitleDeleteJob | null) =>
  job && (managesRequests(user) || job.owner === currentOwner(user))
    ? job
    : null;

const canSee = (access: LibraryAccess | null, owner: string) =>
  !access || access.owners.has(owner);

/**
 * The libraries that will still have their copy once this one is gone: not the
 * ones on their way out, and not those in [gone], which the list doesn't show yet.
 */
const keepers = (
  lines: Line[],
  owner: string,
  gone: ReadonlySet<string> = NOBODY
) =>
  lines.filter(
    (l) =>
      l.has && l.owner !== owner && l.state !== 'removing' && !gone.has(l.owner)
  );

interface Loss {
  /** Files go for good with this copy. */
  last: boolean;
  /** Why that can't be told right now, or null: then nothing may be taken out or deleted. */
  unsure: string | null;
  /** What makes it the last copy, or null. */
  why: string | null;
}

/**
 * What goes for good when a library loses its copy. The one rule for the list,
 * for taking out and for deleting: it's the last copy when no other library
 * keeps the title, or when some of a show's episodes are only in this one.
 */
function lossOf(
  type: MediaType,
  lines: Line[],
  owner: string,
  gone: ReadonlySet<string> = NOBODY
): Loss {
  const kept = keepers(lines, owner, gone).length > 0;
  const only =
    type === MediaType.TV
      ? (lines.find((l) => l.owner === owner)?.onlyHere ?? null)
      : 0;
  const leaving = lines.some(
    (l) =>
      l.has &&
      l.owner !== owner &&
      (l.state === 'removing' || gone.has(l.owner))
  );
  return {
    last: !kept || !!only,
    unsure:
      only === null
        ? CANT_CHECK_EPISODES
        : // Episodes it shares with a copy on its way out aren't counted in
          // onlyHere, yet it may be the only one with them in a minute.
          type === MediaType.TV && kept && leaving
          ? OTHER_LEAVING
          : null,
    why: !kept
      ? ONLY_COPY
      : only
        ? `Only this library has ${only} of its episodes.`
        : null,
  };
}

const heldWhereVisible = (lines: Line[], access: LibraryAccess | null) =>
  lines.some((l) => l.has && canSee(access, l.owner));

/** Being copied or taken out somewhere, going by the list. */
const isMoving = (lines: Line[]) =>
  lines.some((l) => l.state === 'adding' || l.state === 'removing');

/**
 * Whether this person may delete that library's copy, [last] being whether its
 * files go too. The one rule for both the button and deleteTitle.
 */
const mayDelete = (user: User, owner: string, last: boolean) =>
  managesRequests(user) ||
  (owner === currentOwner(user) && (!last || mayDeleteOwnLastCopy(owner)));

function helpFor(row: LedgerRow | undefined): TitleLibrary['help'] {
  if (!row?.help) return null;
  return {
    open: helpIsOpen(row.help),
    status: row.help.status,
    notes: row.help.notes.slice(-3).map((n) => n.text),
    error: row.help.sendError,
  };
}

async function linesFor(
  type: MediaType,
  tmdbId: number,
  fresh: boolean,
  tvdbId: number | null = null
) {
  const [can, ledger] = await Promise.all([
    pipelineActions(),
    libraryLedger(type, tmdbId, tvdbId),
  ]);
  const holding: Holding = can.has('libraries')
    ? await pipelineLines(type, tmdbId, fresh)
    : { lines: await ownLines(type, tmdbId, ledger, fresh), complete: true };
  return { can, ledger, ...holding };
}

function viewFor(
  user: User,
  type: MediaType,
  access: LibraryAccess | null,
  can: ReadonlySet<PipelineAction>,
  ledger: Ledger,
  lines: Line[],
  job: TitleDeleteJob | null,
  leaving: boolean
): TitleLibraries {
  const self = currentOwner(user);
  const manager = managesRequests(user);
  const visible = heldWhereVisible(lines, access);
  const deleting = job?.state === 'deleting';
  // The ledger can take a few minutes to show the copy being deleted as such.
  const gone = new Set(
    deleting && job?.owner && !isPartial(job) ? [job.owner] : []
  );
  const moving = deleting || leaving || isMoving(lines);
  return {
    libraries: lines
      .filter(
        (l) =>
          manager ||
          l.owner === self ||
          (canSee(access, l.owner) && (l.has || l.state === 'adding'))
      )
      .map((l) => {
        const mine = l.owner === self;
        const theirs = manager || mine;
        const loss = l.has ? lossOf(type, lines, l.owner, gone) : null;
        const lastCopy = !!loss?.last;
        const unsure =
          loss?.unsure ?? (l.has && leaving ? EPISODES_LEAVING : null);
        const row = theirs
          ? ledger.owners.find((o) => o.owner === l.owner)
          : undefined;
        const stage = row ? fanoutStage(row) : 'none';
        return {
          ...l,
          mine,
          note: theirs ? l.note : null,
          why: theirs ? (unsure ?? l.why ?? loss?.why ?? null) : null,
          canAdd: theirs && l.canAdd && (manager || visible),
          canRemove: theirs && l.canRemove && !lastCopy && !unsure && !deleting,
          canDelete:
            l.has &&
            !moving &&
            !unsure &&
            can.has('delete') &&
            can.has('libraries') &&
            mayDelete(user, l.owner, lastCopy),
          lastCopy: theirs && lastCopy,
          onlyHere: theirs ? l.onlyHere : null,
          help: helpFor(row),
          canAskAi:
            (stage === 'failed' || stage === 'slow') && !helpIsOpen(row?.help),
        };
      })
      .sort(
        (a, b) =>
          Number(b.mine) - Number(a.mine) || a.label.localeCompare(b.label)
      ),
    job: ownJob(user, job),
  };
}

export async function titleLibraries(
  user: User,
  type: MediaType,
  tmdbId: number,
  fresh = false
): Promise<TitleLibraries> {
  const [access, { can, ledger, lines }] = await Promise.all([
    libraryAccess(user),
    linesFor(type, tmdbId, fresh),
  ]);
  const job = can.has('delete')
    ? toJob(await pipelineClient.deleteJob(type, tmdbId).catch(() => null))
    : null;
  const leaving = await someLeaving(type, tmdbId);
  return viewFor(user, type, access, can, ledger, lines, job, leaving);
}

/** For POST /request/fanout: a title can only be copied from a library the person can see. */
export async function maySeeTitle(
  user: User | undefined,
  type: MediaType,
  tmdbId: number | null,
  tvdbId: number | null
): Promise<boolean> {
  if (!user) return false;
  if (managesRequests(user)) return true;
  const [access, index] = await Promise.all([
    libraryAccess(user),
    libraryIndex(),
  ]);
  if (!index) return false;
  const keys = new Set(titleKeys({ type, tmdbId, tvdbId }));
  return index.entries.some(
    (e) =>
      (!access || access.sections.has(e.section)) &&
      titleKeys(e).some((k) => keys.has(k))
  );
}

// ---------------------------------------------------------------- changing

const NOT_YOURS = 'You can only change your own library.';

/** Whose library: their own, unless a request manager names someone else's. */
function targetOwner(user: User, requested?: string): string {
  const self = currentOwner(user);
  if (requested === undefined) return self;
  const owner = normalizeOwner(requested);
  if (!owner) throw new PipelineError(400, 'Which library?');
  if (owner !== self && !managesRequests(user))
    throw new PipelineError(403, NOT_YOURS);
  return owner;
}

const MANAGERS_ONLY = 'Only someone who manages requests can do that.';
const OTHER_DELETE =
  "Another library's copy is being deleted right now. Try again in a few minutes.";
const BEING_DELETED =
  'A copy of it is being deleted right now. Try again in a few minutes.';
const CANT_CHECK =
  "Couldn't check who else has it, so nothing was taken out. Try again in a moment.";

/** Episodes of a show on their way out of a library; read after the pipeline's answers. */
const someLeaving = async (type: MediaType, tmdbId: number) =>
  type === MediaType.TV && (await episodesLeaving(tmdbId));

/** The delete under way for a title, or null. Throws when that can't be read. */
async function runningDelete(
  type: MediaType,
  tmdbId: number
): Promise<TitleDeleteJob | null> {
  const job = toJob(await pipelineClient.deleteJob(type, tmdbId));
  return job?.state === 'deleting' ? job : null;
}

/**
 * Why no copy of a title may be taken out right now, or null. A copy being
 * deleted still looks like one that stays until the ledger says otherwise, so
 * ask after reading [complete]'s list: a delete that began meanwhile shows here.
 */
async function removalsOnHold(
  type: MediaType,
  tmdbId: number,
  complete: boolean
): Promise<string | null> {
  if (!complete) return CANT_CHECK;
  try {
    if (await runningDelete(type, tmdbId)) return BEING_DELETED;
    return (await someLeaving(type, tmdbId)) ? EPISODES_LEAVING : null;
  } catch {
    return CANT_CHECK;
  }
}

/** How a refusal starts: [sole] when no other library has the title at all. */
const lossText = (
  { why }: Loss,
  sole = "It's the only copy, so its files would be deleted for good."
) =>
  why === ONLY_COPY ? sole : `${why} Those files would be deleted for good.`;

/**
 * Taking out never touches the last copy, whoever asks. That is deleteTitle's,
 * which wants somebody who may (mayDelete) and was told that the files go.
 */
function refuseLastCopy(
  user: User,
  type: MediaType,
  lines: Line[],
  owner: string,
  gone: ReadonlySet<string> = NOBODY
): void {
  if (!lines.some((l) => l.owner === owner && l.has))
    throw new PipelineError(409, "It isn't in that library.");
  const loss = lossOf(type, lines, owner, gone);
  if (loss.unsure) throw new PipelineError(409, loss.unsure);
  if (!loss.last) return;
  throw mayDelete(user, owner, true)
    ? new PipelineError(
        409,
        `${lossText(loss, "It's the only copy, so its files would go too.")} Delete it instead if that's what you want.`
      )
    : new PipelineError(403, `${lossText(loss)} ${MANAGERS_ONLY}`);
}

export interface LibraryChange {
  owner: string;
  /** Why it didn't work, or null. */
  error: string | null;
}

/** Copies a title into libraries, or takes it out; one that fails doesn't stop the rest. */
export async function changeLibraries(
  user: User,
  type: MediaType,
  tmdbId: number,
  want: 'add' | 'remove',
  requested?: string[]
): Promise<LibraryChange[]> {
  const owners = requested?.length
    ? [...new Set(requested.map((o) => targetOwner(user, o)))]
    : [targetOwner(user)];
  return titleLock.dispatch(lockKey(type, tmdbId), async () => {
    const [access, { can, lines, complete }] = await Promise.all([
      libraryAccess(user),
      linesFor(type, tmdbId, true),
    ]);
    if (
      want === 'add' &&
      !managesRequests(user) &&
      !heldWhereVisible(lines, access)
    )
      throw new PipelineError(403, "It isn't in a library you can see.");
    const onHold =
      want === 'remove' ? await removalsOnHold(type, tmdbId, complete) : null;
    // Taken out by this call; [lines] is from before it. After one of a show's
    // copies, lossOf refuses the next: the two may keep each other's episodes.
    const gone = new Set<string>();
    const results: LibraryChange[] = [];
    for (const owner of owners) {
      let error: string | null = null;
      try {
        if (want === 'remove') {
          if (onHold) throw new PipelineError(409, onHold);
          refuseLastCopy(user, type, lines, owner, gone);
          gone.add(owner);
        }
        if (can.has('libraries'))
          await pipelineClient.changeLibrary(type, tmdbId, owner, want);
        else await askWorker(user, type, tmdbId, owner, want, lines);
        if (want === 'add' && type === MediaType.TV)
          await showCopiedAgain(owner, tmdbId);
      } catch (e) {
        // Refused outright, so still there. After a timeout it may be going.
        if (
          (e instanceof PipelineError || e instanceof FanoutError) &&
          e.status < 500
        )
          gone.delete(owner);
        if (!(e instanceof PipelineError || e instanceof FanoutError)) {
          logger.error(`Library change failed: ${(e as Error)?.message}`, {
            label: 'Pipeline Control',
          });
          error = 'Something went wrong. Try again in a moment.';
        } else error = e.message;
      }
      logAction(
        user,
        want === 'add' ? 'copy into library' : 'take out of library',
        { mediaType: type, tmdbId, owner, ...(error ? { error } : {}) }
      );
      results.push({ owner, error });
    }
    indexCache = null;
    return results;
  });
}

async function askWorker(
  user: User,
  type: MediaType,
  tmdbId: number,
  owner: string,
  want: 'add' | 'remove',
  lines: Line[]
) {
  const line = lines.find((l) => l.owner === owner);
  if (!line) throw new PipelineError(409, "That library can't take copies.");
  if (want === 'add' ? !line.canAdd : !line.canRemove)
    throw new PipelineError(
      409,
      line.why ??
        (line.state === 'adding' || line.state === 'removing'
          ? "It's being changed right now."
          : want === 'add'
            ? "It can't be copied there."
            : "It can't be taken out of there.")
    );
  if (want === 'remove')
    // The worker only takes out what its ledger knows about: a copy that came
    // with a request, or from before the ledger, is entered first.
    await toggleFanout(user, owner, type, tmdbId, null, 'present');
  await toggleFanout(
    user,
    owner,
    type,
    tmdbId,
    null,
    want === 'add' ? 'present' : 'absent'
  );
}

/**
 * POST /request/fanout: the older way to add or take out a copy, which the
 * pipeline still uses. The last-copy rule holds here too, except for request
 * managers: the pipeline calls this with the admin key while it changes or
 * deletes a copy itself, so for them it neither checks nor waits for the lock.
 */
export async function toggleLibrary(
  user: User,
  requested: string | undefined,
  type: MediaType,
  tmdbId: number | null,
  tvdbId: number | null,
  desiredState?: 'present' | 'absent'
) {
  const toggle = async (wants = desiredState) => {
    const done = await toggleFanout(
      user,
      requested,
      type,
      tmdbId,
      tvdbId,
      wants
    );
    if (type === MediaType.TV && done.desiredState === 'present')
      await showCopiedAgain(done.owner, tmdbId, tvdbId);
    return done;
  };
  if (managesRequests(user)) return toggle();
  const owner = targetOwner(user, requested);
  const known = (await libraryLedger(type, tmdbId, tvdbId)).tmdbId;
  return titleLock.dispatch(
    known ? lockKey(type, known) : `${type}:tvdb:${tvdbId}`,
    async () => {
      const was = await fanoutStatus(user, owner, type, tmdbId, tvdbId);
      // Without a desiredState it's a toggle, and after a failure a retry.
      const wants =
        desiredState ??
        (was.status === 'fulfilled' ||
        (was.status === 'error' && was.desiredState === 'absent')
          ? 'absent'
          : 'present');
      if (wants === 'absent' && was.status !== 'missing') {
        if (!known) throw new PipelineError(409, CANT_CHECK);
        const { lines, complete } = await linesFor(type, known, true, tvdbId);
        const onHold = await removalsOnHold(type, known, complete);
        if (onHold) throw new PipelineError(409, onHold);
        refuseLastCopy(user, type, lines, owner);
      }
      // The direction just checked, so it can't come out the other way there.
      return toggle(wants);
    }
  );
}

/**
 * What goes with a library's whole copy, read at this moment. Throws when that
 * can't be told, or when this person may not delete it now. The one rule for
 * deleting a title and for choosing every episode of a show.
 */
async function wholeCopy(
  user: User,
  type: MediaType,
  tmdbId: number,
  owner: string
): Promise<Loss> {
  let lines: Line[] | null = null;
  let running: TitleDeleteJob | null = null;
  try {
    const holding = await pipelineLines(type, tmdbId, true);
    running = await runningDelete(type, tmdbId);
    if (holding.complete) lines = holding.lines;
  } catch {
    lines = null;
  }
  if (!lines)
    throw new PipelineError(
      503,
      "Couldn't check who else has it, so nothing was deleted. Try again in a moment."
    );
  if (running && running.owner !== owner)
    throw new PipelineError(409, OTHER_DELETE);
  if ((running && isPartial(running)) || (await someLeaving(type, tmdbId)))
    throw new PipelineError(409, EPISODES_LEAVING);
  if (!lines.some((l) => l.has && l.owner === owner))
    throw new PipelineError(409, "It isn't in that library any more.");
  const loss = lossOf(type, lines, owner);
  if (loss.unsure)
    throw new PipelineError(
      loss.unsure === CANT_CHECK_EPISODES ? 503 : 409,
      loss.unsure
    );
  if (!mayDelete(user, owner, loss.last))
    throw new PipelineError(403, `${lossText(loss)} ${MANAGERS_ONLY}`);
  // Another library may be copying from this one. Pressed twice is fine.
  if (!managesRequests(user) && !running && isMoving(lines))
    throw new PipelineError(
      409,
      "It's being copied or taken out right now, so nothing was deleted. Try again in a few minutes."
    );
  return loss;
}

/**
 * Deletes one library's copy. Who else keeps it, and which of a show's
 * episodes only this one has, is read at this moment: [whole] is what the
 * person was told and agreed to, and if that is no longer true, or can't be
 * read, nothing is deleted.
 */
export async function deleteTitle(
  user: User,
  type: MediaType,
  tmdbId: number,
  whole: boolean,
  requested?: string
): Promise<TitleDeleteJob> {
  const owner = targetOwner(user, requested);
  await requireAction('delete', 'libraries');
  return titleLock.dispatch(lockKey(type, tmdbId), async () => {
    const loss = await wholeCopy(user, type, tmdbId, owner);
    const { last } = loss;
    if (last !== whole)
      throw new PipelineError(
        409,
        last
          ? `${lossText(loss, 'No other library has it any more, so its files would go too.')} Nothing was deleted: check and try again.`
          : 'Another library has it now. Nothing was deleted: check and try again.'
      );
    logAction(user, last ? 'delete title and files' : 'delete from library', {
      mediaType: type,
      tmdbId,
      owner,
    });
    const job = toJob(
      await pipelineClient.deleteTitle(type, tmdbId, owner, whole)
    );
    indexCache = null;
    if (!job) throw new PipelineError(503, "Couldn't delete it. Try again.");
    if (job.owner && job.owner !== owner)
      throw new PipelineError(409, OTHER_DELETE);
    if (job.whole && !last)
      logger.error('The pipeline is deleting the files of a title others had', {
        label: 'Pipeline Control',
        mediaType: type,
        tmdbId,
        owner,
      });
    return job;
  });
}

/** How the delete of a title is going; null when there is none, or it isn't theirs. */
export async function deleteStatus(
  user: User,
  type: MediaType,
  tmdbId: number
): Promise<{ job: TitleDeleteJob | null }> {
  await requireAction('delete');
  return {
    job: ownJob(user, toJob(await pipelineClient.deleteJob(type, tmdbId))),
  };
}

// ---------------------------------------------------------------- deleting a season or an episode

const CANT_TELL_EPISODES =
  "Couldn't check which episodes that would delete, so nothing can be deleted. Try again in a moment.";
const CANT_TELL_GOES =
  "Couldn't check which files would be deleted for good, so nothing can be deleted. Try again in a moment.";

interface EpisodeAnswer {
  library: string;
  episodes: string[];
  goes: string[] | null;
  wholeShow: boolean;
  canDelete: boolean;
  why: string | null;
}

/**
 * The pipeline's answer, or null unless all of it is there and it is about this
 * library and this season or episode. People agree to what it says, so half an
 * answer, or one to another question, is none.
 */
function episodeAnswer(
  raw: RawEpisodeDelete | null,
  owner: string,
  { season, episode }: EpisodePick
): EpisodeAnswer | null {
  const { episodes, goes, wholeShow, canDelete } = raw ?? {};
  if (
    typeof raw?.owner !== 'string' ||
    normalizeOwner(raw.owner) !== owner ||
    raw.season !== season ||
    (raw.episode ?? null) !== episode ||
    typeof wholeShow !== 'boolean' ||
    typeof canDelete !== 'boolean' ||
    !areEpisodes(episodes) ||
    !(goes === null || areEpisodes(goes)) ||
    goes?.some((e) => !episodes.includes(e))
  )
    return null;
  const numbers = episodes.map((e) =>
    (EPISODE_NAME.exec(e) ?? []).slice(1).map(Number)
  );
  // A file holding several brings the others along, but never another season's.
  if (
    numbers.some(([s]) => s !== season) ||
    (episode !== null &&
      numbers.length > 0 &&
      !numbers.some(([, e]) => e === episode))
  )
    return null;
  return {
    library: plainText(raw.library, 100) ?? ownerLabel(owner),
    episodes,
    goes,
    wholeShow,
    canDelete,
    why: plainText(raw.why),
  };
}

/**
 * Why this person can't delete these episodes now, or null. The one rule for
 * the question and for the delete itself. The ledger is read after the
 * pipeline's answers, which take back errors nobody is working on.
 */
async function episodesRefused(
  user: User,
  tmdbId: number,
  owner: string,
  { episodes, goes, wholeShow, canDelete, why }: EpisodeAnswer
): Promise<PipelineError | null> {
  if (!episodes.length)
    return new PipelineError(409, "It isn't in that library.");
  if (!goes) return new PipelineError(503, CANT_TELL_GOES);
  try {
    if (await runningDelete(MediaType.TV, tmdbId))
      return new PipelineError(409, BEING_DELETED);
  } catch {
    return new PipelineError(503, CANT_TELL_EPISODES);
  }
  if (await episodesLeaving(tmdbId))
    return new PipelineError(409, EPISODES_LEAVING);
  if (!canDelete)
    return new PipelineError(409, why ?? "It can't be deleted right now.");
  if (!mayDelete(user, owner, goes.length > 0)) {
    const which =
      goes.length < episodes.length ? `${goes.length} of these` : 'this';
    return new PipelineError(
      403,
      `Only this library has ${which}. Those files would be deleted for good. ${MANAGERS_ONLY}`
    );
  }
  if (!wholeShow) return null;
  // Every episode there: that deletes the show, and takes what that takes.
  try {
    const { last } = await wholeCopy(user, MediaType.TV, tmdbId, owner);
    return last && !goes.length ? new PipelineError(503, CANT_TELL_GOES) : null;
  } catch (e) {
    if (e instanceof PipelineError) return e;
    throw e;
  }
}

async function readEpisodeDelete(
  user: User,
  tmdbId: number,
  owner: string,
  pick: EpisodePick
) {
  const answer = episodeAnswer(
    await pipelineClient.episodeDelete(tmdbId, owner, pick),
    owner,
    pick
  );
  if (!answer) {
    logger.warn('The pipeline gave no usable answer about deleting episodes', {
      label: 'Pipeline Control',
      tmdbId,
      owner,
      ...pick,
    });
    throw new PipelineError(503, CANT_TELL_EPISODES);
  }
  return {
    answer,
    refused: await episodesRefused(user, tmdbId, owner, answer),
  };
}

/** What deleting a season, or one episode, from a library would do. Changes nothing. */
export async function episodeDelete(
  user: User,
  tmdbId: number,
  pick: EpisodePick,
  requested?: string
): Promise<EpisodeDelete> {
  const owner = targetOwner(user, requested);
  await requireAction('deleteEpisodes', 'delete', 'libraries');
  const { answer, refused } = await readEpisodeDelete(
    user,
    tmdbId,
    owner,
    pick
  );
  return {
    owner,
    library: answer.library,
    ...pick,
    episodes: answer.episodes,
    goes: answer.goes,
    wholeShow: answer.wholeShow,
    canDelete: !refused,
    why: refused?.message ?? null,
  };
}

/**
 * Deletes a season, or one episode, from one library. [told] is what the person
 * was told and agreed to. All of it is asked again at this moment: when other
 * episodes would go, or one for good that they weren't told of, nothing does.
 */
export async function deleteEpisodes(
  user: User,
  tmdbId: number,
  pick: EpisodePick,
  told: { episodes: string[]; goes: string[] | null },
  requested?: string
): Promise<TitleDeleteJob> {
  const owner = targetOwner(user, requested);
  await requireAction('deleteEpisodes', 'delete', 'libraries');
  const agreed = told.goes;
  if (!agreed) throw new PipelineError(409, CANT_TELL_GOES);
  return titleLock.dispatch(lockKey(MediaType.TV, tmdbId), async () => {
    const { answer, refused } = await readEpisodeDelete(
      user,
      tmdbId,
      owner,
      pick
    );
    if (refused) throw refused;
    const { episodes } = answer;
    const goes = answer.goes ?? [];
    if (
      episodes.length !== told.episodes.length ||
      !episodes.every((e) => told.episodes.includes(e))
    )
      throw new PipelineError(
        409,
        'Other episodes would be deleted now. Nothing was deleted: check and try again.'
      );
    if (!goes.every((e) => agreed.includes(e)))
      throw new PipelineError(
        409,
        'More files would be deleted for good now. Nothing was deleted: check and try again.'
      );
    logAction(
      user,
      goes.length ? 'delete episodes and files' : 'delete episodes',
      { tmdbId, owner, episodes, goes }
    );
    const job = toJob(
      // Of what they agreed to, only what this person was just allowed.
      await pipelineClient.deleteEpisodes(tmdbId, owner, pick, episodes, goes)
    );
    indexCache = null;
    if (!job) throw new PipelineError(503, "Couldn't delete it. Try again.");
    if (job.owner && job.owner !== owner)
      throw new PipelineError(409, OTHER_DELETE);
    return job;
  });
}

// ---------------------------------------------------------------- tracking a show

const INDEX_MS = 60_000;
let indexCache: { at: number; index: Promise<RawLibraryIndex> } | null = null;

export function resetTitleLibraries(): void {
  indexCache = null;
}

function pipelineIndex(): Promise<RawLibraryIndex> {
  if (!indexCache || Date.now() - indexCache.at > INDEX_MS) {
    const index = pipelineClient.libraryIndex();
    const mine = { at: Date.now(), index };
    indexCache = mine;
    index.catch(() => {
      if (indexCache === mine) indexCache = null;
    });
  }
  return indexCache.index;
}

const followState = (value: unknown): FollowState =>
  value === 'new' || value === 'on' || value === 'off' ? value : null;

/** Every title in the libraries this person can see, with those libraries only. */
export async function libraryTitles(
  user: User
): Promise<{ titles: IndexedTitle[] }> {
  await requireAction('libraries');
  const [access, index] = await Promise.all([
    libraryAccess(user),
    pipelineIndex(),
  ]);
  const self = currentOwner(user);
  const manager = managesRequests(user);
  return {
    titles: (index?.titles ?? []).flatMap((t) => {
      if ((t.type !== 'movie' && t.type !== 'tv') || !t.tmdb) return [];
      const owners = (t.owners ?? [])
        .map(normalizeOwner)
        .filter((o) => o && (manager || canSee(access, o)));
      if (!owners.length) return [];
      return [
        {
          type: t.type,
          tmdb: t.tmdb,
          owners,
          follow:
            t.type === 'tv' && (manager || owners.includes(self))
              ? followState(t.follow)
              : null,
        },
      ];
    }),
  };
}

/** Whether the show's new episodes download by themselves; null when it isn't theirs to change. */
export async function showFollow(
  user: User,
  tmdbId: number
): Promise<FollowState> {
  await requireAction('follow', 'libraries');
  const shows = ((await pipelineIndex())?.titles ?? []).filter(
    (t) => t.type === 'tv' && t.tmdb === tmdbId
  );
  const self = currentOwner(user);
  if (
    !managesRequests(user) &&
    !shows.some((t) => t.owners?.some((o) => normalizeOwner(o) === self))
  )
    return null;
  return followState(shows.find((t) => followState(t.follow))?.follow);
}

export async function setShowFollow(
  user: User,
  tmdbId: number,
  follow: boolean
): Promise<FollowState> {
  await requireAction('follow', 'libraries');
  const { lines } = await pipelineLines(MediaType.TV, tmdbId, false);
  const self = currentOwner(user);
  const mine = lines.some((l) => l.has && l.owner === self);
  if (!mine && !managesRequests(user))
    throw new PipelineError(
      403,
      "Only the owner of the library it's in can change that."
    );
  logAction(user, follow ? 'track new episodes' : 'stop tracking', { tmdbId });
  // The library matters only for a show Sonarr doesn't have yet.
  const answer = await pipelineClient.follow(
    tmdbId,
    follow,
    mine ? self : null
  );
  indexCache = null;
  return followState(answer?.follow);
}
