// Levac fork: the real step of a request, from the Media Pipeline service.
//
// Seerr's own status for a request is wrong for most family requests (it says
// "Processing" for weeks). The Media Pipeline tracks every request to Plex and
// writes plain-English headline/detail lines for the TV app; this reads them
// so the Seerr pages can show the same thing. Config:
// ${CONFIG_DIRECTORY}/levac-pipeline.json = {"url": "...", "key": "...",
// "controlKey": "..."}. No file means the feature is off and nothing extra is
// shown; no controlKey means status only (see pipelineClient.ts).
import { MediaRequestStatus } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import { MediaRequest } from '@server/entity/MediaRequest';
import type { User } from '@server/entity/User';
import type {
  PipelineAiNote,
  PipelineAiRun,
  PipelineRequestActions,
  PipelineResult,
  PipelineStatus,
  PipelineStep,
} from '@server/interfaces/api/pipelineInterfaces';
import { markJoined } from '@server/lib/joinedRequest';
import { ownerFromPath, type LibraryAccess } from '@server/lib/libraryAccess';
import logger from '@server/logger';
import axios from 'axios';
import { readFileSync } from 'fs';
import path from 'path';
import { In } from 'typeorm';

export interface PipelineRow {
  id: number;
  stage?: string | null;
  headline?: string | null;
  detail?: string | null;
  progress?: number | null;
  etaSeconds?: number | null;
  speed?: number | null;
  unreleased?: boolean;
  comesOut?: string | null;
  transferProgress?: number | null;
  transferSpeed?: number | null;
  problem?: { kind?: string; text?: string; since?: string | null } | null;
  hermes?: RawAiNote | null;
  /** Not sent by pipelines before 1.17.1. */
  hermesOutdated?: boolean;
  hermesTold?: boolean;
  ai?: { [K in keyof PipelineAiRun]?: unknown } | null;
  forge?: { step?: string | null; progress?: number | null } | null;
  steps?: Partial<PipelineStep>[];
  createdAt?: string | null;
  done?: boolean;
  /** From 1.21.0: somebody else waits for its download, so it can't be cancelled. */
  cancelHeld?: boolean;
  /** From 1.21.0: it doesn't have its download fetched itself. */
  chooseHeld?: boolean;
  declined?: boolean;
  /** The title in the requester's own Plex library, once it's there. */
  ratingKey?: string | null;
  owner?: string | null;
  type?: string;
  tmdbId?: number | null;
  /** A show asked for an episode at a time; null for whole seasons. */
  plan?: Record<string, unknown> | null;
  // Single-request reads only.
  timeline?: { at?: string | null; kind?: string; text?: string }[];
  hermesLog?: RawAiNote[];
}

interface RawAiNote {
  state?: string;
  note?: string | null;
  at?: string | null;
}

const CONFIG_PATH = process.env.CONFIG_DIRECTORY
  ? `${process.env.CONFIG_DIRECTORY}/levac-pipeline.json`
  : path.join(__dirname, '../../config/levac-pipeline.json');

const FRESH_MS = 10_000;
const STALE_MS = 5 * 60_000;
const TIMEOUT_MS = 8_000;

export interface PipelineConfig {
  url: string;
  /** Reads the request list and single requests. */
  key: string;
  /** May also act on requests and titles; optional. */
  controlKey?: string;
}

export function pipelineConfig(): PipelineConfig | null {
  try {
    const config = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return config?.url && config?.key ? config : null;
  } catch {
    return null;
  }
}

async function fetchRows(config: {
  url: string;
  key: string;
}): Promise<PipelineRow[]> {
  const res = await axios.get(
    `${config.url.replace(/\/+$/, '')}/api/requests`,
    {
      params: { days: 90 },
      headers: { 'X-Api-Key': config.key },
      timeout: TIMEOUT_MS,
    }
  );
  const rows = res.data?.requests;
  if (!Array.isArray(rows)) throw new Error('unexpected pipeline response');
  return rows;
}

