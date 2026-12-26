// Levac fork: a show's seasons and episodes, each with where it is, to ask for
// whole seasons or single episodes. The server makes the Seerr requests, with
// the same permission, quota and approval as the Request button.
import Spinner from '@app/assets/spinner.svg';
import Modal from '@app/components/Common/Modal';
import {
  airText,
  requestLabel,
  seasonLine,
} from '@app/components/MediaPipeline/format';
import {
  errorText,
  titleUrl,
  useRun,
} from '@app/components/MediaPipeline/hooks';
import { Permission, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import { Transition } from '@headlessui/react';
import { ChevronDownIcon } from '@heroicons/react/24/solid';
import type {
  ShowEpisode,
  ShowEpisodes,
  ShowEpisodesAnswer,
  ShowSeason,
} from '@server/interfaces/api/pipelineInterfaces';
import type { UserResultsResponse } from '@server/interfaces/api/userInterfaces';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages('components.MediaPipeline.EpisodePicker', {
  title: 'Choose episodes',
  help: 'Tick a season to get all of it, or open it to pick single episodes.',
  season: 'Season {number}',
  episode: 'Episode {number}',
  wholeseason: 'All of season {number}',
  onplex: 'On Plex',
  downloading: 'Downloading',
  asked: 'Asked for',
  withseason: 'With the season',
  onitsway: 'On its way',
  picked: '{count} picked',
  needsapproval:
    'This season needs approval first, so it can only be asked for as a whole.',
  sending: 'Asking…',
  requestas: 'Request as',
  loading: 'Looking up every episode…',
  none: 'No episodes are listed for this show yet.',
  open: 'Show the episodes of season {number}',
});

interface PickerProps {
  tmdbId: number;
  title: string;
  onClose: () => void;
  onAsked: (answer: ShowEpisodesAnswer) => void;
}

const key = (season: number, episode: number) => `${season}:${episode}`;

const Picker = ({ tmdbId, title, onClose, onAsked }: PickerProps) => {
  const intl = useIntl();
  const { user, hasPermission } = useUser();
  const [userId, setUserId] = useState<number | null>(null);
  const [seasons, setSeasons] = useState<number[]>([]);
  const [episodes, setEpisodes] = useState<string[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const { running, run } = useRun();
  const url = `${titleUrl('tv', tmdbId)}/episodes`;
  const { data, error } = useSWR<ShowEpisodes>(
    userId ? `${url}?userId=${userId}` : url,
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const { data: users } = useSWR<UserResultsResponse>(
    hasPermission([Permission.MANAGE_REQUESTS, Permission.MANAGE_USERS])
      ? '/api/v1/user?take=1000&sort=displayname'
      : null,
    { revalidateOnFocus: false }
  );

  const toggle = <T,>(list: T[], value: T) =>
    list.includes(value) ? list.filter((x) => x !== value) : [...list, value];

  const pickSeason = (season: number) => {
    setSeasons(toggle(seasons, season));
    setEpisodes(episodes.filter((e) => !e.startsWith(`${season}:`)));
  };

  const ask = () =>
    run('ask', async () => {
      const { data: answer } = await axios.post<ShowEpisodesAnswer>(url, {
        seasons,
        episodes: episodes.map((e) => e.split(':').map(Number)),
        ...(userId && userId !== user?.id ? { userId } : {}),
      });
      onAsked(answer);
    });

  const seasonState = (s: ShowSeason) => {
    if (!s.episodes.some((e) => e.state === 'none'))
      return intl.formatMessage(
        s.episodes.length && s.episodes.every((e) => e.state === 'plex')
          ? messages.onplex
          : messages.onitsway
      );
    const count = episodes.filter((e) => e.startsWith(`${s.season}:`)).length;
    return count ? intl.formatMessage(messages.picked, { count }) : null;
  };

  const episodeState = (s: ShowSeason, e: ShowEpisode) =>
    e.state === 'plex'
      ? intl.formatMessage(messages.onplex)
      : e.state === 'downloading'
        ? intl.formatMessage(messages.downloading)
        : e.state === 'asked'
          ? intl.formatMessage(messages.asked)
          : seasons.includes(s.season)
            ? intl.formatMessage(messages.withseason)
            : null;

  const count = seasons.length + episodes.length;

  return (
    <Modal
      title={intl.formatMessage(messages.title)}
      subTitle={title}
      onCancel={() => !running && onClose()}
      cancelButtonProps={{ disabled: !!running }}
      backgroundClickable={!running && !count}
      onOk={() => ask()}
      okText={
        running
          ? intl.formatMessage(messages.sending)
          : requestLabel(seasons, episodes.length)
      }
      okDisabled={!!running || !count}
    >
      <div className="space-y-3" data-testid="episode-picker">
        <p>{intl.formatMessage(messages.help)}</p>
        {!!users?.results.length && (
          <label className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
            <span className="flex-shrink-0 font-medium text-gray-200">
              {intl.formatMessage(messages.requestas)}
            </span>
            <select
              value={userId ?? user?.id}
              disabled={!!running}
              onChange={(e) => {
                setUserId(Number(e.target.value));
                setSeasons([]);
                setEpisodes([]);
              }}
            >
              {users.results.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.displayName}
                </option>
              ))}
            </select>
          </label>
        )}
        {error ? (
          <p className="text-yellow-400">{errorText(error)}</p>
        ) : !data ? (
          <div className="flex items-center gap-3 py-4">
            <Spinner className="h-6 w-6" />
            {intl.formatMessage(messages.loading)}
          </div>
        ) : !data.seasons.length ? (
          <p>{intl.formatMessage(messages.none)}</p>
        ) : (
          <ul className="max-h-[55vh] divide-y divide-gray-700 overflow-y-auto rounded-lg ring-1 ring-gray-700">
            {data.seasons.map((s) => {
              const nothingLeft = !s.episodes.some((e) => e.state === 'none');
              const wholeOnly = data.wholeOnly.includes(s.season);
              const state = seasonState(s);
              const name = intl.formatMessage(messages.season, {
                number: s.season,
              });
              const isOpen = open === s.season;
              return (
                <li key={s.season}>
                  <div className="flex items-center bg-gray-700/40">
                    <label className="flex min-h-14 flex-shrink-0 items-center py-2 pl-3 pr-3">
                      <input
                        type="checkbox"
                        aria-label={intl.formatMessage(messages.wholeseason, {
                          number: s.season,
                        })}
                        checked={
                          seasons.includes(s.season) ||
                          (nothingLeft && !!s.episodes.length)
                        }
                        disabled={nothingLeft || !!running}
                        onChange={() => pickSeason(s.season)}
                        className="border-gray-400 bg-gray-900 checked:border-indigo-400 hover:border-gray-300 checked:hover:border-indigo-300 focus:ring-indigo-400 focus:ring-offset-gray-800 disabled:opacity-40"
                      />
                    </label>
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-label={intl.formatMessage(messages.open, {
                        number: s.season,
                      })}
                      onClick={() => setOpen(isOpen ? null : s.season)}
                      className="flex min-w-0 flex-1 items-center justify-between gap-3 py-2 pr-3 text-left"
                    >
                      <span className="min-w-0">
                        <span className="block font-medium text-white">
                          {name}
                        </span>
                        <span className="block text-xs text-gray-400">
                          {seasonLine(s)}
                        </span>
                      </span>
                      <span className="flex flex-shrink-0 items-center gap-2 text-xs font-medium text-indigo-300">
                        {state}
                        <ChevronDownIcon
                          className={`h-5 w-5 text-gray-400 transition-transform duration-200 ${
                            isOpen ? 'rotate-180' : ''
                          }`}
                        />
                      </span>
                    </button>
                  </div>
                  {isOpen && (
                    <ul className="divide-y divide-gray-700/60">
                      {wholeOnly && !nothingLeft && (
                        <li className="px-3 py-2 text-xs text-yellow-400">
                          {intl.formatMessage(messages.needsapproval)}
                        </li>
                      )}
                      {s.episodes.map((e) => {
                        const id = key(s.season, e.episode);
                        const inSeason = seasons.includes(s.season);
                        const gone = e.state !== 'none';
                        const note = episodeState(s, e);
                        return (
                          <li key={e.episode}>
                            <label
                              className={`flex min-h-12 items-center gap-3 px-3 py-2 ${
                                gone || inSeason || wholeOnly
                                  ? ''
                                  : 'cursor-pointer hover:bg-gray-700/40'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={
                                  gone || inSeason || episodes.includes(id)
                                }
                                disabled={
                                  gone || inSeason || wholeOnly || !!running
                                }
                                onChange={() =>
                                  setEpisodes(toggle(episodes, id))
                                }
                                className="flex-shrink-0 border-gray-400 bg-gray-900 checked:border-indigo-400 hover:border-gray-300 checked:hover:border-indigo-300 focus:ring-indigo-400 focus:ring-offset-gray-800 disabled:opacity-40"
                              />
                              <span className="min-w-0 flex-1">
                                <span
                                  className={`block ${gone ? 'text-gray-400' : 'text-white'}`}
                                >
                                  {e.episode}.{' '}
                                  {e.name ??
                                    intl.formatMessage(messages.episode, {
                                      number: e.episode,
                                    })}
                                </span>
                                <span className="block text-xs text-gray-400">
                                  {airText(e)}
                                </span>
                              </span>
                              {note && (
                                <span
                                  className={`flex-shrink-0 text-xs font-medium ${
                                    e.state === 'plex'
                                      ? 'text-green-400'
                                      : 'text-indigo-300'
                                  }`}
                                >
                                  {note}
                                </span>
                              )}
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Modal>
  );
};

const EpisodePicker = ({ show, ...props }: PickerProps & { show: boolean }) => (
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

export default EpisodePicker;
