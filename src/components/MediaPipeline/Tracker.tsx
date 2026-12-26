// Levac fork: one request on its title page: the five steps to Plex, what is
// happening now, what is wrong and what the AI does about it, and its buttons.
import Spinner from '@app/assets/spinner.svg';
import Button from '@app/components/Common/Button';
import {
  aiActive,
  aiLabel,
  aiNoteText,
  aiStatusText,
  aiTone,
  detailLine,
  headline,
  isMoving,
  noteTone,
  possessive,
  speedLine,
  stepProgress,
  stepTime,
} from '@app/components/MediaPipeline/format';
import { useNow, type TitleType } from '@app/components/MediaPipeline/hooks';
import { DOT_TONE, TEXT_TONE } from '@app/components/MediaPipeline/tones';
import { useRequestActions } from '@app/components/MediaPipeline/useRequestActions';
import defineMessages from '@app/utils/defineMessages';
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronDownIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/solid';
import type {
  PipelineAiNote,
  PipelineAiRun,
  PipelineRequestDetail,
} from '@server/interfaces/api/pipelineInterfaces';
import { useId, useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MediaPipeline.Tracker', {
  forlibrary: 'For {owner} library',
  inlibrary: 'In {owner} library',
  inplex: 'In the library',
  stuck: 'Stuck: {problem}',
  since: 'Since {time}',
  arrived: 'since {time}',
  aitold: 'AI has been told',
  expected: 'Expected {date}',
  history: 'History',
  allnotes: 'Show all {count} AI notes',
  fewernotes: 'Show fewer AI notes',
});

const NOTES_SHOWN = 3;

/**
 * The fill reaches each reading about when the next one comes, so the bar reads
 * as live. It never glides back (a new episode joining, say): it snaps there.
 */
const Glide = ({ value, className }: { value: number; className: string }) => {
  const [seen, setSeen] = useState({ value, back: false });
  if (seen.value !== value) setSeen({ value, back: value < seen.value });
  return (
    <div
      className={`h-full rounded-full ${className} ${
        seen.back ? '' : 'transition-[width] duration-[5000ms] ease-linear'
      }`}
      style={{ width: `${value * 100}%` }}
    />
  );
};

