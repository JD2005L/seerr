// Levac fork: two people asking for the same title (server/lib/joinedRequest.ts),
// from the routes down to what Radarr and Sonarr are sent over real HTTP.
import ExternalAPI from '@server/api/externalapi';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import Season from '@server/entity/Season';
import type { User } from '@server/entity/User';
import { ensureFanoutTable, libraryLedger } from '@server/lib/fanout';
import {
  joinableFor,
  joinedAmong,
  markJoined,
} from '@server/lib/joinedRequest';
import {
  librarySources,
  resetLibraryAccessCache,
} from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';
import { requestActions } from '@server/lib/pipelineControl';
import {
  getSettings,
  type RadarrSettings,
  type SonarrSettings,
} from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import { person, pipelineApp, plexHas } from '@server/test/pipeline';
import type { Express } from 'express';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
} from 'node:test';
import request from 'supertest';

const MOVIE = 603;
const SHOW = 1396;
const TVDB = 81189;

mock.method(
  ExternalAPI.prototype as unknown as {
    get: (endpoint: string) => Promise<unknown>;
  },
  'get',
  async (endpoint: string) => ({
    id: Number(endpoint.split('/').at(-1)),
    title: 'A Movie',
    name: 'A Show',
    release_date: '1999-03-31',
    external_ids: endpoint.startsWith('/tv') ? { tvdb_id: TVDB } : {},
    keywords: { results: [], keywords: [] },
    seasons: [1, 2, 3].map((season_number) => ({
      season_number,
      episode_count: 2,
    })),
    videos: { results: [{ type: 'Trailer', key: 'trailer' }] },
  })
);
mock.method(MediaRequest, 'sendNotification', async () => undefined);

interface Item {
  id: number;
  tags: number[];
  monitored: boolean;
  isAvailable: boolean;
  seasons: { seasonNumber: number; monitored: boolean }[];
  rootFolderPath?: string;
}

