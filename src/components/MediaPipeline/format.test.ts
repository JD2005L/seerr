import type {
  PipelineAiRun,
  PipelineRelease,
  PipelineStatus,
  TitleLibrary,
} from '@server/interfaces/api/pipelineInterfaces';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ageText,
  aiLabel,
  aiLine,
  aiNoteText,
  aiStatusText,
  aiTone,
  airText,
  clockText,
  detailLine,
  filterReleases,
  headline,
  isLive,
  librariesLine,
  libraryState,
  noteTone,
  removalText,
  requestLabel,
  seasonLine,
  skipText,
  sortReleases,
  speedLine,
  stepProgress,
  stepTime,
  timeLeft,
  troubleBadge,
} from './format';

const NOW = Date.parse('2026-12-20T18:00:00Z');
const ago = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

const status = (more: Partial<PipelineStatus> = {}): PipelineStatus => ({
  requestId: 1,
  stage: 'downloading',
  headline: null,
  detail: null,
  progress: null,
  etaSeconds: null,
  speed: null,
  unreleased: false,
  comesOut: null,
  transferProgress: null,
  transferSpeed: null,
  problem: null,
  problemSince: null,
  hermes: null,
  hermesOutdated: false,
  aiTold: false,
  ai: null,
  forge: null,
  steps: [],
  createdAt: null,
  done: false,
  actions: {
    recheck: false,
    askAi: null,
    chooseDownload: false,
    cancel: false,
  },
  ...more,
});

const run = (more: Partial<PipelineAiRun>): PipelineAiRun => ({
  phase: 'working',
  sentAt: null,
  pickedUpAt: null,
  startedAt: null,
  action: null,
  actionLimitSec: null,
  lastBeatAt: null,
  reason: null,
  answer: null,
  ...more,
});

const library = (
  label: string,
  more: Partial<TitleLibrary> = {}
): TitleLibrary => ({
  owner: label.toLowerCase(),
  label,
  mine: false,
  has: true,
  state: 'none',
  note: null,
  canAdd: false,
  canRemove: true,
  canDelete: true,
  lastCopy: false,
  onlyHere: 0,
  why: null,
  help: null,
  canAskAi: false,
  ...more,
});

describe('times and numbers', () => {
  it('writes clocks, time left and ages', () => {
    assert.equal(clockText(134), '2:14');
    assert.equal(clockText(3723), '1:02:03');
    assert.equal(clockText(-5), '0:00');
    assert.equal(timeLeft(59), 'under a minute left');
    assert.equal(timeLeft(1080), '18 min left');
    assert.equal(timeLeft(7500), '2 h 5 min left');
    assert.equal(timeLeft(200_000), '2 d left');
    assert.equal(ageText(0.4), 'just posted');
    assert.equal(ageText(30), '1 day old');
    assert.equal(ageText(24 * 90), '3 months old');
    assert.equal(ageText(null), '');
  });

  it('says the time today, else the day', () => {
    const now = new Date(2026, 11, 20, 18, 0).getTime();
    const at = (...d: [number, number, number, number, number]) =>
      stepTime(new Date(...d).toISOString(), now, 'en-US');
    assert.match(at(2026, 11, 20, 7, 42) ?? '', /^7:42\sAM$/);
    assert.equal(at(2026, 10, 2, 7, 42), 'Nov 2');
    assert.equal(at(2025, 10, 2, 7, 42), 'Nov 2, 2025');
    assert.equal(stepTime('nonsense'), null);
    assert.equal(stepTime(null), null);
  });
});

describe('a request on its way', () => {
  it('knows how far the current step is', () => {
    assert.equal(stepProgress(status({ progress: 0.42 })), 0.42);
    assert.equal(stepProgress(status({ progress: 1.7 })), 1);
    assert.equal(
      stepProgress(status({ stage: 'transferring', transferProgress: 0.1 })),
      0.1
    );
    assert.equal(stepProgress(status({ stage: 'found', progress: 0.4 })), null);
  });

  it('gives speed and time left, unless the pipeline already did', () => {
    const s = { speed: 6_200_000, etaSeconds: 1080 };
    assert.equal(speedLine(status(s)), '6.2 MB/s · 18 min left');
    assert.equal(
      speedLine(status({ ...s, detail: '6.2 MB/s · about 18 min left' })),
      null
    );
    assert.equal(speedLine(status({ speed: 0 })), 'waiting for peers');
    assert.equal(
      speedLine(status({ speed: 0, detail: 'No peers for 6 h' })),
      null
    );
    assert.equal(speedLine(status({ stage: 'found', ...s })), null);
  });

  it("doesn't repeat the step's name, and shows MediaForge's step", () => {
    const steps = [
      { key: 't', label: 'Transferring', state: 'current' as const, at: null },
    ];
    assert.equal(headline(status({ headline: 'Transferring', steps })), null);
    assert.equal(
      headline(status({ headline: 'Adding to Plex', steps })),
      'Adding to Plex'
    );
    assert.equal(
      detailLine(
        status({
          detail: 'x',
          forge: { step: 'Optimizing for smooth playback', progress: 42.7 },
        })
      ),
      'Optimizing for smooth playback · 42%'
    );
  });

  it('is read often only while something happens', () => {
    assert.equal(isLive(status(), NOW), true);
    const searching = { stage: 'requested', createdAt: ago(3600) };
    assert.equal(isLive(status(searching), NOW), false);
    assert.equal(
      isLive(status({ ...searching, createdAt: ago(60) }), NOW),
      true
    );
    assert.equal(
      isLive(status({ ...searching, ai: run({ phase: 'sent' }) }), NOW),
      true
    );
    assert.equal(isLive(status({ stage: 'library', done: true }), NOW), false);
  });
});

