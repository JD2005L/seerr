import type { Tone } from '@app/components/MediaPipeline/format';

export const TEXT_TONE: Record<Tone, string> = {
  plain: 'text-gray-400',
  blue: 'text-blue-300',
  amber: 'text-yellow-400',
  green: 'text-green-400',
  red: 'text-red-400',
};

export const DOT_TONE: Record<Tone, string> = {
  plain: 'bg-gray-500',
  blue: 'bg-blue-400',
  amber: 'bg-yellow-400',
  green: 'bg-green-400',
  red: 'bg-red-400',
};

export const BADGE_TONE: Record<Tone, string> = {
  plain: 'border-gray-500 bg-gray-700/80 text-gray-200',
  blue: 'border-blue-500 bg-blue-600/60 text-blue-100',
  amber: 'border-yellow-500 bg-yellow-500/60 text-yellow-100',
  green: 'border-green-500 bg-green-500/60 text-green-100',
  red: 'border-red-500 bg-red-600/60 text-red-100',
};
