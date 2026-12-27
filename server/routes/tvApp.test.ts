// Levac fork: what the Levac TV app does, over the real routes, with each person
// signed in by their own Plex token and nothing but the session cookie after
// that. All names are made up. The table these follow is fork/TV-API.md.
import assert from 'node:assert/strict';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import PlexTvAPI from '@server/api/plextv';
import TheMovieDb from '@server/api/themoviedb';
import { ANIME_KEYWORD_ID } from '@server/api/themoviedb/constants';
import type {
  TmdbMovieDetails,
  TmdbTvDetails,
} from '@server/api/themoviedb/interfaces';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { MediaServerType } from '@server/constants/server';
import { getRepository } from '@server/datasource';
import { MediaRequest } from '@server/entity/MediaRequest';
import OverrideRule from '@server/entity/OverrideRule';
import { User } from '@server/entity/User';
import { Permission } from '@server/lib/permissions';
import {
  getSettings,
  type RadarrSettings,
  type SonarrSettings,
} from '@server/lib/settings';
import routes from '@server/routes';
import { setupTestDb } from '@server/test/db';
import {
  CONTROL_KEY,
  READ_KEY,
  person,
  plexHas,
  seedMedia,
  seedRequest,
  setupPipeline,
} from '@server/test/pipeline';
import cookieParser from 'cookie-parser';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import session from 'express-session';
import path from 'node:path';
import request from 'supertest';

const { fake, forget } = setupPipeline();
setupTestDb();

const API_KEY = 'the-admin-api-key';
const ADMIN_TOKEN = 'stored-admin-token';
const MOVIE = 603;
const SHOW = 1399;

/** What TMDB says about some titles only. */
const extra = new Map<number, object>();
const details = (id: number) => ({
  id,
  genres: [],
  original_language: 'en',
  keywords: { keywords: [], results: [] },
  external_ids: { tvdb_id: 5000 + id },
  ...extra.get(id),
  seasons: [1, 2].map((season_number) => ({ season_number })),
});
for (const [name, value] of [
  [
    'getMovie',
    async ({ movieId }: { movieId: number }) =>
      details(movieId) as unknown as TmdbMovieDetails,
  ],
  [
    'getTvShow',
    async ({ tvId }: { tvId: number }) =>
      details(tvId) as unknown as TmdbTvDetails,
  ],
] as const)
  Object.defineProperty(TheMovieDb.prototype, name, {
    get: () => value,
    set() {},
    configurable: true,
  });

// ---------------------------------------------------------------- plex.tv

interface Account {
  id: number;
  email: string | null;
  username: string;
}
/** Who plex.tv says each token belongs to; a status, or nothing, is an error. */
const plexTokens = new Map<string, Account | number>();
/** Accounts the server is shared with. */
const shared = new Set<number>();

mock.method(
  PlexTvAPI.prototype,
  'getUser',
  async function (this: { authToken: string }) {
    const found = plexTokens.get(this.authToken) ?? 401;
    if (typeof found !== 'number')
      return { ...found, thumb: '', authToken: this.authToken };
    throw new Error('Invalid auth token', {
      cause: found ? { response: { status: found } } : { code: 'ETIMEDOUT' },
    });
  }
);
mock.method(PlexTvAPI.prototype, 'checkUserAccess', async (id: number) =>
  shared.has(id)
);

// ---------------------------------------------------------------- the server

let app: express.Express;