describe('the AI', () => {
  it('says what it is doing and for how long', () => {
    assert.equal(
      aiStatusText(run({ phase: 'sent', sentAt: ago(20) }), NOW),
      'AI notified · waiting for it to pick this up · 0:20'
    );
    assert.match(
      aiStatusText(run({ phase: 'sent', sentAt: ago(90) }), NOW),
      /1:30 \(this is taking longer than usual\)$/
    );
    assert.equal(
      aiStatusText(
        run({
          startedAt: ago(134),
          action: 'Scanning Plex',
          actionLimitSec: 180,
          lastBeatAt: ago(70),
        }),
        NOW
      ),
      'AI working · 2:14 · Scanning Plex (up to 3 min) · last heard 1:10 ago'
    );
    assert.equal(
      aiStatusText(run({ phase: 'failed', reason: 'it ran out of time' }), NOW),
      "AI couldn't finish: It ran out of time"
    );
    assert.equal(aiStatusText(run({ phase: 'done' }), NOW), 'AI done');
  });

  it('drops the name it signs its notes with', () => {
    assert.equal(
      aiNoteText('Hermes is asking for peers'),
      'Is asking for peers'
    );
    assert.equal(aiNoteText('PVIBot: rescanned Plex'), 'Rescanned Plex');
    assert.equal(
      aiNoteText('Aiming for a better copy'),
      'Aiming for a better copy'
    );
  });

  it('sums up a card', () => {
    const text = (more: Partial<PipelineStatus>) =>
      troubleBadge(status(more))?.text ?? null;
    assert.equal(text({}), null);
    assert.equal(text({ problem: 'x' }), 'Stuck');
    assert.equal(
      text({
        problem: 'x',
        hermes: { state: 'resolving', note: null, at: null },
      }),
      'AI on it'
    );
    assert.equal(
      text({
        hermes: { state: 'investigating', note: null, at: null },
        ai: run({ phase: 'failed' }),
      }),
      "AI couldn't finish"
    );
  });

  it("doesn't say the AI fixed what is still broken", () => {
    const resolved = { state: 'resolved', note: 'rescanned Plex', at: null };
    const held = status({ hermes: resolved });
    assert.deepEqual(troubleBadge(held), {
      text: 'Fixed by AI',
      tone: 'green',
    });
    assert.equal(aiLine(held), 'AI: Rescanned Plex');
    assert.equal(aiLabel('resolved'), 'AI fixed it');
    assert.equal(noteTone('resolved'), 'green');

    const again = status({
      hermes: resolved,
      hermesOutdated: true,
      problem: 'x',
    });
    assert.deepEqual(troubleBadge(again), { text: 'Stuck', tone: 'amber' });
    assert.equal(aiLine(again), 'AI said it was fixed: Rescanned Plex');
    assert.equal(aiLabel('resolved', true), 'AI said it was fixed');
    assert.equal(noteTone('resolved', true), 'plain');
    assert.equal(aiTone('done', true), 'plain');
    // Nor that it is on it; what it does say about now still counts.
    const badge = (more: Partial<PipelineStatus>) =>
      troubleBadge({ ...again, ...more })?.text;
    assert.equal(
      badge({ hermes: { ...resolved, state: 'resolving' } }),
      'Stuck'
    );
    assert.equal(badge({ ai: run({ phase: 'working' }) }), 'AI working');
    assert.equal(
      badge({ hermes: { ...resolved, state: 'needs_james' } }),
      'Needs James'
    );
  });

  it("passes on why the AI couldn't finish before what it said earlier", () => {
    const hermes = { state: 'resolved', note: 'Rescanned', at: null };
    const s = status({
      hermes,
      hermesOutdated: true,
      ai: run({ phase: 'failed', reason: 'it ran out of time' }),
    });
    assert.equal(aiLine(s), 'AI: It ran out of time');
    assert.equal(aiLine(status({})), null);
  });
});