/** Radarr and Sonarr in one: what was added, and every search. */
const arr = {
  down: false,
  /** Holds what is added until it is let go, then refuses it when told to. */
  hold: null as Promise<boolean> | null,
  items: new Map<string, Item>(),
  added: [] as { what: string; body: Record<string, unknown> }[],
  searches: [] as Record<string, unknown>[],
  reset() {
    this.down = false;
    this.hold = null;
    this.items.clear();
    this.added = [];
    this.searches = [];
  },
};
const server = http.createServer((req, res) => {
  let text = '';
  req.on('data', (chunk) => (text += chunk));
  req.on('end', async () => {
    const url = new URL(req.url ?? '', 'http://arr');
    const what = url.pathname.split('/').slice(3).join('/');
    const kind = what.split('/')[0];
    const body = text ? JSON.parse(text) : {};
    const answer = (code: number, value: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (arr.down) return answer(503, {});
    if (what.endsWith('/lookup'))
      return answer(200, [
        arr.items.get(kind) ?? {
          title: 'It',
          tags: [],
          seasons: [1, 2, 3].map((seasonNumber) => ({
            seasonNumber,
            monitored: false,
          })),
        },
      ]);
    if (what === 'command') {
      arr.searches.push(body);
      return answer(201, {});
    }
    if (what === 'episode') return answer(200, []);
    if (req.method === 'GET' && /^(movie|series)\/\d+$/.test(what)) {
      const item = arr.items.get(kind);
      return item ? answer(200, item) : answer(404, {});
    }
    if (req.method === 'POST' || req.method === 'PUT') {
      const { hold } = arr;
      if (hold && !(await hold)) return answer(500, {});
      const item = { id: 7, isAvailable: true, titleSlug: 'it', ...body };
      arr.items.set(kind, item);
      if (req.method === 'POST') {
        arr.added.push({ what: kind, body });
        if (
          body.addOptions?.searchForMovie ||
          body.addOptions?.searchForMissingEpisodes
        )
          arr.searches.push({ name: 'added' });
      }
      return answer(200, item);
    }
    return answer(200, []);
  });
});

setupTestDb();

let app: Express;
let sam: User;
let robin: User;
let casey: User;
let jo: User;
const before_ = {
  radarr: getSettings().radarr,
  sonarr: getSettings().sonarr,
  sources: { ...librarySources },
};

before(async () => {
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  app = pipelineApp();
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  arr.reset();
  for (const table of ['media_request_joined', 'media_request_nosearch'])
    await datasource.query(`drop table if exists ${table}`);
  const { REQUEST, AUTO_APPROVE, MANAGE_REQUESTS } = Permission;
  sam = await person('sam', 101, REQUEST | AUTO_APPROVE);
  robin = await person('robin', 102, REQUEST | AUTO_APPROVE);
  // Has to wait for a manager.
  casey = await person('casey', 103, REQUEST);
  jo = await person('jo', 104, REQUEST | MANAGE_REQUESTS);
  const at = {
    hostname: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    apiKey: 'k',
    isDefault: true,
    is4k: false,
    tags: [],
    activeProfileId: 1,
  };
  getSettings().radarr = [
    { ...at, id: 1, activeDirectory: '/library/jo/Movies' },
  ] as unknown as RadarrSettings[];
  getSettings().sonarr = [
    { ...at, id: 1, activeDirectory: '/library/jo/TV Shows' },
  ] as unknown as SonarrSettings[];
  await getRepository(OverrideRule).save(
    [sam, robin, casey].flatMap((u, i) => [
      new OverrideRule({
        users: String(u.id),
        radarrServiceId: 1,
        rootFolder: `/library/${u.username}/Movies`,
        tags: String(i + 11),
      }),
      new OverrideRule({
        users: String(u.id),
        sonarrServiceId: 1,
        rootFolder: `/library/${u.username}/TV Shows`,
        tags: String(i + 11),
      }),
    ])
  );
  plexHas([]);
});
afterEach(() => {
  getSettings().radarr = before_.radarr;
  getSettings().sonarr = before_.sonarr;
  Object.assign(librarySources, before_.sources);
  resetLibraryAccessCache();
});

const call = (method: 'post' | 'put' | 'delete', user: User, url: string) =>
  request(app)
    [method](`/api/v1/request${url}`)
    .set('x-test-user', String(user.id));
const askMovie = (user: User) =>
  call('post', user, '').send({ mediaType: 'movie', mediaId: MOVIE });
const askShow = (user: User, seasons: number[], more = {}) =>
  call('post', user, '').send({
    mediaType: 'tv',
    mediaId: SHOW,
    seasons,
    ...more,
  });
const saved = (id: number) =>
  getRepository(MediaRequest).findOneOrFail({ where: { id } });
const seasonsOf = (r: { seasons: { seasonNumber: number }[] }) =>
  r.seasons.map((s) => s.seasonNumber).sort();
const media = () => getRepository(Media).findOneOrFail({ where: {} });

/** The hand-off isn't waited for by the route. */
async function until(check: () => unknown | Promise<unknown>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((ok) => setTimeout(ok, 10));
  }
  assert.fail('it never happened');
}
const handedOff = () => until(async () => (await media()).externalServiceId);
const settle = () => new Promise((ok) => setTimeout(ok, 60));

async function arrives(seasons: number[] = []) {
  const it = await media();
  if (!seasons.length) it.status = MediaStatus.AVAILABLE;
  else {
    it.status = MediaStatus.PARTIALLY_AVAILABLE;
    // As the scan does; without a change of its own the show isn't saved.
    it.lastSeasonChange = new Date();
    for (const seasonNumber of seasons) {
      const season = it.seasons.find((s) => s.seasonNumber === seasonNumber);
      if (season) season.status = MediaStatus.AVAILABLE;
      else
        it.seasons.push(
          new Season({ seasonNumber, status: MediaStatus.AVAILABLE })
        );
    }
  }
  await getRepository(Media).save(it);
}