/** One request with its timeline and the AI's log; the read key may do this too. */
async function fetchRow(id: number): Promise<PipelineRow> {
  const config = pipelineSources.config();
  if (!config) throw new Error('no pipeline configured');
  const res = await axios.get(
    `${config.url.replace(/\/+$/, '')}/api/requests/${id}`,
    { headers: { 'X-Api-Key': config.key }, timeout: TIMEOUT_MS }
  );
  if (res.data?.id !== id) throw new Error('unexpected pipeline response');
  return res.data;
}

/** Swappable in tests. */
export const pipelineSources = { config: pipelineConfig, fetchRows, fetchRow };

let cache: { rows: PipelineRow[]; at: number; old?: boolean } | null = null;
let loading: Promise<PipelineRow[]> | null = null;

export function resetPipelineCache(): void {
  cache = null;
  loading = null;
}

/**
 * The pipeline's rows, fetched at most every 10 seconds and shared by every
 * caller. If a fetch fails the last good copy is served for up to 5 minutes;
 * past that, or with no config, null.
 */
export async function pipelineRows(): Promise<{
  rows: PipelineRow[];
  stale: boolean;
} | null> {
  const config = pipelineSources.config();
  if (!config) return null;
  const now = Date.now();
  if (cache && !cache.old && now - cache.at < FRESH_MS)
    return { rows: cache.rows, stale: false };
  if (!loading) {
    loading = pipelineSources
      .fetchRows(config)
      .then((rows) => {
        cache = { rows, at: Date.now() };
        return rows;
      })
      .finally(() => {
        loading = null;
      });
  }
  try {
    return { rows: await loading, stale: false };
  } catch (e) {
    logger.warn(`Pipeline status: could not read the pipeline: ${e.message}`, {
      label: 'Pipeline Status',
    });
    if (cache && Date.now() - cache.at < STALE_MS)
      return { rows: cache.rows, stale: true };
    return null;
  }
}

/** Something changed: read the list again next time, but keep it if that fails. */
export function expirePipelineRows(): void {
  if (cache) cache.old = true;
}

/** One request as just read or changed, so every card shows it at once. */
export function rememberPipelineRow(row: PipelineRow): void {
  if (!cache || !Number.isSafeInteger(row?.id)) return;
  cache.rows = cache.rows.map((r) => (r.id === row.id ? row : r));
}

const AI_PHASES = ['sent', 'picked_up', 'working', 'failed', 'done'];
const STEP_STATES = ['done', 'current', 'todo'];

// What the pipeline says is written for people, except where it passes on what
// another service answered: addresses, links and keys are cut out.
const PRIVATE =
  /\w+:\/\/\S+|\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b|\b\w*api_?key\w*\b\S*/gi;

export function plainText(value: unknown, max = 300): string | null {
  if (typeof value !== 'string') return null;
  return (
    value.replace(PRIVATE, '…').replace(/\s+/g, ' ').trim().slice(0, max) ||
    null
  );
}

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value : null;
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function aiNote(raw: RawAiNote | null | undefined) {
  return raw?.state
    ? ({
        state: raw.state,
        note: plainText(raw.note),
        at: raw.at ?? null,
      } satisfies PipelineAiNote)
    : null;
}

function aiRun(raw: PipelineRow['ai']): PipelineAiRun | null {
  if (!raw || !AI_PHASES.includes(raw.phase as string)) return null;
  return {
    phase: raw.phase as PipelineAiRun['phase'],
    sentAt: text(raw.sentAt),
    pickedUpAt: text(raw.pickedUpAt),
    startedAt: text(raw.startedAt),
    action: plainText(raw.action, 160),
    actionLimitSec: number(raw.actionLimitSec),
    lastBeatAt: text(raw.lastBeatAt),
    reason: plainText(raw.reason),
    answer: plainText(raw.answer, 1000),
  };
}

export const NO_ACTIONS: PipelineRequestActions = {
  recheck: false,
  askAi: null,
  chooseDownload: false,
  cancel: false,
};

