// Levac fork: asking for something that is already on its way for somebody else.
//
// Everybody here has a library of their own, so a title one person asked for
// says nothing about the others. Each of them gets an ordinary request, with
// their own permission, quota, approval and destination, and there is still one
// download: a request for what another approved request is already fetching is
// not handed to Radarr or Sonarr. It is "joined". The copy worker puts the title
// in the library of every request, as it always did for one that was made after
// the title arrived.
//
// Only an approved request carries a download. One that waits for approval, was
// declined or failed carries nothing, so joining never approves or retries what
// somebody else asked for.
//
// Which seasons a request leaves to others is kept in a side table (none for a
// movie), like media_request_nosearch, so upstream's migrations stay untouched.
// It is worked out again each time a request would be handed off.
import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import type Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import type { User } from '@server/entity/User';
import { currentOwner, destinationFor } from '@server/lib/fanout';
import {
  libraryIndex,
  ownerFromPath,
  titleKeys,
} from '@server/lib/libraryAccess';
import { noSearchAmong, skipsSearch } from '@server/lib/noSearch';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';
import { Not, type EntityManager } from 'typeorm';

// PostgreSQL wants $1, $2...; SQLite takes ?.
function sql(text: string): string {
  let n = 0;
  return datasource.options.type === 'postgres'
    ? text.replace(/\?/g, () => `$${++n}`)
    : text;
}

async function ensureTable(manager: EntityManager): Promise<void> {
  await manager.query(
    `create table if not exists media_request_joined
    (requestId integer primary key, seasons text not null, whole integer not null,
    createdAt timestamp default CURRENT_TIMESTAMP)`
  );
}

interface Joined {
  /** What it leaves to others; empty for a movie. */
  seasons: number[];
  /** That's all it asks for. */
  whole: boolean;
}

/** The joined ones among these requests. */
export async function joinedAmong(
  requestIds: number[],
  manager: EntityManager = datasource.manager
): Promise<Map<number, Joined>> {
  const ids = requestIds.filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!ids.length) return new Map();
  await ensureTable(manager);
  const rows: { id: number | string; seasons: string; whole: number }[] =
    await manager.query(
      sql(
        `select requestId as id, seasons, whole from media_request_joined
      where requestId in (${ids.map(() => '?').join(',')})`
      ),
      ids
    );
  return new Map(
    rows.map((r) => [
      Number(r.id),
      { seasons: JSON.parse(r.seasons), whole: Number(r.whole) === 1 },
    ])
  );
}

/**
 * Sets `joined` on the requests that leave everything they ask for to others,
 * and `joinedSeasons` to what of a show they do. The Media Pipeline goes by
 * these too, so everybody agrees whose download it is.
 */
export async function markJoined<T extends MediaRequest>(
  requests: T[]
): Promise<T[]> {
  const joined = await joinedAmong(requests.map((r) => r.id));
  for (const request of requests) {
    const row = joined.get(request.id);
    request.joined = row?.whole ?? false;
    request.joinedSeasons = row?.seasons ?? [];
  }
  return requests;
}

async function remember(
  requestId: number,
  joined: Joined | null,
  manager: EntityManager
): Promise<void> {
  await ensureTable(manager);
  if (joined)
    await manager.query(
      sql(
        `insert into media_request_joined (requestId, seasons, whole) values (?, ?, ?)
        on conflict (requestId) do update set
        seasons = excluded.seasons, whole = excluded.whole`
      ),
      [requestId, JSON.stringify(joined.seasons), joined.whole ? 1 : 0]
    );
  else await forgetJoined(requestId, manager);
}

export async function forgetJoined(
  requestId: number,
  manager: EntityManager = datasource.manager
): Promise<void> {
  await ensureTable(manager);
  await manager.query(
    sql('delete from media_request_joined where requestId = ?'),
    [requestId]
  );
}

export interface Share {
  /** Everything it asks for is already being fetched, or here. */
  joined: boolean;
  /** Seasons left for this request to have fetched; none for a movie. */
  seasons: number[];
  /** Seasons that are here already. */
  here: number[];
  /** Others have approved requests for this title. */
  shared: boolean;
}

/**
 * What an approved request still has to have fetched, given what other approved
 * requests for the title are fetching. Asked right before it would be handed
 * off, in that same transaction, and written down for the next one that asks.
 */
