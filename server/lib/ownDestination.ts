// Levac fork: a request goes to the library of the person who makes it.
//
// Seerr lets anyone with the advanced request permission name the root folder,
// server and tags, and here those say whose library it is. So for everybody but
// request managers what they send of those is thrown away, never judged: a path
// can be written in too many ways. Their own override rules decide instead.
// Only the quality profile stays theirs to pick.
//
// A Seerr whose servers and rules name no person's library works as upstream.
import { MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import type { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import type { User } from '@server/entity/User';
import { destinationFor } from '@server/lib/fanout';
import { ownerFromPath } from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';
import { getSettings } from '@server/lib/settings';

interface Destination {
  serverId?: number;
  profileId?: number;
  rootFolder?: string;
  languageProfileId?: number;
  tags?: number[];
}

/** Whether folders are people's libraries here; read from the setup, not from a request. */
async function foldersAreLibraries(): Promise<boolean> {
  const { radarr, sonarr } = getSettings();
  const folders = [
    ...radarr.map((s) => s.activeDirectory),
    ...sonarr.flatMap((s) => [s.activeDirectory, s.activeAnimeDirectory]),
    ...(await getRepository(OverrideRule).find()).map((r) => r.rootFolder),
  ];
  return folders.some((f) => !!ownerFromPath(f));
}

/** The server a request without one goes to. */
const defaultServer = (type: MediaType, is4k: boolean) =>
  (type === MediaType.MOVIE ? getSettings().radarr : getSettings().sonarr).find(
    (s) => s.isDefault && s.is4k === is4k
  )?.id;

/** The profile sent, if it's one of [serverId]'s: its number means something else elsewhere. */
const profileOn = (
  body: Destination,
  type: MediaType,
  is4k: boolean,
  serverId?: number
) =>
  body.serverId == null ||
  body.serverId === (serverId ?? defaultServer(type, is4k))
    ? body.profileId
    : undefined;

const isHeldToOwn = async (user: User) =>
  !user.hasPermission(Permission.MANAGE_REQUESTS) &&
  (await foldersAreLibraries());

/** A new request's [body] without a destination of the sender's choosing. */
export async function keepOwnDestination<T extends Destination>(
  body: T,
  user: User,
  type: MediaType,
  is4k = false
): Promise<T> {
  if (!(await isHeldToOwn(user))) return body;
  const own = await destinationFor(user.id, type, is4k);
  const serverId = own?.serverId ?? undefined;
  return {
    ...body,
    // The rest is left open for their rules on this server, the most specific
    // one first, as for people without the advanced permission.
    serverId,
    profileId: profileOn(body, type, is4k, serverId),
    rootFolder: undefined,
    languageProfileId: undefined,
    tags: undefined,
  };
}

/** The same for an edit: the request stays where it was going. */
export async function keepStoredDestination<T extends Destination>(
  body: T,
  user: User,
  request: MediaRequest
): Promise<T> {
  if (!(await isHeldToOwn(user))) return body;
  return {
    ...body,
    serverId: request.serverId,
    profileId:
      profileOn(
        body,
        request.type,
        request.is4k,
        request.serverId ?? undefined
      ) ?? request.profileId,
    rootFolder: request.rootFolder,
    languageProfileId: request.languageProfileId,
    tags: request.tags,
  };
}

/**
 * Where a request goes that none of the person's rules matched. Seerr skips
 * ordinary rules for anime, which would leave it to the server's own folder:
 * somebody else's library. Null when they have no library on that server.
 */
export async function ownLibraryFolder(
  user: User,
  type: MediaType,
  is4k: boolean,
  serverId?: number
): Promise<{ rootFolder: string; tags: number[] } | null> {
  if (user.hasPermission(Permission.MANAGE_REQUESTS)) return null;
  const own = await destinationFor(user.id, type, is4k);
  if (!own?.rootFolder || !ownerFromPath(own.rootFolder)) return null;
  return own.serverId === (serverId ?? defaultServer(type, is4k))
    ? { rootFolder: own.rootFolder, tags: own.tags }
    : null;
}
