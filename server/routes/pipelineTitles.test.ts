import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import type { TmdbTvDetails } from '@server/api/themoviedb/interfaces';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import type Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import { User } from '@server/entity/User';
import { levacDeletes } from '@server/lib/levacDeletes';
import { librarySources } from '@server/lib/libraryAccess';
import { rememberNoSearch } from '@server/lib/noSearch';
import { Permission } from '@server/lib/permissions';
import { pipelineSources } from '@server/lib/pipelineStatus';
import { setupTestDb } from '@server/test/db';
import {
  CONTROL_KEY,
  READ_KEY,
  plexHas,
  seedMedia,
  seedPeople,
  seedRequest,
  setupPipeline,
  type People,
} from '@server/test/pipeline';

const { fake, forget, get, post } = setupPipeline();
setupTestDb();

const SHOW = 1399;
const FILM = 603;
let people: People;
let show: Media;

Object.defineProperty(TheMovieDb.prototype, 'getTvShow', {
  get() {
    return async ({ tvId }: { tvId: number }) =>
      ({
        id: tvId,
        genres: [],
        original_language: 'en',
        keywords: { results: [] },
        external_ids: { tvdb_id: 5000 + tvId },
        seasons: [1, 2, 3].map((season_number) => ({ season_number })),
      }) as unknown as TmdbTvDetails;
  },
  set() {},
  configurable: true,
});

beforeEach(async () => {
  people = await seedPeople();
  show = await seedMedia(
    MediaType.TV,
    SHOW,
    // An ongoing show: some of it is on Plex, and there is more to come.
    MediaStatus.PARTIALLY_AVAILABLE
  );
});

/**
 * Who has the show, as the pipeline reads it from Plex: all 24 episodes in each
 * of them, unless [more] says otherwise.
 */
function held(
  has: string[],
  more: Record<string, object> = {},
  copies = has.length
) {
  const body = {
    title: 'The Show',
    copies,
    libraries: ['sam', 'robin', 'casey', 'jo'].map((owner) => ({
      owner,
      label: owner[0].toUpperCase() + owner.slice(1),
      has: has.includes(owner),
      state: 'none',
      canAdd: !has.includes(owner),
      canRemove: has.includes(owner) && has.length > 1,
      why: null,
      onlyHere: has.length === 1 && has[0] === owner ? 24 : 0,
      ...more[owner],
    })),
  };
  fake.on(`GET /api/libraries/tv/${SHOW}`, [200, body]);
  fake.on(`POST /api/libraries/tv/${SHOW}`, [200, body]);
}

const LIBRARIES = `/pipeline/title/tv/${SHOW}/libraries`;
const DELETE = `/pipeline/title/tv/${SHOW}/delete`;
const FOLLOW = `/pipeline/title/tv/${SHOW}/follow`;
const EPISODES = `/pipeline/title/tv/${SHOW}/episodes`;

interface Lib {
  owner: string;
  has: boolean;
  state: string;
  canAdd: boolean;
  canRemove: boolean;
  canDelete: boolean;
  lastCopy: boolean;
  onlyHere: number | null;
  why: string | null;
}
const libs = async (who: User, url = LIBRARIES) => {
  const res = await get(who, url);
  assert.equal(res.status, 200, res.text);
  return Object.fromEntries(
    (res.body.libraries as Lib[]).map((l) => [l.owner, l])
  );
};

describe('whose libraries have it', () => {
  it('lists every library for a manager, and only the ones they can see for others', async () => {
    held(['sam', 'jo']);
    assert.deepEqual(Object.keys(await libs(people.jo)).sort(), [
      'casey',
      'jo',
      'robin',
      'sam',
    ]);
    // Sam's library is shared with Robin; Jo's isn't, so it isn't mentioned.
    assert.deepEqual(Object.keys(await libs(people.robin)).sort(), [
      'robin',
      'sam',
    ]);
    const casey = await get(people.casey, LIBRARIES);
    assert.deepEqual(
      casey.body.libraries.map((l: Lib) => l.owner),
      ['casey']
    );
    assert.doesNotMatch(casey.text, /sam|jo\b/i);
  });

  it('lets people change their own, and managers any', async () => {
    held(['sam', 'jo']);
    const jo = await libs(people.jo);
    assert.equal(jo.robin.canAdd, true);
    assert.equal(jo.casey.canAdd, true);
    assert.equal(jo.sam.canRemove, true);
    assert.equal(jo.sam.canDelete, true);
    const robin = await libs(people.robin);
    assert.equal(robin.robin.canAdd, true);
    assert.equal(robin.sam.canRemove, false);
    assert.equal(robin.sam.canDelete, false);
    // Not in any library Casey can see: nothing to copy.
    assert.equal((await libs(people.casey)).casey.canAdd, false);
    assert.equal((await libs(people.sam)).sam.canDelete, true);
  });

  it("offers deleting the last copy to managers only, and says it's the last", async () => {
    held(['sam']);
    assert.equal((await libs(people.sam)).sam.canDelete, false);
    const jo = await libs(people.jo);
    assert.equal(jo.sam.canDelete, true);
    assert.equal(jo.sam.lastCopy, true);
    // One that is on its way out doesn't keep the title.
    held(['sam', 'robin'], { robin: { state: 'removing' } });
    assert.equal((await libs(people.sam)).sam.lastCopy, true);
  });
});

