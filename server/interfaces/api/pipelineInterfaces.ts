// Levac fork: what /api/v1/pipeline returns, shared by the server and the pages.

/** A button the request may show; the server decides, and checks again when it is pressed. */
export interface PipelineRequestActions {
  recheck: boolean;
  /** first: "Ask AI to fix it", again: "Ask AI again". */
  askAi: 'first' | 'again' | null;
  chooseDownload: boolean;
  cancel: boolean;
}

export interface PipelineStep {
  key: string;
  label: string;
  state: 'done' | 'current' | 'todo';
  at: string | null;
}

/** One status line from the AI. */
export interface PipelineAiNote {
  state: string;
  note: string | null;
  at: string | null;
}

/** What the AI is doing about a problem right now. */
export interface PipelineAiRun {
  phase: 'sent' | 'picked_up' | 'working' | 'failed' | 'done';
  sentAt: string | null;
  pickedUpAt: string | null;
  startedAt: string | null;
  action: string | null;
  actionLimitSec: number | null;
  lastBeatAt: string | null;
  reason: string | null;
  answer: string | null;
}

/** What the pages need of one pipeline row; no internal fields. */
export interface PipelineStatus {
  requestId: number;
  stage: string;
  headline: string | null;
  detail: string | null;
  /** 0 to 1 while downloading. */
  progress: number | null;
  etaSeconds: number | null;
  /** Bytes per second. */
  speed: number | null;
  unreleased: boolean;
  comesOut: string | null;
  /** 0 to 1 while copying into the library. */
  transferProgress: number | null;
  transferSpeed: number | null;
  problem: string | null;
  problemSince: string | null;
  hermes: PipelineAiNote | null;
  /** The AI said it fixed the problem, but it is still there or came back. */
  hermesOutdated: boolean;
  /** The AI has been told about the problem. */
  aiTold: boolean;
  ai: PipelineAiRun | null;
  /** MediaForge working on the file: its step, and percent done. */
  forge: { step: string; progress: number | null } | null;
  steps: PipelineStep[];
  createdAt: string | null;
  done: boolean;
  actions: PipelineRequestActions;
}

export interface PipelineEvent {
  at: string | null;
  kind: string;
  text: string;
}

/** Which request it is, for a list of its own (the Levac TV app's). */
export interface PipelineRequestInfo extends PipelineStatus {
  type: 'movie' | 'tv';
  tmdbId: number | null;
  /** The caller asked for it. */
  mine: boolean;
  approval: 'pending' | 'approved' | 'declined' | 'failed';
  /** Whose library it goes to ("Robin"). */
  library: string | null;
  /** Who asked: only for the caller's own, or for a request manager. */
  requestedBy: string | null;
  /** The title in the requester's Plex library; as requestedBy. */
  ratingKey: string | null;
}

export type PipelineRequestList =
  | { available: true; stale: boolean; requests: PipelineRequestInfo[] }
  | { available: false; requests: [] };

/** A request on its own: the status plus its history. */
export interface PipelineRequestDetail extends PipelineRequestInfo {
  aiLog: PipelineAiNote[];
  timeline: PipelineEvent[];
}

export type PipelineResult =
  | { available: true; statuses: PipelineStatus[]; stale: boolean }
  | { available: false; statuses: [] };

export interface PipelineTitle {
  /** False when the pipeline isn't set up or can't be read. */
  available: boolean;
  requests: PipelineRequestDetail[];
  tools: {
    episodes: boolean;
    follow: boolean;
  };
}

export interface ImdbScore {
  imdbId: string;
  rating: number;
  votes: number;
}

export interface ImdbScores {
  /** False when the pipeline is away or can't be asked for scores. */
  available: boolean;
  /**
   * By title, "tv:1396" or "movie:603". Null: IMDb has no score for it. A title
   * that isn't here couldn't be looked up just now.
   */
  scores: Record<string, ImdbScore | null>;
}

