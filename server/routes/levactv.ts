// Levac fork: /api/v1/levactv, the Levac TV app's release for signed-in people.
// The phone installer is built against these two answers: don't change them.
import { openLevacTvRelease } from '@server/lib/levacTvRelease';
import logger from '@server/logger';
import { Router } from 'express';
import { pipeline } from 'stream/promises';

const levacTvRoutes = Router();

const NOTHING = { status: 404, message: 'No release is published.' };

levacTvRoutes.get('/release', async (_req, res, next) => {
  const found = await openLevacTvRelease();
  if (!found) return next(NOTHING);
  await found.apk.close();
  return res.status(200).json(found.release);
});

levacTvRoutes.get('/release/apk', async (_req, res, next) => {
  const found = await openLevacTvRelease();
  if (!found) return next(NOTHING);
  const { release, apk } = found;
  res.status(200).set({
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': String(release.size),
    'Content-Disposition': `attachment; filename="levac-tv-${release.versionCode}.apk"`,
    // Only for people signed in: no proxy may keep a copy.
    'Cache-Control': 'private, no-store',
  });
  try {
    await pipeline(
      apk.createReadStream({ start: 0, end: release.size - 1 }),
      res
    );
  } catch (e) {
    // The other side hung up, or the file went away: the download just ends.
    logger.debug(`Levac TV download broke off: ${(e as Error).message}`, {
      label: 'Levac TV Release',
    });
  }
});

export default levacTvRoutes;