describe('copying and taking out', () => {
  it('copies a partially available show to two other people for a manager', async () => {
    held(['jo']);
    const res = await post(people.jo, LIBRARIES, {
      want: 'add',
      owners: ['robin', 'casey'],
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.results, [
      { owner: 'robin', error: null },
      { owner: 'casey', error: null },
    ]);
    assert.deepEqual(fake.sent(`POST /api/libraries/tv/${SHOW}`), [
      { owner: 'robin', want: 'add' },
      { owner: 'casey', want: 'add' },
    ]);
  });

  it('goes on with the others when one fails', async () => {
    held(['jo']);
    fake.on(`POST /api/libraries/tv/${SHOW}`, ({ body }) =>
      (body as { owner: string }).owner === 'robin'
        ? [409, { error: "Robin's disk is full." }]
        : [200, {}]
    );
    const res = await post(people.jo, LIBRARIES, {
      want: 'add',
      owners: ['robin', 'casey'],
    });
    assert.deepEqual(res.body.results, [
      { owner: 'robin', error: "Robin's disk is full." },
      { owner: 'casey', error: null },
    ]);
  });

  it("refuses to touch someone else's library for anyone but a manager", async () => {
    held(['sam', 'casey']);
    for (const who of [people.robin, people.max, people.sam])
      for (const want of ['add', 'remove']) {
        const res = await post(who, LIBRARIES, { want, owners: ['casey'] });
        assert.equal(res.status, 403);
        // Not even along with their own.
        const both = await post(who, LIBRARIES, {
          want,
          owners: [who.username, 'casey'],
        });
        assert.equal(both.status, 403);
      }
    assert.deepEqual(fake.did(), []);
  });

  it("takes a person's own library from the session, whatever else the body says", async () => {
    held(['sam']);
    const res = await post(people.robin, LIBRARIES, {
      want: 'add',
      userId: people.casey.id,
      owner: 'casey',
    });
    assert.equal(res.status, 200);
    assert.deepEqual(fake.sent(`POST /api/libraries/tv/${SHOW}`), [
      { owner: 'robin', want: 'add' },
    ]);
  });

  it("doesn't copy a title from libraries the person can't see", async () => {
    held(['jo']);
    const res = await post(people.robin, LIBRARIES, { want: 'add' });
    assert.equal(res.status, 403);
    assert.equal(res.body.message, "It isn't in a library you can see.");
    assert.deepEqual(fake.did(), []);
  });

  it('refuses bodies that are not what they should be', async () => {
    held(['jo']);
    for (const body of [
      {},
      { want: 'delete' },
      { want: 'add', owners: 'robin' },
      { want: 'add', owners: [''] },
      { want: 'add', owners: Array(51).fill('robin') },
    ])
      assert.equal((await post(people.jo, LIBRARIES, body)).status, 400);
    assert.deepEqual(fake.did(), []);
  });
});

describe('taking out, and the last copy', () => {
  const POST = `POST /api/libraries/tv/${SHOW}`;
  const JOB = `GET /api/title/tv/${SHOW}/delete`;
  const takeOut = async (who: User, owners?: string[]) => {
    const res = await post(who, LIBRARIES, { want: 'remove', owners });
    assert.equal(res.status, 200, res.text);
    return Object.fromEntries(
      res.body.results.map((r: { owner: string; error: string | null }) => [
        r.owner,
        r.error,
      ])
    ) as Record<string, string | null>;
  };

  it('takes out a copy while another library keeps its own', async () => {
    held(['sam', 'robin']);
    assert.equal((await libs(people.sam)).sam.canRemove, true);
    assert.deepEqual(await takeOut(people.sam), { sam: null });
    assert.deepEqual(fake.sent(POST), [{ owner: 'sam', want: 'remove' }]);
    // Read afresh, not from what the page saw.
    assert.ok(
      fake.calls.some((c) => c.path === `/api/libraries/tv/${SHOW}?fresh=1`)
    );
  });

  it('never takes out the only copy, not even for a manager', async () => {
    // Even if the pipeline says it can be.
    held(['sam'], { sam: { canRemove: true } });
    for (const who of [people.sam, people.jo]) {
      const { sam } = await libs(who);
      assert.equal(sam.canRemove, false);
      assert.equal(sam.lastCopy, true);
      assert.match((await takeOut(who, ['sam'])).sam ?? '', /only copy/);
    }
    assert.deepEqual(fake.did(), []);
  });

  it("doesn't count a copy that is on its way out", async () => {
    // The pipeline does count it, and offers to take out the other one too.
    held(['sam', 'robin'], {
      robin: { state: 'removing', canRemove: false },
      sam: { canRemove: true },
    });
    const { sam } = await libs(people.sam);
    assert.equal(sam.canRemove, false);
    assert.equal(sam.lastCopy, true);
    assert.match((await takeOut(people.sam)).sam ?? '', /only copy/);
    assert.match((await takeOut(people.jo, ['sam'])).sam ?? '', /only copy/);
    assert.deepEqual(fake.did(), []);
  });

  it('waits while a copy is being deleted, before the ledger shows it', async () => {
    held(['sam', 'robin', 'casey']);
    fake.on(JOB, [200, { state: 'deleting', whole: false, owner: 'robin' }]);
    for (const l of Object.values(await libs(people.jo)))
      assert.equal(l.canRemove, false, l.owner);
    for (const who of [people.sam, people.jo])
      assert.match(
        (await takeOut(who, ['sam'])).sam ?? '',
        /being deleted right now/
      );
    // With only the two of them, Sam's is the last one already.
    held(['sam', 'robin']);
    assert.equal((await libs(people.sam)).sam.lastCopy, true);
    assert.equal((await libs(people.jo)).sam.lastCopy, true);
    assert.ok((await takeOut(people.sam)).sam);
    assert.deepEqual(fake.did(), []);
    // One that has ended holds nothing up.
    fake.on(JOB, [200, { state: 'failed', whole: false, owner: 'robin' }]);
    assert.deepEqual(await takeOut(people.sam), { sam: null });
  });

  it("refuses when it can't be sure who has it", async () => {
    held(['sam', 'robin']);
    fake.on(JOB, [500, {}]);
    assert.match((await takeOut(people.sam)).sam ?? '', /nothing was taken/);
    fake.on(JOB, [404, { error: 'not deleting' }]);
    // It counts fewer copies than it lists.
    held(['sam', 'robin'], {}, 1);
    assert.match((await takeOut(people.sam)).sam ?? '', /nothing was taken/);
    fake.on(`GET /api/libraries/tv/${SHOW}`, [500, {}]);
    const res = await post(people.sam, LIBRARIES, { want: 'remove' });
    assert.equal(res.status, 503);
    assert.deepEqual(fake.did(), []);
  });

  it('leaves one copy when a call names every library that has it', async () => {
    held(['sam', 'robin', 'casey']);
    const all = await takeOut(people.jo, ['sam', 'robin', 'casey']);
    assert.equal(all.sam, null);
    // Which episodes these two hold may have changed with that.
    assert.match(all.robin ?? '', /being taken out right now/);
    assert.match(all.casey ?? '', /being taken out right now/);
    assert.deepEqual(fake.sent(POST), [{ owner: 'sam', want: 'remove' }]);
  });

  it('counts a copy it could not take out, unless that may still go through', async () => {
    held(['sam', 'robin']);
    const samGets = (reply: [number, unknown]) =>
      fake.on(POST, ({ body }) =>
        (body as { owner: string }).owner === 'sam' ? reply : [200, {}]
      );
    samGets([409, { error: 'A new episode came in a moment ago.' }]);
    assert.deepEqual(await takeOut(people.jo, ['sam', 'robin']), {
      sam: 'A new episode came in a moment ago.',
      robin: null,
    });
    fake.calls = [];
    samGets([504, {}]);
    const unsure = await takeOut(people.jo, ['sam', 'robin']);
    assert.ok(unsure.sam);
    assert.match(unsure.robin ?? '', /only copy/);
    assert.deepEqual(fake.sent(POST), [{ owner: 'sam', want: 'remove' }]);
  });

  it('lets only one of two people at once take out the second-last copy', async () => {
    const leaving = new Set<string>();
    fake.on(`GET /api/libraries/tv/${SHOW}`, () => [
      200,
      {
        copies: 2,
        libraries: ['sam', 'casey'].map((owner) => ({
          owner,
          has: true,
          state: leaving.has(owner) ? 'removing' : 'none',
          canRemove: true,
          onlyHere: 0,
        })),
      },
    ]);
    fake.on(POST, ({ body }) => {
      leaving.add((body as { owner: string }).owner);
      return [200, {}];
    });
    const both = await Promise.all([
      takeOut(people.sam),
      takeOut(people.casey),
    ]);
    assert.equal(
      both.flatMap((r) => Object.values(r)).filter((e) => e === null).length,
      1
    );
    assert.equal(fake.sent(POST).length, 1);
  });
});

describe('copying before the pipeline can do it', () => {
  const FILM_LIBRARIES = `/pipeline/title/movie/${FILM}/libraries`;
  beforeEach(async () => {
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    await seedMedia(MediaType.MOVIE, FILM, MediaStatus.AVAILABLE);
  });
  const ledger = () =>
    datasource.query(
      'select owner, status, source from media_fanout_intent order by owner'
    );

  it('uses the copy worker, for a partially available show and two people', async () => {
    plexHas([{ owner: 'jo', type: MediaType.TV, tmdbId: SHOW }]);
    const before = await libs(people.jo);
    assert.equal(before.jo.has, true);
    assert.equal(before.jo.canRemove, false);
    assert.equal(before.jo.canDelete, false);
    assert.equal(before.robin.canAdd, true);
    const res = await post(people.jo, LIBRARIES, {
      want: 'add',
      owners: ['robin', 'casey'],
    });
    assert.deepEqual(
      res.body.results.map((r: { error: unknown }) => r.error),
      [null, null]
    );
    assert.deepEqual(
      (await ledger()).map((r: { owner: string; status: string }) => [
        r.owner,
        r.status,
      ]),
      [
        ['casey', 'pending'],
        ['robin', 'pending'],
      ]
    );
    const now = await libs(people.jo);
    assert.equal(now.robin.state, 'adding');
    assert.equal(now.casey.state, 'adding');
  });

  it("holds the same line on other people's libraries and unseen titles", async () => {
    plexHas([{ owner: 'jo', type: MediaType.TV, tmdbId: SHOW }]);
    for (const res of [
      await post(people.robin, LIBRARIES, { want: 'add', owners: ['casey'] }),
      await post(people.robin, LIBRARIES, { want: 'add' }),
      // The older route the pages used before.
      await post(people.robin, '/request/fanout', {
        mediaType: 'tv',
        tmdbId: SHOW,
      }),
      await post(people.robin, '/request/fanout', {
        mediaType: 'tv',
        tmdbId: SHOW,
        owner: 'casey',
      }),
      await post(people.max, '/request/fanout', {
        mediaType: 'tv',
        tmdbId: SHOW,
        owner: 'casey',
      }),
    ])
      assert.equal(res.status, 403, res.text);
    plexHas([{ owner: 'sam', type: MediaType.TV, tmdbId: SHOW }]);
    const own = await post(people.robin, LIBRARIES, { want: 'add' });
    assert.deepEqual(own.body.results, [{ owner: 'robin', error: null }]);
  });

  it('takes out a copy that is not the only one', async () => {
    plexHas([
      { owner: 'jo', type: MediaType.MOVIE, tmdbId: FILM },
      { owner: 'robin', type: MediaType.MOVIE, tmdbId: FILM },
    ]);
    const res = await post(people.robin, FILM_LIBRARIES, { want: 'remove' });
    assert.deepEqual(res.body.results, [{ owner: 'robin', error: null }]);
    plexHas([{ owner: 'jo', type: MediaType.MOVIE, tmdbId: FILM }]);
    const last = await post(people.jo, FILM_LIBRARIES, { want: 'remove' });
    assert.match(last.body.results[0].error, /only copy/);
  });

  const both = () =>
    plexHas([
      { owner: 'casey', type: MediaType.MOVIE, tmdbId: FILM },
      { owner: 'robin', type: MediaType.MOVIE, tmdbId: FILM },
    ]);
  const FANOUT = { mediaType: 'movie', tmdbId: FILM };

  it("doesn't take out the last copy while the other one is going", async () => {
    both();
    const first = await post(people.robin, FILM_LIBRARIES, { want: 'remove' });
    assert.deepEqual(first.body.results, [{ owner: 'robin', error: null }]);
    // Plex still shows both.
    const { casey } = await libs(people.casey, FILM_LIBRARIES);
    assert.equal(casey.canRemove, false);
    assert.equal(casey.lastCopy, true);
    for (const who of [people.casey, people.jo]) {
      const res = await post(who, FILM_LIBRARIES, {
        want: 'remove',
        owners: ['casey'],
      });
      assert.match(res.body.results[0].error, /only copy/);
    }
    assert.deepEqual(
      (await ledger()).map((r: { owner: string }) => r.owner),
      ['robin']
    );
  });

  it('leaves one copy when a call names both', async () => {
    both();
    const res = await post(people.jo, FILM_LIBRARIES, {
      want: 'remove',
      owners: ['robin', 'casey'],
    });
    assert.equal(res.body.results[0].error, null);
    assert.match(res.body.results[1].error, /only copy/);
  });

  it('reads Plex again rather than trust the list it has', async () => {
    plexHas([{ owner: 'casey', type: MediaType.MOVIE, tmdbId: FILM }]);
    const later = librarySources.loadIndex;
    both();
    await libs(people.casey, FILM_LIBRARIES);
    // Robin's copy went some other way since.
    librarySources.loadIndex = later;
    const res = await post(people.casey, FILM_LIBRARIES, { want: 'remove' });
    assert.match(res.body.results[0].error, /only copy/);
    librarySources.loadIndex = async () => {
      throw new Error('down');
    };
    const unread = await post(people.casey, FILM_LIBRARIES, { want: 'remove' });
    assert.equal(unread.status, 503);
    assert.deepEqual(await ledger(), []);
  });

  it('asks a pipeline that can delete but not copy whether it is deleting', async () => {
    fake.reset(['delete']);
    pipelineSources.config = () => ({
      url: fake.url,
      key: READ_KEY,
      controlKey: CONTROL_KEY,
    });
    forget();
    both();
    for (const reply of [
      [200, { state: 'deleting', whole: false, owner: 'robin' }],
      [500, {}],
    ] as [number, unknown][]) {
      fake.on(`GET /api/title/movie/${FILM}/delete`, reply);
      const res = await post(people.casey, FILM_LIBRARIES, { want: 'remove' });
      assert.ok(res.body.results[0].error);
    }
    assert.deepEqual(await ledger(), []);
  });

  it('holds the older route to the same rule', async () => {
    plexHas([{ owner: 'casey', type: MediaType.MOVIE, tmdbId: FILM }]);
    const mine = (desiredState?: string) =>
      post(people.casey, '/request/fanout', { ...FANOUT, desiredState });
    assert.equal((await mine('present')).status, 200);
    // An explicit removal, a toggle, and a toggle that retries a failed removal.
    for (const [status, was, desiredState] of [
      ['fulfilled', 'present', 'absent'],
      ['fulfilled', 'present', undefined],
      ['error', 'absent', undefined],
    ]) {
      await datasource.query(
        'update media_fanout_intent set status = ?, desiredState = ?',
        [status, was]
      );
      const res = await mine(desiredState);
      assert.equal(res.status, 403, res.text);
      assert.match(res.body.message, /only copy/);
      assert.equal((await ledger())[0].status, status);
    }
    both();
    await datasource.query("update media_fanout_intent set status = 'error'");
    const res = await mine();
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.desiredState, 'absent');
    assert.equal(res.body.action, 'remove');
    assert.equal((await ledger())[0].status, 'remove_pending');
  });

  it('does what it checked on the older route, whatever happens meanwhile', async () => {
    both();
    const mine = () => post(people.casey, '/request/fanout', FANOUT);
    const set = (status: string) =>
      datasource.query('update media_fanout_intent set status = ?', [status]);
    assert.equal((await mine()).body.action, 'add');
    await set('fulfilled');
    // The worker writes to the ledger while Plex is being read for the check:
    // deciding again afterwards would turn this removal into a copy.
    const load = librarySources.loadIndex;
    librarySources.loadIndex = async () => {
      await set('error');
      return load();
    };
    const res = await mine();
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.action, 'remove');
    assert.equal(res.body.desiredState, 'absent');
    assert.equal((await ledger())[0].status, 'remove_pending');
  });

  it("takes out no show: it can't tell which episodes the others have", async () => {
    plexHas([
      { owner: 'casey', type: MediaType.TV, tmdbId: SHOW },
      { owner: 'robin', type: MediaType.TV, tmdbId: SHOW },
    ]);
    for (const who of [people.casey, people.jo]) {
      const { casey } = await libs(who);
      assert.equal(casey.onlyHere, null);
      assert.equal(casey.canRemove, false);
      assert.match(casey.why ?? '', /Couldn't check which episodes/);
      const res = await post(who, LIBRARIES, {
        want: 'remove',
        owners: ['casey'],
      });
      assert.match(res.body.results[0].error, /Couldn't check which episodes/);
    }
    const show = { mediaType: 'tv', tmdbId: SHOW };
    await post(people.casey, '/request/fanout', {
      ...show,
      desiredState: 'present',
    });
    const older = await post(people.casey, '/request/fanout', {
      ...show,
      desiredState: 'absent',
    });
    assert.equal(older.status, 409, older.text);
    assert.match(older.body.message, /Couldn't check which episodes/);
    assert.equal((await ledger())[0].status, 'pending');
  });

  it("answers the pipeline's own calls there while it takes a copy out", async () => {
    // It asks with the admin key in the middle of our call: nothing may wait for the other.
    fake.reset();
    pipelineSources.config = () => ({
      url: fake.url,
      key: READ_KEY,
      controlKey: CONTROL_KEY,
    });
    forget();
    held(['robin', 'casey']);
    fake.on(`POST /api/libraries/tv/${SHOW}`, async ({ body }) => {
      const { owner } = body as { owner: string };
      for (const desiredState of ['present', 'absent']) {
        const res = await post(people.jo, '/request/fanout', {
          mediaType: 'tv',
          tmdbId: SHOW,
          owner,
          desiredState,
        });
        assert.equal(res.status, 200, res.text);
      }
      return [200, {}];
    });
    const res = await post(people.robin, LIBRARIES, { want: 'remove' });
    assert.deepEqual(res.body.results, [{ owner: 'robin', error: null }]);
    assert.equal((await ledger())[0].status, 'remove_pending');
  });

  it('says so when Plex cannot be read', async () => {
    librarySources.loadIndex = async () => {
      throw new Error('down');
    };
    forget();
    const res = await get(people.jo, LIBRARIES);
    assert.equal(res.status, 503);
    assert.match(res.body.message, /Plex libraries/);
  });
});

describe('deleting', () => {
  beforeEach(() =>
    fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => [
      202,
      { state: 'deleting', whole: false, ...(body as object) },
    ])
  );
  const deleted = () => fake.sent(`POST /api/title/tv/${SHOW}/delete`);

  it('takes it from their own library while another keeps it', async () => {
    held(['sam', 'jo']);
    const res = await post(people.sam, DELETE, { whole: false });
    assert.equal(res.status, 202, res.text);
    assert.equal(res.body.state, 'deleting');
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: false }]);
    // Read afresh, not from what the page saw.
    assert.ok(
      fake.calls.some((c) => c.path === `/api/libraries/tv/${SHOW}?fresh=1`)
    );
  });

  it('refuses the last copy to anyone but a manager', async () => {
    held(['sam']);
    for (const whole of [true, false]) {
      const res = await post(people.sam, DELETE, { whole });
      assert.equal(res.status, 403);
      assert.match(res.body.message, /only copy/);
    }
    assert.deepEqual(deleted(), []);
    const res = await post(people.jo, DELETE, { whole: true, owner: 'sam' });
    assert.equal(res.status, 202);
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: true }]);
  });

  it("never touches someone else's library for anyone but a manager", async () => {
    held(['sam', 'jo']);
    for (const who of [people.robin, people.max, people.casey]) {
      const res = await post(who, DELETE, { whole: false, owner: 'sam' });
      assert.equal(res.status, 403);
    }
    assert.deepEqual(deleted(), []);
  });

  it('refuses when what the person agreed to is no longer true', async () => {
    held(['sam']);
    let res = await post(people.jo, DELETE, { whole: false, owner: 'sam' });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /Nothing was deleted/);
    held(['sam', 'robin']);
    res = await post(people.jo, DELETE, { whole: true, owner: 'sam' });
    assert.equal(res.status, 409);
    // The other copy is being taken out: this one is the last.
    held(['sam', 'robin'], { robin: { state: 'removing' } });
    res = await post(people.jo, DELETE, { whole: false, owner: 'sam' });
    assert.equal(res.status, 409);
    held(['robin']);
    res = await post(people.jo, DELETE, { whole: false, owner: 'sam' });
    assert.equal(res.status, 409);
    assert.deepEqual(deleted(), []);
  });

  it('passes on why the pipeline refused', async () => {
    held(['sam']);
    const error = 'Another library has it now, so nothing was deleted.';
    fake.on(`POST /api/title/tv/${SHOW}/delete`, [409, { error }]);
    const res = await post(people.jo, DELETE, { whole: true, owner: 'sam' });
    assert.equal(res.status, 409);
    assert.equal(res.body.message, error);
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: true }]);
  });

  it("refuses when it can't be sure who has it", async () => {
    // It counts more copies than it lists.
    held(['sam', 'jo'], {}, 3);
    assert.equal((await post(people.jo, DELETE, { whole: false })).status, 503);
    for (const reply of [
      [500, {}],
      [200, {}],
      [200, { libraries: null }],
      [200, { libraries: [{ owner: 'sam', has: true }] }],
    ] as [number, unknown][]) {
      fake.on(`GET /api/libraries/tv/${SHOW}`, reply);
      const res = await post(people.jo, DELETE, { whole: true, owner: 'sam' });
      assert.equal(res.status, 503);
      assert.match(res.body.message, /nothing was deleted/);
    }
    assert.deepEqual(deleted(), []);
  });

  it('lets only one of two people deleting at once take the second-last copy', async () => {
    let has = ['sam', 'casey'];
    fake.on(`GET /api/libraries/tv/${SHOW}`, () => [
      200,
      {
        copies: has.length,
        libraries: has.map((owner) => ({
          owner,
          has: true,
          state: 'none',
          onlyHere: has.length > 1 ? 0 : 24,
        })),
      },
    ]);
    fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => {
      const { owner } = body as { owner: string };
      has = has.filter((o) => o !== owner);
      return [202, { state: 'deleting', whole: false, owner }];
    });
    const both = await Promise.all([
      post(people.sam, DELETE, { whole: false }),
      post(people.casey, DELETE, { whole: false }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [202, 403]);
    assert.equal(deleted().length, 1);
  });

  it("waits for another library's delete, and for word of one", async () => {
    held(['sam', 'robin']);
    const JOB = `GET /api/title/tv/${SHOW}/delete`;
    fake.on(JOB, [200, { state: 'deleting', whole: false, owner: 'robin' }]);
    assert.equal(
      (await post(people.sam, DELETE, { whole: false })).status,
      409
    );
    fake.on(JOB, [500, {}]);
    assert.equal(
      (await post(people.sam, DELETE, { whole: false })).status,
      503
    );
    assert.deepEqual(deleted(), []);
    // Pressed twice: it's this one that is being deleted.
    fake.on(JOB, [200, { state: 'deleting', whole: false, owner: 'sam' }]);
    assert.equal(
      (await post(people.sam, DELETE, { whole: false })).status,
      202
    );
  });

  it('needs to be told whether the files go too', async () => {
    held(['sam', 'jo']);
    assert.equal((await post(people.sam, DELETE, {})).status, 400);
    assert.equal((await post(people.sam, DELETE, { whole: 'no' })).status, 400);
  });

  it("isn't there without a control key", async () => {
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    assert.equal((await post(people.jo, DELETE, { whole: true })).status, 404);
  });
});

