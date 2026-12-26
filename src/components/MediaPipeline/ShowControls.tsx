// Levac fork: a show an episode at a time (choose episodes, the next one, a
// season that only exists as a whole) and whether new ones download by
// themselves.
import Spinner from '@app/assets/spinner.svg';
import Button from '@app/components/Common/Button';
import EpisodePicker from '@app/components/MediaPipeline/EpisodePicker';
import {
  refreshRequests,
  titleUrl,
  useRun,
} from '@app/components/MediaPipeline/hooks';
import useToasts from '@app/hooks/useToasts';
import defineMessages from '@app/utils/defineMessages';
import {
  ArrowDownTrayIcon,
  BellAlertIcon,
  BellSlashIcon,
  ListBulletIcon,
  RectangleStackIcon,
} from '@heroicons/react/24/solid';
import type {
  FollowState,
  PipelineTitle,
  ShowEpisodes,
  ShowEpisodesAnswer,
} from '@server/interfaces/api/pipelineInterfaces';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR from 'swr';

const messages = defineMessages('components.MediaPipeline.ShowControls', {
  choose: 'Choose episodes',
  next: 'Download next episode (S{season} E{episode})',
  first: 'Request episode 1',
  wholeseason: 'Get all of season {season}',
  asking: 'Asking…',
  track: 'Track new episodes',
  stop: 'Stop tracking',
  tracking: 'New episodes now download by themselves.',
  stopped: 'New episodes no longer download by themselves.',
  asked: 'Asked for. It shows here as it comes in.',
});

interface ShowControlsProps {
  tmdbId: number;
  title: string;
  tools: PipelineTitle['tools'];
  onChange: () => void;
}

const ShowControls = ({
  tmdbId,
  title,
  tools,
  onChange,
}: ShowControlsProps) => {
  const intl = useIntl();
  const { addToast } = useToasts();
  const { running, run } = useRun();
  const [picking, setPicking] = useState(false);
  const url = titleUrl('tv', tmdbId);
  const once = {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
    dedupingInterval: 30_000,
  };
  const {
    data: show,
    error: unread,
    mutate: setShow,
  } = useSWR<ShowEpisodes>(tools.episodes ? `${url}/episodes` : null, once);
  const { data: follow, mutate: setFollow } = useSWR<{ follow: FollowState }>(
    tools.follow ? `${url}/follow` : null,
    once
  );

  const asked = (answer: ShowEpisodesAnswer) => {
    addToast(answer.note ?? intl.formatMessage(messages.asked), {
      appearance: answer.note ? 'info' : 'success',
      autoDismiss: true,
    });
    setShow();
    refreshRequests();
    onChange();
  };

  const ask = (name: string, body: object) =>
    run(name, async () => {
      const { data } = await axios.post<ShowEpisodesAnswer>(
        `${url}/episodes`,
        body
      );
      asked(data);
    });

  const track = (on: boolean) =>
    run('follow', async () => {
      const { data } = await axios.post<{ follow: FollowState }>(
        `${url}/follow`,
        { follow: on }
      );
      setFollow(data, { revalidate: false });
      addToast(intl.formatMessage(on ? messages.tracking : messages.stopped), {
        appearance: 'success',
        autoDismiss: true,
      });
    });

  const first = show?.seasons
    .find((s) => s.season === 1)
    ?.episodes.find((e) => e.episode === 1);
  const buttons: {
    key: string;
    label: string;
    Icon: typeof ListBulletIcon;
    primary?: boolean;
    press: () => void;
  }[] = [];
  if (show?.next)
    buttons.push({
      key: 'next',
      label: intl.formatMessage(messages.next, { ...show.next }),
      Icon: ArrowDownTrayIcon,
      primary: true,
      press: () =>
        ask('next', {
          episodes: show.next && [[show.next.season, show.next.episode]],
        }),
    });
  if (
    show &&
    !show.started &&
    first?.aired &&
    first.state === 'none' &&
    !show.wholeOnly.includes(1)
  )
    buttons.push({
      key: 'first',
      label: intl.formatMessage(messages.first),
      Icon: ArrowDownTrayIcon,
      press: () => ask('first', { episodes: [[1, 1]] }),
    });
  for (const season of show?.packOnly ?? [])
    buttons.push({
      key: `season-${season}`,
      label: intl.formatMessage(messages.wholeseason, { season }),
      Icon: RectangleStackIcon,
      primary: true,
      press: () => ask(`season-${season}`, { seasons: [season] }),
    });
  if (tools.episodes && show?.more !== false)
    buttons.push({
      key: 'choose',
      label: intl.formatMessage(messages.choose),
      Icon: ListBulletIcon,
      press: () => setPicking(true),
    });
  if (follow?.follow)
    buttons.push(
      follow.follow === 'off'
        ? {
            key: 'follow',
            label: intl.formatMessage(messages.track),
            Icon: BellAlertIcon,
            press: () => track(true),
          }
        : {
            key: 'follow',
            label: intl.formatMessage(messages.stop),
            Icon: BellSlashIcon,
            press: () => track(false),
          }
    );

  // The episode list decides which buttons come first, so wait for it rather
  // than move one from under somebody's finger.
  if (tools.episodes && !show && !unread)
    return <div className="h-10 sm:h-8" data-testid="show-controls-loading" />;
  if (!buttons.length) return null;
  return (
    <div
      className="flex flex-col gap-2 sm:flex-row sm:flex-wrap"
      data-testid="show-controls"
    >
      {buttons.map(({ key, label, Icon, primary, press }) => (
        <Button
          key={key}
          buttonSize="sm"
          buttonType={primary ? 'primary' : 'default'}
          className="min-h-10 w-full sm:min-h-0 sm:w-auto"
          disabled={!!running}
          onClick={press}
        >
          {running === key ? <Spinner /> : <Icon />}
          <span>
            {running === key ? intl.formatMessage(messages.asking) : label}
          </span>
        </Button>
      ))}
      <EpisodePicker
        show={picking}
        tmdbId={tmdbId}
        title={title}
        onClose={() => setPicking(false)}
        onAsked={(answer) => {
          setPicking(false);
          asked(answer);
        }}
      />
    </div>
  );
};

export default ShowControls;
