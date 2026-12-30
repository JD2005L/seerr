// Levac fork: a stand-in Media Pipeline, over real HTTP, and the people and
// titles the pipeline route tests share. All names are made up.
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { UserType } from '@server/constants/user';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import SeasonRequest from '@server/entity/SeasonRequest';
import { User } from '@server/entity/User';
import {
  librarySources,
  resetLibraryAccessCache,
  type LibraryIndex,
} from '@server/lib/libraryAccess';
import { Permission } from '@server/lib/permissions';
import {
  PIPELINE_ACTIONS,
  pipelineTimeouts,
  resetPipelineCapabilities,
} from '@server/lib/pipelineClient';
import { releaseWait, resetPipelineControl } from '@server/lib/pipelineControl';
import {
  pipelineSources,
  resetPipelineCache,
  type PipelineRow,
} from '@server/lib/pipelineStatus';
import { resetTitleLibraries } from '@server/lib/titleLibraries';
import { isAuthenticated } from '@server/middleware/auth';
import mediaRoutes from '@server/routes/media';
import pipelineRoutes from '@server/routes/pipeline';
import requestRoutes from '@server/routes/request';
import userRoutes from '@server/routes/user';
import { MediaRequestSubscriber } from '@server/subscriber/MediaRequestSubscriber';
import express from 'express';
import * as OpenApiValidator from 'express-openapi-validator';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, afterEach, before, beforeEach, mock } from 'node:test';
import request from 'supertest';

export const READ_KEY = 'read-key';
export const CONTROL_KEY = 'control-key';

interface Call {
  method: string;
  path: string;
  key: string | undefined;
  body: unknown;
}
type Reply = [status: number, body: unknown] | 'hang';
type Handler = (call: Call) => Reply | Promise<Reply>;

export class FakePipeline {
  calls: Call[] = [];
  url = '';
  private handlers = new Map<string, Handler>();
  private server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => (text += chunk));
    req.on('end', async () => {
      const call: Call = {
        method: req.method ?? '',
        path: req.url ?? '',
        key: req.headers['x-api-key'] as string | undefined,
        body: text ? JSON.parse(text) : undefined,
      };
      this.calls.push(call);
      const handler =
        this.handlers.get(`${call.method} ${call.path}`) ??
        this.handlers.get(`${call.method} ${call.path.split('?')[0]}`);
      const reply = handler
        ? await handler(call)
        : ([404, { error: 'not found' }] as Reply);
      if (reply === 'hang') return;
      res.writeHead(reply[0], { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply[1]));
    });
  });

  on(route: string, reply: Reply | Handler) {
    this.handlers.set(route, typeof reply === 'function' ? reply : () => reply);
  }

  /** What it was asked to do: "POST /api/...", without the reads. */
  did() {
    return this.calls
      .filter((c) => c.method !== 'GET')
      .map((c) => `${c.method} ${c.path}`);
  }

  sent(route: string) {
    return this.calls
      .filter((c) => `${c.method} ${c.path.split('?')[0]}` === route)
      .map((c) => c.body);
  }

  async start() {
    await new Promise<void>((ok) => this.server.listen(0, '127.0.0.1', ok));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop() {
    this.server.closeAllConnections();
    await new Promise((ok) => this.server.close(ok));
  }

  reset(actions: readonly string[] | null = PIPELINE_ACTIONS) {
    this.calls = [];
    this.handlers.clear();
    if (actions)
      this.on('GET /api/capabilities', [200, { version: '1.17.0', actions }]);
  }

  /** The request list, and each request on its own. */
  rows(rows: PipelineRow[]) {
    this.on('GET /api/requests', [200, { requests: rows }]);
    for (const row of rows) this.on(`GET /api/requests/${row.id}`, [200, row]);
  }
}

export interface People {
  /** Asks for things; no auto-approval. */
  sam: User;
  /** Sam's library is shared with them; auto-approved. */
  robin: User;
  /** Sees only their own library. */
  casey: User;
  /** Manages requests. */
  jo: User;
  /** Manages users, not requests. */
  max: User;
}

export async function person(
  name: string,
  plexId: number,
  permissions: number
) {
  const user = new User({
    plexId,
    plexToken: 't',
    plexUsername: name,
    username: name,
    email: `${name}@example.com`,
    userType: UserType.PLEX,
    permissions,
    avatar: '',
  });
  return getRepository(User).save(user);
}

export async function seedPeople(): Promise<People> {
  const { REQUEST, AUTO_APPROVE, MANAGE_REQUESTS, MANAGE_USERS } = Permission;
  return {
    sam: await person('sam', 101, REQUEST),
    robin: await person('robin', 102, REQUEST | AUTO_APPROVE),
    casey: await person('casey', 103, REQUEST),
    jo: await person('jo', 104, REQUEST | MANAGE_REQUESTS),
    max: await person('max', 105, REQUEST | MANAGE_USERS),
  };
}