describe('a movie somebody else asked for', () => {
  it('is their own request too, with one download', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    assert.equal(b.status, 201, b.text);
    await settle();

    const made = await saved(b.body.id);
    assert.equal(made.status, MediaRequestStatus.APPROVED);
    assert.equal(made.requestedBy.id, robin.id);
    assert.equal(made.rootFolder, '/library/robin/Movies');
    assert.equal(arr.added.length, 1);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/sam/Movies');
    assert.equal(arr.searches.length, 1);

    // The first person's own, or a second time, is still a duplicate.
    assert.equal((await askMovie(sam)).status, 409);
    assert.equal((await askMovie(robin)).status, 409);

    await arrives();
    for (const id of [a.body.id, b.body.id])
      assert.equal((await saved(id)).status, MediaRequestStatus.COMPLETED);
  });

  it('asked for by both at once is one download', async () => {
    const both = await Promise.all([askMovie(sam), askMovie(robin)]);
    assert.deepEqual(
      both.map((r) => r.status),
      [201, 201]
    );
    await handedOff();
    await settle();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.searches.length, 1);
    assert.equal((await joinedAmong(both.map((r) => r.body.id))).size, 1);
  });

  it('asked for as it lands is finished, and never put back to on its way', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const [b] = await Promise.all([askMovie(robin), arrives()]);
    assert.equal(b.status, 201, b.text);
    assert.equal((await media()).status, MediaStatus.AVAILABLE);
    for (const id of [a.body.id, b.body.id])
      assert.equal((await saved(id)).status, MediaRequestStatus.COMPLETED);
    assert.equal(arr.added.length, 1);
  });

  it('needs their own approval, which approves nothing else', async () => {
    const waiting = await askMovie(casey);
    assert.equal(waiting.body.status, MediaRequestStatus.PENDING);
    // Robin needs no approval: it's fetched for them, not for casey.
    const b = await askMovie(robin);
    await handedOff();
    assert.equal(
      (await saved(waiting.body.id)).status,
      MediaRequestStatus.PENDING
    );
    assert.equal(arr.added.length, 1);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/robin/Movies');

    const yes = await call('post', jo, `/${waiting.body.id}/approve`);
    assert.equal(yes.status, 200, yes.text);
    await settle();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.searches.length, 1);
    const joined = await joinedAmong([waiting.body.id, b.body.id]);
    assert.deepEqual([...joined.keys()], [waiting.body.id]);
  });

  it('approved for two people at once is one download', async () => {
    await getRepository(MediaRequest).manager.update('user', robin.id, {
      permissions: Permission.REQUEST,
    });
    robin.permissions = Permission.REQUEST;
    const asked = [await askMovie(casey), await askMovie(robin)];
    await Promise.all(
      asked.map((r) => call('post', jo, `/${r.body.id}/approve`))
    );
    await handedOff();
    await settle();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.searches.length, 1);
  });

  it('counts against their own quota', async () => {
    await askMovie(sam);
    await handedOff();
    await getRepository(MediaRequest).manager.update('user', robin.id, {
      movieQuotaLimit: 1,
      movieQuotaDays: 7,
    });
    const other = await call('post', robin, '').send({
      mediaType: 'movie',
      mediaId: MOVIE + 1,
    });
    assert.equal(other.status, 201, other.text);
    assert.equal((await askMovie(robin)).status, 403);
  });

  it('stays on its way for one when the other is declined', async () => {
    const waiting = await askMovie(casey);
    await askMovie(robin);
    await handedOff();
    await call('post', jo, `/${waiting.body.id}/decline`);
    assert.equal((await media()).status, MediaStatus.PROCESSING);
  });

  it('is handed off for whoever is left when it never reached Radarr', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    await getRepository(Media).update((await media()).id, {
      externalServiceId: null,
    });
    arr.reset();
    assert.equal((await call('delete', jo, `/${a.body.id}`)).status, 204);
    await handedOff();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/robin/Movies');
    assert.equal((await joinedAmong([b.body.id])).size, 0);
    assert.equal((await media()).status, MediaStatus.PROCESSING);
  });

  it('is only taken over when Radarr has it', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const [b, c] = [await askMovie(robin), await askMovie(casey)];
    await call('post', jo, `/${c.body.id}/approve`);
    await call('delete', jo, `/${a.body.id}`);
    await settle();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.searches.length, 1);
    // Robin's carries it now, and casey's leans on that one.
    const joined = await joinedAmong([b.body.id, c.body.id]);
    assert.deepEqual([...joined.keys()], [c.body.id]);

    // The last one out takes it with them.
    await call('delete', jo, `/${b.body.id}`);
    assert.equal((await media()).status, MediaStatus.PROCESSING);
    await call('delete', jo, `/${c.body.id}`);
    assert.equal((await media()).status, MediaStatus.UNKNOWN);
  });

  it('does not lean on one that failed', async () => {
    arr.down = true;
    const a = await askMovie(sam);
    await until(
      async () => (await saved(a.body.id)).status === MediaRequestStatus.FAILED
    );
    arr.down = false;
    await askMovie(robin);
    await handedOff();
    assert.equal(arr.added.length, 1);
    // A retry then joins instead of searching again.
    await call('post', jo, `/${a.body.id}/retry`);
    await settle();
    assert.equal(arr.searches.length, 1);
    assert.equal((await joinedAmong([a.body.id])).size, 1);
  });

  it('is still refused for the same library, or without one', async () => {
    await askMovie(sam);
    await handedOff();
    const lee = await person('lee', 105, Permission.REQUEST);
    // No rule and no library: the default folder, which is jo's.
    assert.equal((await askMovie(jo)).status, 201);
    assert.equal((await askMovie(lee)).status, 409);
  });
});

