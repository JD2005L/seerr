import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import TheMovieDb from '@server/api/themoviedb';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import datasource, { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import Season from '@server/entity/Season';
import SeasonRequest from '@server/entity/SeasonRequest';
import type { User } from '@server/entity/User';
import {
  librarySources,
  resetLibraryAccessCache,
} from '@server/lib/libraryAccess';
import notificationManager, { Notification } from '@server/lib/notifications';
import type { NotificationPayload } from '@server/lib/notifications/agents/agent';
import {
  pipelineSources,
  resetPipelineCache,
  type PipelineRow,
} from '@server/lib/pipelineStatus';
import {
  getSettings,
  type RadarrSettings,
  type SonarrSettings,
} from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import { SECTIONS, seedPeople, type People } from '@server/test/pipeline';
import { resetAvailableNotice, runAvailableNotice } from './availableNotice';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

// Nothing leaves the process: no agent, TMDB, Plex or pipeline is real.
const sent = mock.method(
  notificationManager,
  'sendNotification',
  () => undefined
);
const movie = mock.fn(
  async ({ movieId }: { movieId: number }) =>
    ({
      title: `Movie ${movieId}`,
      release_date: '2020-01-01',
      overview: 'A movie.',
      poster_path: '/p.jpg',
    }) as never
);
const show = async ({ tvId }: { tvId: number }) => ({
  name: `Show ${tvId}`,
  first_air_date: '2021-01-01',
  overview: 'A show.',
  poster_path: '/s.jpg',
});
// TheMovieDb keeps its methods as instance properties.
for (const [name, value] of Object.entries({
  getMovie: movie,
  getTvShow: show,
}))
  Object.defineProperty(TheMovieDb.prototype, name, {
    configurable: true,
    get: () => value,
    set: () => undefined,
  });

setupTestDb();

describe('available notice', () => {
  const settings = getSettings();
  const saved = {
    pipeline: { ...pipelineSources },
    library: { ...librarySources },
    radarr: settings.radarr,
    sonarr: settings.sonarr,
  };
  let people: People;
  let rows: PipelineRow[] | Error;
  let reads: number;
  let libraryReads: number;
  let now: number;
  let plex: {
    owner: string;
    type: MediaType;
    tmdbId: number;
    addedAt: number;
  }[];

  beforeEach(async () => {
    people = await seedPeople();
    rows = [];
    reads = libraryReads = 0;
    plex = [];
    now = Date.now();
    mock.timers.enable({ apis: ['Date'], now });
    pipelineSources.config = () => ({ url: 'http://pipeline.test', key: 'k' });
    pipelineSources.fetchRows = async () => {
      reads++;
      if (rows instanceof Error) throw rows;
      return rows;
    };
    pipelineSources.fetchRow = async () => {
      throw new Error('one call per request');
    };
    librarySources.loadIndex = async () => {
      libraryReads++;
      return {
        sections: SECTIONS,
        entries: plex.map(({ owner, type, tmdbId, addedAt }) => ({
          section:
            SECTIONS.find(
              (s) =>
                s.owner === owner &&
                s.key.endsWith(type === MediaType.MOVIE ? 'm' : 't')
            )?.key ?? '',
          type,
          tmdbId,
          addedAt: Math.floor(addedAt / 1000),
        })),
      };
    };
    // With a server set, a request for a title Seerr has is completed at once.
    const server = { id: 0, isDefault: true, is4k: false, tags: [] };
    settings.radarr = [server as unknown as RadarrSettings];
    settings.sonarr = [server as unknown as SonarrSettings];
    restart();
    sent.mock.resetCalls();
    movie.mock.resetCalls();
  });

  afterEach(() => {
    mock.timers.reset();
    Object.assign(pipelineSources, saved.pipeline);
    Object.assign(librarySources, saved.library);
    settings.radarr = saved.radarr;
    settings.sonarr = saved.sonarr;
    restart();
  });

  /** What a restart forgets: everything but the database. */
  function restart() {
    resetPipelineCache();
    resetLibraryAccessCache();
    resetAvailableNotice();
  }

  /** The job, [after] later than the last one. */
  async function minute(after = 60_000) {
    mock.timers.tick(after);
    await runAvailableNotice();
  }

  const told = () =>
    sent.mock.calls.map((c) => {
      const [type, payload] = c.arguments as unknown as [
        Notification,
        NotificationPayload,
      ];
      return `${Notification[type]} ${payload.request?.id} ${payload.notifyUser?.username}`;
    });
  const available = () => told().filter((t) => t.startsWith('MEDIA_AVAILABLE'));
  const news = (request: MediaRequest, user: User) =>
    `MEDIA_AVAILABLE ${request.id} ${user.username}`;

  const waiting = (id: number): PipelineRow => ({ id, stage: 'transferring' });
  const there = (id: number, at = Date.now()): PipelineRow => ({
    id,
    stage: 'library',
    done: true,
    steps: [
      {
        key: 'library',
        label: 'In library',
        state: 'done',
        at: new Date(at).toISOString(),
      },
    ],
  });

  const title = (
    mediaType: MediaType,
    tmdbId: number,
    status: MediaStatus,
    seasons: Record<number, MediaStatus> = {}
  ) =>
    getRepository(Media).save(
      new Media({
        mediaType,
        tmdbId,
        status,
        status4k: MediaStatus.UNKNOWN,
        seasons: Object.entries(seasons).map(
          ([n, s]) =>
            new Season({
              seasonNumber: Number(n),
              status: s,
              status4k: MediaStatus.UNKNOWN,
            })
        ),
      })
    );

  const statusOf = async (id: number) =>
    (await getRepository(MediaRequest).findOneByOrFail({ id })).status;

  /** Saved like the server does it: every subscriber runs. */
  async function ask(
    media: Media,
    requestedBy: User,
    {
      status = MediaRequestStatus.APPROVED,
      seasons = [] as number[],
      is4k = false,
      age = 0,
    } = {}
  ) {
    const made = await getRepository(MediaRequest).save(
      new MediaRequest({
        type: media.mediaType,
        status,
        media,
        requestedBy,
        is4k,
        createdAt: new Date(Date.now() - age),
        seasons: seasons.map(
          (seasonNumber) => new SeasonRequest({ seasonNumber, status })
        ),
      })
    );
    // autoapprovalNotification isn't awaited by the save.
    await new Promise((ok) => setImmediate(ok));
    return made;
  }

  /** The first run, over and done with. */
  async function started() {
    await minute();
    const [{ n }] = await datasource.query(
      'select count(*) as n from request_available_notice where request_id = 0'
    );
    assert.equal(Number(n), 1);
  }

  it('tells the second requester once, when their own copy lands', async () => {
    await started();
    const has = await title(MediaType.MOVIE, 11, MediaStatus.AVAILABLE);
    const request = await ask(has, people.robin);
    assert.equal(await statusOf(request.id), MediaRequestStatus.COMPLETED);
    assert.deepEqual(available(), []);

    rows = [waiting(request.id)];
    await minute();
    await minute();
    assert.deepEqual(available(), []);

    rows = [there(request.id)];
    await minute();
    await minute();
    await minute(2 * DAY);
    assert.deepEqual(available(), [news(request, people.robin)]);
    const payload = sent.mock.calls.at(-1)?.arguments[1] as NotificationPayload;
    assert.equal(payload.event, 'Movie Request Now Available');
    assert.equal(payload.subject, 'Movie 11 (2020)');
    assert.equal(payload.notifyAdmin, false);
    assert.equal(payload.notifySystem, true);
    assert.equal(payload.notifyUser?.id, people.robin.id);
  });

  it('sends the approval instead when an approved title is only in another library', async () => {
    await started();
    const has = await title(MediaType.MOVIE, 11, MediaStatus.AVAILABLE);
    const request = await ask(has, people.sam, {
      status: MediaRequestStatus.PENDING,
    });
    sent.mock.resetCalls();
    request.status = MediaRequestStatus.APPROVED;
    await getRepository(MediaRequest).save(request);
    await new Promise((ok) => setImmediate(ok));
    assert.deepEqual(told(), [`MEDIA_APPROVED ${request.id} sam`]);
  });

  it('tells the first requester once, whichever of Seerr and the pipeline is first', async () => {
    await started();
    const media = await title(MediaType.MOVIE, 12, MediaStatus.PROCESSING);
    settings.radarr = [];
    const request = await ask(media, people.sam);
    rows = [waiting(request.id)];
    await minute();
    rows = [there(request.id)];
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);

    media.status = MediaStatus.AVAILABLE;
    await getRepository(Media).save(media);
    assert.equal(await statusOf(request.id), MediaRequestStatus.COMPLETED);
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it('tells about a season still airing once, not per episode', async () => {
    await started();
    const show = await title(
      MediaType.TV,
      21,
      MediaStatus.PARTIALLY_AVAILABLE,
      {
        2: MediaStatus.PARTIALLY_AVAILABLE,
      }
    );
    settings.sonarr = [];
    const request = await ask(show, people.casey, { seasons: [2] });
    rows = [waiting(request.id)];
    await minute();
    assert.deepEqual(available(), []);
    for (let week = 0; week < 3; week++) {
      rows = [there(request.id)];
      await minute();
      rows = [waiting(request.id)];
      await minute(7 * DAY);
    }
    assert.deepEqual(available(), [news(request, people.casey)]);
    const payload = sent.mock.calls.at(-1)?.arguments[1] as NotificationPayload;
    assert.equal(payload.event, 'Series Request Now Available');
    assert.deepEqual(payload.extra, [
      { name: 'Requested Seasons', value: '2' },
    ]);
  });

  it('waits while the pipeline has a problem with it', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 13, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [{ ...there(request.id), problem: { text: "Plex can't see it" } }];
    await minute();
    assert.deepEqual(available(), []);
    rows = [there(request.id)];
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it('records what is finished on the first run and tells nobody', async () => {
    const has = await title(MediaType.MOVIE, 31, MediaStatus.AVAILABLE);
    const coming = await title(MediaType.MOVIE, 32, MediaStatus.PROCESSING);
    const airing = await title(MediaType.TV, 33, MediaStatus.PROCESSING);
    // Completed in Seerr, their copy not there: told by the old messages.
    const completed = await ask(has, people.robin);
    const inPlex: MediaRequest[] = [];
    settings.radarr = [];
    settings.sonarr = [];
    for (const user of [people.sam, people.casey, people.jo])
      inPlex.push(await ask(airing, user, { seasons: [1] }));
    const failed = await ask(coming, people.max, {
      status: MediaRequestStatus.FAILED,
    });
    const open = await ask(coming, people.sam);
    // Too old for the pipeline's list, and Seerr has it.
    const old = await ask(has, people.sam, { age: 200 * DAY });
    assert.equal(await statusOf(old.id), MediaRequestStatus.APPROVED);
    sent.mock.resetCalls();

    // A pipeline that's still starting up doesn't count as the first run.
    await minute();
    rows = new Error('down');
    await minute();
    rows = [
      waiting(completed.id),
      waiting(open.id),
      there(failed.id),
      ...inPlex.map((r) => there(r.id)),
    ];
    await started();
    rows = [
      there(completed.id),
      waiting(open.id),
      there(failed.id),
      ...inPlex.map((r) => there(r.id)),
    ];
    plex = [
      { owner: 'sam', type: MediaType.MOVIE, tmdbId: 31, addedAt: Date.now() },
    ];
    await getRepository(MediaRequest).update(failed.id, {
      status: MediaRequestStatus.COMPLETED,
    });
    for (let i = 0; i < 3; i++) await minute();
    assert.deepEqual(told(), []);

    rows = [...rows.filter((r) => r.id !== open.id), there(open.id)];
    await minute();
    assert.deepEqual(told(), [news(open, people.sam)]);
  });

  it('sends one message from overlapping checks and after a restart', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 14, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [there(request.id)];
    mock.timers.tick(60_000);
    movie.mock.resetCalls();
    const first = runAvailableNotice();
    assert.equal(runAvailableNotice(), first);
    // A second process: nothing shared but the database.
    resetAvailableNotice();
    const second = runAvailableNotice();
    assert.notEqual(second, first);
    await Promise.all([first, second]);
    assert.equal(movie.mock.callCount(), 2);
    assert.deepEqual(available(), [news(request, people.sam)]);

    restart();
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it('loses the message rather than repeating it when it stops while sending', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 15, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [there(request.id)];
    sent.mock.mockImplementationOnce(() => {
      throw new Error('stopped here');
    });
    await minute();
    restart();
    await minute();
    assert.equal(sent.mock.callCount(), 1 + 1 /* the auto-approval */);
  });

  it('tries again when TMDB is down, as nothing was sent yet', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 16, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [there(request.id)];
    movie.mock.mockImplementationOnce(async () => {
      throw new Error('TMDB is down');
    });
    await minute();
    assert.deepEqual(available(), []);
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it("doesn't send on a record that somebody else's transaction takes back", async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 17, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [there(request.id)];
    const other = datasource.createQueryRunner();
    await other.startTransaction();
    const check = minute();
    await new Promise((ok) => setTimeout(ok, 100));
    assert.deepEqual(available(), []);
    await other.rollbackTransaction();
    await check;
    assert.deepEqual(available(), []);
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it('tells people what arrived during a short outage, once', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 18, MediaStatus.PROCESSING);
    const request = await ask(media, people.sam);
    rows = [waiting(request.id)];
    await minute();
    rows = new Error('down');
    for (let i = 0; i < 5; i++) await minute(HOUR);
    assert.deepEqual(available(), []);
    rows = [there(request.id, Date.now() - 4 * HOUR)];
    await minute();
    await minute();
    assert.deepEqual(available(), [news(request, people.sam)]);
  });

  it('after a long outage only tells what arrived in the last day', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 19, MediaStatus.PROCESSING);
    const early = await ask(media, people.sam);
    const unknown = await ask(media, people.casey);
    const recent = await ask(media, people.jo);
    const open = await ask(media, people.max);
    rows = [early, unknown, recent, open].map((r) => waiting(r.id));
    await minute();
    rows = new Error('down');
    for (let i = 0; i < 5; i++) await minute(DAY);
    rows = [
      there(early.id, Date.now() - 4 * DAY),
      { ...there(unknown.id), steps: [] },
      there(recent.id, Date.now() - HOUR),
      waiting(open.id),
    ];
    await minute();
    await minute();
    assert.deepEqual(available(), [news(recent, people.jo)]);
    // Back to normal: what comes in from here on is told.
    rows = [there(open.id)];
    await minute();
    assert.deepEqual(available(), [
      news(recent, people.jo),
      news(open, people.max),
    ]);
  });

  it('never tells about a declined, deleted or cancelled request', async () => {
    await started();
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 20, MediaStatus.PROCESSING);
    const declined = await ask(media, people.sam);
    const deleted = await ask(media, people.casey);
    const cancelled = await ask(media, people.jo);
    const between = await ask(media, people.max);
    const all = [declined, deleted, cancelled, between];
    rows = all.map((r) => waiting(r.id));
    await minute();
    declined.status = MediaRequestStatus.DECLINED;
    await getRepository(MediaRequest).save(declined);
    await getRepository(MediaRequest).delete(deleted.id);
    rows = all.map((r) => there(r.id));
    rows[2] = { ...rows[2], declined: true };
    // Declined after the check looked at it, just before it would be sent.
    movie.mock.mockImplementationOnce(async () => {
      await getRepository(MediaRequest).update(between.id, {
        status: MediaRequestStatus.DECLINED,
      });
      return { title: 'Movie 20', overview: '' } as never;
    });
    await minute();
    await minute();
    assert.deepEqual(available(), []);
  });

  it('reads the pipeline once for everyone, and not at all when nobody waits', async () => {
    await started();
    assert.equal(reads, 0);
    await minute();
    assert.equal(reads, 0);
    settings.radarr = [];
    const media = await title(MediaType.MOVIE, 22, MediaStatus.PROCESSING);
    const requests = [
      await ask(media, people.sam),
      await ask(media, people.casey),
      await ask(media, people.jo),
    ];
    rows = requests.map((r) => there(r.id));
    await minute();
    assert.equal(reads, 1);
    assert.equal(available().length, 3);
    await minute();
    assert.equal(reads, 1);
  });

  describe("requests the pipeline doesn't list", () => {
    const other: PipelineRow = { id: 9999, stage: 'found' };

    it('needs a movie to be in their own library', async () => {
      rows = [other];
      await started();
      const has = await title(MediaType.MOVIE, 41, MediaStatus.AVAILABLE);
      const request = await ask(has, people.robin);
      // Sam's library is shared with Robin; that still isn't Robin's own.
      plex = [
        { owner: 'sam', type: MediaType.MOVIE, tmdbId: 41, addedAt: now },
      ];
      await minute();
      assert.equal(libraryReads, 1);
      await minute();
      assert.equal(libraryReads, 1);
      assert.deepEqual(available(), []);
      plex.push({
        owner: 'robin',
        type: MediaType.MOVIE,
        tmdbId: 41,
        addedAt: Date.now(),
      });
      await minute(10 * 60_000);
      await minute(10 * 60_000);
      assert.deepEqual(available(), [news(request, people.robin)]);
    });

    it('needs a show to arrive there after it was asked for, with every season', async () => {
      rows = [other];
      await started();
      const show = await title(MediaType.TV, 42, MediaStatus.AVAILABLE, {
        1: MediaStatus.AVAILABLE,
        2: MediaStatus.AVAILABLE,
      });
      const half = await title(
        MediaType.TV,
        43,
        MediaStatus.PARTIALLY_AVAILABLE,
        { 1: MediaStatus.AVAILABLE, 2: MediaStatus.PROCESSING }
      );
      const hadSeasonOne = await ask(show, people.casey, { seasons: [2] });
      const isNew = await ask(show, people.jo, { seasons: [1, 2] });
      settings.sonarr = [];
      await ask(half, people.jo, { seasons: [1, 2] });
      const tv = { type: MediaType.TV, tmdbId: 42 };
      plex = [
        { owner: 'casey', ...tv, addedAt: now - 30 * DAY },
        { owner: 'jo', ...tv, addedAt: Date.now() + 30_000 },
        {
          owner: 'jo',
          type: MediaType.TV,
          tmdbId: 43,
          addedAt: Date.now() + 30_000,
        },
      ];
      assert.equal(
        await statusOf(hadSeasonOne.id),
        MediaRequestStatus.COMPLETED
      );
      await minute();
      await minute(10 * 60_000);
      assert.deepEqual(available(), [news(isNew, people.jo)]);
    });

    it("doesn't take the ordinary copy for the 4K one", async () => {
      rows = [other];
      await started();
      const has = await title(MediaType.MOVIE, 44, MediaStatus.AVAILABLE);
      settings.radarr = [];
      const request = await ask(has, people.jo, { is4k: true });
      plex = [
        {
          owner: 'jo',
          type: MediaType.MOVIE,
          tmdbId: 44,
          addedAt: now - 30 * DAY,
        },
      ];
      await minute();
      await getRepository(Media).update(has.id, {
        status4k: MediaStatus.AVAILABLE,
      });
      await minute(10 * 60_000);
      assert.deepEqual(available(), []);
      plex[0].addedAt = Date.now();
      await minute(10 * 60_000);
      assert.deepEqual(available(), [news(request, people.jo)]);
    });

    it("says nothing when Plex can't be read", async () => {
      rows = [other];
      await started();
      const has = await title(MediaType.MOVIE, 45, MediaStatus.AVAILABLE);
      await ask(has, people.robin);
      librarySources.loadIndex = async () => {
        throw new Error('Plex is down');
      };
      await minute();
      assert.deepEqual(available(), []);
    });
  });

  it('leaves the original messages alone without a pipeline', async () => {
    pipelineSources.config = () => null;
    const has = await title(MediaType.MOVIE, 51, MediaStatus.AVAILABLE);
    const request = await ask(has, people.robin);
    // Upstream's two: on approval, and when the request is completed.
    const events = sent.mock.calls.map(
      (c) => (c.arguments[1] as NotificationPayload).event
    );
    assert.deepEqual(events.sort(), [
      'Movie Now Available',
      'Movie Request Now Available',
    ]);
    assert.deepEqual(available(), [
      news(request, people.robin),
      news(request, people.robin),
    ]);
    await minute();
    assert.equal(sent.mock.callCount(), 2);
    assert.equal(reads + libraryReads, 0);
    const tables: unknown[] = await datasource.query(
      "select name from sqlite_master where name = 'request_available_notice'"
    );
    assert.equal(tables.length, 0);
  });
});
