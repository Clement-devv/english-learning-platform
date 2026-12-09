import { it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import FamilyVideoPlayer from './FamilyVideoPlayer';

it('orders recording parts and advances to the next part when playback ends', async () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const recordings = [{ id: 'second', sessionId: 'session', partNumber: 2, source: 'app', local: true, duration: 120 }, { id: 'first', sessionId: 'session', partNumber: 1, source: 'app', local: true, duration: 480 }];
  const { container } = render(<FamilyVideoPlayer recordings={recordings} base="/family" access="token" />);
  expect(container.querySelector('video')).toHaveAttribute('src', '/family/recordings/first?a=token');
  expect(screen.getByText(/approximately 10:00 total/)).toBeInTheDocument();
  fireEvent.ended(container.querySelector('video'));
  await waitFor(() => expect(container.querySelector('video')).toHaveAttribute('src', '/family/recordings/second?a=token'));
  const second = container.querySelector('video');
  Object.defineProperty(second, 'duration', { configurable: true, value: Infinity });
  fireEvent.loadedMetadata(second);
  expect(second.src).toContain('review=1');
  expect(play).not.toHaveBeenCalled();
  Object.defineProperty(second, 'duration', { value: 120 });
  fireEvent.loadedMetadata(second);
  expect(play).toHaveBeenCalledTimes(1);
  play.mockRestore();
});

it('keeps the video closed until the parent chooses to watch', () => {
  const { container } = render(<FamilyVideoPlayer recordings={[{ id: 'v1', source: 'app', local: true }]} base="/family" access="token" collapsed />);
  expect(container.querySelector('video')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Watch recording' }));
  expect(container.querySelector('video')).toHaveAttribute('src', '/family/recordings/v1?a=token');
  fireEvent.click(screen.getByRole('button', { name: 'Close recording' }));
  expect(container.querySelector('video')).toBeNull();
});
it('seeks across the full class and tracks playback within the selected part', () => {
  const recordings = [1, 2].map(id => ({ id, sessionId: 'class', partNumber: id, local: true, duration: 60 }));
  const { container } = render(<FamilyVideoPlayer recordings={recordings} base="/family" access="token" />);
  const slider = screen.getByRole('slider');
  expect(slider.max).toBe('120');
  fireEvent.change(slider, { target: { value: '75' } });
  const video = container.querySelector('video');
  expect(video.src).toContain('/recordings/2');
  Object.defineProperty(video, 'duration', { value: 60 });
  fireEvent.loadedMetadata(video);
  expect(video.currentTime).toBe(15);
  video.currentTime = 20;
  fireEvent.timeUpdate(video);
  expect(slider.value).toBe('80');
});

it('keeps the saved timeline until a seekable copy loads', () => {
  const { container } = render(<FamilyVideoPlayer recordings={[{ id: 'clip', source: 'app', local: true, duration: 60 }]} base="/family" access="token" />);
  const player = container.querySelector('video');
  Object.defineProperty(player, 'duration', { configurable: true, value: 1 });
  fireEvent.loadedMetadata(player);
  expect(player.src).toContain('&review=1');
  expect(screen.getByRole('slider').max).toBe('60');
  Object.defineProperty(player, 'duration', { value: 59 });
  fireEvent.loadedMetadata(player);
  player.currentTime = 15;
  fireEvent.timeUpdate(player);
  expect(screen.getByRole('slider').value).toBe('15');
  expect(screen.getByRole('slider').max).toBe('59');
});

it('shows the lesson title and date before opening and during playback', () => {
  const classDate = '2026-12-09T10:00:00.000Z';
  const recording = { id: 'clip', classTitle: 'Oxford Phonics', classDate, source: 'app', local: true };
  const { container } = render(<FamilyVideoPlayer recordings={[recording]} base="/family" access="token" collapsed />);
  expect(screen.getByRole('heading', { name: 'Oxford Phonics' })).toBeVisible();
  expect(container.querySelector('time')).toHaveAttribute('datetime', classDate);
  fireEvent.click(screen.getByRole('button', { name: 'Watch recording' }));
  expect(screen.getByLabelText('Oxford Phonics')).toHaveProperty('tagName', 'VIDEO');
  expect(container.querySelector('time')).toBeVisible();
});

it('keeps restarted recordings and older parts under one Watch button per class', () => {
  const recordings = [
    { id: 'c', classId: 'lesson', sessionId: 'restart', partNumber: 1, createdAt: '2026-12-08T12:20Z' },
    { id: 'b', classId: 'lesson', sessionId: 'first', partNumber: 2, createdAt: '2026-12-08T12:15Z' },
    { id: 'a', classId: 'lesson', sessionId: 'first', partNumber: 1, createdAt: '2026-12-08T12:10Z' },
    { id: 'd', classId: 'lesson', createdAt: '2026-12-08T12:30Z' },
  ].map(part => ({ ...part, local: true, source: 'app', duration: 60 }));
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  try {
    const { container } = render(<FamilyVideoPlayer recordings={recordings} base="/family" access="token" collapsed />);
    fireEvent.click(screen.getByRole('button', { name: 'Watch recording' }));
    for (const id of ['a', 'b', 'c', 'd']) {
      const player = container.querySelector('video');
      expect(player.src).toContain('/recordings/' + id);
      fireEvent.ended(player);
    }
  } finally { play.mockRestore(); }
});