describe('when the request that has it fetched goes', () => {
  const user = (method: 'get' | 'delete', who: User, url: string) =>
    request(app)[method](`/api/v1${url}`).set('x-test-user', String(who.id));

  it('sends the next one when Radarr no longer has it', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    // The pipeline took it out of Radarr; Seerr still remembers its number.
    arr.items.clear();
    arr.added = [];
    await call('delete', jo, `/${a.body.id}`);
    await until(() => arr.added.length);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/robin/Movies');
    assert.equal((await joinedAmong([b.body.id])).size, 0);
  });

  it('sends nothing when Radarr cannot be asked', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    arr.down = true;
    await call('delete', jo, `/${a.body.id}`);
    await settle();
    assert.equal((await saved(b.body.id)).status, MediaRequestStatus.APPROVED);
    assert.equal(arr.added.length, 1);
  });

  it('sends the next one when Radarr refuses it', async () => {
    let letGo: (ok: boolean) => void = () => undefined;
    arr.hold = new Promise((ok) => (letGo = ok));
    const a = await askMovie(sam);
    const b = await askMovie(robin);
    const c = await call('post', jo, '').send({
      mediaType: 'movie',
      mediaId: MOVIE,
    });
    assert.equal((await joinedAmong([b.body.id, c.body.id])).size, 2);
    letGo(false);
    arr.hold = null;
    await handedOff();
    await settle();
    assert.equal((await saved(a.body.id)).status, MediaRequestStatus.FAILED);
    assert.equal(arr.added.length, 1);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/robin/Movies');
    const joined = await joinedAmong([b.body.id, c.body.id]);
    assert.deepEqual([...joined.keys()], [c.body.id]);
  });

  it('sends the next one when Sonarr refuses it, though it has the show', async () => {
    await askShow(sam, [1]);
    await handedOff();
    let letGo: (ok: boolean) => void = () => undefined;
    arr.hold = new Promise((ok) => (letGo = ok));
    const a = await askShow(jo, [2]);
    const b = await askShow(robin, [1, 2]);
    assert.equal((await joinedAmong([b.body.id])).get(b.body.id)?.whole, true);
    arr.searches = [];
    letGo(false);
    arr.hold = null;
    await until(() => arr.searches.length);
    await settle();
    assert.equal((await saved(a.body.id)).status, MediaRequestStatus.FAILED);
    assert.deepEqual(arr.searches, [
      { name: 'SeasonSearch', seriesId: 7, seasonNumber: 2 },
    ]);
    assert.deepEqual((await joinedAmong([b.body.id])).get(b.body.id), {
      seasons: [1],
      whole: false,
    });
  });

  it('goes on for others when the account is deleted', async () => {
    await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    const c = await call('post', jo, '').send({
      mediaType: 'movie',
      mediaId: MOVIE,
    });
    arr.items.clear();
    arr.added = [];
    const admin = await person('admin', 106, Permission.ADMIN);
    const res = await user('delete', admin, `/user/${sam.id}`);
    assert.equal(res.status, 200, res.text);
    await until(() => arr.added.length);
    await settle();
    assert.equal(arr.added.length, 1);
    assert.equal(arr.added[0].body.rootFolderPath, '/library/robin/Movies');
    const joined = await joinedAmong([b.body.id, c.body.id]);
    assert.deepEqual([...joined.keys()], [c.body.id]);
  });

  it('does not take somebody else with it when the title is cleared', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const { id } = await media();
    await call('delete', jo, `/${a.body.id}`);
    // Asked for at the same moment, whoever is first.
    const [b, cleared] = await Promise.all([
      askMovie(robin),
      user('delete', jo, `/media/${id}?unused=true`),
    ]);
    assert.equal(b.status, 201, b.text);
    assert.ok([204, 409].includes(cleared.status), cleared.text);
    assert.equal((await saved(b.body.id)).status, MediaRequestStatus.APPROVED);
    const now = (await media()).id;
    assert.equal(
      (await user('delete', jo, `/media/${now}?unused=true`)).status,
      409
    );
    await call('delete', jo, `/${b.body.id}`);
    assert.equal(
      (await user('delete', jo, `/media/${now}?unused=true`)).status,
      204
    );
  });

  it('tells managers whose download it is', async () => {
    const a = await askShow(sam, [1, 2]);
    await handedOff();
    const b = await askShow(robin, [2, 3]);
    const one = await user('get', jo, `/request/${b.body.id}`);
    assert.deepEqual([one.body.joined, one.body.joinedSeasons], [false, [2]]);
    const all = await user('get', jo, '/request');
    assert.deepEqual(
      all.body.results.map((r: MediaRequest) => [r.id, r.joinedSeasons]),
      [
        [b.body.id, [2]],
        [a.body.id, []],
      ]
    );
    const own = await user('get', robin, `/request/${b.body.id}`);
    assert.ok(!('joinedSeasons' in own.body));
  });
});