describe('deleting the last copy in your own library', () => {
  const usual = levacDeletes.file;
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'levac-deletes-'));
  });
  after(async () => {
    levacDeletes.file = usual;
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(async () => {
    levacDeletes.file = path.join(dir, 'levac-deletes.json');
    await list('{"ownLastCopy": ["Sam"]}');
    fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => [
      202,
      { state: 'deleting', ...(body as object) },
    ]);
  });
  const list = (text: string) => writeFile(levacDeletes.file, text);
  const deleted = () => fake.sent(`POST /api/title/tv/${SHOW}/delete`);

  /** Presses Delete the way the listing says to; both must give the same answer. */
  async function agree(who: User, owner: string, allowed: boolean) {
    const line = (await libs(who))[owner];
    assert.equal(!!line?.canDelete, allowed, `${who.username}: ${owner}`);
    fake.calls = [];
    const own = who.username === owner;
    const res = await post(who, DELETE, {
      whole: line?.lastCopy ?? true,
      ...(own ? {} : { owner }),
    });
    assert.equal(res.status === 202, allowed, res.text);
    assert.deepEqual(
      deleted(),
      allowed ? [{ owner, whole: line.lastCopy }] : []
    );
    return res;
  }

  it('is for the owners the list names', async () => {
    held(['sam']);
    assert.equal((await libs(people.sam)).sam.lastCopy, true);
    await agree(people.sam, 'sam', true);
    // Naming themselves is the same.
    fake.calls = [];
    const res = await post(people.sam, DELETE, { whole: true, owner: 'Sam' });
    assert.equal(res.status, 202, res.text);
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: true }]);
    // Not when others have it: then only their own copy goes.
    held(['sam', 'jo']);
    await agree(people.sam, 'sam', true);
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: false }]);
  });

  it('refuses the owners it does not name', async () => {
    held(['robin']);
    const res = await agree(people.robin, 'robin', false);
    assert.equal(res.status, 403);
    assert.match(res.body.message, /only copy/);
  });

  it('refuses unless they were told that the files go', async () => {
    held(['sam']);
    const res = await post(people.sam, DELETE, { whole: false });
    assert.equal(res.status, 409);
    assert.match(res.body.message, /Nothing was deleted/);
    // Left out, the request itself is wrong.
    assert.equal((await post(people.sam, DELETE, {})).status, 400);
    // Told that they would, but somebody else has it by now.
    held(['sam', 'jo']);
    assert.equal((await post(people.sam, DELETE, { whole: true })).status, 409);
    assert.deepEqual(deleted(), []);
  });

  it("gives nothing on anybody else's library", async () => {
    await list('{"ownLastCopy": ["sam", "robin", "jo"]}');
    // Robin's library can see Sam's; both are named, and so is Jo.
    held(['sam']);
    assert.equal((await agree(people.robin, 'sam', false)).status, 403);
    for (const whole of [true, false]) {
      // Without naming a library it's their own, which doesn't have it.
      const res = await post(people.robin, DELETE, { whole });
      assert.equal(res.status, 409);
      assert.match(res.body.message, /isn't in that library/);
      assert.deepEqual(fake.did(), []);
    }
    held(['jo']);
    assert.equal((await agree(people.sam, 'jo', false)).status, 403);
    held(['sam', 'jo']);
    assert.equal((await agree(people.robin, 'sam', false)).status, 403);
  });

  it('means nobody without a list, or with a broken one', async () => {
    held(['sam']);
    for (const text of [
      '',
      '{"ownLastCopy": ["sam"]',
      'null',
      '["sam"]',
      '{}',
      '{"ownLastCopy": "sam"}',
      '{"ownLastCopy": {"sam": true}}',
      '{"ownLastCopy": ["sam", 7]}',
      '{"ownLastCopy": []}',
      '{"ownLastCopy": ["", "*", "samantha"]}',
    ]) {
      await list(text);
      assert.equal((await agree(people.sam, 'sam', false)).status, 403, text);
    }
    await rm(levacDeletes.file);
    assert.equal((await agree(people.sam, 'sam', false)).status, 403);
    // A folder in its place can't be read.
    levacDeletes.file = dir;
    assert.equal((await agree(people.sam, 'sam', false)).status, 403);
  });

  it('counts an edit at once', async () => {
    held(['sam']);
    await list('{"ownLastCopy": []}');
    await agree(people.sam, 'sam', false);
    await list('{"ownLastCopy": [" SAM "]}');
    await agree(people.sam, 'sam', true);
    await list('{"ownLastCopy": []}');
    await agree(people.sam, 'sam', false);
  });

  it('changes nothing for managers', async () => {
    for (const text of ['{"ownLastCopy": ["sam"]}', '{}']) {
      await list(text);
      held(['sam']);
      await agree(people.jo, 'sam', true);
      held(['jo']);
      await agree(people.jo, 'jo', true);
      held(['sam', 'robin']);
      await agree(people.jo, 'robin', true);
    }
  });

  it('waits while the title is moving', async () => {
    // Robin's copy is being made from this one, or is on its way out.
    for (const [has, state] of [
      [['sam'], 'adding'],
      [['sam', 'robin'], 'removing'],
    ] as const) {
      held([...has], { robin: { state } });
      const res = await agree(people.sam, 'sam', false);
      assert.equal(res.status, 409, state);
      assert.match(res.body.message, /nothing was deleted/);
    }
    held(['sam']);
    fake.on(`GET /api/title/tv/${SHOW}/delete`, [
      200,
      { state: 'deleting', whole: false, owner: 'robin' },
    ]);
    assert.equal((await agree(people.sam, 'sam', false)).status, 409);
  });

  it('still never takes the last copy out', async () => {
    held(['sam'], { sam: { canRemove: true } });
    assert.equal((await libs(people.sam)).sam.canRemove, false);
    const res = await post(people.sam, LIBRARIES, { want: 'remove' });
    assert.match(res.body.results[0].error, /only copy.*Delete it instead/);
    assert.deepEqual(fake.did(), []);
  });
});

