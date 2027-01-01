// The ledger of episodes deleted from one library (server/lib/episodeRemovals.ts):
// what request managers write in it, and what takes an episode out of it again.
import PlexTvAPI from '@server/api/plextv';
import TheMovieDb from '@server/api/themoviedb';
import type { TmdbTvDetails } from '@server/api/themoviedb/interfaces';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import { User } from '@server/entity/User';
import { UserSettings } from '@server/entity/UserSettings';
import {
  changeEpisodeRemovals,
  ensureEpisodeRemovalTable,
  type EpisodeRemoval,
} from '@server/lib/episodeRemovals';
import { Permission } from '@server/lib/permissions';
import { pipelineSources } from '@server/lib/pipelineStatus';
import { getSettings, type SonarrSettings } from '@server/lib/settings';
import watchlistSync from '@server/lib/watchlistsync';
import logger from '@server/logger';
import { setupTestDb } from '@server/test/db';
import {
  READ_KEY,
  pipelineApp,
  plexHas,
  seedMedia,
  seedPeople,
  seedRequest,
  setupPipeline,
  type People,
} from '@server/test/pipeline';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import request from 'supertest';

const { fake, forget, get, post } = setupPipeline();
setupTestDb();

const SHOW = 1399;
const TVDB = 5000 + SHOW;
const ROUTE = '/request/fanout/episodes';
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
        seasons: [1, 2, 3].map((season_number) => ({
          season_number,
          episode_count: 2,
        })),
      }) as unknown as TmdbTvDetails;
  },
  set() {},
  configurable: true,
});

beforeEach(async () => {
  await datasource.query('drop table if exists media_episode_removal');
  people = await seedPeople();
  show = await seedMedia(MediaType.TV, SHOW, MediaStatus.PARTIALLY_AVAILABLE);
});

type Row = EpisodeRemoval & { requestedAt: string };
const rows = async (where = '1 = 1'): Promise<Row[]> => {
  await ensureEpisodeRemovalTable();
  return datasource.query(
    `select * from media_episode_removal where ${where}
    order by owner, tmdbId, season, episode`
  );
};
/** "sam S2E1", to compare at a glance. */
const left = async () =>
  (await rows()).map((r) => `${r.owner} S${r.season}E${r.episode}`);

const absent = (owner: string, episodes: number[][], more: object = {}) =>
  post(people.jo, ROUTE, {
    owner,
    tmdbId: SHOW,
    episodes,
    desiredState: 'absent',
    ...more,
  });
/** Episodes already deleted from these libraries. */
async function deleted(owners: string[], episodes: number[][], more = {}) {
  for (const owner of owners) {
    const res = await absent(owner, episodes, { done: true, ...more });
    assert.equal(res.status, 200, res.text);
  }
}