describe('the answer to a request', () => {
  it('says nothing about who else asked', async () => {
    await askMovie(sam);
    await handedOff();
    for (const b of [await askMovie(robin), await askShow(robin, [1])]) {
      assert.equal(b.status, 201, b.text);
      assert.ok(!('requests' in b.body.media));
      assert.ok(!b.text.includes('sam'), b.text);
      assert.equal(b.body.requestedBy.id, robin.id);
      assert.ok(b.body.media.tmdbId);
    }
  });
});

describe('a show somebody else asked for', () => {
  it('is joined where it overlaps and requested for the rest', async () => {
    await askShow(sam, [1, 2]);
    await handedOff();
    arr.searches = [];
    const b = await askShow(robin, [2, 3]);
    assert.equal(b.status, 201, b.text);
    assert.deepEqual(seasonsOf(await saved(b.body.id)), [2, 3]);
    await until(() => arr.searches.length);
    await settle();
    // Not the whole show again: that would look for sam's seasons twice.
    assert.deepEqual(arr.searches, [
      { name: 'SeasonSearch', seriesId: 7, seasonNumber: 3 },
    ]);
    const joined = (await joinedAmong([b.body.id])).get(b.body.id);
    assert.deepEqual(joined, { seasons: [2], whole: false });
  });

  it('is a request when every season was asked for already', async () => {
    const a = await askShow(sam, [1, 2]);
    await handedOff();
    const b = await askShow(robin, [1, 2]);
    assert.equal(b.status, 201, b.text);
    await settle();
    assert.equal(arr.searches.length, 1);
    // Their own seasons again: nothing to ask for.
    assert.equal((await askShow(robin, [1])).status, 202);

    await arrives([1]);
    assert.equal((await saved(b.body.id)).status, MediaRequestStatus.APPROVED);
    await arrives([2]);
    for (const id of [a.body.id, b.body.id])
      assert.equal((await saved(id)).status, MediaRequestStatus.COMPLETED);
  });

  it('is finished at once for seasons that are here', async () => {
    await askShow(sam, [1, 2]);
    await handedOff();
    await arrives([1]);
    arr.searches = [];
    const b = await askShow(robin, [1]);
    assert.equal(b.status, 201, b.text);
    assert.equal((await saved(b.body.id)).status, MediaRequestStatus.COMPLETED);
    // One of two: it finishes with the other.
    const c = await askShow(jo, [1, 2]);
    assert.equal((await saved(c.body.id)).status, MediaRequestStatus.APPROVED);
    await arrives([2]);
    assert.equal((await saved(c.body.id)).status, MediaRequestStatus.COMPLETED);
    assert.deepEqual(arr.searches, []);
  });

  it('is not asked for again when it is in their library', async () => {
    await askShow(sam, [1]);
    await handedOff();
    await arrives([1]);
    plexHas([
      { owner: 'sam', type: MediaType.TV, tmdbId: SHOW },
      { owner: 'robin', type: MediaType.TV, tmdbId: SHOW },
    ]);
    assert.equal((await askShow(robin, [1])).status, 202);
    // On its way for sam: robin's copy doesn't have that season.
    await askShow(sam, [2]);
    assert.equal((await askShow(robin, [1, 2])).status, 201);
  });

  it('keeps single episodes and whole seasons apart', async () => {
    const a = await askShow(sam, [1], { skipSearch: true });
    await handedOff();
    assert.deepEqual(arr.searches, []);
    // Whole: one episode of it being fetched isn't the season.
    const b = await askShow(robin, [1]);
    await until(() => arr.searches.length);
    assert.deepEqual(arr.searches, [
      { name: 'SeasonSearch', seriesId: 7, seasonNumber: 1 },
    ]);
    // An episode of a season that's coming whole is.
    const c = await askShow(jo, [1], { skipSearch: true });
    await settle();
    assert.equal(arr.searches.length, 1);
    const joined = await joinedAmong([a, b, c].map((r) => r.body.id));
    assert.deepEqual([...joined.keys()], [c.body.id]);
  });

  it('can be edited to seasons somebody else asked for', async () => {
    await askShow(sam, [1, 2]);
    await handedOff();
    const b = await askShow(casey, [3]);
    const res = await call('put', casey, `/${b.body.id}`).send({
      mediaType: 'tv',
      seasons: [2, 3],
    });
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(seasonsOf(await saved(b.body.id)), [2, 3]);
  });
});

