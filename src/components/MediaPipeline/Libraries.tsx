// Levac fork: whose libraries have a title, and copying it in, taking it out or
// deleting it. Request managers get everyone's in one panel; other people their
// own, and "Copy to my library" when they can see the title somewhere. The
// server decides all of that and checks each press again.
import Spinner from '@app/assets/spinner.svg';
import Button from '@app/components/Common/Button';
import SlideOver from '@app/components/Common/SlideOver';
import {
  libraryName,
  libraryState,
  removalText,
} from '@app/components/MediaPipeline/format';
import {
  errorText,
  librariesChanging,
  titleUrl,
  useRun,
  useTitleLibraries,
  type TitleType,
} from '@app/components/MediaPipeline/hooks';
import { DOT_TONE, TEXT_TONE } from '@app/components/MediaPipeline/tones';
import useToasts from '@app/hooks/useToasts';
import { Permission, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import {
  BuildingLibraryIcon,
  SparklesIcon,
  TrashIcon,
} from '@heroicons/react/24/solid';
import type {
  TitleLibraries,
  TitleLibrary,
} from '@server/interfaces/api/pipelineInterfaces';
import axios from 'axios';
import { useEffect, useRef, useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.MediaPipeline.Libraries', {
  libraries: 'Libraries',
  mylibrary: 'My library',
  copytomine: 'Copy to my library',
  copyingtomine: 'Copying to my library…',
  yours: 'Your library ({name})',
  count:
    '{count, plural, =0 {Not in any library right now.} one {In # library.} other {In # libraries.}}',
  space: 'Copies take no extra space.',
  selectall: 'Select all',
  selectnone: 'Select none',
  copy: '{count, plural, =0 {Copy} one {Copy to # library} other {Copy to # libraries}}',
  copying: 'Asking…',
  takeout: 'Take out',
  delete: 'Delete',
  deletefrom: 'Delete from {name}',
  keep: 'Keep it',
  again: 'Try again',
  askai: 'Ask AI to fix it',
  aitold: 'AI is on it.',
  arrived: 'Copied to {name}.',
  gone: 'Taken out of {name}.',
  failed: '{name}: {reason}',
  deleting: 'Deleting from {name}',
  deletingfiles: 'Deleting it and its files',
  deleted: 'Deleted from {name}.',
  deletefailed: 'Deleting from {name} failed: {reason}',
  unavailable: "Couldn't read the libraries.",
});

interface LibrariesProps {
  type: TitleType;
  tmdbId: number;
  title: string;
  /** Seerr says it is on Plex, all of it or a part. */
  onPlex: boolean;
  onChange: () => void;
}

