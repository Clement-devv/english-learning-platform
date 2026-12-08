import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import RecordingCutPlayer from './RecordingCutPlayer';
import api from '../../api';

vi.mock('../../api', () => ({ default: { get: vi.fn(), post: vi.fn() } }));
it('starts review at zero, previews a middle cut, and saves only after confirmation', async () => {
  api.get.mockResolvedValue({ data: new Blob(['fixture']) });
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
    fireEvent.click(screen.getByText('Trim recording'));
    fireEvent.change(screen.getByLabelText('Cut end'), {target:{value:'25'}});
    fireEvent.change(screen.getByLabelText('Cut start'), {target:{value:'10'}});
    fireEvent.click(screen.getByText('Preview cut'));
    video.currentTime = 10;
    fireEvent.timeUpdate(video);
    expect(video.currentTime).toBe(25);
    fireEvent.click(screen.getByText('Save'));
    expect(api.post).not.toHaveBeenCalled();
    api.get.mockResolvedValue({data:{state:'processing'}});
    fireEvent.click(screen.getByText('Save cut'));
    expect(api.post).toHaveBeenCalledWith('/recordings/r1/cut', {from:10,to:25,revision:0});
    await screen.findByText(/Saving cut/);
  } finally { view.unmount(); create.mockRestore(); revoke.mockRestore(); }
});
