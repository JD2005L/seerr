// Levac fork: where a request really is (Media Pipeline), on the request cards
// and the Requests page: its step, what is wrong, what the AI does about it,
// and a menu to act on it. Title pages have more (MediaPipeline).
import {
  aiActive,
  aiNoteText,
  formatSpeed,
  isMoving,
  stepProgress,
  troubleBadge,
} from '@app/components/MediaPipeline/format';
import type { TitleType } from '@app/components/MediaPipeline/hooks';
import QuickMenu from '@app/components/MediaPipeline/QuickMenu';
import { BADGE_TONE } from '@app/components/MediaPipeline/tones';
import defineMessages from '@app/utils/defineMessages';
import {
  ArrowDownTrayIcon,
  ArrowPathIcon,
  CalendarIcon,
  ExclamationTriangleIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/24/solid';
import type {
  PipelineResult,
  PipelineStatus,
} from '@server/interfaces/api/pipelineInterfaces';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages('components.PipelineStatus', {
  expected: 'Expected {date}',
  percentAt: '{percent}% at {speed}',
  percent: '{percent}%',
  ai: 'AI: {note}',
});

const FAST_MS = 10_000;
const SLOW_MS = 60_000;

/**
 * Every open request the person can see, from one shared request: each card
 * and page that asks for it gets the same copy, so it is one call per refresh
 * for the whole page. Refreshes every 10 seconds while anything is moving or
 * the AI is busy, every minute otherwise.
 */
function usePipeline() {
  const { data } = useSWR<PipelineResult>('/api/v1/pipeline', {
    refreshInterval: (latest) =>
      latest?.available &&
      latest.statuses.some((s) => isMoving(s) || aiActive(s))
        ? FAST_MS
        : SLOW_MS,
    dedupingInterval: 5000,
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  });
  return data;
}

export const usePipelineAvailable = () => usePipeline()?.available ?? false;

export function usePipelineStatus(
  requestId: number | undefined
): PipelineStatus | undefined {
  const data = usePipeline();
  return requestId == null || !data?.available
    ? undefined
    : data.statuses.find((s) => s.requestId === requestId);
}

interface PipelineStatusLineProps {
  requestId?: number;
  type: TitleType;
  title: string;
  className?: string;
}

/** Nothing when the request is finished, declined, not approved, or unknown to the pipeline. */
const PipelineStatusLine = ({
  requestId,
  type,
  title,
  className = '',
}: PipelineStatusLineProps) => {
  const intl = useIntl();
  const status = usePipelineStatus(requestId);
  if (!status) return null;

  const copying =
    status.stage === 'transferring' && status.transferProgress != null;
  const speed = copying ? status.transferSpeed : status.speed;
  const progress = stepProgress(status);
  const percent = progress == null ? null : Math.round(progress * 100);
  const comesOut = status.comesOut ? new Date(status.comesOut) : null;
  const expected =
    status.unreleased && comesOut && !Number.isNaN(comesOut.getTime())
      ? intl.formatMessage(messages.expected, {
          date: intl.formatDate(comesOut, {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
          }),
        })
      : null;
  const Icon = status.problem
    ? ExclamationTriangleIcon
    : status.unreleased
      ? CalendarIcon
      : copying
        ? ArrowPathIcon
        : status.stage === 'downloading'
          ? ArrowDownTrayIcon
          : MagnifyingGlassIcon;
  const text = [status.headline, status.detail].filter(Boolean).join(' · ');
  const badge = troubleBadge(status);
  const note =
    (status.ai?.phase === 'failed' && status.ai.reason) || status.hermes?.note;

  return (
    <div
      className={`mt-1 flex min-w-0 items-start gap-2 whitespace-normal text-xs sm:text-sm ${className}`}
      data-testid="pipeline-status"
    >
      <div className="min-w-0 flex-1">
        <div
          className={`flex min-w-0 items-center gap-1.5 ${
            status.problem ? 'text-yellow-400' : 'text-gray-300'
          }`}
        >
          <Icon className="h-4 w-4 flex-shrink-0" />
          <span className="truncate" title={text}>
            {text}
          </span>
          {badge && (
            <span
              className={`flex-shrink-0 rounded-full border px-2 text-xs font-semibold leading-5 ${BADGE_TONE[badge.tone]}`}
            >
              {badge.text}
            </span>
          )}
        </div>
        {percent != null && (
          <div className="mt-1 flex items-center gap-2">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-gray-700">
              <div
                className="h-full rounded-full bg-indigo-500 transition-all duration-500"
                style={{ width: `${percent}%` }}
              />
            </div>
            <span className="flex-shrink-0 text-gray-400">
              {speed
                ? intl.formatMessage(messages.percentAt, {
                    percent,
                    speed: formatSpeed(speed),
                  })
                : intl.formatMessage(messages.percent, { percent })}
            </span>
          </div>
        )}
        {expected && <div className="mt-0.5 text-gray-400">{expected}</div>}
        {status.problem && (
          <div
            className="mt-0.5 line-clamp-2 text-yellow-400"
            title={status.problem}
          >
            {status.problem}
          </div>
        )}
        {note && (
          <div className="mt-0.5 line-clamp-2 text-gray-300" title={note}>
            {intl.formatMessage(messages.ai, { note: aiNoteText(note) })}
          </div>
        )}
      </div>
      <QuickMenu status={status} type={type} title={title} />
    </div>
  );
};

export default PipelineStatusLine;
