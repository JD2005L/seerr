// Levac fork: Delete Request for a title somebody else is waiting for too.
import { MediaRequestStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import type Media from '@server/entity/Media';
import { MediaRequest } from '@server/entity/MediaRequest';
import { pipelineTimeouts } from '@server/lib/pipelineClient';
import { getSettings } from '@server/lib/settings';
import { setupTestDb } from '@server/test/db';
import {
  seedMedia,
  seedPeople,
  seedRequest,
  setupPipeline,
  type People,
} from '@server/test/pipeline';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

const API_KEY = 'seerr-api-key';

setupTestDb();
const { fake, del } = setupPipeline();

let people: People;
let movie: Media;
let sams: MediaRequest;
let robins: MediaRequest;
const apiKey = getSettings().main.apiKey;

const exists = (r: MediaRequest) =>
  getRepository(MediaRequest).existsBy({ id: r.id });
const cancelPath = (r: MediaRequest) => `POST /api/requests/${r.id}/cancel`;

/** The pipeline's cancel, which ends by deleting the request here, then answers. */
function cancels(r: MediaRequest) {
  const seen: number[] = [];
  fake.on(cancelPath(r), async () => {
    const res = await del(people.jo, `/request/${r.id}`, API_KEY);
    seen.push(res.status);
    return res.status === 204
      ? [200, { ok: true }]
      : [502, { error: "Couldn't cancel it all. Try again in a moment." }];
  });
  return seen;
}

before(() => {
  getSettings().main.apiKey = API_KEY;
});
after(() => {
  getSettings().main.apiKey = apiKey;
});
beforeEach(async () => {
  people = await seedPeople();
  movie = await seedMedia(MediaType.MOVIE, 603);
  sams = await seedRequest(movie, people.sam);
  robins = await seedRequest(movie, people.robin);
});

describe('Delete Request while somebody else waits for it', () => {
  it('has the pipeline hand the download over, which deletes the request', async () => {
    const seen = cancels(sams);
    const res = await del(people.jo, `/request/${sams.id}`);
    assert.equal(res.status, 204, res.text);
    // Its own delete got through while the first one was still waiting.
    assert.deepEqual(seen, [204]);
    assert.deepEqual(fake.did(), [cancelPath(sams)]);
    assert.equal(await exists(sams), false);
    assert.equal(await exists(robins), true);
  });

  it("deletes plainly when it is the pipeline's own call", async () => {
    const res = await del(people.jo, `/request/${sams.id}`, API_KEY);
    assert.equal(res.status, 204);
    assert.deepEqual(fake.did(), []);
    assert.equal(await exists(sams), false);
    assert.equal(await exists(robins), true);
  });

  it('takes a wrong key for no key', async () => {
    cancels(sams);
    await del(people.jo, `/request/${sams.id}`, 'nonsense');
    assert.deepEqual(fake.did(), [cancelPath(sams)]);
  });

  for (const status of [404, 409])
    it(`deletes plainly when the pipeline answers ${status}`, async () => {
      fake.on(cancelPath(sams), [status, { error: 'Too late.' }]);
      const res = await del(people.jo, `/request/${sams.id}`);
      assert.equal(res.status, 204);
      assert.deepEqual(fake.did(), [cancelPath(sams)]);
      assert.equal(await exists(sams), false);
      assert.equal(await exists(robins), true);
    });

  it('keeps the request when the pipeline stopped part way, and can be tried again', async () => {
    fake.on(cancelPath(sams), [
      502,
      { error: "Couldn't cancel it all. Try again in a moment.", did: ['x'] },
    ]);
    const res = await del(people.jo, `/request/${sams.id}`);
    assert.equal(res.status, 503);
    assert.equal(
      res.body.message,
      "Couldn't cancel it all. Try again in a moment."
    );
    assert.equal(await exists(sams), true);
    assert.equal(await exists(robins), true);

    cancels(sams);
    assert.equal((await del(people.jo, `/request/${sams.id}`)).status, 204);
    assert.equal(await exists(sams), false);
  });

  it('keeps the request when the pipeline takes too long', async () => {
    pipelineTimeouts.slow = 50;
    fake.on(cancelPath(sams), 'hang');
    const res = await del(people.jo, `/request/${sams.id}`);
    assert.equal(res.status, 503);
    assert.match(res.body.message, /too long/);
    assert.equal(await exists(sams), true);
  });

  it('still lets only a manager delete an approved request', async () => {
    for (const who of [people.sam, people.robin, people.max])
      assert.equal((await del(who, `/request/${sams.id}`)).status, 401);
    assert.deepEqual(fake.did(), []);
    assert.equal(await exists(sams), true);
  });
});

describe('Delete Request while nobody else waits for it', () => {
  const plain = async (r: MediaRequest) => {
    const res = await del(people.jo, `/request/${r.id}`);
    assert.equal(res.status, 204, res.text);
    assert.deepEqual(fake.did(), []);
    assert.equal(await exists(r), false);
  };

  it('is the only one', async () => {
    await getRepository(MediaRequest).delete(robins.id);
    await plain(sams);
  });

  for (const status of [
    MediaRequestStatus.PENDING,
    MediaRequestStatus.DECLINED,
    MediaRequestStatus.COMPLETED,
  ])
    it(`the other one is ${MediaRequestStatus[status]}`, async () => {
      await getRepository(MediaRequest).update(robins.id, { status });
      await plain(sams);
    });

  it('the other one is in its library already', async () => {
    fake.rows([{ id: robins.id, stage: 'library', done: true }]);
    await plain(sams);
  });

  it('is not approved itself', async () => {
    await getRepository(MediaRequest).update(sams.id, {
      status: MediaRequestStatus.PENDING,
    });
    await plain(sams);
  });

  it('the pipeline can only be read', async () => {
    fake.reset(null);
    await plain(sams);
  });

  it('goes by the season for a show', async () => {
    const show = await seedMedia(MediaType.TV, 1396);
    const one = await seedRequest(show, people.sam, { seasons: [1, 2] });
    await seedRequest(show, people.robin, { seasons: [2] });
    const three = await seedRequest(show, people.casey, { seasons: [3] });
    await plain(three);

    cancels(one);
    assert.equal((await del(people.jo, `/request/${one.id}`)).status, 204);
    assert.deepEqual(fake.did(), [cancelPath(one)]);
  });
});