describe('episodes that only one library has', () => {
  const usual = levacDeletes.file;
  let dir: string;
  before(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'levac-deletes-'));
    levacDeletes.file = path.join(dir, 'levac-deletes.json');
    // Robin's is a library that may not delete last copies.
    await writeFile(levacDeletes.file, '{"ownLastCopy": ["sam"]}');
  });
  after(async () => {
    levacDeletes.file = usual;
    await rm(dir, { recursive: true, force: true });
  });
  beforeEach(() =>
    fake.on(`POST /api/title/tv/${SHOW}/delete`, ({ body }) => [
      202,
      { state: 'deleting', ...(body as object) },
    ])
  );
  const deleted = () => fake.sent(`POST /api/title/tv/${SHOW}/delete`);
  const takeOut = async (who: User, ...owners: string[]) =>
    (await post(who, LIBRARIES, { want: 'remove', owners })).body.results as {
      owner: string;
      error: string | null;
    }[];
  /** Jo's library has a few episodes; [owner] has those and 12 more. */
  const partly = (owner: string, onlyHere: unknown = 12) =>
    held([owner, 'jo'], { [owner]: { onlyHere } });

  it('makes it the last copy, which its owner may delete', async () => {
    partly('sam');
    const { sam } = await libs(people.sam);
    assert.equal(sam.lastCopy, true);
    assert.equal(sam.onlyHere, 12);
    assert.equal(sam.canRemove, false);
    assert.equal(sam.canDelete, true);
    assert.equal(sam.why, 'Only this library has 12 of its episodes.');
    const [out] = await takeOut(people.sam, 'sam');
    assert.match(out.error ?? '', /12 of its episodes.*Delete it instead/);
    assert.deepEqual(fake.did(), []);
    // Told that another library keeps it all: nothing goes.
    const wrong = await post(people.sam, DELETE, { whole: false });
    assert.equal(wrong.status, 409);
    assert.match(
      wrong.body.message,
      /12 of its episodes.*Nothing was deleted: check and try again/
    );
    assert.deepEqual(deleted(), []);
    const res = await post(people.sam, DELETE, { whole: true });
    assert.equal(res.status, 202, res.text);
    assert.deepEqual(deleted(), [{ owner: 'sam', whole: true }]);
  });

  it("isn't the last copy where others have all of it", async () => {
    // Sam has more than Jo, so Jo's few are all in Sam's too.
    partly('sam');
    const { jo } = await libs(people.jo);
    assert.equal(jo.lastCopy, false);
    assert.equal(jo.onlyHere, 0);
    assert.equal(jo.canRemove, true);
    assert.equal((await post(people.jo, DELETE, { whole: true })).status, 409);
    assert.equal((await post(people.jo, DELETE, { whole: false })).status, 202);
    assert.deepEqual(deleted(), [{ owner: 'jo', whole: false }]);
  });

  it('refuses an owner who may not delete last copies', async () => {
    partly('robin', 1);
    const { robin } = await libs(people.robin);
    assert.equal(robin.lastCopy, true);
    assert.equal(robin.onlyHere, 1);
    assert.equal(robin.canRemove, false);
    assert.equal(robin.canDelete, false);
    for (const whole of [true, false]) {
      const res = await post(people.robin, DELETE, { whole });
      assert.equal(res.status, 403);
      assert.match(res.body.message, /1 of its episodes.*manages requests/);
    }
    const [out] = await takeOut(people.robin, 'robin');
    assert.match(out.error ?? '', /1 of its episodes.*manages requests/);
    assert.deepEqual(fake.did(), []);
    // With nothing of its own in it, it's an ordinary copy.
    partly('robin', 0);
    assert.equal((await libs(people.robin)).robin.canDelete, true);
    const res = await post(people.robin, DELETE, { whole: false });
    assert.equal(res.status, 202, res.text);
  });

  it('lets a manager delete it, told that it is the last, not take it out', async () => {
    partly('robin');
    const { robin } = await libs(people.jo);
    assert.equal(robin.lastCopy, true);
    assert.equal(robin.canRemove, false);
    assert.equal(robin.canDelete, true);
    const [out] = await takeOut(people.jo, 'robin');
    assert.match(out.error ?? '', /Delete it instead/);
    const ask = (whole: boolean) =>
      post(people.jo, DELETE, { whole, owner: 'robin' });
    assert.equal((await ask(false)).status, 409);
    assert.deepEqual(fake.did(), []);
    assert.equal((await ask(true)).status, 202);
    assert.deepEqual(deleted(), [{ owner: 'robin', whole: true }]);
  });

  it("tells it only to those who may know it's the last copy", async () => {
    partly('sam');
    const { sam } = await libs(people.robin);
    assert.equal(sam.has, true);
    assert.equal(sam.lastCopy, false);
    assert.equal(sam.onlyHere, null);
    assert.equal(sam.why, null);
  });

  it("takes nothing out and deletes nothing while they can't be counted", async () => {
    for (const has of [['sam', 'jo'], ['sam']])
      // Undefined is left out of the JSON: a pipeline from before this.
      for (const onlyHere of [null, undefined, '3', -1, 1.5]) {
        held(has, { sam: { onlyHere, canRemove: true } });
        for (const who of [people.sam, people.jo]) {
          const { sam } = await libs(who);
          assert.equal(sam.onlyHere, null);
          assert.equal(sam.canRemove, false);
          assert.equal(sam.canDelete, false);
          assert.match(sam.why ?? '', /Couldn't check which episodes/);
          const [out] = await takeOut(who, 'sam');
          assert.match(out.error ?? '', /Couldn't check which episodes/);
          for (const whole of [true, false]) {
            const res = await post(who, DELETE, { whole, owner: 'sam' });
            assert.equal(res.status, 503);
            assert.match(res.body.message, /Couldn't check which episodes/);
          }
        }
      }
    assert.deepEqual(fake.did(), []);
    // Copying it in needs no count.
    held(['sam'], { sam: { onlyHere: null } });
    const res = await post(people.robin, LIBRARIES, { want: 'add' });
    assert.deepEqual(res.body.results, [{ owner: 'robin', error: null }]);
  });

  it("doesn't take out two libraries that keep each other's episodes", async () => {
    // Every episode is in two of the three, so none has one to itself.
    const three = ['sam', 'robin', 'jo'];
    held(three);
    const both = await takeOut(people.jo, 'sam', 'robin');
    assert.equal(both[0].error, null);
    assert.match(both[1].error ?? '', /being taken out right now/);
    assert.deepEqual(fake.sent(`POST /api/libraries/tv/${SHOW}`), [
      { owner: 'sam', want: 'remove' },
    ]);
    // The same in a call of its own while the first is on its way out.
    fake.calls = [];
    held(three, { sam: { state: 'removing' } });
    const { robin } = await libs(people.jo);
    assert.equal(robin.canRemove, false);
    assert.equal(robin.canDelete, false);
    const [later] = await takeOut(people.jo, 'robin');
    assert.match(later.error ?? '', /being taken out right now/);
    for (const whole of [true, false]) {
      const res = await post(people.jo, DELETE, { whole, owner: 'robin' });
      assert.equal(res.status, 409);
    }
    assert.deepEqual(fake.did(), []);
    // One that was refused is still there, so the next may go.
    held(three);
    fake.on(`POST /api/libraries/tv/${SHOW}`, ({ body }) =>
      (body as { owner: string }).owner === 'sam'
        ? [409, { error: 'Not now.' }]
        : [200, {}]
    );
    assert.deepEqual(await takeOut(people.jo, 'sam', 'robin'), [
      { owner: 'sam', error: 'Not now.' },
      { owner: 'robin', error: null },
    ]);
  });

  it('leaves movies as they were, whatever the count says', async () => {
    const at = `/api/libraries/movie/${FILM}`;
    const film = (onlyHere: unknown, ...has: string[]) => {
      const libraries = has.map((owner) => ({
        owner,
        has: true,
        canRemove: has.length > 1,
        onlyHere,
      }));
      fake.on(`GET ${at}`, [200, { copies: has.length, libraries }]);
      fake.on(`POST ${at}`, [200, {}]);
    };
    const url = `/pipeline/title/movie/${FILM}`;
    for (const onlyHere of [undefined, null, 0, 5]) {
      film(onlyHere, 'sam', 'robin', 'jo');
      const { sam } = await libs(people.sam, `${url}/libraries`);
      assert.equal(sam.lastCopy, false);
      assert.equal(sam.onlyHere, 0);
      assert.equal(sam.canRemove, true);
      // Two of three in one call, as before.
      const res = await post(people.jo, `${url}/libraries`, {
        want: 'remove',
        owners: ['sam', 'robin', 'jo'],
      });
      const errors = res.body.results.map((x: { error: string }) => x.error);
      assert.deepEqual(errors.slice(0, 2), [null, null]);
      assert.match(errors[2], /only copy/);
      film(onlyHere, 'robin');
      const last = (await libs(people.robin, `${url}/libraries`)).robin;
      assert.equal(last.lastCopy, true);
      assert.equal(last.onlyHere, 0);
      assert.equal(last.canDelete, false);
    }
  });
});

describe('tracking new episodes', () => {
  beforeEach(() => {
    fake.on('GET /api/libraries', [
      200,
      {
        titles: [{ type: 'tv', tmdb: SHOW, owners: ['sam'], follow: 'off' }],
      },
    ]);
    fake.on(`POST /api/title/tv/${SHOW}/follow`, [200, { follow: 'on' }]);
    held(['sam']);
  });

  it("is for managers and the owner of a library it's in", async () => {
    for (const [who, follow, status] of [
      [people.sam, 'off', 200],
      [people.jo, 'off', 200],
      [people.robin, null, 403],
      [people.casey, null, 403],
      [people.max, null, 403],
    ] as const) {
      fake.calls = [];
      assert.equal((await get(who, FOLLOW)).body.follow, follow, who.username);
      const res = await post(who, FOLLOW, { follow: true });
      assert.equal(res.status, status, who.username);
      assert.deepEqual(
        fake.sent(`POST /api/title/tv/${SHOW}/follow`),
        status === 200
          ? [
              who.username === 'sam'
                ? { follow: true, owner: 'sam' }
                : { follow: true },
            ]
          : []
      );
    }
    assert.equal(
      (await post(people.sam, FOLLOW, { follow: 'yes' })).status,
      400
    );
  });
});

describe('episodes', () => {
  const answer = {
    owner: 'sam',
    seasons: [
      {
        season: 1,
        whole: false,
        packOnly: false,
        episodes: [
          { episode: 1, aired: true, state: 'plex' },
          { episode: 2, aired: true, state: 'none' },
        ],
      },
      {
        season: 2,
        whole: false,
        packOnly: false,
        episodes: [{ episode: 1, aired: true, state: 'none' }],
      },
    ],
  };
  const ROUTE = `POST /api/title/tv/${SHOW}/episodes`;
  const requests = () =>
    getRepository(MediaRequest).find({ order: { id: 'ASC' } });

  beforeEach(() => {
    fake.on(`GET /api/title/tv/${SHOW}/episodes`, [200, answer]);
    fake.on(ROUTE, [200, answer]);
  });

  it("asks as the person logged in, and says what's next", async () => {
    await seedRequest(show, people.sam, { seasons: [1] });
    const res = await get(people.sam, EPISODES);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body.next, { season: 1, episode: 2 });
    assert.equal(res.body.library, 'Sam');
    // Season 2 isn't approved yet, and approval goes by the season.
    assert.deepEqual(res.body.wholeOnly, [2]);
    assert.ok(
      fake.calls.some(
        (c) =>
          c.path ===
          `/api/title/tv/${SHOW}/episodes?user=${people.sam.id}&owner=sam`
      )
    );
  });

  it('lets only managers act for someone else', async () => {
    const forSam = `${EPISODES}?userId=${people.sam.id}`;
    assert.equal((await get(people.robin, forSam)).status, 403);
    assert.equal((await get(people.max, forSam)).status, 403);
    assert.equal((await get(people.jo, forSam)).status, 200);
    const ask = { episodes: [[1, 1]], userId: people.sam.id };
    assert.equal((await post(people.robin, EPISODES, ask)).status, 403);
    assert.deepEqual(await requests(), []);
    assert.deepEqual(fake.did(), []);
  });

  it('requests the season in Seerr first, then passes the episodes on', async () => {
    const res = await post(people.robin, EPISODES, { episodes: [[1, 2]] });
    assert.equal(res.status, 200, res.text);
    const [made] = await requests();
    assert.equal(made.requestedBy.id, people.robin.id);
    assert.equal(made.status, MediaRequestStatus.APPROVED);
    assert.deepEqual(
      made.seasons.map((s) => s.seasonNumber),
      [1]
    );
    assert.deepEqual(fake.sent(ROUTE), [
      {
        user: people.robin.id,
        owner: 'robin',
        seasons: [],
        episodes: [[1, 2]],
        requestIds: [made.id],
      },
    ]);
    // For the copy worker: this one episode, not the season.
    assert.deepEqual(
      await datasource.query(
        'select season, episode from media_request_episode where requestId = ?',
        [made.id]
      ),
      [{ season: 1, episode: 2 }]
    );
  });

  it("adds to a request that's already approved without a new one", async () => {
    const made = await seedRequest(show, people.sam, { seasons: [1] });
    const res = await post(people.sam, EPISODES, { episodes: [[1, 2]] });
    assert.equal(res.status, 200, res.text);
    assert.equal((await requests()).length, 1);
    assert.deepEqual(fake.sent(ROUTE), [
      {
        user: people.sam.id,
        owner: 'sam',
        seasons: [],
        episodes: [[1, 2]],
        requestIds: [],
      },
    ]);
    assert.ok(made.id);
  });

  it('is no way around approval', async () => {
    // Sam's requests wait for a manager: no single episodes of a new season.
    const res = await post(people.sam, EPISODES, { episodes: [[2, 1]] });
    assert.equal(res.status, 403);
    assert.match(res.body.message, /^Season 2 needs approval/);
    assert.deepEqual(await requests(), []);
    // The whole season is asked for, and waits; the pipeline isn't told.
    const whole = await post(people.sam, EPISODES, { seasons: [2] });
    assert.equal(whole.status, 200, whole.text);
    assert.match(whole.body.note, /once someone approves/);
    const [made] = await requests();
    assert.equal(made.status, MediaRequestStatus.PENDING);
    // Nor when it's asked again while it waits.
    await post(people.sam, EPISODES, { seasons: [2] });
    const again = await post(people.sam, EPISODES, { episodes: [[2, 1]] });
    assert.equal(again.status, 403);
    assert.equal((await requests()).length, 1);
    assert.deepEqual(fake.did(), []);
  });

  it('needs permission to request shows', async () => {
    people.sam.permissions = Permission.REQUEST_MOVIE;
    await getRepository(User).save(people.sam);
    assert.equal((await get(people.sam, EPISODES)).status, 403);
    assert.equal(
      (await post(people.sam, EPISODES, { seasons: [1] })).status,
      403
    );
    assert.deepEqual(fake.did(), []);
  });

  it('counts against the quota like a request', async () => {
    people.robin.tvQuotaLimit = 1;
    people.robin.tvQuotaDays = 7;
    await getRepository(User).save(people.robin);
    const long = new Date(Date.now() - 30 * 86_400_000);
    await seedRequest(show, people.robin, { seasons: [3], createdAt: long });
    assert.equal(
      (await post(people.robin, EPISODES, { episodes: [[1, 1]] })).status,
      200
    );
    // Season 1 is paid for; more of it is fine, another season isn't, and
    // neither is one from a request that has dropped out of the window.
    assert.equal(
      (await post(people.robin, EPISODES, { episodes: [[1, 2]] })).status,
      200
    );
    for (const body of [
      { episodes: [[2, 1]] },
      { seasons: [2] },
      { episodes: [[3, 1]] },
    ]) {
      const res = await post(people.robin, EPISODES, body);
      assert.equal(res.status, 403);
      assert.match(res.body.message, /Quota/);
    }
    assert.equal(fake.sent(ROUTE).length, 2);
  });

  it("sends along an earlier ask that didn't reach the pipeline", async () => {
    fake.on(ROUTE, [500, {}]);
    const lost = await post(people.robin, EPISODES, { episodes: [[1, 1]] });
    assert.equal(lost.status, 503);
    const [made] = await requests();
    await rememberNoSearch(made.id);
    fake.rows([{ id: made.id, plan: null }]);
    fake.on(ROUTE, [200, answer]);
    forget();
    await post(people.robin, EPISODES, { episodes: [[1, 1]] });
    assert.deepEqual(
      (fake.sent(ROUTE).at(-1) as { requestIds: number[] }).requestIds,
      [made.id]
    );
    assert.equal((await requests()).length, 1);
  });

  it("makes the pipeline look when it hasn't seen the request yet", async () => {
    let asked = 0;
    fake.on(ROUTE, () =>
      ++asked === 1 ? [409, { needsRequest: [1] }] : [200, answer]
    );
    const res = await post(people.robin, EPISODES, { episodes: [[1, 1]] });
    assert.equal(res.status, 200, res.text);
    const [made] = await requests();
    assert.ok(fake.calls.some((c) => c.path === `/api/requests/${made.id}`));
    fake.on(ROUTE, [409, { needsRequest: [1] }]);
    const never = await post(people.robin, EPISODES, { episodes: [[1, 1]] });
    assert.equal(never.status, 409);
    assert.match(never.body.message, /Try again in a moment/);
  });

  it('refuses bodies that are not what they should be', async () => {
    for (const body of [
      {},
      { seasons: [], episodes: [] },
      { seasons: [0] },
      { seasons: ['1; drop'] },
      { episodes: [[1]] },
      { episodes: [[1, 2, 3]] },
      { seasons: Array(201).fill(1) },
    ])
      assert.equal((await post(people.robin, EPISODES, body)).status, 400);
    assert.deepEqual(await requests(), []);
  });
});