describe('choosing a download', () => {
  const release = (
    id: string,
    more: Partial<PipelineRelease> = {}
  ): PipelineRelease => ({
    id,
    title: id,
    indexer: null,
    size: 0,
    seeders: null,
    leechers: null,
    quality: null,
    ageHours: null,
    rejected: false,
    rejections: [],
    what: null,
    ...more,
  });
  const ids = (r: PipelineRelease[]) => r.map((x) => x.id);

  it('sorts either way with unknown values last', () => {
    const all = [
      release('none'),
      release('few', { seeders: 2, quality: 'WEBDL-2160p' }),
      release('many', { seeders: 40, quality: 'WEBDL-720p' }),
    ];
    assert.deepEqual(ids(sortReleases(all, 'seeders', true)), [
      'many',
      'few',
      'none',
    ]);
    assert.deepEqual(ids(sortReleases(all, 'seeders', false)), [
      'few',
      'many',
      'none',
    ]);
    assert.deepEqual(ids(sortReleases(all, 'quality', true)), [
      'few',
      'many',
      'none',
    ]);
  });

  it('filters on every word, and says why it would be skipped', () => {
    const all = [
      release('The.Show.S01.1080p', { indexer: 'Tracker' }),
      release('The.Show.S02.720p', {
        rejected: true,
        rejections: ['720p is not wanted', 'Too small'],
      }),
    ];
    assert.deepEqual(ids(filterReleases(all, 'tracker 1080p')), [all[0].id]);
    assert.equal(filterReleases(all, ' ').length, 2);
    assert.equal(skipText(all[0], 'Sonarr'), null);
    assert.equal(
      skipText(all[1], 'Sonarr'),
      'Sonarr would skip it: 720p is not wanted; Too small'
    );
  });
});

describe('episodes', () => {
  it('labels the button and the seasons', () => {
    assert.equal(requestLabel([], 0), 'Request');
    assert.equal(requestLabel([2], 3), 'Request season 2 and 3 episodes');
    assert.equal(requestLabel([1, 2], 0), 'Request 2 seasons');
    const episode = { episode: 1, name: null, airDate: null, aired: true };
    assert.equal(
      seasonLine({
        season: 1,
        whole: false,
        packOnly: true,
        episodes: [
          { ...episode, state: 'plex' },
          { ...episode, episode: 2, state: 'none' },
        ],
      }),
      '2 episodes · 1 on Plex · only as a whole season'
    );
    assert.equal(
      airText({ ...episode, airDate: '2026-09-20', state: 'none' }, 'en-US'),
      'Aired Sep 20, 2026'
    );
    assert.equal(
      airText({ ...episode, aired: false, state: 'none' }),
      'No air date yet'
    );
  });
});

describe('libraries', () => {
  const mine = library('Jo', { mine: true });
  it('says whose have it', () => {
    assert.equal(librariesLine([]), null);
    assert.equal(librariesLine([library('Sam')]), "In Sam's library");
    assert.equal(
      librariesLine([mine, library('Chris'), library('Sam', { has: false })]),
      "In your and Chris' libraries"
    );
    assert.equal(
      librariesLine([mine, library('Sam'), library('Robin'), library('Casey')]),
      "In your, Sam's and 2 more libraries"
    );
  });

  it('names the library that loses it and who keeps it', () => {
    const sam = library('Sam');
    const robin = library('Robin');
    assert.equal(
      removalText(sam, [sam, robin]),
      "Takes it out of Sam's library. Robin's library keeps its copy."
    );
    assert.equal(
      removalText(sam, [sam, robin, mine]),
      "Takes it out of Sam's library. Robin's and your libraries keep their copies."
    );
    // Someone who can't see whose the other copy is.
    assert.equal(
      removalText(mine, [mine]),
      'Takes it out of your library. Another library keeps its copy.'
    );
    assert.equal(
      removalText({ ...sam, lastCopy: true }, [sam]),
      "Deletes it from Sam's library. It's the only copy, so its files are deleted too."
    );
  });

  it('says how many episodes go for good', () => {
    const sam = library('Sam', { lastCopy: true, onlyHere: 12 });
    assert.equal(
      removalText(sam, [sam, library('Robin')]),
      "Deletes it from Sam's library. 12 episodes are only there, so they are deleted for good."
    );
    assert.equal(
      removalText({ ...mine, lastCopy: true, onlyHere: 1 }, [mine]),
      'Deletes it from your library. 1 episode is only there, so it is deleted for good.'
    );
  });

  it("says why a show can't be taken out while they can't be counted", () => {
    const why = "Couldn't check.";
    assert.deepEqual(libraryState(library('Sam', { onlyHere: null, why })), {
      text: `In library. ${why}`,
      tone: 'amber',
    });
    // Somebody else's: nothing is said about it.
    assert.equal(
      libraryState(library('Sam', { onlyHere: null })).text,
      'In library'
    );
    assert.equal(libraryState(library('Sam', { why })).text, 'In library');
  });
});
