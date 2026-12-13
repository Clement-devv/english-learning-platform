import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import StandaloneTeachersTab from './StandaloneTeachersTab';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe('standalone teacher management', () => {
  it('filters teachers and opens a read-only workspace in a new tab', async () => {
    const teachers = [{ _id: 'one', name: 'Amara', email: 'amara@example.com', status: 'active', ownerId: 'owner' }, { _id: 'two', name: 'Minh', email: 'minh@example.com', status: 'invited' }];
    const fetchMock = vi.fn(async url => ({ ok: true, json: async () => ({ data: url.endsWith('/view') ? { token: 'view-token', teacher: { id: 'owner', firstName: 'Amara' } } : teachers }) }));
    vi.stubGlobal('fetch', fetchMock);
    const tab = { location: { replace: vi.fn() }, close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(tab);
    render(<StandaloneTeachersTab apiBase="/api" authHeaders={{ Authorization: 'Bearer admin' }} />);
    expect(await screen.findByText('Amara')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search teachers'), { target: { value: 'Amara' } });
    expect(screen.queryByText('Minh')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View workspace' }));
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith(expect.stringContaining('#teacher_view_token=view-token')));
    expect(fetchMock).toHaveBeenCalledWith('/api/teacher-mode/admin/workspaces/one/view', expect.objectContaining({ method: 'POST' }));
  });
});
it('opens the pending queue and chooses approval or resend according to invitation status', async () => {
  const pending = [
    { _id: 'new', status: 'pending', name: 'New teacher', email: 'new@example.test' },
    { _id: 'inv', status: 'invited', name: 'Invited teacher', email: 'inv@example.test' },
  ];
  const calls = vi.fn(async (url, options) => {
    if (options.method === 'POST') pending.shift();
    return { ok: true, json: async () => ({ data: url.endsWith('/applications') ? [...pending] : [] }) };
  });
  vi.stubGlobal('fetch', calls);
  render(<StandaloneTeachersTab apiBase="/api" authHeaders={{Authorization:'Bearer admin'}} />);
  fireEvent.click(await screen.findByRole('button', {name:'Pending teachers (2)'}));
  expect(screen.getByRole('link', {name:/teacher-mode\/register/})).toBeVisible();
  fireEvent.click(screen.getByRole('button', {name:'Approve and send invitation'}));
  await waitFor(() => expect(screen.queryByText('new@example.test')).not.toBeInTheDocument());
  expect(calls).toHaveBeenCalledWith('/api/teacher-mode/admin/applications/new/approve', expect.objectContaining({method:'POST'}));
  fireEvent.click(screen.getByRole('button', {name:'Resend invitation'}));
  expect(await screen.findByText('No pending applications.')).toBeVisible();
  expect(calls).toHaveBeenCalledWith('/api/teacher-mode/admin/workspaces/inv/resend', expect.objectContaining({method:'POST'}));
});
