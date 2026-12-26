// Levac fork: a request card's "⋯" menu, the same actions as on the title page.
import Spinner from '@app/assets/spinner.svg';
import type { TitleType } from '@app/components/MediaPipeline/hooks';
import { useRequestActions } from '@app/components/MediaPipeline/useRequestActions';
import defineMessages from '@app/utils/defineMessages';
import { Menu, MenuButton, MenuItem, MenuItems } from '@headlessui/react';
import { EllipsisHorizontalIcon } from '@heroicons/react/24/solid';
import type { PipelineStatus } from '@server/interfaces/api/pipelineInterfaces';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MediaPipeline.QuickMenu', {
  label: 'What to do about this request',
});

const QuickMenu = ({
  status,
  type,
  title,
}: {
  status: PipelineStatus;
  type: TitleType;
  title: string;
}) => {
  const intl = useIntl();
  const { actions, running, dialogs } = useRequestActions(status, type, title);
  if (!actions.length) return null;
  return (
    <>
      <Menu>
        <MenuButton
          aria-label={intl.formatMessage(messages.label)}
          disabled={!!running}
          className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md border border-gray-600 bg-gray-800/80 text-gray-200 transition hover:bg-gray-700 hover:text-white focus:outline-none disabled:opacity-70"
          data-testid="pipeline-menu"
        >
          {running ? (
            <Spinner className="h-4 w-4" />
          ) : (
            <EllipsisHorizontalIcon className="h-5 w-5" />
          )}
        </MenuButton>
        {/* In a portal: the cards cut off whatever sticks out of them. */}
        <MenuItems
          anchor={{ to: 'bottom end', gap: 4, padding: 8 }}
          transition
          className="z-50 w-56 rounded-md border border-gray-600 bg-gray-800 p-1 shadow-lg transition duration-100 ease-out focus:outline-none data-[closed]:scale-95 data-[closed]:opacity-0"
        >
          {actions.map(({ key, label, Icon, danger, press }) => (
            <MenuItem key={key}>
              <button
                type="button"
                onClick={press}
                className={`flex min-h-10 w-full items-center gap-2 rounded px-3 py-2 text-left text-sm font-medium data-[focus]:bg-gray-700 ${
                  danger ? 'text-red-300' : 'text-gray-100'
                }`}
              >
                <Icon className="h-5 w-5 flex-shrink-0" />
                {label}
              </button>
            </MenuItem>
          ))}
        </MenuItems>
      </Menu>
      {dialogs}
    </>
  );
};

export default QuickMenu;