const Libraries = ({
  type,
  tmdbId,
  title,
  onPlex,
  onChange,
}: LibrariesProps) => {
  const intl = useIntl();
  const { addToast } = useToasts();
  const { hasPermission } = useUser();
  const manager = hasPermission(Permission.MANAGE_REQUESTS);
  const url = titleUrl(type, tmdbId);
  const { data, error, mutate } = useTitleLibraries(type, tmdbId);
  const { running, run } = useRun();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [confirm, setConfirm] = useState<{
    owner: string;
    how: 'remove' | 'delete';
    /** It said that this is the last copy and that the files go for good. */
    whole: boolean;
    /** It said how many episodes that is. */
    onlyHere: number | null;
  } | null>(null);
  // What was asked here, per library, to say when it is done; and what was refused.
  const [asking, setAsking] = useState<string[]>([]);
  const [refused, setRefused] = useState<Record<string, string>>({});
  const watching = useRef(new Map<string, 'add' | 'remove' | 'delete'>());

  const libraries = data?.libraries ?? [];
  const job = data?.job ?? null;
  const mine = libraries.find((l) => l.mine);
  const name = (owner: string | null) => {
    const l = libraries.find((x) => x.owner === owner);
    return l ? libraryName(l) : 'the library';
  };

  useEffect(() => {
    if (!data) return;
    const done = (owner: string, message: string, ok = true) => {
      watching.current.delete(owner);
      // The open panel shows it on the library's own line, right under a toast.
      if (!open)
        addToast(message, {
          appearance: ok ? 'success' : 'error',
          autoDismiss: true,
        });
      onChange();
    };
    for (const [owner, want] of [...watching.current]) {
      const l = data.libraries.find((x) => x.owner === owner);
      const called = l ? libraryName(l) : 'the library';
      if (want === 'delete') {
        if (data.job?.state === 'deleting') continue;
        if (data.job?.state === 'failed')
          done(
            owner,
            intl.formatMessage(messages.deletefailed, {
              name: called,
              reason: data.job.error ?? '?',
            }),
            false
          );
        else if (!l?.has)
          done(owner, intl.formatMessage(messages.deleted, { name: called }));
      } else if (l?.state === 'failed') {
        done(
          owner,
          intl.formatMessage(messages.failed, {
            name: called,
            reason: l.note ?? '?',
          }),
          false
        );
      } else if (l?.state === 'none' || !l) {
        if (want === 'add' ? l?.has : !l?.has)
          done(
            owner,
            intl.formatMessage(
              want === 'add' ? messages.arrived : messages.gone,
              { name: called }
            )
          );
      }
    }
  }, [data, open, addToast, intl, onChange]);

  const change = (want: 'add' | 'remove', owners: string[]) => {
    setAsking(owners);
    setConfirm(null);
    return run(want, async () => {
      try {
        const { data: answer } = await axios.post<{
          results: { owner: string; error: string | null }[];
        }>(`${url}/libraries`, {
          want,
          // Their own library comes from the session.
          ...(manager ? { owners } : {}),
        });
        const failed: Record<string, string> = {};
        for (const r of answer.results)
          if (r.error) {
            failed[r.owner] = r.error;
            if (!open)
              addToast(r.error, { appearance: 'error', autoDismiss: true });
          } else watching.current.set(r.owner, want);
        setRefused((was) => ({
          ...Object.fromEntries(
            Object.entries(was).filter(([o]) => !owners.includes(o))
          ),
          ...failed,
        }));
        setPicked((was) => was.filter((o) => !owners.includes(o) || failed[o]));
        await mutate();
      } finally {
        setAsking([]);
      }
    });
  };

  const remove = (l: TitleLibrary, whole: boolean) =>
    run('delete', async () => {
      try {
        await axios.post(`${url}/delete`, {
          whole,
          ...(l.mine ? {} : { owner: l.owner }),
        });
      } catch (e) {
        // Who else has it may have changed: read that from Plex again, so the
        // next time it is asked says what is true now. Why comes up meanwhile.
        setConfirm(null);
        mutate(
          axios
            .get<TitleLibraries>(`${url}/libraries`, { params: { fresh: 1 } })
            .then((res) => res.data),
          { revalidate: false }
        ).catch(() => undefined);
        throw e;
      }
      watching.current.set(l.owner, 'delete');
      setConfirm(null);
      await mutate();
    });

  const askAi = (l: TitleLibrary) =>
    run(`ai-${l.owner}`, async () => {
      await axios.post('/api/v1/request/fanout/help', {
        mediaType: type,
        tmdbId,
        ...(l.mine ? {} : { owner: l.owner }),
      });
      addToast(intl.formatMessage(messages.aitold), {
        appearance: 'success',
        autoDismiss: true,
      });
      await mutate();
    });

  const holding = libraries.filter((l) => l.has).length;
  const busy = librariesChanging(data);
  const showPanelButton = manager
    ? holding > 0 ||
      busy ||
      libraries.some((l) => l.state === 'failed') ||
      onPlex
    : !!mine && (mine.has || mine.state !== 'none');
  const showCopy = !manager && !!mine?.canAdd && mine.state === 'none';
  if (!showPanelButton && !showCopy && !open) return null;

  const addable = libraries.filter((l) => l.canAdd);
  const toCopy = picked.filter((o) =>
    libraries.some((l) => l.owner === o && l.canAdd)
  );

  return (
    <>
      {showCopy ? (
        <Button
          buttonType="primary"
          className="ml-2 first:ml-0"
          disabled={!!running}
          onClick={() => mine && change('add', [mine.owner])}
          data-testid="copy-to-my-library"
        >
          {running ? <Spinner /> : <BuildingLibraryIcon />}
          <span>
            {intl.formatMessage(
              running ? messages.copyingtomine : messages.copytomine
            )}
          </span>
        </Button>
      ) : (
        <Button
          className="ml-2 first:ml-0"
          onClick={() => {
            setOpen(true);
            mutate();
          }}
          data-testid="libraries-button"
        >
          {busy ? <Spinner /> : <BuildingLibraryIcon />}
          <span>
            {intl.formatMessage(
              manager
                ? messages.libraries
                : mine?.state === 'adding'
                  ? messages.copyingtomine
                  : messages.mylibrary
            )}
          </span>
        </Button>
      )}
      <SlideOver
        show={open}
        title={intl.formatMessage(
          manager ? messages.libraries : messages.mylibrary
        )}
        subText={title}
        onClose={() => {
          setOpen(false);
          setConfirm(null);
        }}
      >
        <div className="space-y-4" data-testid="libraries-panel">
          {error && !data ? (
            <div className="space-y-3">
              <p className="text-yellow-400">
                {intl.formatMessage(messages.unavailable)} {errorText(error)}
              </p>
              <Button onClick={() => mutate()}>
                {intl.formatMessage(messages.again)}
              </Button>
            </div>
          ) : !data ? (
            <Spinner className="h-8 w-8" />
          ) : (
            <>
              <p className="text-sm text-gray-300">
                {intl.formatMessage(messages.count, { count: holding })}{' '}
                {intl.formatMessage(messages.space)}
              </p>
              {job?.state === 'deleting' && (
                <div className="flex items-start gap-3 rounded-md bg-gray-700/60 p-3 text-sm">
                  <Spinner className="h-5 w-5 flex-shrink-0" />
                  <span>
                    {job.whole && job.season === null
                      ? intl.formatMessage(messages.deletingfiles)
                      : intl.formatMessage(messages.deleting, {
                          name: name(job.owner),
                        })}
                    {job.step && (
                      <span className="block text-gray-400">{job.step}</span>
                    )}
                  </span>
                </div>
              )}
              {job?.state === 'failed' && (
                <p className="text-sm text-red-400">
                  {intl.formatMessage(messages.deletefailed, {
                    name: name(job.owner),
                    reason: job.error ?? '?',
                  })}
                </p>
              )}
              <ul className="divide-y divide-gray-700 rounded-lg ring-1 ring-gray-700">
                {libraries.map((l) => {
                  const asked = asking.includes(l.owner);
                  const moving = l.state === 'adding' || l.state === 'removing';
                  const state = refused[l.owner]
                    ? { text: refused[l.owner], tone: 'red' as const }
                    : libraryState(l);
                  // Gone again when it can't be done any more, or when what it
                  // said stopped being true: the other copy went and this
                  // became the last one, or it's another number of episodes.
                  const armed =
                    confirm?.owner === l.owner &&
                    confirm.whole === l.lastCopy &&
                    confirm.onlyHere === l.onlyHere &&
                    (confirm.how === 'remove' ? l.canRemove : l.canDelete)
                      ? confirm
                      : null;
                  const label = l.mine
                    ? intl.formatMessage(messages.yours, { name: l.label })
                    : libraryName(l);
                  const tickable = manager && l.canAdd;
                  return (
                    <li key={l.owner} data-testid={`library-${l.owner}`}>
                      <div className="flex items-center gap-3 px-3 py-3">
                        <label
                          className={`flex min-w-0 flex-1 items-center gap-3 ${
                            tickable ? 'cursor-pointer' : ''
                          }`}
                        >
                          {manager && (
                            <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center">
                              {asked || moving ? (
                                <Spinner className="h-5 w-5" />
                              ) : tickable ? (
                                <input
                                  type="checkbox"
                                  className="border-gray-400 bg-gray-900 checked:border-indigo-400 hover:border-gray-300 checked:hover:border-indigo-300 focus:ring-indigo-400 focus:ring-offset-gray-800 disabled:opacity-50"
                                  checked={picked.includes(l.owner)}
                                  disabled={!!running}
                                  onChange={() =>
                                    setPicked(
                                      picked.includes(l.owner)
                                        ? picked.filter((o) => o !== l.owner)
                                        : [...picked, l.owner]
                                    )
                                  }
                                />
                              ) : (
                                <span
                                  className={`h-2.5 w-2.5 rounded-full ${DOT_TONE[state.tone]}`}
                                />
                              )}
                            </span>
                          )}
                          <span className="min-w-0">
                            <span className="block font-medium text-white">
                              {label}
                            </span>
                            <span
                              className={`block text-sm [overflow-wrap:anywhere] ${TEXT_TONE[state.tone]}`}
                            >
                              {asked
                                ? intl.formatMessage(messages.copying)
                                : state.text}
                            </span>
                          </span>
                        </label>
                        {!armed && !asked && (
                          <span className="flex flex-shrink-0 items-center gap-2">
                            {l.canRemove && (
                              <Button
                                buttonSize="sm"
                                disabled={!!running}
                                onClick={() =>
                                  setConfirm({
                                    owner: l.owner,
                                    how: 'remove',
                                    whole: l.lastCopy,
                                    onlyHere: l.onlyHere,
                                  })
                                }
                              >
                                {intl.formatMessage(messages.takeout)}
                              </Button>
                            )}
                            {/* The same as taking it out while somebody else
                                keeps a copy, so only one of the two shows. */}
                            {l.canDelete && !l.canRemove && (
                              <Button
                                buttonSize="sm"
                                buttonType="danger"
                                aria-label={intl.formatMessage(
                                  messages.deletefrom,
                                  { name: libraryName(l) }
                                )}
                                disabled={!!running}
                                onClick={() =>
                                  setConfirm({
                                    owner: l.owner,
                                    how: 'delete',
                                    whole: l.lastCopy,
                                    onlyHere: l.onlyHere,
                                  })
                                }
                              >
                                <TrashIcon />
                                <span>
                                  {intl.formatMessage(messages.delete)}
                                </span>
                              </Button>
                            )}
                            {!manager && l.canAdd && (
                              <Button
                                buttonSize="sm"
                                buttonType="primary"
                                disabled={!!running}
                                onClick={() => change('add', [l.owner])}
                              >
                                {intl.formatMessage(
                                  l.state === 'failed'
                                    ? messages.again
                                    : messages.copytomine
                                )}
                              </Button>
                            )}
                          </span>
                        )}
                      </div>
                      {armed && (
                        <div className="space-y-3 bg-gray-900/50 px-3 py-3 text-sm">
                          <p
                            className={
                              armed.how === 'delete' && armed.whole
                                ? 'text-red-300'
                                : 'text-gray-200'
                            }
                          >
                            {removalText(l, libraries)}
                          </p>
                          <div className="flex gap-2">
                            <Button
                              buttonSize="sm"
                              buttonType="danger"
                              disabled={!!running}
                              onClick={() =>
                                armed.how === 'delete'
                                  ? remove(l, armed.whole)
                                  : change('remove', [l.owner])
                              }
                            >
                              {running && <Spinner />}
                              <span>
                                {intl.formatMessage(
                                  armed.how === 'delete'
                                    ? messages.delete
                                    : messages.takeout
                                )}
                              </span>
                            </Button>
                            <Button
                              buttonSize="sm"
                              disabled={!!running}
                              onClick={() => setConfirm(null)}
                            >
                              {intl.formatMessage(messages.keep)}
                            </Button>
                          </div>
                        </div>
                      )}
                      {(l.canAskAi ||
                        !!l.help?.notes.length ||
                        l.help?.open) && (
                        <div className="space-y-2 px-3 pb-3 text-sm text-gray-300">
                          {l.help?.open && !l.help.notes.length && (
                            <p>{intl.formatMessage(messages.aitold)}</p>
                          )}
                          {l.help?.notes.map((note, i) => (
                            <p key={i}>AI: {note}</p>
                          ))}
                          {l.canAskAi && (
                            <Button
                              buttonSize="sm"
                              disabled={!!running}
                              onClick={() => askAi(l)}
                            >
                              {running === `ai-${l.owner}` ? (
                                <Spinner />
                              ) : (
                                <SparklesIcon />
                              )}
                              <span>{intl.formatMessage(messages.askai)}</span>
                            </Button>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
              {manager && addable.length > 0 && (
                <div className="sticky bottom-0 -mx-4 -mb-6 flex items-center justify-between gap-3 rounded-b-lg border-t border-gray-700 bg-gray-800 px-4 py-4">
                  <button
                    type="button"
                    className="text-sm text-indigo-400 transition hover:text-indigo-300 hover:underline disabled:opacity-50"
                    disabled={!!running}
                    onClick={() =>
                      setPicked(
                        toCopy.length >= addable.length
                          ? []
                          : addable.map((l) => l.owner)
                      )
                    }
                  >
                    {intl.formatMessage(
                      toCopy.length >= addable.length
                        ? messages.selectnone
                        : messages.selectall
                    )}
                  </button>
                  <Button
                    buttonType="primary"
                    disabled={!toCopy.length || !!running}
                    onClick={() => change('add', toCopy)}
                    data-testid="copy-to-libraries"
                  >
                    {running === 'add' && <Spinner />}
                    <span>
                      {intl.formatMessage(messages.copy, {
                        count: toCopy.length,
                      })}
                    </span>
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </SlideOver>
    </>
  );
};

export default Libraries;
