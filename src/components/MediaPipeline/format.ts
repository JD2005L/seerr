// Levac fork: the pipeline's words, the same ones the Levac TV app uses, so a
// title reads alike on the TV and here. What the pipeline itself says is
// English only, and so are the sentences built around it.
import type {
  PipelineAiRun,
  PipelineRelease,
  PipelineStatus,
  ShowEpisode,
  ShowSeason,
  TitleLibrary,
} from '@server/interfaces/api/pipelineInterfaces';

const time = (iso: string | null | undefined): number | null => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : t;
};

// ---------------------------------------------------------------- numbers

/** "2:14", or "1:02:03" past an hour. */
export function clockText(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, '0');
  return s >= 3600
    ? `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`
    : `${Math.floor(s / 60)}:${two(s % 60)}`;
}

export const formatSpeed = (bytesPerSecond: number) => {
  const mb = bytesPerSecond / 1_000_000;
  return mb >= 1
    ? `${mb.toFixed(mb >= 10 ? 0 : 1)} MB/s`
    : `${Math.max(1, Math.round(bytesPerSecond / 1000))} KB/s`;
};

export function sizeText(bytes: number): string {
  if (bytes <= 0) return '';
  return bytes >= 1e9
    ? `${(bytes / 1e9).toFixed(1)} GB`
    : `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export function timeLeft(seconds: number): string {
  if (seconds < 60) return 'under a minute left';
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} min left`;
  if (seconds < 6 * 3_600)
    return `${Math.floor(seconds / 3_600)} h ${Math.floor((seconds % 3_600) / 60)} min left`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)} h left`;
  return `${Math.floor(seconds / 86_400)} d left`;
}

/** How long ago a download was posted. */
export function ageText(hours: number | null): string {
  if (hours == null) return '';
  if (hours < 1) return 'just posted';
  if (hours < 24) return `${Math.floor(hours)} h old`;
  if (hours < 48) return '1 day old';
  if (hours < 24 * 60) return `${Math.floor(hours / 24)} days old`;
  return `${Math.floor(hours / 24 / 30)} months old`;
}

/** When something happened: "7:42 PM" today, else "Nov 2", with the year for another year. */
export function stepTime(
  iso: string | null | undefined,
  now = Date.now(),
  locale?: string
): string | null {
  const t = time(iso);
  if (t == null) return null;
  const at = new Date(t);
  const today = new Date(now);
  if (at.toDateString() === today.toDateString())
    return at.toLocaleTimeString(locale, {
      hour: 'numeric',
      minute: '2-digit',
    });
  return at.toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    ...(at.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  });
}

// ---------------------------------------------------------------- one request

export const isMoving = (s: PipelineStatus) =>
  s.stage === 'downloading' ||
  (s.stage === 'transferring' && s.transferProgress != null);

const JUST_ASKED_MS = 15 * 60_000;

export const aiActive = (s: Pick<PipelineStatus, 'ai'>) =>
  s.ai?.phase === 'sent' ||
  s.ai?.phase === 'picked_up' ||
  s.ai?.phase === 'working';

/**
 * Worth reading again every few seconds: on its way, asked for in the last few
 * minutes, or the AI is busy with it. Searching for days or waiting for a
 * release date isn't.
 */
export function isLive(s: PipelineStatus, now = Date.now()): boolean {
  if (aiActive(s)) return true;
  if (s.done) return false;
  if (['found', 'downloading', 'transferring'].includes(s.stage)) return true;
  const asked = time(s.createdAt);
  return !s.unreleased && asked != null && now - asked < JUST_ASKED_MS;
}

/** How far the current step is, 0 to 1, for the steps that know. */
export function stepProgress(s: PipelineStatus): number | null {
  if (s.unreleased) return null;
  const p =
    s.stage === 'downloading'
      ? s.progress
      : s.stage === 'transferring'
        ? s.transferProgress
        : null;
  return p == null ? null : Math.min(1, Math.max(0, p));
}

/** "6.2 MB/s · 18 min left", or what the pipeline's own line already says of it left out. */
export function speedLine(s: PipelineStatus): string | null {
  if (/\/s\b/.test(s.detail ?? '')) return null;
  if (s.stage === 'transferring')
    return s.transferSpeed ? formatSpeed(s.transferSpeed) : null;
  if (s.stage !== 'downloading' || s.speed == null) return null;
  if (s.speed <= 0)
    return /\bpeers\b/i.test(s.detail ?? '') ? null : 'waiting for peers';
  return [
    formatSpeed(s.speed),
    s.etaSeconds && s.etaSeconds > 0 ? timeLeft(s.etaSeconds) : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** The headline, unless it only repeats the current step's name. */
export function headline(s: PipelineStatus): string | null {
  const repeats = s.steps.some(
    (step) => step.state === 'current' && step.label === s.headline
  );
  return repeats ? null : s.headline;
}

/** What it is doing right now: MediaForge's step while it works on the file. */
export function detailLine(s: PipelineStatus): string | null {
  if (!s.forge) return s.detail;
  return s.forge.progress == null
    ? s.forge.step
    : `${s.forge.step} · ${Math.min(100, Math.max(0, Math.floor(s.forge.progress)))}%`;
}

// ---------------------------------------------------------------- the AI

const actionLimitText = (seconds: number) =>
  seconds >= 60
    ? `up to ${Math.floor((seconds + 30) / 60)} min`
    : `up to ${seconds} s`;

/** A note may open with the AI's own name; the label already says AI. */
export function aiNoteText(note: string): string {
  const said = note.trim().replace(/^(Hermes|PVIBot|AI)\b:?\s+/, '');
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** [outdated]: it said so, but the problem is still there or came back. */
export function aiLabel(state: string, outdated = false): string {
  switch (state) {
    case 'investigating':
      return 'AI is looking into it';
    case 'resolving':
      return 'AI is fixing it';
    case 'resolved':
      return outdated ? 'AI said it was fixed' : 'AI fixed it';
    case 'needs_james':
      return 'AI needs James';
    default:
      return 'AI';
  }
}

/** What a card passes on from the AI, or null. */
export function aiLine(s: PipelineStatus): string | null {
  if (s.ai?.phase === 'failed' && s.ai.reason)
    return `AI: ${aiNoteText(s.ai.reason)}`;
  if (!s.hermes?.note) return null;
  const label =
    s.hermesOutdated && s.hermes.state === 'resolved'
      ? aiLabel(s.hermes.state, true)
      : 'AI';
  return `${label}: ${aiNoteText(s.hermes.note)}`;
}

/** The AI row at [now]; the clocks count from when it was told, picked it up or started. */
export function aiStatusText(ai: PipelineAiRun, now: number): string {
  const since = (iso: string | null) => {
    const t = time(iso);
    return t == null ? null : clockText((now - t) / 1000);
  };
  const line = (...parts: (string | null)[]) =>
    parts.filter(Boolean).join(' · ');
  switch (ai.phase) {
    case 'sent': {
      const sent = time(ai.sentAt);
      return (
        line(
          'AI notified',
          'waiting for it to pick this up',
          since(ai.sentAt)
        ) +
        (sent != null && now - sent > 60_000
          ? ' (this is taking longer than usual)'
          : '')
      );
    }
    case 'picked_up':
      return line('AI picked it up', since(ai.pickedUpAt ?? ai.sentAt));
    case 'working': {
      const beat = time(ai.lastBeatAt);
      const action = ai.action
        ? ai.action +
          (ai.actionLimitSec ? ` (${actionLimitText(ai.actionLimitSec)})` : '')
        : null;
      return line(
        'AI working',
        since(ai.startedAt ?? ai.pickedUpAt),
        action,
        beat != null && now - beat > 60_000
          ? `last heard ${clockText((now - beat) / 1000)} ago`
          : null
      );
    }
    case 'failed':
      return `AI couldn't finish${ai.reason ? `: ${aiNoteText(ai.reason)}` : ''}`;
    case 'done':
      return `AI done${ai.answer ? `: ${aiNoteText(ai.answer)}` : ''}`;
  }
}

