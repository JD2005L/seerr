// Levac fork: a request goes to the library of the person who makes it.
//
// Seerr lets anyone with the advanced request permission name the root folder,
// and here the root folder is the library. So for everybody but request
// managers it comes from their own override rule, not from what was sent.
import type { MediaType } from '@server/constants/media';
import type { User } from '@server/entity/User';
import { currentOwner, destinationFor } from '@server/lib/fanout';
import { ownerFromPath } from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';

interface Destination {
  serverId?: number;
  profileId?: number;
  rootFolder?: string;
  tags?: number[];
}

/** [body], with the destination [user] may use. The quality profile stays theirs to pick. */
export async function keepOwnDestination<T extends Destination>(
  body: T,
  user: User,
  type: MediaType,
  is4k = false
): Promise<T> {
  if (user.hasPermission(Permission.MANAGE_REQUESTS)) return body;
  const own = await destinationFor(user.id, type, is4k);
  if (own?.rootFolder && ownerFromPath(own.rootFolder)) {
    const sameServer = body.serverId == null || body.serverId === own.serverId;
    return {
      ...body,
      serverId: own.serverId ?? undefined,
      profileId:
        (sameServer ? body.profileId : undefined) ?? own.profileId ?? undefined,
      rootFolder: own.rootFolder,
      tags: own.tags,
    };
  }
  // No library of their own, or 4K, which has no rules: never somebody else's.
  const owner = ownerFromPath(body.rootFolder);
  return owner && owner !== currentOwner(user)
    ? { ...body, rootFolder: undefined, tags: undefined }
    : body;
}