export async function shareDownload(
  request: MediaRequest,
  media: Media,
  manager: EntityManager
): Promise<Share> {
  const others = await manager.getRepository(MediaRequest).find({
    where: {
      media: { id: media.id },
      is4k: request.is4k,
      status: MediaRequestStatus.APPROVED,
      id: Not(request.id),
    },
  });
  const joined = await joinedAmong(
    others.map((r) => r.id),
    manager
  );
  const shared = others.length > 0;

  if (request.type === MediaType.MOVIE) {
    const carried = others.some((r) => !joined.has(r.id));
    await remember(
      request.id,
      carried ? { seasons: [], whole: true } : null,
      manager
    );
    return { joined: carried, seasons: [], here: [], shared };
  }

  const status = request.is4k ? 'status4k' : 'status';
  const asked = request.seasons.map((s) => s.seasonNumber);
  const here = (media.seasons ?? [])
    .filter((s) => s[status] === MediaStatus.AVAILABLE)
    .map((s) => s.seasonNumber)
    .filter((s) => asked.includes(s));
  // A request for single episodes doesn't bring the season somebody wants whole.
  const single = (await skipsSearch(request))
    ? []
    : await noSearchAmong(others.map((r) => r.id));
  const coming = others
    .filter((r) => !single.includes(r.id))
    .flatMap((r) =>
      r.seasons
        .map((s) => s.seasonNumber)
        .filter((s) => !joined.get(r.id)?.seasons.includes(s))
    );
  const covered = asked.filter((s) => here.includes(s) || coming.includes(s));
  const whole = asked.length > 0 && covered.length === asked.length;
  await remember(
    request.id,
    covered.length ? { seasons: covered, whole } : null,
    manager
  );
  return {
    joined: whole,
    seasons: asked.filter((s) => !covered.includes(s)),
    here,
    shared,
  };
}

interface Destination {
  is4k: boolean;
  serverId?: number | null;
  rootFolder?: string | null;
}

/** The server a request goes to and whose library it ends up in, if anyone's. */
function goesTo(type: MediaType, { is4k, serverId, rootFolder }: Destination) {
  const servers =
    type === MediaType.MOVIE ? getSettings().radarr : getSettings().sonarr;
  const usual = servers.find((s) => s.isDefault && s.is4k === is4k);
  const server =
    serverId == null
      ? usual
      : (servers.find((s) => s.id === serverId && s.is4k === is4k) ?? usual);
  return {
    server: server?.id ?? null,
    owner: ownerFromPath(rootFolder || server?.activeDirectory),
  };
}

/**
 * The same, with no owner when it isn't a library of [user]'s own: somebody
 * without one falls back to the server's folder, which is somebody else's.
 */
function ownLibrary(type: MediaType, user: User, destination: Destination) {
  const { server, owner } = goesTo(type, destination);
  const own = !!destination.rootFolder || owner === currentOwner(user);
  return { server, owner: own ? owner : null };
}

const ACTIVE = [
  MediaRequestStatus.PENDING,
  MediaRequestStatus.APPROVED,
  MediaRequestStatus.FAILED,
];

/**
 * Whether an open request leaves no room for another one: it is their own, or
 * it brings the title to the same library. Without libraries of their own, any
 * open request does, as upstream.
 */
export function standsInTheWay(
  other: MediaRequest,
  user: User,
  destination: Destination
): boolean {
  if (other.is4k !== destination.is4k || !ACTIVE.includes(other.status))
    return false;
  if (other.requestedBy?.id === user.id) return true;
  const mine = ownLibrary(other.type, user, destination);
  const theirs = goesTo(other.type, other);
  return (
    !mine.owner || theirs.owner === mine.owner || theirs.server !== mine.server
  );
}

/** Whether Plex has the show in this library; null when that can't be told. */
async function hasShow(owner: string, media: Media): Promise<boolean | null> {
  const index = await libraryIndex().catch(() => null);
  if (!index) return null;
  const sections = new Set(
    index.sections.filter((s) => s.owner === owner).map((s) => s.key)
  );
  const wanted = titleKeys({
    type: MediaType.TV,
    tmdbId: media.tmdbId,
    tvdbId: media.tvdbId,
  });
  return index.entries.some(
    (e) =>
      sections.has(e.section) && titleKeys(e).some((k) => wanted.includes(k))
  );
}

/**
 * Seasons this person can't ask for: `held` by a request that stands in the
 * way, or `known` to Seerr and, as far as can be told, in their library.
 */
export async function takenSeasons(
  media: Media,
  requests: MediaRequest[],
  user: User,
  destination: Destination,
  joins = true
): Promise<{ held: number[]; known: number[] }> {
  const { is4k } = destination;
  const status = is4k ? 'status4k' : 'status';
  const seasonsOf = (list: MediaRequest[]) =>
    list.flatMap((r) => r.seasons.map((s) => s.seasonNumber));
  const active = requests.filter(
    (r) => r.is4k === is4k && ACTIVE.includes(r.status)
  );
  const blocking = active.filter(
    (r) => !joins || standsInTheWay(r, user, destination)
  );
  const held = seasonsOf(blocking);
  let known = (media.seasons ?? [])
    .filter(
      (s) =>
        s[status] !== MediaStatus.UNKNOWN && s[status] !== MediaStatus.DELETED
    )
    .map((s) => s.seasonNumber);
  const { owner } = ownLibrary(MediaType.TV, user, destination);
  if (!joins || !owner || !known.length) return { held, known };

  // On its way for somebody else: theirs to join.
  const coming = seasonsOf(active.filter((r) => !blocking.includes(r)));
  known = known.filter((s) => !coming.includes(s));
  if (!known.length) return { held, known };
  if ((await hasShow(owner, media)) === false) return { held, known: [] };
  // In their library, but maybe not every season. What they asked for themselves
  // says which; a library without requests is taken to be complete.
  const own = requests.filter(
    (r) =>
      r.is4k === is4k &&
      r.requestedBy?.id === user.id &&
      r.status !== MediaRequestStatus.DECLINED
  );
  return {
    held,
    known: own.length ? known.filter((s) => seasonsOf(own).includes(s)) : known,
  };
}