export type Tone = 'plain' | 'blue' | 'amber' | 'green' | 'red';

export const aiTone = (
  phase: PipelineAiRun['phase'],
  outdated = false
): Tone =>
  phase === 'working'
    ? 'blue'
    : phase === 'failed'
      ? 'red'
      : phase === 'done'
        ? outdated
          ? 'plain'
          : 'green'
        : 'amber';

export const noteTone = (state: string, outdated = false): Tone =>
  state === 'investigating'
    ? 'blue'
    : state === 'resolving'
      ? 'amber'
      : state === 'resolved'
        ? outdated
          ? 'plain'
          : 'green'
        : state === 'needs_james'
          ? 'red'
          : 'plain';

/** What a card says about the problem and the AI, in a word or two; null when all is well. */
export function troubleBadge(
  s: PipelineStatus
): { text: string; tone: Tone } | null {
  switch (s.ai?.phase) {
    case 'failed':
      return { text: "AI couldn't finish", tone: 'red' };
    case 'working':
    case 'picked_up':
      return { text: 'AI working', tone: 'blue' };
    case 'sent':
      return { text: 'AI notified', tone: 'amber' };
  }
  if (s.hermes?.state === 'needs_james')
    return { text: 'Needs James', tone: 'red' };
  // A fix that didn't hold is neither: the request is stuck again.
  if (!s.hermesOutdated) {
    if (s.hermes?.state === 'resolved')
      return { text: 'Fixed by AI', tone: 'green' };
    if (s.hermes) return { text: 'AI on it', tone: 'blue' };
  }
  return s.problem ? { text: 'Stuck', tone: 'amber' } : null;
}