export function trim(
  row: PipelineRow,
  actions: PipelineRequestActions = NO_ACTIONS
): PipelineStatus {
  return {
    requestId: row.id,
    stage: row.stage ?? 'requested',
    headline: row.headline ?? null,
    detail: plainText(row.detail),
    progress: row.progress ?? null,
    etaSeconds: row.etaSeconds ?? null,
    speed: row.speed ?? null,
    unreleased: !!row.unreleased,
    comesOut: row.comesOut ?? null,
    transferProgress: row.transferProgress ?? null,
    transferSpeed: row.transferSpeed ?? null,
    problem: plainText(row.problem?.text, 1000),
    problemSince: row.problem?.since ?? null,
    hermes: aiNote(row.hermes),
    hermesOutdated: row.hermesOutdated === true,
    aiTold: !!row.hermesTold,
    ai: aiRun(row.ai),
    forge: row.forge?.step
      ? { step: row.forge.step, progress: number(row.forge.progress) }
      : null,
    steps: (Array.isArray(row.steps) ? row.steps : [])
      .filter((s) => s?.key && s.label && STEP_STATES.includes(s.state ?? ''))
      .map((s) => ({
        key: s.key as string,
        label: s.label as string,
        state: s.state as PipelineStep['state'],
        at: s.at ?? null,
      })),
    createdAt: row.createdAt ?? null,
    done: !!row.done,
    actions,
  };
}

/** What the tracker shows as "In library"; for a show, the aired episodes asked for. */
export function inLibrary(row: PipelineRow): boolean {
  const { done, problem } = trim(row);
  return done && !problem && !row.declined;
}

/** Open requests with a problem: the Requests page's Stuck filter. */
export async function stuckRequestIds(): Promise<number[]> {
  const got = await pipelineRows();
  return (got?.rows ?? [])
    .filter(
      (r) =>
        Number.isSafeInteger(r.id) && r.problem?.text && !r.done && !r.declined
    )
    .map((r) => r.id);
}

/**
 * Seerr statuses worth following. Seerr calls a request completed once anyone
 * has the title, which can be long before it reaches the person who asked.
 */
export const FOLLOWED = [
  MediaRequestStatus.APPROVED,
  MediaRequestStatus.COMPLETED,
];

/** Their own requests, or ones for a library they can see; null access = all. */
export function canSeeRequest(
  request: { requestedById?: number | null; rootFolder?: string | null },
  user: Pick<User, 'id'> | undefined,
  access: LibraryAccess | null
): boolean {
  if (!access) return true;
  if (user && request.requestedById === user.id) return true;
  const owner = ownerFromPath(request.rootFolder);
  return !!owner && access.owners.has(owner);
}

/**
 * Statuses for the open requests the caller may see. Finished, declined and
 * not-yet-approved requests, and ones the pipeline doesn't know, are left out.
 */
export async function pipelineStatusesFor(
  user: User | undefined,
  access: LibraryAccess | null,
  requestIds?: number[],
  actionsFor?: (
    request: MediaRequest,
    row: PipelineRow
  ) => PipelineRequestActions
): Promise<PipelineResult> {
  const got = await pipelineRows();
  if (!got) return { available: false, statuses: [] };
  const wanted = requestIds ? new Set(requestIds) : null;
  const rows = got.rows.filter(
    (r) =>
      Number.isSafeInteger(r.id) &&
      !r.done &&
      !r.declined &&
      (!wanted || wanted.has(r.id))
  );
  if (!rows.length) return { available: true, statuses: [], stale: got.stale };
  const found = await getRepository(MediaRequest).find({
    select: {
      id: true,
      status: true,
      rootFolder: true,
      type: true,
      is4k: true,
    },
    relations: { requestedBy: true },
    where: { id: In(rows.map((r) => r.id)) },
  });
  await markJoined(found);
  const byId = new Map(found.map((r) => [r.id, r]));
  const statuses = rows
    .filter((row) => {
      const req = byId.get(row.id);
      return (
        req &&
        FOLLOWED.includes(req.status) &&
        canSeeRequest(
          { requestedById: req.requestedBy?.id, rootFolder: req.rootFolder },
          user,
          access
        )
      );
    })
    .map((row) => {
      const req = byId.get(row.id);
      return trim(row, req && actionsFor?.(req, row));
    });
  return { available: true, statuses, stale: got.stale };
}