/** Everyone has a movie and a TV library; sam's are shared with robin. */
export const SECTIONS: LibraryIndex['sections'] = [
  'sam',
  'robin',
  'casey',
  'jo',
].flatMap((owner, i) => [
  { key: `${i}m`, title: `Movies-${owner}`, owner },
  { key: `${i}t`, title: `TV-${owner}`, owner },
]);

/** Which libraries Plex says hold which titles. */
export function plexHas(
  held: { owner: string; type: MediaType; tmdbId: number }[]
) {
  librarySources.loadIndex = async () => ({
    sections: SECTIONS,
    entries: held.map(({ owner, type, tmdbId }) => ({
      section:
        SECTIONS.find(
          (s) =>
            s.owner === owner &&
            s.key.endsWith(type === MediaType.MOVIE ? 'm' : 't')
        )?.key ?? '',
      type,
      tmdbId,
      addedAt: 1,
    })),
  });
  resetLibraryAccessCache();
}

export async function seedMedia(
  type: MediaType,
  tmdbId: number,
  status = MediaStatus.PROCESSING
) {
  return getRepository(Media).save(
    new Media({ mediaType: type, tmdbId, status, status4k: 1 })
  );
}

export async function seedRequest(
  media: Media,
  requestedBy: User,
  {
    status = MediaRequestStatus.APPROVED,
    seasons = [] as number[],
    owner = requestedBy.username as string,
    createdAt = undefined as Date | undefined,
  } = {}
) {
  const requests = getRepository(MediaRequest);
  const made = await requests.save(
    new MediaRequest({
      type: media.mediaType,
      status,
      media,
      requestedBy,
      is4k: false,
      rootFolder: `/library/${owner}/${media.mediaType === MediaType.MOVIE ? 'Movies' : 'TV Shows'}`,
      seasons: seasons.map(
        (seasonNumber) => new SeasonRequest({ seasonNumber, status })
      ),
    })
  );
  if (createdAt) await requests.update(made.id, { createdAt });
  return made;
}

/**
 * The routes as the server mounts them, checked against seerr-api.yml, with the
 * caller taken from a header instead of a login.
 */
export function pipelineApp() {
  const app = express();
  app.use(express.json());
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
  app.use('/api/v1/pipeline', isAuthenticated(), pipelineRoutes);
  app.use('/api/v1/request', isAuthenticated(), requestRoutes);
  app.use('/api/v1/media', isAuthenticated(), mediaRoutes);
  app.use('/api/v1/user', isAuthenticated(), userRoutes);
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
  return app;
}

/** Everything a pipeline route test needs, set up and torn down. */
export function setupPipeline() {
  const fake = new FakePipeline();
  const sources = { ...pipelineSources };
  const libraries = { ...librarySources };
  const timeouts = { ...pipelineTimeouts };
  const wait = releaseWait.ms;
  let app: express.Express;

  mock.method(MediaRequest, 'sendNotification', async () => undefined);
  mock.method(
    MediaRequestSubscriber.prototype,
    'sendToRadarr',
    async () => undefined
  );
  mock.method(
    MediaRequestSubscriber.prototype,
    'sendToSonarr',
    async () => undefined
  );

  const forget = () => {
    resetPipelineCache();
    resetPipelineCapabilities();
    resetPipelineControl();
    resetTitleLibraries();
    resetLibraryAccessCache();
  };

  before(async () => {
    await fake.start();
    app = pipelineApp();
  });
  after(() => fake.stop());
  beforeEach(() => {
    fake.reset();
    fake.rows([]);
    pipelineSources.config = () => ({
      url: fake.url,
      key: READ_KEY,
      controlKey: CONTROL_KEY,
    });
    plexHas([]);
    librarySources.loadShared = async () =>
      new Map([[102, new Set(['0m', '0t'])]]);
    forget();
  });
  afterEach(() => {
    Object.assign(pipelineSources, sources);
    Object.assign(librarySources, libraries);
    Object.assign(pipelineTimeouts, timeouts);
    releaseWait.ms = wait;
    forget();
  });

  return {
    fake,
    forget,
    get: (user: User | null, url: string) => {
      const call = request(app).get(`/api/v1${url}`);
      return user ? call.set('x-test-user', String(user.id)) : call;
    },
    post: (user: User | null, url: string, body?: object) => {
      const call = request(app).post(`/api/v1${url}`);
      if (user) call.set('x-test-user', String(user.id));
      return body ? call.send(body) : call;
    },
    /** [apiKey]: as the pipeline itself does it. */
    del: (user: User, url: string, apiKey?: string) => {
      const call = request(app)
        .delete(`/api/v1${url}`)
        .set('x-test-user', String(user.id));
      return apiKey ? call.set('X-API-Key', apiKey) : call;
    },
  };
}
