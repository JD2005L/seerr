// Levac fork: the Levac TV app's current release, read from two files somebody
// put on the host. There is no upload, and nothing a caller sends picks a file.
//
//   ${CONFIG_DIRECTORY}/levac-tv/release.json
//     {"versionCode": 12, "versionName": "1.2.0", "file": "levac-tv-12.apk",
//      "sha256": "<64 hex>", "size": 12345678, "publishedAt": "<ISO date>"}
//   ${CONFIG_DIRECTORY}/levac-tv/<file>
//
// Until both are there and the APK is exactly what release.json says, nothing
// is published.
import logger from '@server/logger';
import { appDataPath } from '@server/utils/appDataVolume';
import { createHash } from 'crypto';
import { constants } from 'fs';
import { open, readFile, type FileHandle } from 'fs/promises';
import path from 'path';

const LABEL = 'Levac TV Release';

/** What GET /levactv/release answers. The installer app relies on this shape. */
export interface LevacTvRelease {
  versionCode: number;
  versionName: string;
  /** Lowercase hex. */
  sha256: string;
  size: number;
  publishedAt: string;
}

/** Changed in tests. */
export const levacTvFiles = { dir: path.join(appDataPath(), 'levac-tv') };

// A plain name: no folders, no "..", nothing hidden.
const APK_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.apk$/;

const whole = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function parse(json: string): { file: string; release: LevacTvRelease } {
  const raw = JSON.parse(json) as Record<string, unknown> | null;
  const { versionCode, versionName, file, sha256, size, publishedAt } =
    raw ?? {};
  if (!whole(versionCode)) throw new Error('versionCode is not a number');
  if (typeof versionName !== 'string' || !versionName.trim())
    throw new Error('versionName is missing');
  if (typeof file !== 'string' || !APK_NAME.test(file))
    throw new Error('file is not a plain .apk file name');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256))
    throw new Error('sha256 is not 64 hex digits');
  if (!whole(size)) throw new Error('size is not a number');
  const published =
    typeof publishedAt === 'string' ? Date.parse(publishedAt) : NaN;
  if (Number.isNaN(published)) throw new Error('publishedAt is not a date');
  return {
    file,
    release: {
      versionCode,
      versionName: versionName.trim(),
      sha256: sha256.toLowerCase(),
      size,
      publishedAt: new Date(published).toISOString(),
    },
  };
}

// The last file hashed. Its hash holds while its time and size do.
let hashed: { key: string; sha256: Promise<string> } | null = null;

async function hashOf(apk: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of apk.createReadStream({
    start: 0,
    autoClose: false,
  }))
    hash.update(chunk);
  return hash.digest('hex');
}

function cachedHash(
  file: string,
  mtimeMs: number,
  size: number,
  apk: FileHandle
): Promise<string> {
  const key = `${file}|${mtimeMs}|${size}`;
  if (hashed?.key !== key) {
    const mine = { key, sha256: hashOf(apk) };
    hashed = mine;
    mine.sha256.catch(() => {
      if (hashed === mine) hashed = null;
    });
  }
  return hashed.sha256;
}

/**
 * The release and its APK, open and checked; the caller closes it. It is sent
 * from this same handle, so a file swapped in meanwhile can't go out unchecked.
 * Null when nothing is published, or what is there doesn't match.
 */
export async function openLevacTvRelease(): Promise<{
  release: LevacTvRelease;
  apk: FileHandle;
} | null> {
  let apk: FileHandle | undefined;
  try {
    const { file, release } = parse(
      await readFile(path.join(levacTvFiles.dir, 'release.json'), 'utf8')
    );
    // Not through a link: that could lead out of the folder.
    apk = await open(
      path.join(levacTvFiles.dir, file),
      constants.O_RDONLY | constants.O_NOFOLLOW
    );
    const stat = await apk.stat();
    if (!stat.isFile()) throw new Error(`${file} is not a file`);
    if (stat.size !== release.size)
      throw new Error(`${file} is ${stat.size} bytes, not ${release.size}`);
    if (
      (await cachedHash(file, stat.mtimeMs, stat.size, apk)) !== release.sha256
    )
      throw new Error(`the sha256 of ${file} is not the one in release.json`);
    return { release, apk };
  } catch (e) {
    await apk?.close().catch(() => undefined);
    const { code, path: missing } = e as NodeJS.ErrnoException;
    // No release.json: simply nothing published yet.
    if (code !== 'ENOENT' || !missing?.endsWith('release.json'))
      logger.warn(`Not serving the Levac TV release: ${(e as Error).message}`, {
        label: LABEL,
      });
    return null;
  }
}