// ---------------------------------------------------------------- downloads

export type ReleaseSort = 'seeders' | 'size' | 'quality' | 'age' | 'title';

/** "WEBDL-1080p" -> 1080. */
const resolution = (quality: string | null) =>
  Number(/(\d{3,4})p/i.exec(quality ?? '')?.[1] ?? 0);

/** Unknown values go last whichever way it is sorted. */
export function sortReleases(
  releases: PipelineRelease[],
  by: ReleaseSort,
  descending: boolean
): PipelineRelease[] {
  const value = (r: PipelineRelease): number | string | null => {
    switch (by) {
      case 'seeders':
        return r.seeders;
      case 'size':
        return r.size || null;
      case 'age':
        return r.ageHours;
      case 'quality':
        return resolution(r.quality) || null;
      case 'title':
        return r.title.toLowerCase();
    }
  };
  const sign = descending ? -1 : 1;
  return [...releases].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    if (x == null || y == null)
      return x === y ? (b.seeders ?? 0) - (a.seeders ?? 0) : x == null ? 1 : -1;
    if (x !== y) return (x < y ? -1 : 1) * sign;
    return (b.seeders ?? 0) - (a.seeders ?? 0);
  });
}

export function filterReleases(releases: PipelineRelease[], text: string) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  return releases.filter((r) => {
    const hay =
      `${r.title} ${r.quality ?? ''} ${r.indexer ?? ''} ${r.what ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export const skipText = (r: PipelineRelease, arr: string) =>
  r.rejected
    ? `${arr} would skip it: ${r.rejections.join('; ') || 'not in its quality profile'}`
    : null;

// ---------------------------------------------------------------- episodes

/** "Request season 2 and 3 episodes", "Request 1 episode", "Request" with nothing picked. */
export function requestLabel(seasons: number[], episodes: number): string {
  const parts = [
    seasons.length === 1
      ? `season ${seasons[0]}`
      : seasons.length > 1
        ? `${seasons.length} seasons`
        : null,
    episodes ? (episodes === 1 ? '1 episode' : `${episodes} episodes`) : null,
  ].filter(Boolean);
  return ['Request', parts.join(' and ')].filter(Boolean).join(' ');
}

/** "8 episodes · 2 on Plex · only as a whole season". */
export function seasonLine(s: ShowSeason): string {
  const count = (state: string) =>
    s.episodes.filter((e) => e.state === state).length;
  return [
    s.episodes.length === 1 ? '1 episode' : `${s.episodes.length} episodes`,
    count('plex') ? `${count('plex')} on Plex` : null,
    count('downloading') ? `${count('downloading')} downloading` : null,
    s.packOnly && !s.whole ? 'only as a whole season' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

export function airText(e: ShowEpisode, locale?: string): string {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(e.airDate ?? '')?.[0];
  if (!day) return 'No air date yet';
  // Noon, so no time zone turns it into the day before.
  const text = new Date(`${day}T12:00:00`).toLocaleDateString(locale, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  return e.aired ? `Aired ${text}` : `Comes out ${text}`;
}

// ---------------------------------------------------------------- libraries

/** "Robin's", "Kids'". */
export const possessive = (name: string) =>
  /s$/i.test(name) ? `${name}'` : `${name}'s`;

const list = (names: string[]) =>
  names.length < 2
    ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** A library in a sentence: "your library", "Robin's library". */
export const libraryName = (l: Pick<TitleLibrary, 'label' | 'mine'>) =>
  l.mine ? 'your library' : `${possessive(l.label)} library`;

/** "In your library", "In your and Robin's libraries", "In Robin's, Sam's and 2 more libraries". */
export function librariesLine(libraries: TitleLibrary[]): string | null {
  const names = libraries
    .filter((l) => l.has)
    .map((l) => (l.mine ? 'your' : possessive(l.label)));
  if (!names.length) return null;
  const shown =
    names.length > 3
      ? [...names.slice(0, 2), `${names.length - 2} more`]
      : names;
  return `In ${list(shown)} ${names.length === 1 ? 'library' : 'libraries'}`;
}

/** "Robin's library keeps its copy", "Robin's and Sam's libraries keep their copies". */
export function keepLine(keepers: TitleLibrary[]): string {
  if (!keepers.length) return 'Another library keeps its copy';
  if (keepers.length === 1) {
    const name = libraryName(keepers[0]);
    return `${name.charAt(0).toUpperCase()}${name.slice(1)} keeps its copy`;
  }
  const names = keepers.map((l) => (l.mine ? 'your' : possessive(l.label)));
  const text = list(
    names.length > 3
      ? [...names.slice(0, 2), `${names.length - 2} more`]
      : names
  );
  return `${text.charAt(0).toUpperCase()}${text.slice(1)} libraries keep their copies`;
}

/** What taking a copy out, or deleting it, does; the person confirms this sentence. */
export function removalText(
  library: TitleLibrary,
  all: TitleLibrary[]
): string {
  const name = libraryName(library);
  const { onlyHere } = library;
  if (library.lastCopy && onlyHere)
    return `Deletes it from ${name}. ${
      onlyHere === 1
        ? '1 episode is only there, so it is'
        : `${onlyHere} episodes are only there, so they are`
    } deleted for good.`;
  if (library.lastCopy)
    return `Deletes it from ${name}. It's the only copy, so its files are deleted too.`;
  const keepers = all.filter(
    (l) => l.has && l.owner !== library.owner && l.state !== 'removing'
  );
  return `Takes it out of ${name}. ${keepLine(keepers)}.`;
}

/** Where a title stands in one library. */
export function libraryState(l: TitleLibrary): { text: string; tone: Tone } {
  switch (l.state) {
    case 'adding':
      return { text: l.note ?? 'Copying it in…', tone: 'blue' };
    case 'removing':
      return { text: l.note ?? 'Taking it out…', tone: 'blue' };
    case 'failed':
      return {
        text: `Didn't work${l.note ? `: ${l.note}` : ''}`,
        tone: 'red',
      };
  }
  if (l.has)
    // Neither button shows then, so say why.
    return l.onlyHere === null && l.why
      ? { text: `In library. ${l.why}`, tone: 'amber' }
      : { text: 'In library', tone: 'green' };
  return { text: l.why ?? 'Not there', tone: 'plain' };
}
