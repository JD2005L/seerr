// Levac fork: reading a title's pipeline state, and pressing its buttons.
import { isLive } from '@app/components/MediaPipeline/format';
import useToasts from '@app/hooks/useToasts';
import type {
  PipelineTitle,
  TitleLibraries,
} from '@server/interfaces/api/pipelineInterfaces';
import axios from 'axios';
import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR, { mutate } from 'swr';

export type TitleType = 'movie' | 'tv';

const LIVE_MS = 5_000;
const IDLE_MS = 30_000;
const LIBRARIES_IDLE_MS = 60_000;

export const titleUrl = (type: TitleType, tmdbId: number) =>
  `/api/v1/pipeline/title/${type}/${tmdbId}`;

/** Refreshes every 5 seconds while something moves or the AI is busy, every 30 otherwise. */
export const useTitlePipeline = (type: TitleType, tmdbId: number) =>
  useSWR<PipelineTitle>(titleUrl(type, tmdbId), {
    refreshInterval: (latest) =>
      latest?.requests.some((r) => isLive(r)) ? LIVE_MS : IDLE_MS,
    dedupingInterval: 2_000,
    shouldRetryOnError: false,
  });

export const librariesChanging = (data: TitleLibraries | undefined) =>
  data?.job?.state === 'deleting' ||
  !!data?.libraries.some((l) => l.state === 'adding' || l.state === 'removing');

export const useTitleLibraries = (type: TitleType, tmdbId: number) =>
  useSWR<TitleLibraries>(`${titleUrl(type, tmdbId)}/libraries`, {
    refreshInterval: (latest) =>
      librariesChanging(latest) || latest?.libraries.some((l) => l.help?.open)
        ? LIVE_MS
        : LIBRARIES_IDLE_MS,
    dedupingInterval: 2_000,
    shouldRetryOnError: false,
  });

/** Reads everything about requests again, wherever it is on the page. */
export function refreshRequests() {
  return mutate(
    (key) =>
      typeof key === 'string' &&
      (key.startsWith('/api/v1/pipeline') || key.startsWith('/api/v1/request'))
  );
}

/** The sentence the server gave, or one of our own. */
export function errorText(e: unknown): string {
  const said = axios.isAxiosError(e) && e.response?.data?.message;
  return typeof said === 'string' && said
    ? said
    : 'Something went wrong. Try again in a moment.';
}

/**
 * Runs one thing at a time and says which: its button shows it at once and the
 * others wait. What goes wrong is told in a message, in the server's words.
 */
export function useRun() {
  const { addToast } = useToasts();
  const [running, setRunning] = useState<string | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = useCallback(
    async (name: string, work: () => Promise<void>): Promise<boolean> => {
      if (busy.current) return false;
      busy.current = true;
      setRunning(name);
      try {
        await work();
        return true;
      } catch (e) {
        addToast(errorText(e), { appearance: 'error', autoDismiss: true });
        return false;
      } finally {
        busy.current = false;
        if (mounted.current) setRunning(null);
      }
    },
    [addToast]
  );
  return { running, run };
}

/** The time, ticking once a second while [active]. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
