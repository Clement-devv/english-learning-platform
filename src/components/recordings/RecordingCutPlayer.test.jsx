import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import RecordingCutPlayer from './RecordingCutPlayer';
import api from '../../api';

vi.mock('../../api', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
it.each([Infinity, 1])('automatically prepares a first preview with duration %s for a 60-second part', async duration => {
  api.get.mockResolvedValueOnce({ data: { url: 'https://example.test/stream' } })
    .mockResolvedValueOnce({ data: new Blob(['seekable']) });
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:seekable');
  const view = render(<RecordingCutPlayer recording={{ _id: 'part', duration: 60 }} />);
  try {
    const player = await waitFor(() => {
      const el = view.container.querySelector('video');
      expect(el).toBeTruthy();
      return el;
    });
    player.pause = vi.fn();
    Object.defineProperty(player, 'duration', { value: duration });
    fireEvent.loadedMetadata(player);
    await waitFor(() => expect(view.container.querySelector('video')).toHaveAttribute('src', 'blob:seekable'));
  } finally { view.unmount(); create.mockRestore(); api.get.mockClear(); }
});
it('starts review at zero, previews a middle cut, and saves only after confirmation', async () => {
  api.get.mockResolvedValueOnce({ data: { url: 'https://example.test/private-stream' } }).mockResolvedValue({ data: new Blob(['fixture']) });
  api.post.mockResolvedValue({ data: { state: 'processing' } });
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const view = render(<RecordingCutPlayer recording={{_id:'r1'}} onEnded={() => {}} onSaved={() => {}} />);
  try {
    const video = await waitFor(() => { const v = view.container.querySelector('video'); expect(v).toBeTruthy(); return v; });
    video.pause = vi.fn();
    video.play = vi.fn().mockResolvedValue();
    Object.defineProperty(video, 'duration', {value:60});
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(0);
    expect(video.playbackRate).toBe(1);
    for (const rate of [2, 3]) {
      fireEvent.change(screen.getByLabelText('Preview speed'), {target:{value:String(rate)}});
      expect(video.playbackRate).toBe(rate);
    }
    fireEvent.click(screen.getByText('Trim recording'));
    expect(api.get.mock.calls[0][0]).toBe('/recordings/r1/playback');
    const prepared = await waitFor(() => { const v = view.container.querySelector('video'); expect(v?.getAttribute('src')).toBe('blob:test'); return v; });
    prepared.pause = vi.fn(); prepared.play = vi.fn().mockResolvedValue();
    if (prepared !== video) Object.defineProperty(prepared, 'duration', {value:60});
    fireEvent.loadedMetadata(prepared);
    fireEvent.change(screen.getByLabelText('Cut end'), {target:{value:'25'}});
    fireEvent.change(screen.getByLabelText('Cut start'), {target:{value:'10'}});
    fireEvent.click(screen.getByText('Preview cut'));
    prepared.currentTime = 10;
    fireEvent.timeUpdate(prepared);
    expect(prepared.currentTime).toBe(25);
    fireEvent.click(screen.getByText('Save'));
    expect(api.post).not.toHaveBeenCalled();
    api.get.mockResolvedValueOnce({data:{state:'failed',range:{from:10,to:25}}}).mockResolvedValue({data:{state:'processing',stage:'cutting'}});
    fireEvent.click(screen.getByText('Save cut'));
    expect(api.post).toHaveBeenCalledWith('/recordings/r1/cut', {from:10,to:25,revision:0});
    fireEvent.click(await screen.findByRole('button', { name: /Retry save/ }));
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post).toHaveBeenLastCalledWith('/recordings/r1/cut', {from:10,to:25,revision:0});
    await screen.findByText(/Removing selected section/);
    expect(screen.getByRole('progressbar')).toHaveAttribute('value','1');
  } finally { view.unmount(); create.mockRestore(); revoke.mockRestore(); }
});