const Steps = ({ request }: { request: PipelineRequestDetail }) => {
  const progress = stepProgress(request);
  const live = isMoving(request) && !request.problem;
  return (
    <ol className="flex flex-col sm:flex-row" data-testid="pipeline-steps">
      {request.steps.map((step, i) => {
        const next = request.steps[i + 1];
        const reached = step.state !== 'todo';
        const current = step.state === 'current';
        const fill =
          next && next.state !== 'todo' ? 1 : current ? (progress ?? 0) : 0;
        const when =
          current && progress != null
            ? `${Math.floor(progress * 100)}%`
            : stepTime(step.at);
        return (
          <li
            key={step.key}
            aria-current={current ? 'step' : undefined}
            className="relative flex min-w-0 gap-3 pb-3 last:pb-0 sm:flex-1 sm:flex-col sm:gap-2 sm:pb-0"
          >
            <div className="flex flex-col items-center sm:w-full sm:flex-row">
              {step.state === 'done' ? (
                <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full bg-indigo-500 text-white">
                  <CheckIcon className="h-4 w-4" />
                </span>
              ) : (
                <span
                  className={`flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full ${
                    current
                      ? `border-[3px] ${request.problem ? 'border-yellow-400' : 'border-gray-100'}`
                      : 'border-2 border-gray-600'
                  }`}
                >
                  {current && (
                    <span
                      className={`h-2.5 w-2.5 rounded-full ${
                        request.problem ? 'bg-yellow-400' : 'bg-indigo-400'
                      } ${live ? 'animate-pulse' : ''}`}
                    />
                  )}
                </span>
              )}
              {next && (
                <>
                  {/* Down the side on a phone, across on anything wider. */}
                  <span
                    className={`mt-1 min-h-3 w-0.5 flex-1 rounded-full sm:hidden ${
                      fill === 1 ? 'bg-indigo-500' : 'bg-gray-600'
                    }`}
                  />
                  <span className="mx-2 hidden h-1 flex-1 overflow-hidden rounded-full bg-gray-600 sm:block">
                    <Glide value={fill} className="bg-indigo-500" />
                  </span>
                </>
              )}
            </div>
            <div className="flex min-w-0 flex-1 items-baseline justify-between gap-2 pt-0.5 text-sm sm:block sm:pt-0">
              <span
                className={`truncate ${
                  current
                    ? 'font-bold text-white'
                    : reached
                      ? 'text-gray-200'
                      : 'text-gray-400'
                }`}
              >
                {step.label}
              </span>
              {when && (
                <span className="flex-shrink-0 text-xs tabular-nums text-gray-400 sm:block">
                  {when}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
};

const AiRow = ({
  ai,
  active,
  outdated,
}: {
  ai: PipelineAiRun;
  active: boolean;
  outdated: boolean;
}) => {
  const now = useNow(active);
  const tone = aiTone(ai.phase, outdated);
  return (
    <div
      className={`flex gap-2.5 text-sm font-medium ${TEXT_TONE[tone]}`}
      data-testid="pipeline-ai"
    >
      <span
        className={`mt-1.5 h-2 w-2 flex-shrink-0 rounded-full ${DOT_TONE[tone]} ${
          active ? 'animate-pulse' : ''
        }`}
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">
        {aiStatusText(ai, now)}
      </span>
    </div>
  );
};

const AiNotes = ({ request }: { request: PipelineRequestDetail }) => {
  const intl = useIntl();
  const [all, setAll] = useState(false);
  const { hermes, hermesOutdated, aiLog } = request;
  const last = aiLog.at(-1);
  const notes: PipelineAiNote[] =
    hermes && !(last?.note === hermes.note && last?.state === hermes.state)
      ? [...aiLog, hermes]
      : aiLog;
  if (!notes.length) return null;
  const shown = all ? notes : notes.slice(-NOTES_SHOWN);
  return (
    <div className="space-y-1.5" data-testid="pipeline-ai-notes">
      <ul className="space-y-1.5">
        {shown.map((n, i) => (
          <li
            key={`${n.at}-${i}`}
            className={`flex gap-2 text-sm ${i < shown.length - 1 ? 'opacity-70' : ''}`}
          >
            <span className="mt-px h-5 flex-shrink-0 rounded bg-gray-600 px-1.5 text-xs font-bold leading-5 text-white">
              AI
            </span>
            <span className="min-w-0 text-gray-300 [overflow-wrap:anywhere]">
              <span
                className={`font-medium ${TEXT_TONE[noteTone(n.state, hermesOutdated)]}`}
              >
                {aiLabel(n.state, hermesOutdated)}
              </span>
              {n.note && `: ${aiNoteText(n.note)}`}
              {n.at && (
                <span className="ml-2 whitespace-nowrap text-xs text-gray-400">
                  {stepTime(n.at)}
                </span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {notes.length > NOTES_SHOWN && (
        <button
          type="button"
          className="text-sm text-indigo-400 transition hover:text-indigo-300 hover:underline"
          onClick={() => setAll(!all)}
        >
          {all
            ? intl.formatMessage(messages.fewernotes)
            : intl.formatMessage(messages.allnotes, { count: notes.length })}
        </button>
      )}
    </div>
  );
};

const History = ({ request }: { request: PipelineRequestDetail }) => {
  const intl = useIntl();
  const id = useId();
  const [open, setOpen] = useState(false);
  if (!request.timeline.length) return null;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1 text-sm font-medium text-gray-300 transition hover:text-white"
      >
        {intl.formatMessage(messages.history)}
        <ChevronDownIcon
          className={`h-4 w-4 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        />
      </button>
      <div
        id={id}
        className={`grid transition-[grid-template-rows] duration-300 ${
          open ? 'grid-rows-[1fr]' : 'invisible grid-rows-[0fr]'
        }`}
      >
        <ul className="overflow-hidden text-sm">
          {[...request.timeline].reverse().map((e, i) => (
            <li key={`${e.at}-${i}`} className="flex gap-3 pt-2">
              <span className="w-20 flex-shrink-0 text-xs leading-5 text-gray-400">
                {stepTime(e.at)}
              </span>
              <span className="min-w-0 text-gray-300 [overflow-wrap:anywhere]">
                {e.text}
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
};

interface TrackerProps {
  request: PipelineRequestDetail;
  type: TitleType;
  title: string;
  onChange: () => void;
}

const Tracker = ({ request, type, title, onChange }: TrackerProps) => {
  const intl = useIntl();
  const { actions, running, dialogs } = useRequestActions(
    request,
    type,
    title,
    onChange
  );
  const owner = request.library && possessive(request.library);
  const progress = stepProgress(request);
  const arrived =
    request.done && !request.problem
      ? (request.steps.find((s) => s.key === 'library')?.at ?? null)
      : null;

  if (request.done && !request.problem) {
    return (
      <div className="space-y-2" data-testid="pipeline-tracker">
        <div className="flex items-center gap-2 text-sm text-gray-200">
          <CheckCircleIcon className="h-5 w-5 flex-shrink-0 text-green-400" />
          <span>
            {owner
              ? intl.formatMessage(messages.inlibrary, { owner })
              : intl.formatMessage(messages.inplex)}
          </span>
          {arrived && (
            <span className="text-gray-400">
              {intl.formatMessage(messages.arrived, {
                time: stepTime(arrived),
              })}
            </span>
          )}
        </div>
        <History request={request} />
        {dialogs}
      </div>
    );
  }

  const comesOut =
    request.unreleased && request.comesOut ? stepTime(request.comesOut) : null;
  const now = [headline(request), detailLine(request), speedLine(request)];

  return (
    <div className="space-y-3" data-testid="pipeline-tracker">
      {owner && (
        <div className="text-xs font-medium uppercase tracking-wider text-gray-400">
          {intl.formatMessage(messages.forlibrary, { owner })}
        </div>
      )}
      {request.steps.length > 0 && <Steps request={request} />}
      {(now.some(Boolean) || comesOut) && (
        <div className="text-sm text-gray-300">
          {now[0] && (
            <span className="mr-2 text-base font-semibold text-white">
              {now[0]}
            </span>
          )}
          {[
            now[1],
            now[2],
            comesOut &&
              intl.formatMessage(messages.expected, { date: comesOut }),
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
      {progress != null && (
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.floor(progress * 100)}
          className="h-1.5 overflow-hidden rounded-full bg-gray-700 sm:hidden"
        >
          <Glide value={progress} className="bg-indigo-500" />
        </div>
      )}
      {request.problem && (
        <div className="flex gap-2 text-sm text-yellow-400">
          <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0" />
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {intl.formatMessage(messages.stuck, { problem: request.problem })}
            {(request.problemSince ||
              (request.aiTold && !request.hermes && !request.ai)) && (
              <span className="block text-xs text-gray-400">
                {[
                  request.problemSince &&
                    intl.formatMessage(messages.since, {
                      time: stepTime(request.problemSince),
                    }),
                  request.aiTold &&
                    !request.hermes &&
                    !request.ai &&
                    intl.formatMessage(messages.aitold),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
          </span>
        </div>
      )}
      {request.ai && (
        <AiRow
          ai={request.ai}
          active={aiActive(request)}
          outdated={request.hermesOutdated}
        />
      )}
      <AiNotes request={request} />
      {actions.length > 0 && (
        <div className="grid grid-cols-2 gap-2 pt-1 sm:flex sm:flex-wrap">
          {actions.map(({ key, label, Icon, danger, press, ...action }) => (
            <Button
              key={key}
              buttonSize="sm"
              buttonType={
                key === 'ask' ? 'primary' : danger ? 'danger' : 'default'
              }
              className="min-h-10 w-full sm:min-h-0 sm:w-auto"
              disabled={!!running}
              onClick={press}
            >
              {action.running ? <Spinner /> : <Icon />}
              <span>{label}</span>
            </Button>
          ))}
        </div>
      )}
      <History request={request} />
      {dialogs}
    </div>
  );
};

export default Tracker;
