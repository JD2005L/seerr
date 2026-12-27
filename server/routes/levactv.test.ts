import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import { levacTvLimits, resetLevacTvCache } from '@server/lib/levacTvRelease';
import { pipelineSources } from '@server/lib/pipelineStatus';
import { isAuthenticated } from '@server/middleware/auth';
import levacTvRoutes from '@server/routes/levactv';
import { setupTestDb } from '@server/test/db';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import request from 'supertest';

setupTestDb();

const APK = Buffer.from('PK pretend this is an app '.repeat(50_000));
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const RELEASE = {
  versionCode: 12,
  versionName: '1.2.0',
  sha256: sha256(APK),
  size: APK.length,
  publishedAt: '2026-12-01T10:00:00Z',
};

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;

const send = (
  res: http.ServerResponse,
  status: number,
  body: string | Buffer,
  headers: Record<string, string> = {}
) => {
  res.writeHead(status, {
    'Content-Length': String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
};

// The pipeline: what it was asked, and what it answers.
let asked: { url?: string; headers: http.IncomingHttpHeaders }[];
let announce: Handler;
let file: Handler;
let upstream: http.Server;
let server: http.Server;
let base: string;
let pipelineUrl: string;

const realConfig = pipelineSources.config;
const realLimits = { ...levacTvLimits };

const listen = (s: http.Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)
    )
  );
const stop = (s: http.Server) =>
  new Promise((resolve) => {
    s.closeAllConnections();
    s.close(resolve);
  });

let app: express.Express;

before(async () => {
  upstream = http.createServer((req, res) => {
    asked.push({ url: req.url, headers: req.headers });
    (req.url?.endsWith('/apk') ? file : announce)(req, res);
  });
  pipelineUrl = await listen(upstream);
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
  server = http.createServer(app);
  base = await listen(server);
});
after(async () => {
  pipelineSources.config = realConfig;
  Object.assign(levacTvLimits, realLimits);
  await stop(server);
  await stop(upstream);
});
beforeEach(() => {
  Object.assign(levacTvLimits, realLimits);
  resetLevacTvCache();
  asked = [];
  pipelineSources.config = () => ({
    url: `${pipelineUrl}/`,
    key: 'read-key',
    controlKey: 'control-key',
  });
  announce = (_req, res) => send(res, 200, JSON.stringify(RELEASE));
  file = (_req, res) =>
    send(res, 200, APK, { 'Set-Cookie': 'a=b', 'X-Internal': 'yes' });
});

// The seeded person without any permission to manage things.
const get = (url: string, user: number | null = 2) => {
  const call = request(app).get(`/api/v1/levactv${url}`);
  return user ? call.set('x-test-user', String(user)) : call;
};

interface Download {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  /** The whole body arrived and the transfer ended properly. */
  complete: boolean;
}

const download = () =>
  new Promise<Download>((resolve, reject) => {
    http
      .get(
        `${base}/api/v1/levactv/release/apk`,
        { agent: false, headers: { 'x-test-user': '2' } },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', () => undefined);
          res.on('close', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks),
              complete: res.complete,
            })
          );
        }
      )
      .on('error', reject);
  });

async function answers(status: number, message: string) {
  for (const url of ['/release', '/release/apk']) {
    resetLevacTvCache();
    const res = await get(url);
    assert.equal(res.status, status, url);
    assert.deepEqual(res.body, { message });
  }
}
const nothingPublished = () => answers(404, 'No release is published.');
const cantTell = () =>
  answers(503, "Couldn't check for a release. Try again later.");

