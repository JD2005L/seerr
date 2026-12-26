// Levac fork: Check again, Ask AI, Choose a download and Cancel for one
// request, for the tracker's buttons and the cards' menu alike. Which of them
// show is the server's answer (status.actions), and it checks again when one
// is pressed.
import Modal from '@app/components/Common/Modal';
import {
  refreshRequests,
  useRun,
  type TitleType,
} from '@app/components/MediaPipeline/hooks';
import ReleasePicker from '@app/components/MediaPipeline/ReleasePicker';
import useToasts from '@app/hooks/useToasts';
import defineMessages from '@app/utils/defineMessages';
import { Transition } from '@headlessui/react';
import {
  ArrowPathIcon,
  QueueListIcon,
  SparklesIcon,
  XCircleIcon,
} from '@heroicons/react/24/solid';
import type { PipelineStatus } from '@server/interfaces/api/pipelineInterfaces';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MediaPipeline.actions', {
  recheck: 'Check again',
  rechecking: 'Checking…',
  rechecked: 'Checked again. {state}',
  allgood: 'Nothing is wrong any more.',
  askfirst: 'Ask AI to fix it',
  askagain: 'Ask AI again',
  asking: 'Telling the AI…',
  asked: 'AI is on it.',
  choose: 'Choose a download',
  picked: 'Downloading the copy you picked: {name}',
  cancel: 'Cancel request',
  cancelling: 'Cancelling…',
  canceltitle: 'Cancel this request?',
  canceltext:
    'Any unfinished download of {title} is thrown away, and nothing looks for it any more. You can request it again later.',
  keep: 'Keep it',
  cancelled:
    'Cancelled. Nothing more will download, and you can request it again.',
});

export interface RequestAction {
  key: 'recheck' | 'ask' | 'choose' | 'cancel';
  label: string;
  Icon: typeof ArrowPathIcon;
  running: boolean;
  danger?: boolean;
  press: () => void;
}

export function useRequestActions(
  status: PipelineStatus | undefined,
  type: TitleType,
  title: string,
  onCancelled?: () => void
) {
  const intl = useIntl();
  const { addToast } = useToasts();
  const { running, run } = useRun();
  const [picking, setPicking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const url = `/api/v1/pipeline/requests/${status?.requestId}`;
  const can = status?.actions;

  const tell = (message: string) =>
    addToast(message, { appearance: 'success', autoDismiss: true });

  const recheck = () =>
    run('recheck', async () => {
      const { data } = await axios.post<{
        headline: string | null;
        problem: string | null;
      }>(`${url}/recheck`);
      await refreshRequests();
      addToast(
        intl.formatMessage(messages.rechecked, {
          state:
            data.problem ??
            data.headline ??
            intl.formatMessage(messages.allgood),
        }),
        { appearance: data.problem ? 'warning' : 'success', autoDismiss: true }
      );
    });

  const ask = () =>
    run('ask', async () => {
      try {
        await axios.post(`${url}/alert`);
        tell(intl.formatMessage(messages.asked));
      } finally {
        await refreshRequests();
      }
    });

  const cancel = () =>
    run('cancel', async () => {
      await axios.post(`${url}/cancel`);
      setConfirming(false);
      tell(intl.formatMessage(messages.cancelled));
      await refreshRequests();
      onCancelled?.();
    });

  const actions: RequestAction[] = [];
  if (can?.recheck)
    actions.push({
      key: 'recheck',
      label: intl.formatMessage(
        running === 'recheck' ? messages.rechecking : messages.recheck
      ),
      Icon: ArrowPathIcon,
      running: running === 'recheck',
      press: recheck,
    });
  if (can?.askAi)
    actions.push({
      key: 'ask',
      label: intl.formatMessage(
        running === 'ask'
          ? messages.asking
          : can.askAi === 'first'
            ? messages.askfirst
            : messages.askagain
      ),
      Icon: SparklesIcon,
      running: running === 'ask',
      press: ask,
    });
  if (can?.chooseDownload)
    actions.push({
      key: 'choose',
      label: intl.formatMessage(messages.choose),
      Icon: QueueListIcon,
      running: false,
      press: () => setPicking(true),
    });
  if (can?.cancel)
    actions.push({
      key: 'cancel',
      label: intl.formatMessage(
        running === 'cancel' ? messages.cancelling : messages.cancel
      ),
      Icon: XCircleIcon,
      running: running === 'cancel',
      danger: true,
      press: () => setConfirming(true),
    });

  const dialogs = status && (
    <>
      <Transition
        as="div"
        enter="transition-opacity duration-300"
        enterFrom="opacity-0"
        enterTo="opacity-100"
        leave="transition-opacity duration-300"
        leaveFrom="opacity-100"
        leaveTo="opacity-0"
        show={confirming}
      >
        <Modal
          title={intl.formatMessage(messages.canceltitle)}
          onCancel={() => running !== 'cancel' && setConfirming(false)}
          cancelText={intl.formatMessage(messages.keep)}
          cancelButtonProps={{ disabled: running === 'cancel' }}
          onOk={() => cancel()}
          okText={intl.formatMessage(
            running === 'cancel' ? messages.cancelling : messages.cancel
          )}
          okButtonType="danger"
          okDisabled={!!running}
        >
          {intl.formatMessage(messages.canceltext, { title })}
        </Modal>
      </Transition>
      <ReleasePicker
        show={picking}
        requestId={status.requestId}
        type={type}
        title={title}
        onClose={() => setPicking(false)}
        onPicked={(name) => {
          setPicking(false);
          tell(intl.formatMessage(messages.picked, { name }));
          refreshRequests();
        }}
      />
    </>
  );

  return { actions, running, dialogs };
}