describe('what the details say can be asked for', () => {
  const says = async (user: User) => {
    const [it] = await Media.getMedia(
      (await media()).tmdbId,
      (await media()).mediaType
    ).then((m) => (m ? [m] : []));
    return joinableFor(it, user);
  };

  it('is a movie somebody else asked for, and not their own', async () => {
    await askMovie(sam);
    await handedOff();
    assert.equal((await says(sam)).joinable, false);
    assert.equal((await says(robin)).joinable, true);
    assert.equal((await says(casey)).joinable, true);
    const lee = await person('lee', 105, Permission.REQUEST);
    assert.equal((await says(lee)).joinable, false);
    const max = await person('robin2', 106, 0);
    assert.equal((await says(max)).joinable, false);
    await askMovie(robin);
    assert.equal((await says(robin)).joinable, false);
    // Here: that's for the libraries panel.
    await arrives();
    assert.equal((await says(casey)).joinable, false);
  });

  it('is the seasons they did not ask for themselves', async () => {
    await askShow(sam, [1, 2]);
    await handedOff();
    await arrives([1]);
    assert.deepEqual((await says(robin)).joinableSeasons, [1, 2]);
    await askShow(robin, [2]);
    assert.deepEqual((await says(robin)).joinableSeasons, [1]);
    assert.deepEqual((await says(sam)).joinableSeasons, []);
  });
});

