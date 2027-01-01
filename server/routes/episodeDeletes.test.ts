// Deleting a season or an episode from one library, from the routes down to what
// the Media Pipeline is sent, and what else of the show has to wait meanwhile.
import { MediaStatus, MediaType } from '@server/constants/media';
import datasource from '@server/datasource';
import type { User } from '@server/entity/User';
import { ensureEpisodeRemovalTable } from '@server/lib/episodeRemovals';
import { levacDeletes } from '@server/lib/levacDeletes';
import { PIPELINE_ACTIONS } from '@server/lib/pipelineClient';
import { pipelineSources } from '@server/lib/pipelineStatus';
import { setupTestDb } from '@server/test/db';
import {
  READ_KEY,
  seedMedia,
  seedPeople,
  setupPipeline,
  type People,
} from '@server/test/pipeline';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

const { fake, forget, get, post } = setupPipeline();
setupTestDb();

const SHOW = 1399;
const ROUTE = `/pipeline/title/tv/${SHOW}/delete/episodes`;
const DELETE = `/pipeline/title/tv/${SHOW}/delete`;
const LIBRARIES = `/pipeline/title/tv/${SHOW}/libraries`;
const AT = `/api/title/tv/${SHOW}/delete/episodes`;
const JOB = `GET /api/title/tv/${SHOW}/delete`;
const usual = levacDeletes.file;
let dir: string;
let people: People;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'levac-deletes-'));
  levacDeletes.file = path.join(dir, 'levac-deletes.json');
  // Sam may delete last copies in their own library; Robin may not.
  await writeFile(levacDeletes.file, '{"ownLastCopy": ["sam"]}');
});
after(async () => {
  levacDeletes.file = usual;
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await ensureEpisodeRemovalTable();
  await datasource.query('delete from media_episode_removal');
  people = await seedPeople();
  await seedMedia(MediaType.TV, SHOW, MediaStatus.PARTIALLY_AVAILABLE);
  held(['sam', 'robin', 'jo']);
  told({});
  fake.on(`POST ${AT}`, ({ body }) => [
    202,
    { state: 'deleting', episode: null, ...(body as object) },
  ]);
  fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => [
    202,
    { state: 'deleting', ...(body as object) },
  ]);
});

/** Who has the show, each of them all of it. */
function held(has: string[], more: Record<string, object> = {}) {
  const libraries = ['sam', 'robin', 'casey', 'jo'].map((owner) => ({
    owner,
    has: has.includes(owner),
    state: 'none',
    canAdd: !has.includes(owner),
    canRemove: has.includes(owner) && has.length > 1,
    onlyHere: has.length === 1 && has[0] === owner ? 24 : 0,
    ...more[owner],
  }));
  const body = { copies: has.length, libraries };
  fake.on(`GET /api/libraries/tv/${SHOW}`, [200, body]);
  fake.on(`POST /api/libraries/tv/${SHOW}`, [200, body]);
}

/** What the pipeline says would go; it repeats what it was asked, like the real one. */
function told(
  answer: object,
  meanwhile: () => Promise<unknown> = async () => {}
) {
  fake.on(`GET ${AT}`, async ({ path: url }) => {
    await meanwhile();
    const asked = new URL(url, 'http://fake').searchParams;
    const episode = asked.get('episode');
    return [
      200,
      {
        owner: asked.get('owner'),
        library: 'The Library',
        season: Number(asked.get('season')),
        episode: episode === null ? null : Number(episode),
        episodes: episode === null ? ['S02E01', 'S02E02'] : ['S02E01'],
        goes: [],
        wholeShow: false,
        canDelete: true,
        why: null,
        ...answer,
      },
    ];
  });
}

const sent = () => fake.sent(`POST ${AT}`);
const SEASON = { season: 2, episodes: ['S02E01', 'S02E02'], goes: [] };
const ask = async (who: User, query = 'season=2') => {
  const res = await get(who, `${ROUTE}?${query}`);
  assert.equal(res.status, 200, res.text);
  return res.body;
};
const row = (owner: string, status: string, tmdbId = SHOW) =>
  datasource.query(
    `insert into media_episode_removal (owner, tmdbId, season, episode, status)
    values (?, ?, 5, 1, ?)`,
    [owner, tmdbId, status]
  );

