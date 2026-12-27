// Levac fork: /api/v1/levactv, the Levac TV app's release for signed-in people.
// The phone installer is built against these two answers: don't change them.
import {
  levacTvLimits,
  levacTvRelease,
  openLevacTvApk,
} from '@server/lib/levacTvRelease';
import logger from '@server/logger';
import { Router } from 'express';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';

const levacTvRoutes = Router();

const NOTHING = { status: 404, message: 'No release is published.' };
// The app takes anything but a 404 to mean "couldn't check".
const UNKNOWN = {
  status: 503,
  message: "Couldn't check for a release. Try again later.",
};

levacTvRoutes.get('/release', async (_req, res, next) => {
  try {
    const release = await levacTvRelease();
    if (!release) return next(NOTHING);
    return res.status(200).json(release);
  } catch {
    return next(UNKNOWN);
  }
});

levacTvRoutes.get('/release/apk', async (req, res, next) => {
  const gone = new AbortController();
  res.once('close', () => gone.abort());
  let found: Awaited<ReturnType<typeof openLevacTvApk>>;
  try {
    found = await openLevacTvApk(gone.signal);
  } catch {
    return next(UNKNOWN);
  }
  if (!found) return next(NOTHING);
  const { release, apk } = found;
  res.status(200).set({
    'Content-Type': 'application/vnd.android.package-archive',
    'Content-Length': String(release.size),
    'Content-Disposition': `attachment; filename="levac-tv-${release.versionCode}.apk"`,
    // Only for people signed in: no proxy may keep a copy.
    'Cache-Control': 'private, no-store',
  });
  if (req.method === 'HEAD') {
    apk.destroy();
    return res.end();
  }
  let sent = 0;
  const stalled = setTimeout(
    () => apk.destroy(new Error('the download stalled')),
    levacTvLimits.stallMs
  );
  const watch = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      stalled.refresh();
      sent += chunk.length;
      done(null, chunk);
    },
    // Never finish a short file as if it were whole.
    flush(done) {
      done(sent === release.size ? null : new Error('the download was short'));
    },
  });
  try {
    await pipeline(apk, watch, res);
  } catch (e) {
    // Either side gave up. pipeline() has cut both connections, so the TV sees
    // a broken transfer, not a complete file.
    logger.debug(`Levac TV download broke off: ${(e as Error).message}`, {
      label: 'Levac TV Release',
    });
  } finally {
    clearTimeout(stalled);
  }
});

export default levacTvRoutes;
