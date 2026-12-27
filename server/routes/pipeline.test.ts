import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import type { MediaRequest } from '@server/entity/MediaRequest';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import { pipelineTimeouts } from '@server/lib/pipelineClient';
import { releaseWait } from '@server/lib/pipelineControl';
import { pipelineSources, type PipelineRow } from '@server/lib/pipelineStatus';
import { setupTestDb } from '@server/test/db';
import {
  CONTROL_KEY,
  READ_KEY,
  seedMedia,
  seedPeople,
  seedRequest,
  setupPipeline,
  type People,
} from '@server/test/pipeline';

const { fake, forget, get, post } = setupPipeline();
setupTestDb();

const MOVIE = 603;
let people: People;
let made: MediaRequest;
let row: PipelineRow;

const releases = [
  {
    guid: 'http://10.0.0.9/dl?apikey=secret-one',
    indexerId: 7,
    title: 'The Movie 1080p',
    indexer: 'Tracker',
    size: 5_000_000_000,
    seeders: 40,
    quality: 'WEBDL-1080p',
    ageHours: 12,
    rejected: false,
    rejections: [],
  },
  {
    guid: 'guid-two',
    indexerId: 8,
    title: 'The Movie CAM',
    size: 900_000_000,
    seeders: 2,
    quality: 'CAM',
    rejected: true,
    rejections: ['CAM is not wanted in profile'],
  },
];

async function autoApprove(user: User) {
  user.permissions |= Permission.AUTO_APPROVE_MOVIE;
  await getRepository(User).save(user);
}

beforeEach(async () => {
  people = await seedPeople();
  made = await seedRequest(await seedMedia(MediaType.MOVIE, MOVIE), people.sam);
  row = {
    id: made.id,
    stage: 'transferring',
    headline: 'Transferring · Adding to Plex',
    detail: 'Downloaded 20 h ago',
    problem: { kind: 'plex', text: "Plex doesn't show it", since: null },
    steps: [
      { key: 'requested', label: 'Requested', state: 'done', at: null },
      { key: 'transferring', label: 'Transferring', state: 'current' },
    ],
    timeline: [{ at: '2026-12-01T00:00:00Z', kind: 'stage', text: 'Asked' }],
    hermesLog: [{ state: 'resolved', note: 'Fixed the scan', at: null }],
  };
  fake.rows([row]);
  const at = `/api/requests/${made.id}`;
  fake.on(`POST ${at}/recheck`, [200, { ...row, problem: null }]);
  fake.on(`POST ${at}/alert`, [200, { ok: true }]);
  fake.on(`POST ${at}/cancel`, [200, { ok: true }]);
  fake.on(`POST ${at}/grab`, [200, { ok: true }]);
  fake.on(`GET ${at}/releases`, [
    200,
    { searchedAt: '2026-12-01T00:00:00Z', releases },
  ]);
});

const at = (what: string) => `/pipeline/requests/${made.id}/${what}`;