export interface Joinable {
  /** Somebody else asked for this movie and this person still can. */
  joinable: boolean;
  /** The same by season, for a show. */
  joinableSeasons: number[];
}

/**
 * What of a title others already asked for, or have, this person can still ask
 * for. For the buttons: a request goes through the same rules again.
 */
export async function joinableFor(media: Media, user: User): Promise<Joinable> {
  const nothing = { joinable: false, joinableSeasons: [] };
  const type = media.mediaType;
  const may = [
    Permission.REQUEST,
    type === MediaType.MOVIE ? Permission.REQUEST_MOVIE : Permission.REQUEST_TV,
  ];
  if (
    media.status === MediaStatus.BLOCKLISTED ||
    !user.hasPermission(may, { type: 'or' })
  )
    return nothing;
  const requests = (media.requests ?? []).filter((r) => !r.is4k);
  const open = requests.filter((r) => ACTIVE.includes(r.status));
  const own = await destinationFor(user.id, type);
  const destination = {
    is4k: false,
    serverId: own?.serverId,
    rootFolder: own?.rootFolder,
  };
  if (type === MediaType.MOVIE)
    return {
      ...nothing,
      joinable:
        open.length > 0 &&
        !open.some((r) => standsInTheWay(r, user, destination)),
    };
  const { held, known } = await takenSeasons(
    media,
    requests,
    user,
    destination
  );
  const others = [
    ...open.flatMap((r) => r.seasons.map((s) => s.seasonNumber)),
    ...(media.seasons ?? [])
      .filter(
        (s) =>
          s.status !== MediaStatus.UNKNOWN && s.status !== MediaStatus.DELETED
      )
      .map((s) => s.seasonNumber),
  ];
  const joinableSeasons = [...new Set(others)]
    .filter((s) => !held.includes(s) && !known.includes(s))
    .sort((a, b) => a - b);
  return { joinable: joinableSeasons.length > 0, joinableSeasons };
}

/**
 * Whether Radarr or Sonarr still has the title: what Seerr remembers says only
 * that it did. Null when they can't be asked.
 */
async function stillThere(
  media: Media,
  is4k: boolean
): Promise<boolean | null> {
  const id = media[is4k ? 'externalServiceId4k' : 'externalServiceId'];
  if (!id) return false;
  const serviceId = media[is4k ? 'serviceId4k' : 'serviceId'];
  const pick = <T extends { id: number; isDefault: boolean; is4k: boolean }>(
    servers: T[]
  ) =>
    servers.find((s) => s.id === serviceId) ??
    servers.find((s) => s.isDefault && s.is4k === is4k);
  try {
    if (media.mediaType === MediaType.MOVIE) {
      const at = pick(getSettings().radarr);
      if (!at) return null;
      await new RadarrAPI({
        apiKey: at.apiKey,
        url: RadarrAPI.buildUrl(at, '/api/v3'),
      }).getMovie({ id });
    } else {
      const at = pick(getSettings().sonarr);
      if (!at) return null;
      await new SonarrAPI({
        apiKey: at.apiKey,
        url: SonarrAPI.buildUrl(at, '/api/v3'),
      }).getSeriesById(id);
    }
    return true;
  } catch (e) {
    const cause = (e as Error).cause as { response?: { status?: number } };
    return cause?.response?.status === 404 ? false : null;
  }
}

/**
 * After a request is gone, was declined or [failed]: when it was the one having
 * the title fetched, the oldest request that had joined it takes over. It is
 * handed off when Radarr or Sonarr doesn't have the title, or, after a failure,
 * may not have been told what this one asks for.
 * Called with the title's lock held, outside a transaction.
 */
export async function passOn(
  media: Media,
  is4k: boolean,
  handOff: (request: MediaRequest) => Promise<void>,
  failed = false
): Promise<void> {
  const left = await getRepository(MediaRequest).find({
    where: {
      media: { id: media.id },
      is4k,
      status: MediaRequestStatus.APPROVED,
    },
    order: { id: 'ASC' },
  });
  const joined = await joinedAmong(left.map((r) => r.id));
  const waiting = left.filter((r) => joined.has(r.id));
  if (!waiting.length) return;
  // The media as it is now: the hand-off that failed or was taken back changed it.
  const there = !failed && (await stillThere(waiting[0].media, is4k)) !== false;
  for (const request of waiting) {
    // Handing off works out again who joins whom, so only the first is sent.
    if (there) await shareDownload(request, request.media, datasource.manager);
    else await handOff(request);
  }
}
