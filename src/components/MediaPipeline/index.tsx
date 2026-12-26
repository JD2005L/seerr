// Levac fork: the Media Pipeline on a movie or TV page: a tracker for each
// open request this person can see (or the last finished one), and the
// episode tools for a show.
import type { TitleType } from '@app/components/MediaPipeline/hooks';
import { useTitlePipeline } from '@app/components/MediaPipeline/hooks';
import ShowControls from '@app/components/MediaPipeline/ShowControls';
import Tracker from '@app/components/MediaPipeline/Tracker';

interface MediaPipelineProps {
  type: TitleType;
  tmdbId: number;
  title: string;
  onChange: () => void;
}

const MediaPipeline = ({
  type,
  tmdbId,
  title,
  onChange,
}: MediaPipelineProps) => {
  const { data } = useTitlePipeline(type, tmdbId);
  if (!data) return null;
  const open = data.requests.filter((r) => !r.done || r.problem);
  const shown = open.length ? open : data.requests.slice(0, 1);
  const tools = data.tools.episodes || data.tools.follow;
  if (!shown.length && !tools) return null;
  return (
    <div className="mt-6 space-y-4 xl:mt-8" data-testid="media-pipeline">
      {shown.map((request) => (
        <div
          key={request.requestId}
          className="rounded-lg bg-gray-800/80 p-4 text-left shadow ring-1 ring-gray-700 backdrop-blur"
        >
          <Tracker
            request={request}
            type={type}
            title={title}
            onChange={onChange}
          />
        </div>
      ))}
      {tools && (
        <ShowControls
          tmdbId={tmdbId}
          title={title}
          tools={data.tools}
          onChange={onChange}
        />
      )}
    </div>
  );
};

export default MediaPipeline;