describe('who may do what to a request', () => {
  it('needs a login', async () => {
    for (const res of [
      await get(null, '/pipeline'),
      await get(null, `/pipeline/title/movie/${MOVIE}`),
      await post(null, at('recheck')),
      await get(null, at('releases')),
    ])
      assert.equal(res.status, 403);
    assert.deepEqual(fake.calls, []);
  });

  it('checks again and asks the AI for anyone who can see it', async () => {
    for (const what of ['recheck', 'alert']) {
      for (const [who, status] of [
        [people.sam, 200],
        [people.robin, 200],
        [people.jo, 200],
        [people.casey, 404],
      ] as const) {
        fake.calls = [];
        const res = await post(who, at(what));
        assert.equal(res.status, status, `${what} ${who.username}`);
        assert.deepEqual(
          fake.did(),
          status === 200 ? [`POST /api/requests/${made.id}/${what}`] : []
        );
      }
    }
  });

  it('cancels for the requester and managers only', async () => {
    for (const [who, status] of [
      [people.robin, 403],
      [people.max, 403],
      [people.casey, 404],
      [people.sam, 200],
      [people.jo, 200],
    ] as const) {
      fake.calls = [];
      const res = await post(who, at('cancel'));
      assert.equal(res.status, status, who.username);
      assert.equal(fake.did().length, status === 200 ? 1 : 0);
    }
  });

  it('lets only an auto-approved requester or a manager choose a download', async () => {
    const release = 'a'.repeat(24);
    for (const [who, status] of [
      // Theirs, but their requests wait for approval.
      [people.sam, 403],
      // Auto-approved, but not theirs.
      [people.robin, 403],
      [people.max, 403],
      [people.casey, 404],
      [people.jo, 200],
    ] as const) {
      const list = await get(who, at('releases'));
      assert.equal(list.status, status, who.username);
      const grab = await post(who, at('grab'), { release });
      // The manager may; this id just isn't one of the results.
      assert.equal(grab.status, status === 200 ? 409 : status, who.username);
    }
    await autoApprove(people.sam);
    assert.equal((await get(people.sam, at('releases'))).status, 200);
    assert.deepEqual(fake.did(), []);
  });

  it("doesn't pick a download for a request nobody approved", async () => {
    const waiting = await seedRequest(
      await seedMedia(MediaType.MOVIE, 604),
      people.jo,
      { status: MediaRequestStatus.PENDING }
    );
    const res = await get(
      people.jo,
      `/pipeline/requests/${waiting.id}/releases`
    );
    assert.equal(res.status, 403);
  });

  it('refuses ids, bodies and flags that are not what they should be', async () => {
    for (const res of [
      await post(people.jo, '/pipeline/requests/0/recheck'),
      await post(people.jo, '/pipeline/requests/..%2Fdelete/recheck'),
      await post(people.jo, at('grab'), { release: '../../x' }),
      await post(people.jo, at('grab'), {}),
      await get(people.jo, '/pipeline/title/person/1'),
      await get(people.jo, `/pipeline/title/movie/-1`),
    ])
      assert.equal(res.status, 400);
    assert.equal(
      (await post(people.jo, '/pipeline/requests/999999/recheck')).status,
      404
    );
    assert.deepEqual(fake.did(), []);
  });
});

describe('the tracker on a title page', () => {
  it('shows the request, its history and the buttons that person may press', async () => {
    const seen = async (who: User) =>
      (await get(who, `/pipeline/title/movie/${MOVIE}`)).body;
    const sam = await seen(people.sam);
    assert.equal(sam.available, true);
    const [r] = sam.requests;
    assert.equal(r.problem, "Plex doesn't show it");
    assert.equal(r.library, 'Sam');
    assert.deepEqual(
      r.steps.map((s: { key: string }) => s.key),
      ['requested', 'transferring']
    );
    assert.equal(r.timeline[0].text, 'Asked');
    assert.equal(r.aiLog[0].note, 'Fixed the scan');
    assert.deepEqual(r.actions, {
      recheck: true,
      askAi: 'first',
      chooseDownload: false,
      cancel: false, // it has been downloaded already
    });
    assert.equal(
      (await seen(people.jo)).requests[0].actions.chooseDownload,
      true
    );
    assert.deepEqual((await seen(people.casey)).requests, []);
  });

  it('offers Cancel while it is downloading, to the requester', async () => {
    fake.rows([{ ...row, stage: 'downloading', problem: null }]);
    const cancel = async (who: User) => {
      forget();
      const res = await get(who, `/pipeline/title/movie/${MOVIE}`);
      return res.body.requests[0].actions.cancel;
    };
    assert.equal(await cancel(people.sam), true);
    assert.equal(await cancel(people.robin), false);
    assert.equal(await cancel(people.jo), true);
  });

  it('offers the AI again after it gave up, not while it is working', async () => {
    const ask = async (more: Partial<PipelineRow>) => {
      fake.rows([{ ...row, ...more }]);
      forget();
      const res = await get(people.sam, `/pipeline/title/movie/${MOVIE}`);
      return res.body.requests[0].actions.askAi;
    };
    const investigating = { hermes: { state: 'investigating' } };
    assert.equal(await ask(investigating), null);
    assert.equal(await ask({ hermes: { state: 'needs_james' } }), null);
    assert.equal(await ask({ hermes: { state: 'resolved' } }), 'again');
    assert.equal(await ask({ hermesTold: true }), 'again');
    // It said it was fixed, but it wasn't.
    for (const hermes of [{ state: 'resolved' }, { state: 'resolving' }, null])
      assert.equal(await ask({ hermes, hermesOutdated: true }), 'again');
    assert.equal(
      await ask({ ...investigating, ai: { phase: 'failed', reason: 'Broke' } }),
      'again'
    );
    assert.equal(await ask({ problem: null }), null);
  });

  it('never passes on addresses or keys', async () => {
    fake.rows([
      {
        ...row,
        problem: {
          text: 'GET http://10.1.2.3:7878/api?apikey=abc failed at 10.1.2.3',
        },
        ai: { phase: 'failed', reason: 'see http://host/x?api_key=abc' },
      },
    ]);
    const res = await get(people.sam, `/pipeline/title/movie/${MOVIE}`);
    assert.doesNotMatch(res.text, /10\.1\.2\.3|abc|http/);
    assert.match(res.body.requests[0].problem, /^GET … failed at …$/);
  });

  it('shows a request still waiting for approval', async () => {
    const waiting = await seedRequest(
      await seedMedia(MediaType.MOVIE, 604),
      people.sam,
      { status: MediaRequestStatus.PENDING }
    );
    fake.rows([{ id: waiting.id, stage: 'requested' }]);
    const res = await get(people.sam, '/pipeline/title/movie/604');
    assert.equal(res.body.requests.length, 1);
  });
});