describe('the ledger', () => {
  it('has the columns the copy worker reads', async () => {
    await ensureEpisodeRemovalTable();
    const columns: { name: string }[] = await datasource.query(
      "select name from pragma_table_info('media_episode_removal')"
    );
    assert.deepEqual(
      columns.map((c) => c.name),
      [
        'owner',
        'tmdbId',
        'tvdbId',
        'season',
        'episode',
        'status',
        'lossAllowed',
        'lastError',
        'requestedAt',
        'updatedAt',
      ]
    );
  });

  it('is written with SQL that PostgreSQL takes too', async (t) => {
    const original = datasource.options;
    Object.defineProperty(datasource, 'options', {
      value: { type: 'postgres' },
      configurable: true,
    });
    t.after(() =>
      Object.defineProperty(datasource, 'options', {
        value: original,
        configurable: true,
      })
    );
    const sent: { sql: string; values: unknown[] }[] = [];
    t.mock.method(
      datasource,
      'query',
      async (sql: string, values: unknown[]) => {
        sent.push({ sql, values });
        return [];
      }
    );
    const jo = new User({ permissions: Permission.MANAGE_REQUESTS });
    for (const desiredState of ['absent', 'present'])
      await changeEpisodeRemovals(jo, {
        owner: 'sam',
        tmdbId: SHOW,
        tvdbId: TVDB,
        episodes: [
          [2, 1],
          [2, 2],
        ],
        desiredState,
      });
    for (const { sql, values } of sent) {
      assert.doesNotMatch(sql, /\?|autoincrement|insert or/i);
      assert.equal(new Set(sql.match(/\$\d+/g)).size, values.length, sql);
    }
    assert.ok(sent.some(({ sql }) => /on conflict \(owner,/.test(sql)));
  });

  it('is for request managers only', async () => {
    await deleted(['sam'], [[2, 1]]);
    const before = await rows();
    // Max manages users, which is enough for the older fan-out lists.
    for (const who of [people.sam, people.robin, people.max]) {
      const url = `${ROUTE}?tmdbId=${SHOW}&owner=sam`;
      assert.equal((await get(who, url)).status, 403, who.username);
      for (const desiredState of ['present', 'absent']) {
        const res = await post(who, ROUTE, {
          owner: who.username,
          tmdbId: SHOW,
          episodes: [[2, 1]],
          desiredState,
        });
        assert.equal(res.status, 403, who.username);
      }
    }
    assert.deepEqual(await rows(), before);
  });

  it('keeps one row for each library and episode', async () => {
    const res = await absent(
      ' Sam ',
      [
        [2, 1],
        [2, 2],
      ],
      { tvdbId: TVDB, goes: [[2, 2]] }
    );
    assert.equal(res.status, 200, res.text);
    const row = {
      owner: 'sam',
      tmdbId: SHOW,
      tvdbId: TVDB,
      season: 2,
      status: 'remove_pending',
      lastError: null,
    };
    assert.deepEqual(
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      res.body.map(({ requestedAt, updatedAt, ...rest }: Row) => rest),
      [
        { ...row, episode: 1, lossAllowed: 0 },
        { ...row, episode: 2, lossAllowed: 1 },
      ]
    );
    for (const { requestedAt } of res.body)
      assert.ok(Math.abs(Date.now() - Date.parse(requestedAt)) < 5_000);
    await deleted(['robin'], [[2, 1]]);
    const all = await get(people.jo, `${ROUTE}?tmdbId=${SHOW}`);
    assert.deepEqual(
      all.body.map((r: Row) => [r.owner, r.status]),
      [
        ['robin', 'removed'],
        ['sam', 'remove_pending'],
        ['sam', 'remove_pending'],
      ]
    );
    const sams = await get(people.jo, `${ROUTE}?tmdbId=${SHOW}&owner=SAM`);
    assert.deepEqual(sams.body, res.body);
    assert.equal((await get(people.jo, ROUTE)).status, 400);
  });

  it('takes an earlier yes back, and counts from now', async () => {
    await absent(
      'sam',
      [
        [2, 1],
        [2, 2],
      ],
      {
        goes: [
          [2, 1],
          [2, 2],
        ],
      }
    );
    await datasource.query(
      `update media_episode_removal set status = 'error', lastError = 'last_copy',
      tvdbId = ${TVDB}, requestedAt = '2020-01-01 00:00:00'`
    );
    await absent('sam', [[2, 1]]);
    const [again, other] = await rows();
    assert.equal(again.lossAllowed, 0);
    assert.equal(again.status, 'remove_pending');
    assert.equal(again.lastError, null);
    assert.equal(again.tvdbId, TVDB);
    assert.ok(Date.parse(`${again.requestedAt}Z`) > Date.now() - 5_000);
    // One the call doesn't name is left alone.
    assert.equal(other.status, 'error');
    assert.equal(other.requestedAt, '2020-01-01 00:00:00');
  });

  it('knows the TVDB number of a show Seerr has', async () => {
    show.tvdbId = TVDB;
    await getRepository(Media).save(show);
    const res = await absent('sam', [[0, 1]]);
    assert.equal(res.body[0].tvdbId, TVDB);
    assert.equal(res.body[0].season, 0);
  });

  it('forgets only the episodes, library and show that present names', async () => {
    const both = [
      [2, 1],
      [2, 2],
    ];
    await deleted(['sam', 'robin'], both);
    await deleted(['sam'], [[2, 1]], { tmdbId: 77 });
    const res = await post(people.jo, ROUTE, {
      owner: 'sam',
      tmdbId: SHOW,
      episodes: [
        [2, 1],
        [3, 1],
      ],
      desiredState: 'present',
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(
      res.body.map((r: Row) => r.episode),
      [2]
    );
    assert.deepEqual(await left(), [
      'robin S2E1',
      'robin S2E2',
      'sam S2E1',
      'sam S2E2',
    ]);
    assert.equal((await rows(`owner = 'sam' and tmdbId = 77`)).length, 1);
  });

  it('refuses a body that is not what it should be, and changes nothing', async () => {
    await absent('sam', [[2, 1]], { goes: [[2, 1]] });
    const before = await rows();
    const good = {
      owner: 'sam',
      tmdbId: SHOW,
      episodes: [[2, 1]],
      desiredState: 'absent',
    };
    const jo = people.jo;
    for (const wrong of [
      { owner: undefined },
      { owner: '' },
      { owner: '!!' },
      { owner: 7 },
      { tmdbId: undefined },
      { tmdbId: '1399' },
      { tmdbId: 0 },
      { tmdbId: 1.5 },
      { tmdbId: 3_000_000_000 },
      { tvdbId: -1 },
      { desiredState: undefined },
      { desiredState: 'gone' },
      { done: 'yes' },
      { episodes: undefined },
      { episodes: [] },
      { episodes: [2, 1] },
      { episodes: [[2]] },
      { episodes: [[2, 1, 1]] },
      { episodes: [[2, 1.5]] },
      { episodes: [[2, -1]] },
      { episodes: [['2', '1']] },
      { episodes: [[2, 10_001]] },
      {
        episodes: [
          [2, 1],
          [2, 1],
        ],
      },
      { episodes: Array.from({ length: 2_001 }, (_, i) => [2, i]) },
      { goes: null },
      { goes: [[2, 2]] },
      {
        goes: [
          [2, 1],
          [2, 1],
        ],
      },
    ] as Record<string, unknown>[]) {
      const body = { ...good, ...wrong };
      const res = await post(jo, ROUTE, body);
      assert.equal(res.status, 400, JSON.stringify(wrong).slice(0, 80));
      // Not only because the API description says so.
      await assert.rejects(
        changeEpisodeRemovals(jo, body),
        (e: { status?: number }) => e.status === 400
      );
    }
    assert.deepEqual(await rows(), before);
  });

  it('saves a whole call or none of it', async () => {
    await ensureEpisodeRemovalTable();
    const many = Array.from({ length: 2_000 }, (_, i) => [2, i + 1]);
    await datasource.query(`create trigger no_last before insert on
      media_episode_removal when new.episode = 2000
      begin select raise(abort, 'no'); end`);
    assert.equal((await absent('sam', many)).status, 500);
    assert.deepEqual(await rows(), []);
    await datasource.query('drop trigger no_last');
    const res = await absent('sam', many, { goes: many.slice(5) });
    assert.equal(res.status, 200, res.text);
    assert.equal((await rows('lossAllowed = 1')).length, 1_995);
    await post(people.jo, ROUTE, {
      owner: 'sam',
      tmdbId: SHOW,
      episodes: many,
      desiredState: 'present',
    });
    assert.deepEqual(await rows(), []);
  });
});

describe('copying the whole show in again', () => {
  const LIBRARIES = `/pipeline/title/tv/${SHOW}/libraries`;
  const all = ['robin S2E1', 'sam S2E1'];
  beforeEach(async () => {
    plexHas([{ owner: 'sam', type: MediaType.TV, tmdbId: SHOW }]);
    await deleted(['sam', 'robin'], [[2, 1]]);
    const libraries = ['sam', 'robin', 'casey'].map((owner) => ({
      owner,
      has: owner === 'sam',
      canAdd: owner !== 'sam',
      onlyHere: 0,
    }));
    fake.on(`GET /api/libraries/tv/${SHOW}`, [200, { copies: 1, libraries }]);
  });

  it("clears that library's rows when the pipeline takes it", async () => {
    fake.on(`POST /api/libraries/tv/${SHOW}`, [409, { error: 'Not now.' }]);
    await post(people.robin, LIBRARIES, { want: 'add' });
    assert.deepEqual(await left(), all);
    fake.on(`POST /api/libraries/tv/${SHOW}`, [200, {}]);
    const res = await post(people.robin, LIBRARIES, { want: 'add' });
    assert.deepEqual(res.body.results, [{ owner: 'robin', error: null }]);
    assert.deepEqual(await left(), ['sam S2E1']);
  });

  it('clears them when the copy worker takes it', async () => {
    pipelineSources.config = () => ({ url: fake.url, key: READ_KEY });
    forget();
    const res = await post(people.robin, LIBRARIES, { want: 'add' });
    assert.deepEqual(res.body.results, [{ owner: 'robin', error: null }]);
    assert.deepEqual(await left(), ['sam S2E1']);
  });

  it('clears them on the older route, for whoever may', async () => {
    const ask = (who: User, more: object) =>
      post(who, '/request/fanout', { mediaType: 'tv', tmdbId: SHOW, ...more });
    // Not in a library Casey can see, and not Casey's to change.
    await deleted(['casey'], [[2, 1]]);
    assert.equal((await ask(people.casey, {})).status, 403);
    const other = { owner: 'sam', desiredState: 'present' };
    assert.equal((await ask(people.robin, other)).status, 403);
    // A movie with the same number is another title.
    await ask(people.jo, { ...other, mediaType: 'movie' });
    assert.deepEqual(await left(), ['casey S2E1', ...all]);
    // Robin's own, as a toggle; Sam's by the pipeline.
    assert.equal((await ask(people.robin, {})).body.action, 'add');
    assert.deepEqual(await left(), ['casey S2E1', 'sam S2E1']);
    await ask(people.jo, { owner: 'sam', desiredState: 'absent' });
    assert.deepEqual(await left(), ['casey S2E1', 'sam S2E1']);
    await ask(people.jo, other);
    assert.deepEqual(await left(), ['casey S2E1']);
  });

  it('finds them by TVDB number too', async () => {
    await datasource.query(`update media set tvdbId = ${TVDB}`);
    const res = await post(people.jo, '/request/fanout', {
      mediaType: 'tv',
      tvdbId: TVDB,
      owner: 'sam',
      desiredState: 'present',
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(await left(), ['robin S2E1']);
  });
});

describe('asking for a season again', () => {
  const ask = (who: User, more: object = {}) =>
    post(who, '/request', {
      mediaType: 'tv',
      mediaId: SHOW,
      seasons: [2],
      ...more,
    });
  const edit = (who: User, made: MediaRequest, body: object) =>
    request(pipelineApp())
      .put(`/api/v1/request/${made.id}`)
      .set('x-test-user', String(who.id))
      .send({ mediaType: 'tv', ...body });
  const all = ['jo', 'robin', 'sam'].flatMap((o) => [
    `${o} S1E1`,
    `${o} S2E1`,
    `${o} S2E2`,
  ]);
  const without = (...gone: string[]) => all.filter((r) => !gone.includes(r));
  // One Sonarr, whose own folder is Jo's library; Sam and Robin have theirs.
  const { sonarr } = getSettings();
  before(() => {
    getSettings().sonarr = [
      {
        id: 1,
        isDefault: true,
        is4k: false,
        activeDirectory: '/library/jo/TV',
      },
    ] as SonarrSettings[];
  });
  after(() => {
    getSettings().sonarr = sonarr;
  });
  beforeEach(async () => {
    for (const { id, username } of [people.sam, people.robin])
      await getRepository(OverrideRule).save(
        new OverrideRule({
          sonarrServiceId: 1,
          users: String(id),
          rootFolder: `/library/${username}/TV`,
        })
      );
    await deleted(
      ['sam', 'robin', 'jo'],
      [
        [1, 1],
        [2, 1],
        [2, 2],
      ]
    );
  });

  it('clears those seasons for that library, approved or waiting', async () => {
    assert.equal((await ask(people.robin)).status, 201);
    assert.deepEqual(await left(), without('robin S2E1', 'robin S2E2'));
    // Sam's waits for approval. A pending removal ends with it too.
    await absent('sam', [[2, 1]], { goes: [[2, 1]] });
    const res = await ask(people.sam);
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.status, MediaRequestStatus.PENDING);
    assert.deepEqual(await left(), [
      'jo S1E1',
      'jo S2E1',
      'jo S2E2',
      'robin S1E1',
      'sam S1E1',
    ]);
  });

  it('leaves single episodes to the pipeline', async () => {
    assert.equal((await ask(people.robin, { skipSearch: true })).status, 201);
    assert.deepEqual(await left(), all);
  });

  // What the watchlist sync makes, or a person with the same words.
  const made = (who: User, isAutoRequest: boolean, seasons: number[] | 'all') =>
    MediaRequest.request(
      { mediaType: MediaType.TV, mediaId: SHOW, seasons, is4k: false },
      who,
      { isAutoRequest }
    );

  for (const isAutoRequest of [true, false])
    it(`${isAutoRequest ? 'leaves them for a watchlist' : 'clears them for a person'} asking for the whole show`, async () => {
      const res = await made(people.robin, isAutoRequest, 'all');
      assert.equal(res.status, MediaRequestStatus.APPROVED);
      assert.deepEqual(
        res.seasons.map((s) => s.seasonNumber),
        isAutoRequest ? [3] : [1, 2, 3]
      );
      assert.deepEqual(
        await left(),
        isAutoRequest ? all : without('robin S1E1', 'robin S2E1', 'robin S2E2')
      );
    });

  /** A watchlist's request of Sam's, waiting since before these were deleted. */
  const waiting = async (seasons: number[]) => {
    const rowsOfSam = `from media_episode_removal where owner = 'sam'`;
    await datasource.query(`create temp table kept as select * ${rowsOfSam}`);
    await datasource.query(`delete ${rowsOfSam}`);
    const auto = await made(people.sam, true, seasons);
    await datasource.query(
      'insert into media_episode_removal select * from kept'
    );
    await datasource.query('drop table kept');
    assert.equal(auto.status, MediaRequestStatus.PENDING);
    assert.deepEqual(await left(), all);
    return auto;
  };

  it("leaves them when a watchlist's request is edited, moved or approved", async () => {
    const auto = await waiting([1, 2]);
    for (const [who, body] of [
      [people.sam, { seasons: [1, 2] }],
      [people.jo, { seasons: [1, 2], rootFolder: '/library/robin/TV' }],
      [people.jo, { seasons: [2], rootFolder: '/library/robin/TV' }],
    ] as [User, object][]) {
      const res = await edit(who, auto, body);
      assert.equal(res.status, 200, res.text);
      assert.deepEqual(await left(), all);
    }
    const res = await post(people.jo, `/request/${auto.id}/approve`, {});
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.status, MediaRequestStatus.APPROVED);
    assert.equal(res.body.isAutoRequest, true);
    assert.deepEqual(await left(), all);
  });

  it("clears only the seasons a person adds to a watchlist's request", async () => {
    const auto = await waiting([1]);
    const added = await edit(people.sam, auto, { seasons: [1, 2] });
    assert.equal(added.status, 200, added.text);
    assert.deepEqual(await left(), without('sam S2E1', 'sam S2E2'));
    await edit(people.sam, auto, { seasons: [1] });
    // Added and moved at once: in the library it now goes to.
    const moved = await edit(people.jo, auto, {
      seasons: [1, 2],
      rootFolder: '/library/robin/TV',
    });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual(
      await left(),
      without('sam S2E1', 'sam S2E2', 'robin S2E1', 'robin S2E2')
    );
  });

  it('clears nothing when the request is refused', async () => {
    people.robin.permissions = Permission.REQUEST_MOVIE;
    await getRepository(User).save(people.robin);
    assert.equal((await ask(people.robin)).status, 403);
    people.robin.permissions = Permission.REQUEST;
    people.robin.tvQuotaLimit = 1;
    people.robin.tvQuotaDays = 7;
    await getRepository(User).save(people.robin);
    assert.equal((await ask(people.robin, { seasons: [1, 2] })).status, 403);
    assert.deepEqual(await left(), all);
    // Season 2 is on a request of theirs already, so only season 1 is new.
    await deleted(['sam'], [[2, 1]]);
    await seedRequest(show, people.sam, { seasons: [2] });
    await deleted(['sam'], [[2, 1]]);
    assert.equal((await ask(people.sam)).status, 202);
    assert.ok((await left()).includes('sam S2E1'));
    await ask(people.sam, { seasons: [1, 2] });
    const now = await left();
    assert.ok(now.includes('sam S2E1') && !now.includes('sam S1E1'));
  });

  it('saves the request and clears, or does neither', async () => {
    const requests = getRepository(MediaRequest);
    await datasource.query(`create trigger no_season before insert on
      season_request begin select raise(abort, 'no'); end`);
    assert.equal((await ask(people.robin)).status, 500);
    await datasource.query('drop trigger no_season');
    assert.deepEqual(await left(), all);
    await datasource.query(`create trigger no_clear before delete on
      media_episode_removal begin select raise(abort, 'no'); end`);
    assert.equal((await ask(people.robin)).status, 500);
    await datasource.query('drop trigger no_clear');
    assert.equal(await requests.count(), 0);
    assert.deepEqual(await left(), all);
  });

  it('goes by the library the request goes to, not by who pressed', async () => {
    people.jo.permissions = Permission.ADMIN;
    await getRepository(User).save(people.jo);
    const forSam = await ask(people.jo, { userId: people.sam.id });
    assert.equal(forSam.status, 201, forSam.text);
    assert.equal(forSam.body.rootFolder, '/library/sam/TV');
    assert.deepEqual(await left(), without('sam S2E1', 'sam S2E2'));
    const into = await ask(people.jo, { rootFolder: '/library/robin/TV' });
    assert.equal(into.status, 201, into.text);
    assert.deepEqual(
      await left(),
      without('sam S2E1', 'sam S2E2', 'robin S2E1', 'robin S2E2')
    );
    // Without a folder of its own it's the requester's.
    assert.equal((await ask(people.jo, { seasons: [1] })).status, 201);
    assert.ok(!(await left()).includes('jo S1E1'));
  });

  it('counts a season added to a waiting request, not one it had', async () => {
    const made = await seedRequest(show, people.sam, {
      status: MediaRequestStatus.PENDING,
      seasons: [1],
    });
    await deleted(['sam'], [[1, 1]]);
    assert.equal((await edit(people.sam, made, { seasons: [1] })).status, 200);
    assert.deepEqual(await left(), all);
    const res = await edit(people.sam, made, { seasons: [1, 2] });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(await left(), without('sam S2E1', 'sam S2E2'));
    // Moved to Robin's library, all of it is asked for there.
    const moved = await edit(people.jo, made, {
      seasons: [1, 2],
      rootFolder: '/library/robin/TV',
    });
    assert.equal(moved.status, 200, moved.text);
    assert.deepEqual(await left(), [
      'jo S1E1',
      'jo S2E1',
      'jo S2E2',
      'sam S1E1',
    ]);
  });

  describe('what a watchlist asks for by itself', () => {
    const OTHER = 77;
    let watchlist: number[];
    let plex: { mock: { restore(): void } };
    before(() => {
      plex = mock.method(PlexTvAPI.prototype, 'getWatchlist', async () => ({
        offset: 0,
        size: 20,
        totalSize: watchlist.length,
        items: watchlist.map((tmdbId) => ({
          ratingKey: String(tmdbId),
          tmdbId,
          tvdbId: 5000 + tmdbId,
          title: `Show ${tmdbId}`,
          type: 'show' as const,
        })),
      }));
    });
    after(() => plex.mock.restore());
    beforeEach(async () => {
      await datasource.query('delete from media_episode_removal');
      people.robin.permissions |= Permission.AUTO_REQUEST;
      people.robin.settings = new UserSettings({ watchlistSyncTv: true });
      await getRepository(User).save(people.robin);
      watchlist = [SHOW];
    });
    /** What the sync has asked for so far: "1399: 1,3". */
    const synced = async () => {
      await watchlistSync.syncWatchlist();
      const requests = await getRepository(MediaRequest).find({
        order: { id: 'ASC' },
      });
      assert.ok(requests.every((r) => r.isAutoRequest));
      return requests.map(
        (r) => `${r.media.tmdbId}: ${r.seasons.map((s) => s.seasonNumber)}`
      );
    };

    it('is every season when none was deleted from that library', async () => {
      await deleted(['sam', 'jo'], [[2, 1]]);
      await deleted(['robin'], [[2, 1]], { tmdbId: OTHER });
      assert.deepEqual(await synced(), [`${SHOW}: 1,2,3`]);
    });

    it('leaves out a season with a deleted episode', async () => {
      await deleted(['robin'], [[2, 1]]);
      assert.deepEqual(await synced(), [`${SHOW}: 1,3`]);
      assert.deepEqual(await left(), ['robin S2E1']);
      // Seerr doesn't have season 2 down as asked for anywhere.
      for (const table of ['season_request', 'season'])
        assert.deepEqual(
          await datasource.query(
            `select * from ${table} where seasonNumber = 2`
          ),
          [],
          table
        );
    });

    it('goes by the library it goes to, and by TVDB number too', async () => {
      await getRepository(OverrideRule).update(
        { users: String(people.robin.id) },
        { rootFolder: '/library/sam/TV' }
      );
      await deleted(['robin'], [[1, 1]]);
      await deleted(['sam'], [[2, 1]], { tvdbId: TVDB });
      await getRepository(Media).update(show.id, { tvdbId: TVDB });
      await datasource.query('update media_episode_removal set tmdbId = 1');
      await datasource.query(
        `update media_episode_removal set tmdbId = ${SHOW} where owner = 'robin'`
      );
      assert.deepEqual(await synced(), [`${SHOW}: 1,3`]);
    });

    it('is nothing when no season is left, until the rows are gone', async () => {
      await getRepository(Media).update(show.id, {
        status: MediaStatus.DELETED,
      });
      const before = await getRepository(Media).find();
      watchlist = [SHOW, OTHER];
      for (const tmdbId of watchlist)
        await deleted(
          ['robin'],
          [
            [1, 1],
            [2, 1],
            [3, 1],
          ],
          { tmdbId }
        );
      // Gone, going, or still there: all the same.
      for (const [season, status] of [
        [2, 'remove_pending'],
        [3, 'error'],
      ])
        await datasource.query(
          `update media_episode_removal set status = '${status}' where season = ${season}`
        );
      assert.deepEqual(await synced(), []);
      assert.deepEqual(await synced(), []);
      // Nothing says it was handled: not the show's status, nor a new show.
      assert.deepEqual(await getRepository(Media).find(), before);
      await datasource.query('delete from media_episode_removal');
      assert.deepEqual(await synced(), [`${SHOW}: 1,2,3`, `${OTHER}: 1,2,3`]);
    });

    it('waits for the next sync when that cannot be read', async (t) => {
      watchlist = [SHOW, OTHER];
      await deleted(['robin'], [[2, 1]]);
      const before = await getRepository(Media).find();
      const query = datasource.query.bind(datasource);
      const broken = t.mock.method(
        datasource,
        'query',
        async (sql: string, values?: unknown[]) => {
          if (/media_episode_removal/.test(sql) && values?.includes(SHOW))
            throw new Error('unreadable');
          return query(sql, values);
        }
      );
      const errors = t.mock.method(logger, 'error', () => logger);
      assert.deepEqual(await synced(), [`${OTHER}: 1,2,3`]);
      assert.deepEqual(
        errors.mock.calls.map((call) => {
          const [, about] = call.arguments as unknown as [
            string,
            { mediaTitle: string; errorMessage: string },
          ];
          return [about.mediaTitle, about.errorMessage];
        }),
        [[`Show ${SHOW}`, 'unreadable']]
      );
      assert.deepEqual(
        await getRepository(Media).findBy({ tmdbId: SHOW }),
        before
      );
      broken.mock.restore();
      assert.deepEqual(await synced(), [`${OTHER}: 1,2,3`, `${SHOW}: 1,3`]);
    });
  });
});