describe('asking what would go', () => {
  it('passes on what the pipeline says, for this library and nothing more', async () => {
    told({
      goes: ['S02E02'],
      ratingKey: '4711',
      library: 'Sam http://192.0.2.1/x',
    });
    const res = await ask(people.sam);
    assert.deepEqual(res, {
      owner: 'sam',
      library: 'Sam …',
      season: 2,
      episode: null,
      episodes: ['S02E01', 'S02E02'],
      goes: ['S02E02'],
      wholeShow: false,
      canDelete: true,
      why: null,
    });
    assert.ok(fake.calls.some((c) => c.path === `${AT}?owner=sam&season=2`));
    told({});
    const one = await ask(people.sam, 'season=2&episode=1');
    assert.equal(one.episode, 1);
    assert.ok(
      fake.calls.some((c) => c.path === `${AT}?owner=sam&season=2&episode=1`)
    );
    assert.deepEqual(fake.did(), []);
  });

  it('is about their own library, or any for a manager', async () => {
    assert.equal((await ask(people.jo, 'season=2&owner=sam')).owner, 'sam');
    assert.equal((await ask(people.jo)).owner, 'jo');
    assert.equal((await ask(people.sam, 'season=2&owner=Sam')).owner, 'sam');
    fake.calls = [];
    for (const who of [people.robin, people.casey, people.max]) {
      const url = `${ROUTE}?season=2&owner=sam`;
      const res = await get(who, url);
      assert.equal(res.status, 403, who.username);
      const body = { ...SEASON, owner: 'sam' };
      assert.equal((await post(who, ROUTE, body)).status, 403, who.username);
    }
    assert.equal((await get(null, `${ROUTE}?season=2`)).status, 403);
    assert.deepEqual(fake.calls, []);
  });

  it("says why not in the pipeline's words, without addresses", async () => {
    const why = 'A copy is being made on 192.0.2.7:8989 right now.';
    told({ canDelete: false, why });
    for (const who of [people.sam, people.jo]) {
      const res = await ask(who);
      assert.equal(res.canDelete, false);
      assert.equal(res.why, 'A copy is being made on … right now.');
      const refused = await post(who, ROUTE, SEASON);
      assert.equal(refused.status, 409);
      assert.equal(refused.body.message, res.why);
    }
    told({ episodes: [] });
    assert.match((await ask(people.sam)).why, /isn't in that library/);
    assert.deepEqual(sent(), []);
  });

  it('refuses numbers and lists that are not what they should be', async () => {
    for (const query of [
      '',
      'season=',
      'season=x',
      'season=-1',
      'season=1.5',
      'season=10001',
      'season=2&episode=',
      'season=2&episode=x',
      'season=2&owner=',
      'season=2&ratingKey=4711',
    ])
      assert.equal(
        (await get(people.sam, `${ROUTE}?${query}`)).status,
        400,
        query
      );
    for (const wrong of [
      { season: undefined },
      { season: '2' },
      { episode: 1.5 },
      { episode: '' },
      { episodes: undefined },
      { episodes: [] },
      { episodes: 'S02E01' },
      { episodes: [[2, 1]] },
      { episodes: ['S02E01', 'S02E01'] },
      { episodes: ['2x01'] },
      { goes: undefined },
      { goes: ['S02E03'] },
      { goes: [1] },
      { owner: '' },
      { owner: 5 },
    ])
      assert.equal(
        (await post(people.sam, ROUTE, { ...SEASON, ...wrong })).status,
        400,
        JSON.stringify(wrong)
      );
    assert.deepEqual(fake.calls, []);
  });

  it('takes the specials for a season', async () => {
    told({ episodes: ['S00E01'] });
    assert.equal((await ask(people.sam, 'season=0')).season, 0);
    const body = { season: 0, episode: null, episodes: ['S00E01'], goes: [] };
    assert.equal((await post(people.sam, ROUTE, body)).status, 202);
    assert.deepEqual(sent(), [
      { owner: 'sam', season: 0, episodes: ['S00E01'], goes: [] },
    ]);
  });

  it("isn't there until the pipeline can do it", async () => {
    const check = async () => {
      forget();
      assert.equal((await get(people.jo, `${ROUTE}?season=2`)).status, 404);
      const res = await post(people.jo, ROUTE, SEASON);
      assert.equal(res.status, 404);
      assert.equal(res.body.message, "That isn't available here yet.");
    };
    const actions = PIPELINE_ACTIONS.filter((a) => a !== 'deleteEpisodes');
    fake.on('GET /api/capabilities', [200, { actions }]);
    await check();
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    await check();
    assert.deepEqual(fake.did(), []);
  });
});

describe('deleting a season or an episode', () => {
  it('has the owner delete what another library keeps', async () => {
    for (const who of [people.sam, people.robin]) {
      fake.calls = [];
      assert.equal((await ask(who)).canDelete, true);
      const res = await post(who, ROUTE, { ...SEASON, ratingKey: '4711' });
      assert.equal(res.status, 202, res.text);
      assert.equal(res.body.state, 'deleting');
      assert.equal(res.body.season, 2);
      assert.deepEqual(res.body.episodes, SEASON.episodes);
      assert.deepEqual(sent(), [{ owner: who.username, ...SEASON }]);
    }
    const one = { season: 2, episode: 1, episodes: ['S02E01'], goes: [] };
    fake.calls = [];
    assert.equal((await post(people.sam, ROUTE, one)).status, 202);
    assert.deepEqual(sent(), [{ owner: 'sam', ...one }]);
  });

  it('deletes for good only for a manager, or an owner the list names', async () => {
    told({ goes: ['S02E02'] });
    const body = { ...SEASON, goes: ['S02E02'] };
    for (const [who, owner, allowed] of [
      [people.sam, 'sam', true],
      [people.robin, 'robin', false],
      [people.casey, 'casey', false],
      [people.jo, 'robin', true],
      [people.jo, 'jo', true],
    ] as const) {
      fake.calls = [];
      const says = await ask(who, `season=2&owner=${owner}`);
      assert.equal(says.canDelete, allowed, who.username);
      const res = await post(who, ROUTE, { ...body, owner });
      assert.equal(res.status, allowed ? 202 : 403, res.text);
      assert.deepEqual(sent(), allowed ? [{ owner, ...body }] : []);
      if (allowed) continue;
      assert.match(says.why, /has 1 of these.*for good.*manages requests/);
      assert.equal(res.body.message, says.why);
    }
  });

  it('goes by what is true now, not by what was sent', async () => {
    // Told nothing goes for good, which has changed since.
    told({ goes: ['S02E01'] });
    for (const [who, goes, status] of [
      [people.robin, [], 403],
      [people.robin, ['S02E01'], 403],
      [people.sam, [], 409],
      [people.sam, ['S02E02'], 409],
      [people.jo, [], 409],
    ] as const) {
      const res = await post(who, ROUTE, { ...SEASON, goes });
      assert.equal(res.status, status, `${who.username} ${goes}`);
      if (status === 409) assert.match(res.body.message, /Nothing was deleted/);
    }
    assert.deepEqual(sent(), []);
    // Fewer going for good than they agreed to is fine, and that is all the
    // pipeline gets to hear: Robin may not lose the other one.
    told({ goes: [] });
    for (const who of [people.robin, people.sam]) {
      fake.calls = [];
      const res = await post(who, ROUTE, { ...SEASON, goes: ['S02E01'] });
      assert.equal(res.status, 202, res.text);
      assert.deepEqual(sent(), [{ owner: who.username, ...SEASON }]);
    }
  });

  it('refuses when other episodes would go than they were told', async () => {
    for (const episodes of [
      ['S02E01'],
      ['S02E01', 'S02E03'],
      ['S02E01', 'S02E02', 'S02E03'],
    ]) {
      told({ episodes });
      for (const who of [people.sam, people.jo]) {
        const res = await post(who, ROUTE, SEASON);
        assert.equal(res.status, 409);
        assert.match(res.body.message, /Other episodes.*Nothing was deleted/);
      }
    }
    assert.deepEqual(sent(), []);
    // In another order they are the same ones.
    told({ episodes: ['S02E02', 'S02E01'] });
    assert.equal((await post(people.sam, ROUTE, SEASON)).status, 202);
  });

  it("deletes nothing, for anybody, when it can't tell what goes for good", async () => {
    for (const who of [people.sam, people.robin, people.jo]) {
      // They saw null, whatever it is by now.
      told({ goes: [] });
      const before = await post(who, ROUTE, { ...SEASON, goes: null });
      assert.equal(before.status, 409);
      assert.match(before.body.message, /Couldn't check which files/);
      told({ goes: null });
      const says = await ask(who);
      assert.equal(says.goes, null);
      assert.equal(says.canDelete, false);
      assert.match(says.why, /Couldn't check which files/);
      for (const goes of [[], SEASON.episodes])
        assert.equal((await post(who, ROUTE, { ...SEASON, goes })).status, 503);
    }
    assert.deepEqual(sent(), []);
  });

  it('takes no answer that is broken or about something else', async () => {
    for (const wrong of [
      { owner: 'robin' },
      { owner: null },
      { season: 3 },
      { season: '2' },
      { episode: 1 },
      { episodes: undefined },
      { episodes: 'S02E01' },
      { episodes: ['S02E01', 'S02E01'] },
      { episodes: ['S02E01', 'S03E02'] },
      { episodes: [1, 2] },
      { goes: undefined },
      { goes: ['S02E09'] },
      { goes: 'S02E01' },
      { wholeShow: undefined },
      { canDelete: undefined },
      { canDelete: 'yes' },
    ]) {
      told(wrong);
      for (const who of [people.sam, people.jo]) {
        const url = `${ROUTE}?season=2&owner=sam`;
        const name = JSON.stringify(wrong);
        assert.equal((await get(who, url)).status, 503, name);
        const res = await post(who, ROUTE, { ...SEASON, owner: 'sam' });
        assert.equal(res.status, 503, name);
        assert.match(res.body.message, /nothing can be deleted/);
      }
    }
    // Asked for one episode: another one, or the whole season.
    const one = { season: 2, episode: 1, episodes: ['S02E01'], goes: [] };
    for (const wrong of [
      { episode: 2 },
      { episode: null },
      { episodes: ['S02E02'] },
    ]) {
      told(wrong);
      assert.equal((await post(people.sam, ROUTE, one)).status, 503);
    }
    for (const reply of [
      [200, null],
      [200, []],
      [500, {}],
    ] as [number, unknown][]) {
      fake.on(`GET ${AT}`, reply);
      assert.equal((await post(people.sam, ROUTE, SEASON)).status, 503);
    }
    assert.deepEqual(sent(), []);
  });

  it('tells of the others in the same file', async () => {
    const both = ['S02E01', 'S02E02'];
    told({ episodes: both });
    assert.deepEqual(
      (await ask(people.sam, 'season=2&episode=1')).episodes,
      both
    );
    const body = { season: 2, episode: 1, goes: [] };
    const only = { ...body, episodes: ['S02E01'] };
    assert.equal((await post(people.sam, ROUTE, only)).status, 409);
    const all = { ...body, episodes: both };
    assert.equal((await post(people.sam, ROUTE, all)).status, 202);
  });

  it('lets one of two calls at once through', async () => {
    let job: object | null = null;
    fake.on(JOB, () => (job ? [200, job] : [404, { error: 'not deleting' }]));
    fake.on(`POST ${AT}`, ({ body }) => {
      job = { state: 'deleting', ...(body as object) };
      return [202, job];
    });
    // The same person twice, and two who each count on the other's copy.
    for (const pair of [
      [people.sam, people.sam],
      [people.sam, people.robin],
    ]) {
      job = null;
      fake.calls = [];
      const both = await Promise.all(
        pair.map((who) => post(who, ROUTE, SEASON))
      );
      assert.deepEqual(both.map((r) => r.status).sort(), [202, 409]);
      assert.equal(sent().length, 1);
    }
    // Nor the whole show along with it, whichever of them comes first.
    fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => {
      job = { state: 'deleting', ...(body as object) };
      return [202, job];
    });
    const calls = [
      () => post(people.sam, ROUTE, SEASON),
      () => post(people.robin, DELETE, { whole: false }),
      () => post(people.sam, DELETE, { whole: false }),
    ];
    for (const first of calls) {
      job = null;
      fake.calls = [];
      const rest = calls.filter((c) => c !== first);
      const mixed = await Promise.all([first, ...rest].map((c) => c()));
      assert.equal(mixed.filter((r) => r.status === 202).length, 1);
      assert.equal(fake.did().length, 1);
    }
  });

  it("refuses while it can't tell whether something is being deleted", async () => {
    fake.on(JOB, [500, {}]);
    assert.equal((await ask(people.sam)).canDelete, false);
    assert.equal((await post(people.sam, ROUTE, SEASON)).status, 503);
    assert.deepEqual(sent(), []);
  });

  it('passes on a refusal, and an answer about another library', async () => {
    fake.on(`POST ${AT}`, [409, { error: 'A new episode came in.' }]);
    const res = await post(people.sam, ROUTE, SEASON);
    assert.equal(res.status, 409);
    assert.equal(res.body.message, 'A new episode came in.');
    fake.on(`POST ${AT}`, [202, { state: 'deleting', owner: 'robin' }]);
    assert.equal((await post(people.sam, ROUTE, SEASON)).status, 409);
  });

  it("answers the pipeline's own calls while it starts", async () => {
    fake.on(`POST ${AT}`, async ({ body }) => {
      const { owner } = body as { owner: string };
      const res = await post(people.jo, '/request/fanout/episodes', {
        owner,
        tmdbId: SHOW,
        episodes: [[2, 1]],
        desiredState: 'absent',
      });
      return [res.status === 200 ? 202 : 500, { state: 'deleting', owner }];
    });
    assert.equal((await post(people.sam, ROUTE, SEASON)).status, 202);
  });
});

describe('every episode a library has', () => {
  const ALL = { ...SEASON, goes: SEASON.episodes };

  it('takes what deleting the show takes', async () => {
    told({ wholeShow: true });
    assert.equal((await ask(people.robin)).wholeShow, true);
    assert.equal((await post(people.robin, ROUTE, SEASON)).status, 202);
    // The last copy: a manager, or the owner the list names.
    told({ wholeShow: true, goes: SEASON.episodes });
    for (const [who, owner, allowed] of [
      [people.sam, 'sam', true],
      [people.robin, 'robin', false],
      [people.jo, 'robin', true],
    ] as const) {
      held([owner]);
      const says = await ask(who, `season=2&owner=${owner}`);
      assert.equal(says.canDelete, allowed, who.username);
      const res = await post(who, ROUTE, { ...ALL, owner });
      assert.equal(res.status, allowed ? 202 : 403, res.text);
    }
  });

  it('is refused when the list of libraries says otherwise', async () => {
    fake.calls = [];
    told({ wholeShow: true });
    const check = async (who: User, status: number) => {
      assert.equal((await ask(who)).canDelete, false);
      assert.equal((await post(who, ROUTE, SEASON)).status, status);
    };
    // It would be the last copy, and nobody was told that files go.
    held(['sam']);
    await check(people.sam, 503);
    held(['robin']);
    await check(people.robin, 403);
    // Another copy is on its way out, or being made from this one.
    held(['sam', 'robin', 'jo'], { robin: { state: 'removing' } });
    await check(people.jo, 409);
    held(['sam', 'jo'], { casey: { state: 'adding' } });
    await check(people.sam, 409);
    held(['sam', 'jo'], { sam: { onlyHere: null } });
    await check(people.sam, 503);
    fake.on(`GET /api/libraries/tv/${SHOW}`, [500, {}]);
    await check(people.jo, 503);
    assert.deepEqual(sent(), []);
  });
});

describe('while an episode is on its way out of a library', () => {
  const OLDER = { mediaType: 'tv', tmdbId: SHOW, desiredState: 'absent' };
  /** The four ways somebody can start taking something of the show away. */
  const ways: Record<string, (who: User) => Promise<string | null>> = {
    episodes: async (who) => {
      const res = await post(who, ROUTE, SEASON);
      assert.ok([202, 409].includes(res.status), res.text);
      return res.status === 202 ? null : res.body.message;
    },
    show: async (who) => {
      const res = await post(who, DELETE, { whole: false });
      assert.ok([202, 409].includes(res.status), res.text);
      return res.status === 202 ? null : res.body.message;
    },
    'take out': async (who) =>
      (await post(who, LIBRARIES, { want: 'remove' })).body.results[0].error,
    'older route': async (who) => {
      await datasource.query('drop table if exists media_fanout_intent');
      await post(people.jo, '/request/fanout', {
        ...OLDER,
        owner: who.username,
        desiredState: 'present',
      });
      const res = await post(who, '/request/fanout', OLDER);
      assert.ok([200, 409].includes(res.status), res.text);
      return res.status === 200 ? null : res.body.message;
    },
  };
  const LEAVING = /Episodes of it are being deleted, or couldn't be/;

  for (const [name, start] of Object.entries(ways))
    it(`waits with: ${name}`, async () => {
      // Whoever's library it is, and also when it didn't get out.
      for (const [owner, status] of [
        ['sam', 'remove_pending'],
        ['casey', 'remove_pending'],
        ['casey', 'error'],
      ]) {
        await datasource.query('delete from media_episode_removal');
        // Asked first, the older route's preparation clears Sam's own rows.
        if (name === 'older route') await start(people.sam);
        fake.calls = [];
        if (name !== 'older route') {
          await row(owner, status);
          assert.match((await start(people.sam)) ?? '', LEAVING);
        } else {
          await row('casey', status);
          const res = await post(people.sam, '/request/fanout', OLDER);
          assert.equal(res.status, 409, res.text);
          assert.match(res.body.message, LEAVING);
        }
        assert.deepEqual(fake.did(), []);
      }
      // One that is gone holds nothing up, nor does another show's.
      await datasource.query('delete from media_episode_removal');
      await row('casey', 'removed');
      await row('casey', 'remove_pending', 77);
      assert.equal(await start(people.sam), null);
    });

  for (const [name, start] of Object.entries(ways))
    it(`reads the ledger after the pipeline took an old error back: ${name}`, async () => {
      // Asked about the show, it withdraws an error nobody is working on.
      const withdraw = async () => {
        await post(people.jo, '/request/fanout/episodes', {
          owner: 'casey',
          tmdbId: SHOW,
          episodes: [[5, 1]],
          desiredState: 'present',
        });
      };
      await row('casey', 'error');
      fake.on(JOB, async () => {
        await withdraw();
        return [404, { error: 'not deleting' }];
      });
      assert.equal(await start(people.sam), null);
    });

  it("leaves managers' calls to the older route as they are", async () => {
    await post(people.jo, '/request/fanout', {
      ...OLDER,
      owner: 'sam',
      desiredState: 'present',
    });
    await row('sam', 'remove_pending');
    const res = await post(people.jo, '/request/fanout', {
      ...OLDER,
      owner: 'sam',
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.action, 'remove');
    // In the panel they wait like everybody else.
    assert.match((await ways['take out'](people.jo)) ?? '', LEAVING);
    assert.match((await ways.show(people.jo)) ?? '', LEAVING);
  });

  it("doesn't offer it either", async () => {
    const mine = async () =>
      (await get(people.sam, LIBRARIES)).body.libraries.find(
        (l: { owner: string }) => l.owner === 'sam'
      );
    assert.equal((await mine()).canDelete, true);
    assert.equal((await mine()).canRemove, true);
    await row('casey', 'remove_pending');
    const sam = await mine();
    assert.equal(sam.canDelete, false);
    assert.equal(sam.canRemove, false);
    assert.match(sam.why, LEAVING);
    const says = await ask(people.sam);
    assert.equal(says.canDelete, false);
    assert.match(says.why, LEAVING);
  });
});

describe('how it is going', () => {
  const job = {
    state: 'deleting',
    step: 'Waiting for Plex',
    owner: 'sam',
    season: 2,
    episode: 1,
    episodes: ['S02E01', 'S02E02'],
  };
  const seen = async (who: User) => {
    const { body } = await get(who, DELETE);
    const list = await get(who, LIBRARIES);
    assert.deepEqual(list.body.job, body.job, who.username);
    return body.job;
  };

  it("is for the library's owner and managers", async () => {
    fake.on(JOB, [200, job]);
    for (const who of [people.sam, people.jo]) {
      const { season, episode, episodes, step } = await seen(who);
      assert.deepEqual(
        { season, episode, episodes, step },
        {
          season: 2,
          episode: 1,
          episodes: job.episodes,
          step: 'Waiting for Plex',
        }
      );
    }
    for (const who of [people.robin, people.casey, people.max])
      assert.equal(await seen(who), null, who.username);
  });

  it('says nothing of episodes for a whole title', async () => {
    fake.on(JOB, [200, { state: 'deleting', owner: 'sam', whole: true }]);
    const { season, episode, episodes } = await seen(people.sam);
    assert.deepEqual([season, episode, episodes], [null, null, null]);
  });

  it("holds up everything else, and isn't taken for a delete of the show", async () => {
    fake.on(JOB, [200, job]);
    const res = await post(people.sam, DELETE, { whole: false });
    assert.equal(res.status, 409, res.text);
    for (const who of [people.sam, people.robin])
      assert.equal((await post(who, ROUTE, SEASON)).status, 409);
    assert.deepEqual(fake.did(), []);
    // Sam's library keeps the rest, so Robin's isn't the last copy.
    held(['sam', 'robin']);
    const { body } = await get(people.robin, LIBRARIES);
    const robin = body.libraries.find((l: { mine: boolean }) => l.mine);
    assert.equal(robin.lastCopy, false);
    assert.equal(robin.canDelete, false);
  });
});
