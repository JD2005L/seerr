import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { levacTvFiles } from '@server/lib/levacTvRelease';
import { isAuthenticated } from '@server/middleware/auth';
import levacTvRoutes from '@server/routes/levactv';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import request from 'supertest';

setupTestDb();

const APK = Buffer.from('PK pretend this is an app '.repeat(5_000));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const RELEASE = {
  versionCode: 12,
  versionName: '1.2.0',
  file: 'levac-tv-12.apk',
  sha256: sha256(APK),
  size: APK.length,
  publishedAt: '2026-12-01T10:00:00Z',
};

const realDir = levacTvFiles.dir;
let root: string;
let app: express.Express;

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'levac-tv-'));
  app = express();
  app.use(
    OpenApiValidator.middleware({
      apiSpec: path.join(__dirname, '../../seerr-api.yml'),
      validateRequests: true,
      validateSecurity: false,
    })
  );
  app.use(async (req, _res, next) => {
    const id = Number(req.get('x-test-user'));
    if (id)
      req.user =
        (await getRepository(User).findOne({ where: { id } })) ?? undefined;
    next();
  });
  app.use('/api/v1/levactv', isAuthenticated(), levacTvRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      _next: express.NextFunction
    ) => {
      res.status(err.status ?? 500).json({ message: err.message });
    }
  );
});
after(async () => {
  levacTvFiles.dir = realDir;
  await rm(root, { recursive: true, force: true });
});
beforeEach(async () => {
  levacTvFiles.dir = await mkdtemp(path.join(root, 'config-'));
});

const put = (name: string, content: string | Buffer) =>
  writeFile(path.join(levacTvFiles.dir, name), content);

async function publish(changes: Record<string, unknown> = {}, apk = APK) {
  await put(RELEASE.file, apk);
  await put('release.json', JSON.stringify({ ...RELEASE, ...changes }));
}

// The seeded person without any permission to manage things.
const get = (url: string, user: number | null = 2) => {
  const call = request(app).get(`/api/v1/levactv${url}`);
  return user ? call.set('x-test-user', String(user)) : call;
};

const download = () =>
  get('/release/apk')
    .buffer(true)
    .parse((res, done) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => done(null, Buffer.concat(chunks)));
    });

async function nothingPublished() {
  for (const url of ['/release', '/release/apk']) {
    const res = await get(url);
    assert.equal(res.status, 404, url);
    assert.deepEqual(res.body, { message: 'No release is published.' });
  }
}

describe('the Levac TV release', () => {
  it('is only for people who are signed in', async () => {
    await publish();
    assert.equal((await get('/release', null)).status, 403);
    assert.equal((await get('/release/apk', null)).status, 403);
  });

  it('says exactly what the installer expects', async () => {
    await publish({ sha256: RELEASE.sha256.toUpperCase(), notes: 'internal' });
    const res = await get('/release');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      versionCode: 12,
      versionName: '1.2.0',
      sha256: RELEASE.sha256,
      size: APK.length,
      publishedAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('sends the APK', async () => {
    await publish();
    const res = await download();
    assert.equal(res.status, 200);
    assert.equal(
      res.headers['content-type'],
      'application/vnd.android.package-archive'
    );
    assert.equal(res.headers['content-length'], String(APK.length));
    assert.match(res.headers['cache-control'], /no-store/);
    assert.ok(APK.equals(res.body));
  });

  it('is a 404 when nothing is published', async () => {
    await nothingPublished();
    levacTvFiles.dir = path.join(root, 'not-there');
    await nothingPublished();
  });

  it('is a 404 when the APK is missing, or release.json is broken', async () => {
    await put('release.json', JSON.stringify(RELEASE));
    await nothingPublished();
    await publish();
    await put('release.json', '{"versionCode": 12,');
    await nothingPublished();
    for (const changes of [
      { versionCode: '12' },
      { versionName: '' },
      { sha256: 'abc' },
      { size: 0 },
      { publishedAt: 'yesterday' },
    ]) {
      await publish(changes);
      await nothingPublished();
    }
  });

  it('never serves a file that is not the one described', async () => {
    await publish({ size: APK.length + 1 });
    await nothingPublished();
    await publish({ sha256: sha256(Buffer.from('another')) });
    await nothingPublished();
  });

  it('notices when the file changes after it was checked', async () => {
    await publish();
    assert.equal((await get('/release')).status, 200);
    const other = Buffer.from(APK);
    other[0] ^= 1;
    await put(RELEASE.file, other);
    const later = new Date(Date.now() + 5_000);
    await utimes(path.join(levacTvFiles.dir, RELEASE.file), later, later);
    await nothingPublished();
  });

  it('serves the next release once it is in place', async () => {
    await publish();
    assert.equal((await get('/release')).body.versionCode, 12);
    const next = Buffer.from('the next one');
    await put('levac-tv-13.apk', next);
    await put(
      'release.json',
      JSON.stringify({
        ...RELEASE,
        versionCode: 13,
        file: 'levac-tv-13.apk',
        sha256: sha256(next),
        size: next.length,
      })
    );
    assert.equal((await get('/release')).body.versionCode, 13);
    assert.ok(next.equals((await download()).body));
  });

  it('takes only a plain file name from release.json', async () => {
    await writeFile(path.join(root, 'outside.apk'), APK);
    await mkdir(path.join(levacTvFiles.dir, 'sub'));
    await put('sub/inside.apk', APK);
    await put('.hidden.apk', APK);
    await put('settings.json', APK);
    await symlink(
      path.join(root, 'outside.apk'),
      path.join(levacTvFiles.dir, 'link.apk')
    );
    for (const file of [
      '../outside.apk',
      path.join(root, 'outside.apk'),
      'sub/inside.apk',
      'sub\\inside.apk',
      '.hidden.apk',
      'settings.json',
      'link.apk',
      '',
      undefined,
      ['levac-tv-12.apk'],
    ]) {
      await publish({ file });
      await nothingPublished();
    }
  });

  it('takes no file name from the caller', async () => {
    await publish();
    assert.equal((await get('/release/apk?file=settings.json')).status, 400);
    assert.equal((await get('/release/settings.json')).status, 404);
  });
});
