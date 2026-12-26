// Levac fork: every download the indexers have for a request, to pick one by
// hand. Searching asks each indexer and can take a few minutes: the server
// answers "still searching" and this asks again until the results are in.
import Spinner from '@app/assets/spinner.svg';
import Badge from '@app/components/Common/Badge';
import Button from '@app/components/Common/Button';
import Modal from '@app/components/Common/Modal';
import {
  ageText,
  clockText,
  filterReleases,
  sizeText,
  skipText,
  sortReleases,
  type ReleaseSort,
} from '@app/components/MediaPipeline/format';
import {
  errorText,
  useNow,
  useRun,
  type TitleType,
} from '@app/components/MediaPipeline/hooks';
import defineMessages from '@app/utils/defineMessages';
import { Transition } from '@headlessui/react';
import {
  ArrowDownIcon,
  ArrowDownTrayIcon,
  ArrowPathIcon,
  ArrowUpIcon,
  ExclamationTriangleIcon,
} from '@heroicons/react/24/solid';
import type {
  PipelineRelease,
  PipelineReleaseSearch,
} from '@server/interfaces/api/pipelineInterfaces';
import axios from 'axios';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MediaPipeline.ReleasePicker', {
  title: 'Choose a download',
  confirmtitle: 'Download this one?',
  searching: 'Asking every indexer through {arr}. This can take a few minutes.',
  found: '{count, plural, one {# copy} other {# copies}} found by {arr}',
  shown: '{shown} of {count} shown',
  nothing:
    'Nothing found right now. New copies turn up as a title comes out; search again later.',
  nomatch: 'None of them match that.',
  filter: 'Filter by name, quality or indexer',
  again: 'Search again',
  sortby: 'Sort by',
  seeds: 'Seeds',
  size: 'Size',
  quality: 'Quality',
  age: 'Age',
  name: 'Name',
  pick: 'Download',
  sending: 'Sending…',
  back: 'Back',
  seedcount: '{count, plural, one {# seed} other {# seeds}}',
  noseeds: 'Nobody has it to share right now, so it may never start.',
  anyway: 'You can still take it.',
  replaces:
    'It is downloaded as it is, without {arr} checking its quality first.',
});

const COLUMNS: ReleaseSort[] = ['title', 'quality', 'size', 'seeders', 'age'];
const LABELS = {
  title: messages.name,
  quality: messages.quality,
  size: messages.size,
  seeders: messages.seeds,
  age: messages.age,
};
/** Which way a column sorts first: most seeds, but the newest. */
const DESCENDING: Record<ReleaseSort, boolean> = {
  title: false,
  quality: true,
  size: true,
  seeders: true,
  age: false,
};

interface PickerProps {
  requestId: number;
  type: TitleType;
  title: string;
  onClose: () => void;
  onPicked: (name: string) => void;
}