describe('choosing a download', () => {
  beforeEach(() => autoApprove(people.sam));

  it("starts one from that request's own search, without showing its link", async () => {
    const list = await get(people.sam, at('releases'));
    assert.equal(list.status, 200);
    assert.equal(list.body.searching, false);
    assert.equal(list.body.releases.length, 2);
    assert.doesNotMatch(list.text, /secret-one|guid|10\.0\.0\.9/);
    assert.deepEqual(list.body.releases[1].rejections, [
      'CAM is not wanted in profile',
    ]);
    const res = await post(people.sam, at('grab'), {
      release: list.body.releases[0].id,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(fake.sent(`POST /api/requests/${made.id}/grab`), [
      { guid: releases[0].guid, indexerId: 7 },
    ]);
  });

  it("refuses a result of another request's search", async () => {
    const other = await seedRequest(
      await seedMedia(MediaType.MOVIE, 604),
      people.sam
    );
    fake.on(`GET /api/requests/${other.id}/releases`, [
      200,
      { releases: [{ ...releases[0], guid: 'other' }] },
    ]);
    const list = await get(
      people.sam,
      `/pipeline/requests/${other.id}/releases`
    );
    await get(people.sam, at('releases'));
    const res = await post(people.sam, at('grab'), {
      release: list.body.releases[0].id,
    });
    assert.equal(res.status, 409);
    assert.deepEqual(fake.did(), []);
  });

  it('says it is still searching, and runs one search however often it is asked', async () => {
    releaseWait.ms = 20;
    let finish = () => {};
    fake.on(
      `GET /api/requests/${made.id}/releases`,
      () =>
        new Promise((ok) => {
          finish = () => ok([200, { releases }]);
        })
    );
    const first = await get(people.sam, at('releases'));
    assert.equal(first.status, 200);
    assert.equal(first.body.searching, true);
    assert.equal(
      (await get(people.jo, at('releases?poll=1'))).body.searching,
      true
    );
    finish();
    releaseWait.ms = 5_000;
    const last = await get(people.sam, at('releases?poll=1'));
    assert.equal(last.body.releases.length, 2);
    assert.equal(
      fake.calls.filter((c) => c.path.includes('/releases')).length,
      1
    );
  });

  it('says why a search failed, and starts a new one when asked again', async () => {
    let calls = 0;
    fake.on(`GET /api/requests/${made.id}/releases`, () => {
      calls++;
      return [502, { error: 'Radarr did not answer.' }];
    });
    const res = await get(people.sam, at('releases'));
    assert.equal(res.status, 503);
    assert.equal(res.body.message, 'Radarr did not answer.');
    assert.equal((await get(people.sam, at('releases?poll=1'))).status, 503);
    assert.equal(calls, 1);
    await get(people.sam, at('releases?fresh=1'));
    assert.equal(calls, 2);
  });
});

describe('IMDb scores', () => {
  const SHOW = 1396;
  const score = { imdbId: 'tt0903747', rating: 9.5, votes: 2_400_000 };
  const NONE = { available: false, scores: {} };
  const url = (titles: string) => `/pipeline/imdb?titles=${titles}`;
  const ask = async (titles = `tv:${SHOW},movie:${MOVIE}`) => {
    const res = await get(people.casey, url(titles));
    assert.equal(res.status, 200, res.text);
    return res.body;
  };
  const asked = () => fake.calls.filter((c) => c.path.startsWith('/api/imdb'));
  const scores = (body: unknown) => fake.on('GET /api/imdb', [200, body]);

  beforeEach(() =>
    scores({
      ready: true,
      scores: { [`tv:${SHOW}`]: score, 'movie:603': null },
    })
  );

  it('needs a login', async () => {
    assert.equal((await get(null, url(`tv:${SHOW}`))).status, 403);
    assert.deepEqual(fake.calls, []);
  });

  it('gives anyone signed in the scores, and null where IMDb has none', async () => {
    const want = {
      available: true,
      scores: { [`tv:${SHOW}`]: score, [`movie:${MOVIE}`]: null },
    };
    assert.deepEqual(await ask(), want);
    // Encoded, and twice the same title.
    assert.deepEqual(await ask('tv%3A1396%2Cmovie%3A603%2Ctv%3A1396'), want);
    for (const call of asked()) {
      assert.equal(call.key, CONTROL_KEY);
      const sent = new URL(call.path, fake.url).searchParams;
      assert.deepEqual([...sent], [['titles', 'tv:1396,movie:603']]);
    }
    assert.equal(asked().length, 2);
  });

  it('passes on only the score, and only for titles that were asked for', async () => {
    scores({
      ready: true,
      path: '/data/imdb',
      scores: { 'tv:1396': { ...score, title: 'x' }, 'tv:2': score },
    });
    assert.deepEqual(await ask(), {
      available: true,
      scores: { 'tv:1396': score },
    });
  });

  it('leaves out what could not be looked up or makes no sense', async () => {
    scores({ ready: false, scores: {} });
    assert.deepEqual(await ask(), { available: true, scores: {} });
    for (const odd of [
      {},
      'tt1',
      { ...score, rating: '9.5' },
      { ...score, votes: null },
      { ...score, imdbId: 'https://example.com/' },
    ]) {
      scores({ ready: true, scores: { 'tv:1396': odd, 'movie:603': null } });
      assert.deepEqual(await ask(), {
        available: true,
        scores: { 'movie:603': null },
      });
    }
  });

  it('refuses anything but 1 to 60 titles', async () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => `tv:${i + 1}`).join(',');
    for (const query of [
      '',
      '?titles=',
      '?titles=1396',
      '?titles=tv:',
      '?titles=tv:0',
      '?titles=tv:-1',
      '?titles=tv:1.5',
      '?titles=tv:01396',
      '?titles=tv:99999999999',
      '?titles=tv:2147483648',
      '?titles=TV:1396',
      '?titles=person:1',
      '?titles=tv:1396,',
      '?titles=tv:1396,,movie:603',
      '?titles=tv:1396,%20movie:603',
      '?titles=tv:1396%0A',
      '?titles=tv:1396%26fresh=1',
      '?titles=tv:1396/../requests',
      '?titles=tv:1396&titles=movie:603',
      '?titles[]=tv:1396',
      '?titles=tv:1396&fresh=1',
      `?titles=${many(61)}`,
    ]) {
      const res = await get(people.jo, `/pipeline/imdb${query}`);
      assert.equal(res.status, 400, query);
    }
    assert.deepEqual(fake.calls, []);
    assert.equal((await ask(many(60))).available, true);
  });

  it("says so when the pipeline is away, refuses the key or can't", async () => {
    for (const reply of [
      [401, { error: 'bad key' }],
      [404, { error: 'not found' }],
      [500, 'Traceback'],
      [200, 'not what was asked'],
      'hang',
    ] as const) {
      pipelineTimeouts.read = 200;
      fake.on('GET /api/imdb', reply as [number, unknown]);
      assert.deepEqual(await ask(), NONE, String(reply));
    }
    const before = asked().length;
    fake.on('GET /api/capabilities', [200, { actions: ['libraries'] }]);
    forget();
    assert.deepEqual(await ask(), NONE);
    fake.on('GET /api/capabilities', [401, { error: 'bad key' }]);
    forget();
    assert.deepEqual(await ask(), NONE);
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    forget();
    assert.deepEqual(await ask(), NONE);
    pipelineSources.config = () => ({
      url: 'http://127.0.0.1:1',
      key: READ_KEY,
      controlKey: CONTROL_KEY,
    });
    forget();
    assert.deepEqual(await ask(), NONE);
    assert.equal(asked().length, before);
  });
});

