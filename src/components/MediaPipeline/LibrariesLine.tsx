// Levac fork: "In Robin's library" under a title, for people who may know.
import { librariesLine } from '@app/components/MediaPipeline/format';
import {
  useTitleLibraries,
  type TitleType,
} from '@app/components/MediaPipeline/hooks';

const LibrariesLine = ({
  type,
  tmdbId,
}: {
  type: TitleType;
  tmdbId: number;
}) => {
  const { data } = useTitleLibraries(type, tmdbId);
  const line = librariesLine(data?.libraries ?? []);
  return line ? (
    <span className="mt-1 text-sm text-gray-300" data-testid="libraries-line">
      {line}
    </span>
  ) : null;
};

export default LibrariesLine;
