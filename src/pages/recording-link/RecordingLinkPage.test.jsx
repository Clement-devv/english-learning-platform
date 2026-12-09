import { expect, it } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import { VideoView } from './RecordingLinkPage';

it('switches only the part with missing duration to its authorized seekable source', () => {
  const part = { id: 'part', session: 1, duration: 60, url: '/original', reviewUrl: '/seekable' };
  const { container } = render(<VideoView video={{ studentName: 'Kim', videos: [part] }} />);
  const player = container.querySelector('video');
  Object.defineProperty(player, 'duration', { configurable: true, value: 60 });
  fireEvent.loadedMetadata(player);
  expect(player.src).toMatch(/original$/);
  Object.defineProperty(player, 'duration', { value: Infinity });
  fireEvent.loadedMetadata(player);
  expect(container.querySelector('video').src).toMatch(/seekable$/);
});
