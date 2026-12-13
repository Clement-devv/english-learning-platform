import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TeacherRegistration from './TeacherRegistration';
import client from './client';

vi.mock('./client', () => ({ default: { post: vi.fn() } }));
describe('teacher registration', () => {
  it.each([true, false])('shows the submission result (accepted: %s)', async accepted => {
    const message = accepted ? 'Application received for review.' : 'A teacher account already exists for this email. Please sign in.';
    if (accepted) client.post.mockResolvedValueOnce({ data: { data: { message } } });
    else client.post.mockRejectedValueOnce({ response: { data: { message } } });
    render(<MemoryRouter><TeacherRegistration /></MemoryRouter>);
    fireEvent.change(screen.getByLabelText('Full name'), {target:{value:'Mai Nguyen'}});
    fireEvent.change(screen.getByLabelText('Email address'), {target:{value:'mai@example.test'}});
    fireEvent.click(screen.getByRole('button', {name:'Submit application'}));
    expect(await screen.findByText(message)).toBeVisible();
    expect(client.post).toHaveBeenCalledWith('/register', {name:'Mai Nguyen',email:'mai@example.test'});
  });
});
