// Levac fork: the Levac TV app's current release. It is published in one place,
// the Media Pipeline, and passed on from there; nothing is kept here.
//
// The pipeline's url and read key come from levac-pipeline.json (see
// pipelineStatus.ts). The two paths below are fixed: nothing a caller sends
// reaches them, no redirect is followed, and only the version's own facts and
// bytes come back.
import { pipelineSources } from '@server/lib/pipelineStatus';
import logger from '@server/logger';
import http from 'http';
import https from 'https';

const LABEL = 'Levac TV Release';
const ANNOUNCEMENT = '/api/levactv/family/release';
const APK = `${ANNOUNCEMENT}/apk`;

/** What GET /levactv/release answers. The installer app relies on this shape. */
export interface LevacTvRelease {
  versionCode: number;
  versionName: string;
  /** Lowercase hex. */
  sha256: string;
  size: number;
  publishedAt: string;
}

/** Changed in tests. */
export const levacTvLimits = {
  /** The app takes nothing bigger. */
  maxApkBytes: 200 * 1024 * 1024,
  /** For the pipeline to start answering. */
  answerMs: 15_000,
  /** A download that moves nothing for this long is given up. */
  stallMs: 60_000,
  cacheMs: 60_000,
};

/** The pipeline can't be asked, or what it said can't be right. */
export class LevacTvUnavailable extends Error {}

const whole = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function parse(json: string): LevacTvRelease {
  const raw = JSON.parse(json) as Record<string, unknown> | null;
  const { versionCode, versionName, sha256, size, publishedAt } = raw ?? {};
  if (!whole(versionCode)) throw new Error('versionCode is not a number');
  if (typeof versionName !== 'string' || !versionName.trim())
    throw new Error('versionName is missing');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256))
    throw new Error('sha256 is not 64 hex digits');
  if (!whole(size) || size > levacTvLimits.maxApkBytes)
    throw new Error('size is not a usable number');
  const published =
    typeof publishedAt === 'string' ? Date.parse(publishedAt) : NaN;
  if (Number.isNaN(published)) throw new Error('publishedAt is not a date');
  return {
    versionCode,
    versionName: versionName.trim(),
    sha256: sha256.toLowerCase(),
    size,
    publishedAt: new Date(published).toISOString(),
  };
}

interface Source {
  url: string;
  key: string;
}

/**
 * One GET from the pipeline, on a connection of its own. Redirects are not
 * followed. The response still has to be read or destroyed by the caller.
 */
function ask(
  source: Source,
  path: string,
  signal?: AbortSignal
): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const url = new URL(source.url.replace(/\/+$/, '') + path);
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      agent: false,
      headers: { 'X-Api-Key': source.key },
      signal,
    });
    const timer = setTimeout(
      () => request.destroy(new Error('no answer in time')),
      levacTvLimits.answerMs
    );
    request.once('response', (response) => {
      clearTimeout(timer);
      resolve(response);
    });
    request.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    request.end();
  });
}

async function fetchAnnouncement(
  source: Source
): Promise<LevacTvRelease | null> {
  const signal = AbortSignal.timeout(levacTvLimits.answerMs);
  const response = await ask(source, ANNOUNCEMENT, signal);
  try {
    if (response.statusCode === 404) return null;
    if (response.statusCode !== 200)
      throw new Error(`the pipeline answered ${response.statusCode}`);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > 16_384) throw new Error('the announcement is too long');
      chunks.push(chunk);
    }
    return parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    response.destroy();
  }
}

let cached: {
  from: string;
  at: number;
  release: LevacTvRelease | null;
} | null = null;

export function resetLevacTvCache(): void {
  cached = null;
}

function unavailable(e: unknown): LevacTvUnavailable {
  const why = (e as Error).message;
  logger.warn(`Couldn't get the Levac TV release: ${why}`, { label: LABEL });
  return new LevacTvUnavailable(why);
}

/**
 * The published release, or null when there is none (or no pipeline is set up).
 * Throws LevacTvUnavailable when that can't be told: never taken for "none".
 */
export async function levacTvRelease({
  fresh = false,
} = {}): Promise<LevacTvRelease | null> {
  const source = pipelineSources.config();
  if (!source) return null;
  const from = `${source.url}\n${source.key}`;
  if (
    !fresh &&
    cached?.from === from &&
    Date.now() - cached.at < levacTvLimits.cacheMs
  )
    return cached.release;
  try {
    const release = await fetchAnnouncement(source);
    cached = { from, at: Date.now(), release };
    return release;
  } catch (e) {
    cached = null;
    throw unavailable(e);
  }
}

/**
 * The release and its APK as it arrives from the pipeline; the caller reads or
 * destroys it. Its length is the announced size. Null when nothing is
 * published. `signal` ends the request (the person who asked has gone).
 */
export async function openLevacTvApk(signal: AbortSignal): Promise<{
  release: LevacTvRelease;
  apk: http.IncomingMessage;
} | null> {
  // Asked afresh: the size has to be that of the file fetched next.
  const release = await levacTvRelease({ fresh: true });
  const source = pipelineSources.config();
  if (!release || !source) return null;
  try {
    const apk = await ask(source, APK, signal);
    if (apk.statusCode === 200) {
      if (apk.headers['content-length'] === String(release.size))
        return { release, apk };
      apk.destroy();
      throw new Error('the APK is not the announced size');
    }
    apk.destroy();
    if (apk.statusCode === 404) return null;
    throw new Error(`the pipeline answered ${apk.statusCode}`);
  } catch (e) {
    throw unavailable(e);
  }
}