describe('the Levac TV release', () => {
  it('is only for people who are signed in', async () => {
    assert.equal((await get('/release', null)).status, 403);
    assert.equal((await get('/release/apk', null)).status, 403);
    assert.equal(asked.length, 0);
  });

  it('says exactly what the installer expects', async () => {
    announce = (_req, res) =>
      send(
        res,
        200,
        JSON.stringify({
          ...RELEASE,
          sha256: RELEASE.sha256.toUpperCase(),
          notes: 'internal',
          file: 'x.apk',
        }),
        { 'Set-Cookie': 'a=b', 'X-Internal': 'yes' }
      );
    const res = await get('/release');
    assert.equal(res.status, 200);
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['x-internal'], undefined);
    assert.deepEqual(res.body, {
      versionCode: 12,
      versionName: '1.2.0',
      sha256: RELEASE.sha256,
      size: APK.length,
      publishedAt: '2026-12-01T10:00:00.000Z',
    });
  });

  it('passes the APK on', async () => {
    const res = await download();
    assert.equal(res.status, 200);
    assert.equal(
      res.headers['content-type'],
      'application/vnd.android.package-archive'
    );
    assert.equal(res.headers['content-length'], String(APK.length));
    assert.equal(
      res.headers['content-disposition'],
      'attachment; filename="levac-tv-12.apk"'
    );
    assert.equal(res.headers['cache-control'], 'private, no-store');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['x-internal'], undefined);
    assert.ok(res.complete);
    assert.ok(APK.equals(res.body));
  });

  it('asks only its two paths, with the read key and nothing of the caller', async () => {
    await get('/release')
      .set('Cookie', 'connect.sid=secret')
      .set('Authorization', 'Bearer theirs')
      .set('X-Api-Key', 'theirs')
      .set('X-Forwarded-For', '203.0.113.9');
    await get('/release/apk').set('Range', 'bytes=0-1');
    assert.deepEqual(
      [...new Set(asked.map((a) => a.url))],
      ['/api/levactv/family/release', '/api/levactv/family/release/apk']
    );
    for (const { headers } of asked) {
      assert.deepEqual(Object.keys(headers).sort(), [
        'connection',
        'host',
        'x-api-key',
      ]);
      assert.equal(headers['x-api-key'], 'read-key');
    }
  });

  it('takes nothing from the caller', async () => {
    assert.equal((await get('/release/apk?file=settings.json')).status, 400);
    assert.equal((await get('/release?url=http://example.com')).status, 400);
    assert.equal((await get('/release/settings.json')).status, 404);
    assert.equal(asked.length, 0);
  });

  it('is a 404 when nothing is published, or no pipeline is set up', async () => {
    announce = (_req, res) => send(res, 404, '{}');
    await nothingPublished();
    pipelineSources.config = () => null;
    await nothingPublished();
    announce = (_req, res) => send(res, 200, JSON.stringify(RELEASE));
    pipelineSources.config = () => ({ url: pipelineUrl, key: 'read-key' });
    file = (_req, res) => send(res, 404, '{}');
    assert.equal((await get('/release/apk')).status, 404);
  });

  it('is a 503, not "none", when the pipeline is down', async () => {
    pipelineSources.config = () => ({ url: 'http://127.0.0.1:1', key: 'k' });
    await cantTell();
    pipelineSources.config = () => ({ url: 'not a url', key: 'k' });
    await cantTell();
    levacTvLimits.answerMs = 100;
    pipelineSources.config = () => ({ url: pipelineUrl, key: 'k' });
    announce = () => undefined;
    await cantTell();
  });

  it('is a 503 when the answer is not a release', async () => {
    for (const [status, body] of [
      [401, '{}'],
      [500, '{}'],
      [200, 'nope'],
      [200, 'null'],
      [200, JSON.stringify({ ...RELEASE, versionCode: '12' })],
      [200, JSON.stringify({ ...RELEASE, versionName: '' })],
      [200, JSON.stringify({ ...RELEASE, sha256: 'abc' })],
      [200, JSON.stringify({ ...RELEASE, size: 0 })],
      [200, JSON.stringify({ ...RELEASE, size: 201 * 1024 * 1024 })],
      [200, JSON.stringify({ ...RELEASE, publishedAt: 'yesterday' })],
      [200, JSON.stringify({ ...RELEASE, more: 'x'.repeat(20_000) })],
    ] as [number, string][]) {
      announce = (_req, res) => send(res, status, body);
      await cantTell();
    }
  });

  it('never follows a redirect', async () => {
    announce = (req, res) => {
      if (req.url?.includes('elsewhere'))
        send(res, 200, JSON.stringify(RELEASE));
      else send(res, 302, '', { Location: '/elsewhere' });
    };
    await cantTell();
    announce = (_req, res) => send(res, 200, JSON.stringify(RELEASE));
    file = (_req, res) => send(res, 302, '', { Location: '/elsewhere' });
    assert.equal((await get('/release/apk')).status, 503);
    assert.ok(!asked.some((a) => a.url?.includes('elsewhere')));
  });

  it('is a 503 when the APK is not the announced size', async () => {
    file = (_req, res) => send(res, 200, APK.subarray(1));
    assert.equal((await get('/release/apk')).status, 503);
    file = (_req, res) => {
      res.writeHead(200); // no length: chunked
      res.end(APK);
    };
    assert.equal((await get('/release/apk')).status, 503);
  });

  it('breaks the transfer when the pipeline stops halfway', async () => {
    file = (_req, res) => {
      res.writeHead(200, { 'Content-Length': String(APK.length) });
      res.write(APK.subarray(0, 1000), () =>
        setTimeout(() => res.destroy(), 50)
      );
    };
    const res = await download();
    assert.equal(res.status, 200);
    assert.equal(res.complete, false);
    assert.ok(res.body.length < APK.length);
  });

  it('gives up on a download that stalls, and ends the pipeline request', async () => {
    levacTvLimits.stallMs = 150;
    let ended!: () => void;
    const closed = new Promise<void>((resolve) => (ended = resolve));
    file = (_req, res) => {
      res.once('close', ended);
      res.writeHead(200, { 'Content-Length': String(APK.length) });
      res.write(APK.subarray(0, 1000));
    };
    const res = await download();
    assert.equal(res.complete, false);
    await closed;
  });

  for (const sent of [0, 1000])
    it(`ends the pipeline request when the TV leaves (${sent} bytes in)`, async () => {
      let ended!: () => void;
      const closed = new Promise<void>((resolve) => (ended = resolve));
      let started!: () => void;
      const arrived = new Promise<void>((resolve) => (started = resolve));
      file = (_req, res) => {
        res.once('close', ended);
        if (sent) {
          res.writeHead(200, { 'Content-Length': String(APK.length) });
          res.write(APK.subarray(0, sent));
        }
        started();
      };
      const tv = http.get(`${base}/api/v1/levactv/release/apk`, {
        agent: false,
        headers: { 'x-test-user': '2' },
      });
      tv.on('error', () => undefined);
      await arrived;
      tv.destroy();
      await closed;
    });

  it('keeps the announcement for a minute at most', async () => {
    await get('/release');
    await get('/release');
    assert.equal(asked.length, 1);
    levacTvLimits.cacheMs = 0;
    announce = (_req, res) =>
      send(res, 200, JSON.stringify({ ...RELEASE, versionCode: 13 }));
    assert.equal((await get('/release')).body.versionCode, 13);
  });

  it('does not keep a failure', async () => {
    announce = (_req, res) => send(res, 500, '');
    assert.equal((await get('/release')).status, 503);
    announce = (_req, res) => send(res, 200, JSON.stringify(RELEASE));
    assert.equal((await get('/release')).status, 200);
  });
});