describe('a pipeline that is older, down or slow', () => {
  const off = {
    recheck: false,
    askAi: null,
    chooseDownload: false,
    cancel: false,
  };
  const page = async () =>
    (await get(people.jo, `/pipeline/title/movie/${MOVIE}`)).body;

  it('without a control key shows the status and no buttons', async () => {
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    const body = await page();
    assert.equal(body.requests.length, 1);
    assert.deepEqual(body.requests[0].actions, off);
    assert.deepEqual(body.tools, { episodes: false, follow: false });
    const list = await get(people.jo, '/pipeline');
    assert.deepEqual(list.body.statuses[0].actions, off);
    for (const what of ['recheck', 'alert', 'cancel'])
      assert.equal((await post(people.jo, at(what))).status, 404);
    assert.equal((await get(people.jo, at('releases'))).status, 404);
    assert.ok(fake.calls.every((c) => c.key === READ_KEY));
    assert.deepEqual(fake.did(), []);
  });

  it('that has no capabilities yet does the same', async () => {
    fake.reset(null);
    fake.rows([row]);
    assert.deepEqual((await page()).requests[0].actions, off);
    assert.equal((await post(people.jo, at('recheck'))).status, 404);
    assert.deepEqual(fake.did(), []);
  });

  it('hides just the actions it lacks', async () => {
    fake.on('GET /api/capabilities', [
      200,
      { version: '1.17.0', actions: ['alert', 'something-new'] },
    ]);
    assert.deepEqual((await page()).requests[0].actions, {
      ...off,
      askAi: 'first',
    });
    assert.equal((await post(people.jo, at('alert'))).status, 200);
    assert.equal((await post(people.jo, at('recheck'))).status, 404);
  });

  it('uses the control key only to act', async () => {
    await page();
    await post(people.jo, at('recheck'));
    for (const c of fake.calls)
      assert.equal(
        c.key,
        c.method === 'POST' || c.path === '/api/capabilities'
          ? CONTROL_KEY
          : READ_KEY,
        c.path
      );
  });

  it("passes on the pipeline's own sentence when it refuses", async () => {
    fake.on(`POST /api/requests/${made.id}/alert`, [
      409,
      { reason: 'The AI is already on it.' },
    ]);
    const res = await post(people.sam, at('alert'));
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'The AI is already on it.');
  });

  it('answers 503 with a plain sentence when it breaks, refuses the key, or is too slow', async () => {
    const route = `POST /api/requests/${made.id}/recheck`;
    fake.on(route, [500, 'Traceback']);
    let res = await post(people.sam, at('recheck'));
    assert.equal(res.status, 503);
    assert.match(res.body.message, /^Couldn't reach the request tracker/);
    fake.on(route, [401, { error: 'bad key' }]);
    res = await post(people.sam, at('recheck'));
    assert.equal(res.status, 503);
    assert.doesNotMatch(res.body.message, /key/);
    fake.on(route, 'hang');
    pipelineTimeouts.slow = 50;
    res = await post(people.sam, at('recheck'));
    assert.equal(res.status, 503);
    assert.match(res.body.message, /took too long/);
  });

  it('keeps the page working when it is down', async () => {
    pipelineSources.config = () => ({
      url: 'http://127.0.0.1:1',
      key: READ_KEY,
      controlKey: CONTROL_KEY,
    });
    const body = await page();
    assert.equal(body.available, false);
    assert.deepEqual(body.requests, []);
  });
});

describe('the Stuck filter', () => {
  const ids = async (who: User) =>
    (await get(who, '/request?filter=stuck&take=50')).body.results.map(
      (r: { id: number }) => r.id
    );

  it('lists open requests with a problem that the caller can see', async () => {
    const fine = await seedRequest(
      await seedMedia(MediaType.MOVIE, 604),
      people.sam
    );
    const caseys = await seedRequest(
      await seedMedia(MediaType.MOVIE, 605, MediaStatus.AVAILABLE),
      people.casey,
      { status: MediaRequestStatus.COMPLETED }
    );
    fake.rows([
      row,
      { id: fine.id, stage: 'downloading' },
      { id: caseys.id, stage: 'found', problem: { text: 'Nothing found' } },
    ]);
    assert.deepEqual((await ids(people.jo)).sort(), [made.id, caseys.id]);
    assert.deepEqual(await ids(people.sam), [made.id]);
    assert.deepEqual(await ids(people.casey), [caseys.id]);
  });

  it('is empty when nothing is stuck or there is no pipeline', async () => {
    fake.rows([]);
    assert.deepEqual(await ids(people.jo), []);
    pipelineSources.config = () => null;
    forget();
    assert.deepEqual(await ids(people.jo), []);
  });
});