export interface PipelineRelease {
  /** Our own id for the search result; the indexer's links stay on the server. */
  id: string;
  title: string;
  indexer: string | null;
  size: number;
  seeders: number | null;
  leechers: number | null;
  quality: string | null;
  ageHours: number | null;
  rejected: boolean;
  rejections: string[];
  /** For a show: "Season 2 pack" or "S02E05". */
  what: string | null;
}

export type PipelineReleaseSearch =
  | { searching: true; startedAt: string }
  | { searching: false; searchedAt: string; releases: PipelineRelease[] };

export type EpisodeState = 'plex' | 'downloading' | 'asked' | 'none';

export interface ShowEpisode {
  episode: number;
  name: string | null;
  airDate: string | null;
  aired: boolean;
  state: EpisodeState;
}

export interface ShowSeason {
  season: number;
  /** All of it is asked for. */
  whole: boolean;
  /** What was asked for exists only as whole-season downloads. */
  packOnly: boolean;
  episodes: ShowEpisode[];
}

export interface ShowEpisodes {
  library: string | null;
  seasons: ShowSeason[];
  /** Anything of the show asked for or on Plex for this person. */
  started: boolean;
  /** What "Download next episode" gets. */
  next: { season: number; episode: number } | null;
  /** Seasons to offer whole, because only season packs exist. */
  packOnly: number[];
  /** Seasons that need approval, which goes by the season: no single episodes. */
  wholeOnly: number[];
  /** Anything left to ask for. */
  more: boolean;
}

export interface ShowEpisodesAnswer extends ShowEpisodes {
  /** What couldn't be asked for, in plain words. */
  note: string | null;
}

/** new/on: new episodes download by themselves; off: they don't; null: nothing to offer. */
export type FollowState = 'new' | 'on' | 'off' | null;

export interface TitleLibrary {
  owner: string;
  label: string;
  mine: boolean;
  has: boolean;
  state: 'none' | 'adding' | 'removing' | 'failed';
  note: string | null;
  canAdd: boolean;
  canRemove: boolean;
  canDelete: boolean;
  /**
   * Deleting this copy deletes files for good: no other library keeps the
   * title, or some of the show's episodes are only in this one.
   */
  lastCopy: boolean;
  /**
   * How many of the show's episodes only this library has; 0 for a movie. Null
   * when that couldn't be checked (it can't be taken out or deleted then), and
   * for a library that isn't the caller's to change.
   */
  onlyHere: number | null;
  why: string | null;
  /** The AI's part in a copy that failed or is taking long. */
  help: {
    open: boolean;
    status: string;
    notes: string[];
    error: string | null;
  } | null;
  /** Ask AI to fix it: the copy failed or is taking too long. */
  canAskAi: boolean;
}

export interface TitleDeleteJob {
  state: 'deleting' | 'done' | 'failed';
  step: string | null;
  error: string | null;
  whole: boolean;
  owner: string | null;
  library: string | null;
  /** The season or episode being deleted; both null for a whole title. */
  season: number | null;
  episode: number | null;
  /** All the episodes that go, "S02E01"; null for a whole title. */
  episodes: string[] | null;
}

/** What deleting a season or an episode from one library would do. */
export interface EpisodeDelete {
  owner: string;
  library: string;
  season: number;
  /** Null for the whole season. */
  episode: number | null;
  /** What would be deleted, "S02E01", with what shares a file with it. */
  episodes: string[];
  /** Those whose files go for good. Null when that can't be told: nothing may be deleted then. */
  goes: string[] | null;
  /** That is every episode of the show in this library. */
  wholeShow: boolean;
  /** Whether the caller may delete them now. */
  canDelete: boolean;
  /** Why they can't, or null. */
  why: string | null;
}

/** One title of the library index, with only the libraries the caller can see. */
export interface IndexedTitle {
  type: 'movie' | 'tv';
  tmdb: number;
  owners: string[];
  /** Null when it isn't the caller's to change. */
  follow: FollowState;
}

export interface TitleLibraries {
  libraries: TitleLibrary[];
  job: TitleDeleteJob | null;
}
