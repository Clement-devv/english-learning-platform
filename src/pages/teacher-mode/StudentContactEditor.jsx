import { useState } from 'react';
import { Play } from 'lucide-react';
import api from '../../api';

export default function StudentContactEditor({ student, onSaved }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  function openEditor() {
    setName(student.firstName);
    setEmail(student.notifyEmail || '');
    setError('');
    setEditing(true);
  }

  async function save(event) {
    event.preventDefault();
    const changes = {};
    if (name.trim() !== student.firstName) changes.name = name.trim();
    if (email.trim() !== (student.notifyEmail || '')) changes.notifyEmail = email.trim();
    setBusy(true);
    setError('');
    try {
      if (Object.keys(changes).length) {
        await api.patch(`/managed-students/${student._id}`, changes);
        await onSaved();
      }
      setEditing(false);
    } catch (err) {
      setError(err.response?.data?.message || 'Unable to save student details.');
    } finally {
      setBusy(false);
    }
  }

  if (!editing) return <button type="button" className="tm-text-button" onClick={openEditor} aria-label={`Edit student name for ${student.firstName}`}><Play size={12} aria-hidden="true" />Edit</button>;
  return <form onSubmit={save}>
    <label>Student name<input autoFocus required maxLength={120} value={name} onChange={e => setName(e.target.value)} /></label>
    <label>Family email<input type="email" value={email} onChange={e => setEmail(e.target.value)} /></label>
    {error && <p role="alert">{error}</p>}
    <div className="tm-actions">
      <button disabled={busy || !name.trim()}>Save changes</button>
      <button type="button" disabled={busy} onClick={() => setEditing(false)}>Cancel</button>
    </div>
  </form>;
}
