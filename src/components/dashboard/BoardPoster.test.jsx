import { render, screen, fireEvent } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import BoardPoster from './BoardPoster';

it('opens the complete poster and reports when the reader closes it', () => {
  const changed = vi.fn();
  const { baseElement } = render(<BoardPoster src="/poster.png" title="Christmas" onOpenChange={changed} />);
  const dialog = baseElement.querySelector('dialog');
  dialog.showModal = () => dialog.setAttribute('open', '');
  dialog.close = () => { dialog.removeAttribute('open'); fireEvent(dialog, new Event('close')); };
  fireEvent.click(screen.getByRole('button', { name: 'View full image' }));
  expect(screen.getByRole('dialog', { name: 'Christmas' }).querySelector('img')).toHaveAttribute('src', '/poster.png');
  expect(changed).toHaveBeenCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Close image' }));
  expect(changed).toHaveBeenLastCalledWith(false);
});
