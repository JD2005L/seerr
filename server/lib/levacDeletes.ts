// Levac fork: which owners may delete the last copy in their own library,
// files and all, without managing requests.
//
//   ${CONFIG_DIRECTORY}/levac-deletes.json
//     {"ownLastCopy": ["sam"]}
//
// The names are library owners as titleLibraries.ts has them; case doesn't
// matter. No file, or one that isn't exactly this shape, means nobody. It is
// read each time it's needed, so an edit counts at once. It says nothing about
// anybody else's library: titleLibraries.ts checks whose it is first.
import { appDataPath } from '@server/utils/appDataVolume';
import { readFileSync } from 'fs';
import path from 'path';

/** Changed in tests. */
export const levacDeletes = {
  file: path.join(appDataPath(), 'levac-deletes.json'),
};

export function mayDeleteOwnLastCopy(owner: string): boolean {
  try {
    const names: unknown = JSON.parse(
      readFileSync(levacDeletes.file, 'utf8')
    )?.ownLastCopy;
    return (
      !!owner &&
      Array.isArray(names) &&
      names.every((n): n is string => typeof n === 'string') &&
      names.some((n) => n.trim().toLowerCase() === owner)
    );
  } catch {
    return false;
  }
}