before(() => {
  app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use(
    '/api',
    session({ secret: 'test', resave: false, saveUninitialized: false })
  );
  // As in server/index.ts, security included.
  app.use(
    OpenApiValidator.middleware({
      apiSpec: path.join(__dirname, '../../seerr-api.yml'),
      validateRequests: true,
    })
  );
  app.use('/api/v1', routes);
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

const signIn = (agent: ReturnType<typeof request.agent>, authToken: string) =>
  agent.post('/api/v1/auth/plex').send({ authToken });

/** Everything any answer said, to look for what must never be in one. */
let said = '';

/** A TV with one profile signed in. */
async function tv(token: string) {
  const agent = request.agent(app);
  const res = await signIn(agent, token);
  assert.equal(res.status, 200, res.text);
  said += res.text;
  const call = async (method: 'get' | 'post', url: string, body?: object) => {
    const sent = agent[method](`/api/v1${url}`);
    const answer = await (body ? sent.send(body) : sent);
    said += answer.text;
    return answer;
  };
  return {
    get: (url: string) => call('get', url),
    post: (url: string, body: object = {}) => call('post', url, body),
  };
}

let admin: User;
/** Own library; requests wait for approval, as a child's do. */
let sam: User;
/** Own library, sees sam's too; auto-approved. */
let robin: User;
/** No library of their own, and none shared with them. */
let lee: User;

const mainSettings = { ...getSettings().main };
const { radarr, sonarr } = getSettings();

beforeEach(async () => {
  said = '';
  extra.clear();
  Object.assign(getSettings().main, {
    apiKey: API_KEY,
    mediaServerType: MediaServerType.PLEX,
    mediaServerLogin: true,
    newPlexLogin: false,
  });
  getSettings().radarr = [
    {
      id: 1,
      name: 'Radarr',
      isDefault: true,
      is4k: false,
      activeDirectory: '/library/admin/Movies',
    } as RadarrSettings,
  ];
  const users = getRepository(User);
  await users.delete({ email: 'demo@seerr.dev' });
  await users.update(1, { plexId: 1, plexToken: ADMIN_TOKEN });
  admin = await users.findOneOrFail({ where: { id: 1 } });
  const { REQUEST, AUTO_APPROVE } = Permission;
  sam = await person('sam', 101, REQUEST);
  robin = await person('robin', 102, REQUEST | AUTO_APPROVE);
  lee = await person('lee', 103, REQUEST);
  plexTokens.clear();
  shared.clear();
  for (const u of [admin, sam, robin, lee]) {
    plexTokens.set(`${u.username}-tv`, {
      id: u.plexId as number,
      email: u.email,
      username: u.plexUsername as string,
    });
    if (u.id !== 1) shared.add(u.plexId as number);
  }
  plexTokens.set(ADMIN_TOKEN, {
    id: 1,
    email: admin.email,
    username: 'admin',
  });
  await getRepository(OverrideRule).save(
    [sam, robin].map(
      (u, i) =>
        new OverrideRule({
          users: String(u.id),
          radarrServiceId: 1,
          profileId: 6,
          rootFolder: `/library/${u.username}/Movies`,
          tags: String(i + 11),
        })
    )
  );
});
afterEach(() => {
  Object.assign(getSettings().main, mainSettings);
  getSettings().radarr = radarr;
  getSettings().sonarr = sonarr;
  for (const secret of [
    READ_KEY,
    CONTROL_KEY,
    API_KEY,
    fake.url,
    ADMIN_TOKEN,
    'plexToken',
    'admin-tv',
    'sam-tv',
    'robin-tv',
    'lee-tv',
  ])
    assert.ok(!said.includes(secret), `an answer contains ${secret}`);
});

const storedToken = async (id: number) =>
  (
    await getRepository(User).findOneOrFail({
      select: { id: true, plexToken: true },
      where: { id },
    })
  ).plexToken;

// ---------------------------------------------------------------- signing in

describe('signing a TV in', () => {
  it('knows the person by their own Plex token, without a user list', async () => {
    for (const user of [admin, sam, robin, lee]) {
      const me = await (await tv(`${user.username}-tv`)).get('/auth/me');
      assert.equal(me.status, 200);
      assert.equal(me.body.id, user.id);
      assert.equal(me.body.permissions, user.permissions);
    }
  });

  it('needs a sign-in for every route', async () => {
    for (const url of [
      '/pipeline/requests',
      '/pipeline/requests/1',
      '/pipeline/libraries',
      '/pipeline/imdb?titles=tv:1396',
      `/pipeline/title/movie/${MOVIE}/delete`,
      '/levactv/release',
      '/levactv/release/apk',
    ]) {
      const none = await request(app).get(`/api/v1${url}`);
      assert.equal(none.status, 401, url);
      // A cookie that ran out is a 403, like a missing permission.
      const old = await request(app)
        .get(`/api/v1${url}`)
        .set('Cookie', 'connect.sid=s%3Aold.old');
      assert.equal(old.status, 403, url);
    }
  });

  it('refuses a token Plex refuses, and people the server is not shared with', async () => {
    assert.equal((await signIn(request.agent(app), 'made-up')).status, 500);
    shared.delete(101);
    assert.equal((await signIn(request.agent(app), 'sam-tv')).status, 403);
  });
});

describe("user 1's stored Plex token", () => {
  it('stays when a TV signs in and it still works', async () => {
    await tv('admin-tv');
    assert.equal(await storedToken(1), ADMIN_TOKEN);
  });

  it('is replaced once Plex refuses it, or it was never there', async () => {
    plexTokens.set(ADMIN_TOKEN, 401);
    await tv('admin-tv');
    assert.equal(await storedToken(1), 'admin-tv');
    await getRepository(User).update(1, { plexToken: '' });
    await tv('admin-tv');
    assert.equal(await storedToken(1), 'admin-tv');
  });

  it('stays when Plex is only slow or down', async () => {
    for (const status of [0, 429, 503]) {
      plexTokens.set(ADMIN_TOKEN, status);
      await tv('admin-tv');
      assert.equal(await storedToken(1), ADMIN_TOKEN);
    }
  });

  it("isn't touched by anybody else's sign-in", async () => {
    await tv('sam-tv');
    assert.equal(await storedToken(1), ADMIN_TOKEN);
    assert.equal(await storedToken(sam.id), 'sam-tv');
  });
});

describe('a Plex Home managed user, who has no email', () => {
  for (const email of [null, '']) {
    const kind = email === null ? 'null' : 'blank';

    it(`signs in when linked to a Seerr user, and keeps what it has (${kind})`, async () => {
      plexTokens.set('kid-tv', { id: 101, email, username: '' });
      const me = await (await tv('kid-tv')).get('/auth/me');
      assert.equal(me.body.id, sam.id);
      assert.equal(me.body.email, 'sam@example.com');
      assert.equal(me.body.plexUsername, 'sam');
    });

    it(`is refused when not linked, whatever newPlexLogin says (${kind})`, async () => {
      plexTokens.set('kid-tv', { id: 555, email, username: '' });
      shared.add(555);
      for (const newPlexLogin of [false, true]) {
        getSettings().main.newPlexLogin = newPlexLogin;
        const before = await getRepository(User).count();
        assert.equal((await signIn(request.agent(app), 'kid-tv')).status, 403);
        assert.equal(await getRepository(User).count(), before);
      }
    });

    it(`never gets the account of another one without an email (${kind})`, async () => {
      await getRepository(User).update(lee.id, { email: '' });
      plexTokens.set('kid-tv', { id: 555, email, username: '' });
      shared.add(555);
      assert.equal((await signIn(request.agent(app), 'kid-tv')).status, 403);
      assert.equal(await storedToken(lee.id), 't');
    });
  }
});

// ---------------------------------------------------------------- requesting

const saved = (id: number) =>
  getRepository(MediaRequest).findOneOrFail({ where: { id } });

describe('requesting from a TV', () => {
  const wants = {
    mediaType: 'movie',
    mediaId: MOVIE,
    // Somebody else's library.
    serverId: 1,
    rootFolder: '/library/admin/Movies',
    tags: [99],
  };

  it('goes to their own library whatever folder is sent, advanced or not', async () => {
    let mediaId = MOVIE;
    for (const advanced of [0, Permission.REQUEST_ADVANCED])
      for (const [user, tag] of [
        [sam, 11],
        [robin, 12],
      ] as const) {
        await getRepository(User).update(user.id, {
          permissions: user.permissions | advanced,
        });
        const res = await (
          await tv(`${user.username}-tv`)
        ).post('/request', { ...wants, mediaId: mediaId++ });
        assert.equal(res.status, 201, res.text);
        const made = await saved(res.body.id);
        assert.equal(made.requestedBy.id, user.id);
        assert.equal(made.rootFolder, `/library/${user.username}/Movies`);
        assert.deepEqual(made.tags?.map(Number), [tag]);
        assert.equal(made.profileId, 6);
      }
  });

  // Folders that are, or lead to, somebody else's library, however written, and
  // that library's tag without a folder.
  const ELSEWHERE = [
    '/library/admin/Movies',
    '/library//admin/Movies',
    '/library/./admin/Movies',
    '/library/lee/../admin/Movies',
    '/library/sam/../admin/Movies',
    '//library/admin/Movies',
    '/mnt/other',
    undefined,
  ].map((rootFolder) => ({ rootFolder, tags: [99] }));

  for (const [name, folder, tags] of [
    ['a person without a library', null, null],
    ['a person with their own', '/library/sam/Movies', [11]],
  ] as const)
    it(`takes no folder or tag from ${name}, on asking or editing`, async () => {
      const user = folder ? sam : lee;
      await getRepository(User).update(user.id, {
        permissions: user.permissions | Permission.REQUEST_ADVANCED,
      });
      const agent = request.agent(app);
      await signIn(agent, `${user.username}-tv`);
      const check = async (id: number, what: string) => {
        const now = await saved(id);
        assert.equal(now.rootFolder, folder, what);
        assert.deepEqual(now.tags?.map(Number) ?? null, tags, what);
      };
      let mediaId = MOVIE;
      for (const sent of ELSEWHERE) {
        const what = String(sent.rootFolder);
        const made = await agent
          .post('/api/v1/request')
          .send({ ...wants, ...sent, mediaId: mediaId++ });
        assert.equal(made.status, 201, made.text);
        await check(made.body.id, `POST ${what}`);
        const edited = await agent
          .put(`/api/v1/request/${made.body.id}`)
          .send({ ...wants, ...sent, profileId: 8 });
        assert.equal(edited.status, 200, edited.text);
        await check(made.body.id, `PUT ${what}`);
        // The quality is theirs to pick.
        assert.equal((await saved(made.body.id)).profileId, 8);
      }
    });

  it('takes no folder or tag for 4K either, which has no rules', async () => {
    getSettings().radarr.push({
      id: 2,
      isDefault: true,
      is4k: true,
      activeDirectory: '/library/admin/Movies 4K',
    } as RadarrSettings);
    await getRepository(User).update(sam.id, {
      permissions:
        sam.permissions | Permission.REQUEST_ADVANCED | Permission.REQUEST_4K,
    });
    const sams = await tv('sam-tv');
    let mediaId = MOVIE;
    for (const sent of ELSEWHERE) {
      const res = await sams.post('/request', {
        ...wants,
        ...sent,
        serverId: 2,
        is4k: true,
        mediaId: mediaId++,
      });
      assert.equal(res.status, 201, res.text);
      const made = await saved(res.body.id);
      assert.equal(made.rootFolder, null);
      assert.equal(made.tags, null);
    }
  });

  it("lets a person's more specific rule go first, advanced or not", async () => {
    await getRepository(OverrideRule).save(
      new OverrideRule({
        users: String(sam.id),
        radarrServiceId: 1,
        genre: '16',
        profileId: 9,
        rootFolder: '/library/sam/Cartoons',
      })
    );
    let mediaId = MOVIE;
    for (const advanced of [0, Permission.REQUEST_ADVANCED]) {
      await getRepository(User).update(sam.id, {
        permissions: sam.permissions | advanced,
      });
      extra.set(++mediaId, { genres: [{ id: 16, name: 'Animation' }] });
      const res = await (
        await tv('sam-tv')
      ).post('/request', { mediaType: 'movie', mediaId });
      assert.equal(res.status, 201, res.text);
      const made = await saved(res.body.id);
      assert.equal(made.rootFolder, '/library/sam/Cartoons');
      assert.equal(made.profileId, 9);
    }
  });

  it("keeps a matching rule's tags when it names no folder", async () => {
    await getRepository(OverrideRule).save(
      new OverrideRule({ radarrServiceId: 1, genre: '16', tags: '30,11' })
    );
    let mediaId = MOVIE;
    for (const advanced of [0, Permission.REQUEST_ADVANCED]) {
      await getRepository(User).update(sam.id, {
        permissions: sam.permissions | advanced,
      });
      extra.set(++mediaId, { genres: [{ id: 16, name: 'Animation' }] });
      const res = await (
        await tv('sam-tv')
      ).post('/request', { mediaType: 'movie', mediaId, tags: [99] });
      assert.equal(res.status, 201, res.text);
      const made = await saved(res.body.id);
      assert.equal(made.rootFolder, '/library/sam/Movies');
      assert.deepEqual(made.tags?.map(Number), [11, 30]);
    }
  });

  it('sends anime to their own library too, though Seerr skips the rules', async () => {
    getSettings().sonarr = [
      {
        id: 5,
        isDefault: true,
        is4k: false,
        activeDirectory: '/library/admin/TV Shows',
        activeAnimeDirectory: '/library/admin/TV Shows',
      } as SonarrSettings,
    ];
    await getRepository(OverrideRule).save(
      new OverrideRule({
        users: String(sam.id),
        sonarrServiceId: 5,
        profileId: 6,
        rootFolder: '/library/sam/TV Shows',
        tags: '21',
      })
    );
    extra.set(SHOW, {
      keywords: { results: [{ id: ANIME_KEYWORD_ID, name: 'anime' }] },
    });
    const anime = { mediaType: 'tv', mediaId: SHOW };
    const res = await (
      await tv('sam-tv')
    ).post('/request', { ...anime, seasons: [1] });
    assert.equal(res.status, 201, res.text);
    const made = await saved(res.body.id);
    assert.equal(made.rootFolder, '/library/sam/TV Shows');
    assert.deepEqual(made.tags?.map(Number), [21]);
    // An admin's stays with the server's anime settings.
    const admins = await (
      await tv('admin-tv')
    ).post('/request', { ...anime, seasons: [2] });
    assert.equal((await saved(admins.body.id)).rootFolder, null);
  });

  it('lets an admin choose the folder', async () => {
    const res = await (
      await tv('admin-tv')
    ).post('/request', { ...wants, rootFolder: '/library/robin/Movies' });
    assert.equal(res.status, 201, res.text);
    assert.equal(
      (await saved(res.body.id)).rootFolder,
      '/library/robin/Movies'
    );
  });

  it('is no way to ask as somebody else', async () => {
    const res = await (
      await tv('sam-tv')
    ).post('/request', { ...wants, userId: robin.id });
    assert.equal(res.status, 403);
    assert.equal(await getRepository(MediaRequest).count(), 0);
  });

  it('waits for approval, which only an admin can give', async () => {
    const kid = await tv('sam-tv');
    const { body } = await kid.post('/request', wants);
    assert.equal(body.status, MediaRequestStatus.PENDING);
    for (const who of ['sam-tv', 'robin-tv', 'lee-tv'])
      assert.equal(
        (await (await tv(who)).post(`/request/${body.id}/approve`)).status,
        403
      );
    assert.equal((await saved(body.id)).status, MediaRequestStatus.PENDING);
    const ok = await (await tv('admin-tv')).post(`/request/${body.id}/approve`);
    assert.equal(ok.status, 200);
    assert.equal((await saved(body.id)).status, MediaRequestStatus.APPROVED);
  });
});

// ---------------------------------------------------------------- the lists

const row = (id: number, more: object = {}) => ({
  id,
  stage: 'downloading',
  headline: 'Downloading',
  ratingKey: `9${id}`,
  timeline: [{ at: null, kind: 'info', text: `See ${fake.url}/x` }],
  ...more,
});

describe("the TV's request list", () => {
  let mine: Record<string, MediaRequest>;

  beforeEach(async () => {
    const movie = await seedMedia(MediaType.MOVIE, MOVIE);
    const show = await seedMedia(MediaType.TV, SHOW);
    mine = {
      sam: await seedRequest(movie, sam),
      waiting: await seedRequest(show, sam, {
        status: MediaRequestStatus.PENDING,
        seasons: [1],
      }),
      robin: await seedRequest(movie, robin, {
        status: MediaRequestStatus.COMPLETED,
      }),
      admin: await seedRequest(movie, admin),
      declined: await seedRequest(movie, robin, {
        status: MediaRequestStatus.DECLINED,
      }),
    };
    fake.rows([
      row(mine.sam.id),
      row(mine.waiting.id, { stage: 'requested' }),
      row(mine.robin.id, { stage: 'library', done: true }),
      row(mine.admin.id),
      row(mine.declined.id),
    ]);
    // A person without a library sees none; sam's is shared with robin.
    plexHas([{ owner: 'sam', type: MediaType.MOVIE, tmdbId: MOVIE }]);
  });

  const list = async (token: string) => {
    const res = await (await tv(token)).get('/pipeline/requests');
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.available, true);
    return res.body.requests as Record<string, unknown>[];
  };
  const ids = (rows: Record<string, unknown>[]) => rows.map((r) => r.requestId);

  it('has waiting and finished ones too, and only those the person can see', async () => {
    const { sam: s, waiting: w, robin: r, admin: a } = mine;
    assert.deepEqual(ids(await list('sam-tv')), [w.id, s.id]);
    assert.deepEqual(ids(await list('robin-tv')), [r.id, w.id, s.id]);
    assert.deepEqual(ids(await list('lee-tv')), []);
    assert.deepEqual(ids(await list('admin-tv')), [a.id, r.id, w.id, s.id]);
  });

  it('says which title it is, and who asked only to those who may know', async () => {
    const [done, waiting, theirs] = await list('robin-tv');
    const pick = (r: Record<string, unknown>) =>
      Object.fromEntries(
        [
          'type',
          'tmdbId',
          'mine',
          'approval',
          'library',
          'requestedBy',
          'ratingKey',
          'done',
        ].map((k) => [k, r[k]])
      );
    assert.deepEqual(pick(done), {
      type: 'movie',
      tmdbId: MOVIE,
      mine: true,
      approval: 'approved',
      library: 'Robin',
      requestedBy: 'robin',
      ratingKey: `9${mine.robin.id}`,
      done: true,
    });
    assert.equal(waiting.approval, 'pending');
    assert.deepEqual(pick(theirs), {
      type: 'movie',
      tmdbId: MOVIE,
      mine: false,
      approval: 'approved',
      library: 'Sam',
      requestedBy: null,
      ratingKey: null,
      done: false,
    });
    const all = await list('admin-tv');
    assert.equal(all.at(-1)?.requestedBy, 'sam');
  });

  it('says so when there is no pipeline to ask', async () => {
    fake.on('GET /api/requests', [500, {}]);
    forget();
    const res = await (await tv('sam-tv')).get('/pipeline/requests');
    assert.deepEqual(res.body, { available: false, requests: [] });
  });

  it('opens one with its history, for people who can see it', async () => {
    const url = `/pipeline/requests/${mine.sam.id}`;
    for (const who of ['sam-tv', 'robin-tv', 'admin-tv']) {
      const res = await (await tv(who)).get(url);
      assert.equal(res.status, 200, who);
      assert.equal(res.body.requestId, mine.sam.id);
      assert.equal(res.body.timeline.length, 1);
    }
    assert.equal((await (await tv('lee-tv')).get(url)).status, 404);
    // As if it weren't there.
    const hidden = `/pipeline/requests/${mine.admin.id}`;
    const res = await (await tv('robin-tv')).get(hidden);
    assert.equal(res.status, 404);
    assert.deepEqual(
      res.body,
      (await (await tv('robin-tv')).get('/pipeline/requests/99999')).body
    );
  });

  it('opens a declined one for the person who asked', async () => {
    const res = await (
      await tv('robin-tv')
    ).get(`/pipeline/requests/${mine.declined.id}`);
    assert.equal(res.body.approval, 'declined');
  });

  it('falls back to the list, then says what is wrong', async () => {
    const id = mine.sam.id;
    fake.on(`GET /api/requests/${id}`, [500, {}]);
    const sams = await tv('sam-tv');
    const listed = await sams.get(`/pipeline/requests/${id}`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.headline, 'Downloading');
    fake.rows([]);
    forget();
    assert.equal((await sams.get(`/pipeline/requests/${id}`)).status, 503);
    fake.on(`GET /api/requests/${id}`, [404, { error: 'not found' }]);
    forget();
    assert.equal((await sams.get(`/pipeline/requests/${id}`)).status, 404);
  });
});

describe("the TV's library index", () => {
  beforeEach(() => {
    fake.on('GET /api/libraries', [
      200,
      {
        titles: [
          { type: 'movie', tmdb: MOVIE, owners: ['sam', 'admin'] },
          { type: 'tv', tmdb: SHOW, owners: ['robin', 'sam'], follow: 'on' },
          { type: 'tv', tmdb: 2, owners: ['sam'], follow: 'off' },
          { type: 'movie', tmdb: 3, owners: ['admin'], path: '/library/x' },
          { type: 'movie', tmdb: null, owners: ['sam'] },
        ],
      },
    ]);
  });

  const titles = async (token: string) => {
    const res = await (await tv(token)).get('/pipeline/libraries');
    assert.equal(res.status, 200, res.text);
    return res.body.titles;
  };
  const movie = { type: 'movie', tmdb: MOVIE, follow: null };
  const show = { type: 'tv', tmdb: SHOW };

  it('names only the libraries the person can see', async () => {
    assert.deepEqual(await titles('sam-tv'), [
      { ...movie, owners: ['sam'] },
      { ...show, owners: ['sam'], follow: 'on' },
      { type: 'tv', tmdb: 2, owners: ['sam'], follow: 'off' },
    ]);
    assert.deepEqual(await titles('robin-tv'), [
      { ...movie, owners: ['sam'] },
      { ...show, owners: ['robin', 'sam'], follow: 'on' },
      // In sam's only: not robin's to track.
      { type: 'tv', tmdb: 2, owners: ['sam'], follow: null },
    ]);
    assert.deepEqual(await titles('lee-tv'), []);
    assert.equal((await titles('admin-tv')).length, 4);
  });
});

// ---------------------------------------------------------------- libraries

describe('changing and deleting from a TV', () => {
  const LIBRARIES = `/pipeline/title/movie/${MOVIE}/libraries`;
  const DELETE = `/pipeline/title/movie/${MOVIE}/delete`;

  function held(...has: string[]) {
    const body = {
      copies: has.length,
      libraries: ['admin', 'sam', 'robin'].map((owner) => ({
        owner,
        has: has.includes(owner),
        canAdd: !has.includes(owner),
        canRemove: has.length > 1 && has.includes(owner),
      })),
    };
    fake.on(`GET /api/libraries/movie/${MOVIE}`, [200, body]);
    fake.on(`POST /api/libraries/movie/${MOVIE}`, [200, body]);
  }
  const deleting = (owner: string) =>
    fake.on(`GET /api/title/movie/${MOVIE}/delete`, [
      200,
      { state: 'deleting', step: 'Taking it out', owner, whole: false },
    ]);

  beforeEach(async () => {
    await seedMedia(MediaType.MOVIE, MOVIE, MediaStatus.AVAILABLE);
    fake.on(`POST /api/title/movie/${MOVIE}/delete`, (call) => [
      202,
      { state: 'deleting', ...(call.body as object) },
    ]);
  });

  it("deletes only the person's own copy, and never on someone else's say-so", async () => {
    held('sam', 'robin', 'admin');
    for (const who of ['sam', 'robin']) {
      const set = await tv(`${who}-tv`);
      for (const owner of ['admin', who === 'sam' ? 'robin' : 'sam'])
        assert.equal(
          (await set.post(DELETE, { whole: false, owner })).status,
          403
        );
      // Ids that aren't ours to be told are ignored.
      const res = await set.post(DELETE, {
        whole: false,
        userId: admin.id,
        ratingKey: '12345',
      });
      assert.equal(res.status, 202, res.text);
      assert.equal(res.body.owner, who);
    }
    assert.deepEqual(fake.sent(`POST /api/title/movie/${MOVIE}/delete`), [
      { owner: 'sam', whole: false },
      { owner: 'robin', whole: false },
    ]);
  });

  it('leaves the last copy to an admin', async () => {
    held('sam');
    const sams = await tv('sam-tv');
    for (const whole of [true, false])
      assert.equal((await sams.post(DELETE, { whole })).status, 403);
    assert.deepEqual(fake.did(), []);
    const res = await (
      await tv('admin-tv')
    ).post(DELETE, { whole: true, owner: 'sam' });
    assert.equal(res.status, 202, res.text);
  });

  it('does nothing for a person without a library', async () => {
    held('sam', 'admin');
    const lees = await tv('lee-tv');
    assert.equal((await lees.post(DELETE, { whole: false })).status, 409);
    assert.equal((await lees.post(LIBRARIES, { want: 'add' })).status, 403);
    assert.equal(
      (await lees.post(LIBRARIES, { want: 'remove', owners: ['sam'] })).status,
      403
    );
    assert.deepEqual((await lees.get(LIBRARIES)).body.libraries, []);
    assert.deepEqual(fake.did(), []);
  });

  it('copies in and takes out of their own library only', async () => {
    held('sam', 'admin');
    const robins = await tv('robin-tv');
    const added = await robins.post(LIBRARIES, {
      want: 'add',
      userId: admin.id,
      ratingKey: '12345',
    });
    assert.deepEqual(added.body.results, [{ owner: 'robin', error: null }]);
    assert.equal(
      (await robins.post(LIBRARIES, { want: 'add', owners: ['admin'] })).status,
      403
    );
    assert.deepEqual(fake.sent(`POST /api/libraries/movie/${MOVIE}`), [
      { owner: 'robin', want: 'add' },
    ]);
  });

  it('tells how a delete is going to the owner and an admin', async () => {
    deleting('sam');
    for (const who of ['sam-tv', 'admin-tv']) {
      const res = await (await tv(who)).get(DELETE);
      assert.equal(res.status, 200);
      assert.equal(res.body.job.state, 'deleting');
    }
    for (const who of ['robin-tv', 'lee-tv'])
      assert.deepEqual((await (await tv(who)).get(DELETE)).body, { job: null });
  });

  it("doesn't take a pipeline that is away for a finished delete", async () => {
    const sams = await tv('sam-tv');
    assert.deepEqual((await sams.get(DELETE)).body, { job: null });
    fake.on(`GET /api/title/movie/${MOVIE}/delete`, [500, {}]);
    assert.equal((await sams.get(DELETE)).status, 503);
  });
});