function useSearch(requestId: number) {
  const [found, setFound] = useState<PipelineRelease[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const stop = useRef<AbortController | null>(null);

  const search = useCallback(
    async (fresh: boolean) => {
      stop.current?.abort();
      const mine = new AbortController();
      stop.current = mine;
      setError(null);
      setStartedAt(Date.now());
      let params: Record<string, string> = fresh ? { fresh: '1' } : {};
      try {
        for (;;) {
          const { data } = await axios.get<PipelineReleaseSearch>(
            `/api/v1/pipeline/requests/${requestId}/releases`,
            { params, signal: mine.signal }
          );
          if (!data.searching) {
            setFound(data.releases);
            break;
          }
          params = { poll: '1' };
          await new Promise((ok) => setTimeout(ok, 1000));
          if (mine.signal.aborted) return;
        }
      } catch (e) {
        if (mine.signal.aborted) return;
        setError(errorText(e));
      }
      setStartedAt(null);
    },
    [requestId]
  );

  useEffect(() => {
    search(false);
    return () => stop.current?.abort();
  }, [search]);

  return { found, error, startedAt, search };
}

const Seeds = ({ count }: { count: number | null }) => (
  <span
    className={
      count == null
        ? 'text-gray-500'
        : count >= 10
          ? 'text-green-400'
          : count > 0
            ? 'text-yellow-400'
            : 'text-red-400'
    }
  >
    {count ?? '–'}
  </span>
);

const Picker = ({ requestId, type, title, onClose, onPicked }: PickerProps) => {
  const intl = useIntl();
  const arr = type === 'movie' ? 'Radarr' : 'Sonarr';
  const { found, error, startedAt, search } = useSearch(requestId);
  const [sort, setSort] = useState<ReleaseSort>('seeders');
  const [descending, setDescending] = useState(true);
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<PipelineRelease | null>(null);
  const { running, run } = useRun();
  const now = useNow(startedAt != null);

  const rows = useMemo(
    () => sortReleases(filterReleases(found ?? [], text), sort, descending),
    [found, text, sort, descending]
  );

  const sortBy = (column: ReleaseSort) => {
    setDescending(column === sort ? !descending : DESCENDING[column]);
    setSort(column);
  };

  const download = (release: PipelineRelease) =>
    run('grab', async () => {
      await axios.post(`/api/v1/pipeline/requests/${requestId}/grab`, {
        release: release.id,
      });
      onPicked(release.title);
    });

  if (chosen) {
    const skip = skipText(chosen, arr);
    return (
      <Modal
        title={intl.formatMessage(messages.confirmtitle)}
        subTitle={title}
        onOk={() => download(chosen)}
        okText={intl.formatMessage(running ? messages.sending : messages.pick)}
        okDisabled={!!running}
        onCancel={() => !running && setChosen(null)}
        cancelText={intl.formatMessage(messages.back)}
        cancelButtonProps={{ disabled: !!running }}
        backgroundClickable={false}
      >
        <div className="space-y-3" data-testid="release-confirm">
          <p className="break-words text-base font-medium text-white [overflow-wrap:anywhere]">
            {chosen.title}
          </p>
          <p>
            {[
              chosen.what,
              chosen.quality,
              sizeText(chosen.size),
              chosen.seeders != null &&
                intl.formatMessage(messages.seedcount, {
                  count: chosen.seeders,
                }),
              ageText(chosen.ageHours),
              chosen.indexer,
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
          {skip && (
            <p className="text-yellow-400">
              {skip}. {intl.formatMessage(messages.anyway)}
            </p>
          )}
          {chosen.seeders === 0 && (
            <p className="text-red-400">
              {intl.formatMessage(messages.noseeds)}
            </p>
          )}
          <p>{intl.formatMessage(messages.replaces, { arr })}</p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      title={intl.formatMessage(messages.title)}
      subTitle={title}
      onCancel={onClose}
      onOk={() => search(true)}
      okText={intl.formatMessage(messages.again)}
      okButtonType="default"
      okDisabled={startedAt != null}
      dialogClass="sm:max-w-5xl"
    >
      <div className="space-y-3" data-testid="release-picker">
        {startedAt != null && (
          <div className="flex items-center gap-3 text-gray-300">
            <Spinner className="h-6 w-6 flex-shrink-0" />
            <span>
              {intl.formatMessage(messages.searching, { arr })}{' '}
              <span className="tabular-nums text-gray-400">
                {clockText((now - startedAt) / 1000)}
              </span>
            </span>
          </div>
        )}
        {error && (
          <div className="flex items-center gap-2 text-yellow-400">
            <ExclamationTriangleIcon className="h-5 w-5 flex-shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {found && startedAt == null && !error && (
          <p>
            {found.length
              ? intl.formatMessage(messages.found, { count: found.length, arr })
              : intl.formatMessage(messages.nothing)}
            {text && rows.length < found.length && (
              <>
                {' · '}
                {intl.formatMessage(messages.shown, {
                  shown: rows.length,
                  count: found.length,
                })}
              </>
            )}
          </p>
        )}
        {!!found?.length && (
          <>
            <div className="flex flex-col gap-2 sm:flex-row">
              <input
                type="search"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={intl.formatMessage(messages.filter)}
                aria-label={intl.formatMessage(messages.filter)}
                className="block w-full rounded-md border border-gray-500 bg-gray-700 text-white transition duration-150 ease-in-out"
              />
              <div className="flex gap-2 md:hidden">
                <select
                  value={sort}
                  aria-label={intl.formatMessage(messages.sortby)}
                  onChange={(e) => {
                    const column = e.target.value as ReleaseSort;
                    setSort(column);
                    setDescending(DESCENDING[column]);
                  }}
                  className="min-w-0 flex-1"
                >
                  {COLUMNS.map((c) => (
                    <option key={c} value={c}>
                      {`${intl.formatMessage(messages.sortby)}: ${intl.formatMessage(LABELS[c])}`}
                    </option>
                  ))}
                </select>
                <Button
                  aria-label={intl.formatMessage(messages.sortby)}
                  onClick={() => setDescending(!descending)}
                >
                  {descending ? (
                    <ArrowDownIcon className="!mr-0" />
                  ) : (
                    <ArrowUpIcon className="!mr-0" />
                  )}
                </Button>
              </div>
            </div>
            {!rows.length && <p>{intl.formatMessage(messages.nomatch)}</p>}
            <div className="max-h-[55vh] overflow-y-auto rounded-lg ring-1 ring-gray-700">
              <table className="hidden w-full table-fixed text-left md:table">
                <thead className="sticky top-0 z-10 bg-gray-700">
                  <tr>
                    {COLUMNS.map((c) => (
                      <th
                        key={c}
                        aria-sort={
                          c === sort
                            ? descending
                              ? 'descending'
                              : 'ascending'
                            : 'none'
                        }
                        className={`text-xs font-medium uppercase tracking-wider text-gray-200 ${
                          c === 'title'
                            ? ''
                            : c === 'quality'
                              ? 'w-32'
                              : c === 'age'
                                ? 'w-32'
                                : 'w-24'
                        }`}
                      >
                        <button
                          type="button"
                          className="flex w-full items-center gap-1 px-3 py-3 uppercase hover:text-white"
                          onClick={() => sortBy(c)}
                        >
                          {intl.formatMessage(LABELS[c])}
                          {c === sort &&
                            (descending ? (
                              <ArrowDownIcon className="h-3 w-3" />
                            ) : (
                              <ArrowUpIcon className="h-3 w-3" />
                            ))}
                        </button>
                      </th>
                    ))}
                    <th className="w-32" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-700 bg-gray-800">
                  {rows.map((r) => {
                    const skip = skipText(r, arr);
                    return (
                      <tr key={r.id} className="align-top hover:bg-gray-700/40">
                        <td className="px-3 py-3">
                          <div className="font-medium text-white [overflow-wrap:anywhere]">
                            {r.title}
                          </div>
                          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-gray-400">
                            {r.what && <Badge>{r.what}</Badge>}
                            {r.indexer}
                          </div>
                          {skip && (
                            <div className="mt-1 text-xs text-yellow-400">
                              {skip}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-3">{r.quality ?? '–'}</td>
                        <td className="whitespace-nowrap px-3 py-3 tabular-nums">
                          {sizeText(r.size) || '–'}
                        </td>
                        <td className="px-3 py-3 tabular-nums">
                          <Seeds count={r.seeders} />
                        </td>
                        <td className="whitespace-nowrap px-3 py-3">
                          {ageText(r.ageHours) || '–'}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button
                            buttonSize="sm"
                            buttonType={r.rejected ? 'default' : 'primary'}
                            onClick={() => setChosen(r)}
                          >
                            <ArrowDownTrayIcon />
                            <span>{intl.formatMessage(messages.pick)}</span>
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <ul className="divide-y divide-gray-700 md:hidden">
                {rows.map((r) => {
                  const skip = skipText(r, arr);
                  return (
                    <li key={r.id}>
                      <button
                        type="button"
                        onClick={() => setChosen(r)}
                        className="block w-full px-3 py-3 text-left transition hover:bg-gray-700/40"
                      >
                        <div className="font-medium leading-5 text-white [overflow-wrap:anywhere]">
                          {r.title}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-300">
                          {r.what && <Badge>{r.what}</Badge>}
                          {r.quality && <span>{r.quality}</span>}
                          <span>{sizeText(r.size)}</span>
                          <span>
                            <Seeds count={r.seeders} />{' '}
                            {intl
                              .formatMessage(messages.seeds)
                              .toLocaleLowerCase()}
                          </span>
                          <span className="text-gray-400">
                            {ageText(r.ageHours)}
                          </span>
                          <span className="text-gray-400">{r.indexer}</span>
                        </div>
                        {skip && (
                          <div className="mt-1 text-xs text-yellow-400">
                            {skip}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          </>
        )}
        {!found?.length && startedAt == null && (
          <Button onClick={() => search(true)}>
            <ArrowPathIcon />
            <span>{intl.formatMessage(messages.again)}</span>
          </Button>
        )}
      </div>
    </Modal>
  );
};

const ReleasePicker = ({ show, ...props }: PickerProps & { show: boolean }) => (
  <Transition
    as="div"
    enter="transition-opacity duration-300"
    enterFrom="opacity-0"
    enterTo="opacity-100"
    leave="transition-opacity duration-300"
    leaveFrom="opacity-100"
    leaveTo="opacity-0"
    show={show}
  >
    <Picker {...props} />
  </Transition>
);

export default ReleasePicker;