describe('the buttons on a joined request', () => {
  it('leaves at any stage, and does not pick the download', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    await handedOff();
    const all = await getRepository(MediaRequest).find();
    await markJoined(all);
    const buttons = (user: User, id: number, stage: string) =>
      requestActions(
        user,
        all.find((r) => r.id === id) as MediaRequest,
        { stage } as Parameters<typeof requestActions>[2],
        new Set(['cancel', 'grab', 'releases'])
      );
    assert.equal(buttons(robin, b.body.id, 'downloading').cancel, true);
    assert.equal(buttons(robin, b.body.id, 'transferring').cancel, true);
    assert.equal(
      buttons(robin, b.body.id, 'downloading').chooseDownload,
      false
    );
    assert.equal(buttons(sam, a.body.id, 'transferring').cancel, false);
    assert.equal(buttons(sam, b.body.id, 'downloading').cancel, false);

    // Somebody else waits for sam's download, says the pipeline.
    const held = (user: User, id: number) =>
      requestActions(
        user,
        all.find((r) => r.id === id) as MediaRequest,
        { id, stage: 'downloading', cancelHeld: true, chooseHeld: true },
        new Set(['cancel', 'grab', 'releases'])
      );
    assert.equal(buttons(sam, a.body.id, 'downloading').cancel, true);
    assert.equal(buttons(sam, a.body.id, 'downloading').chooseDownload, true);
    assert.equal(held(sam, a.body.id).cancel, false);
    assert.equal(held(sam, a.body.id).chooseDownload, false);
    assert.equal(held(robin, b.body.id).cancel, true);
  });
});

describe('the copy ledger', () => {
  it('forgets what a request that is gone was waiting for', async () => {
    const a = await askMovie(sam);
    await handedOff();
    const b = await askMovie(robin);
    await ensureFanoutTable();
    for (const [id, owner] of [
      [a.body.id, 'sam'],
      [b.body.id, 'robin'],
    ])
      await datasource.query(
        `insert into media_fanout_intent
        (requestId, mediaType, app, tmdbId, owner, source, status, lastError)
        values (?, 'movie', 'radarr', ?, ?, 'selected-tag', 'pending',
        'movie_file_not_available_yet')`,
        [id, MOVIE, owner]
      );
    const status = async (owner: string) =>
      (await libraryLedger(MediaType.MOVIE, MOVIE, null)).owners.find(
        (o) => o.owner === owner
      );
    assert.equal((await status('robin'))?.status, 'pending');
    // The download is what takes the time, not the copy.
    assert.equal((await status('robin'))?.waitingSeconds, null);
    await call('delete', jo, `/${b.body.id}`);
    assert.equal((await status('robin'))?.status, 'missing');
    assert.equal((await status('sam'))?.status, 'pending');
  });
});
