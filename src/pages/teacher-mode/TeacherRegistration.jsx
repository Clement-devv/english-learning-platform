import { useState } from 'react';
import { Link } from 'react-router-dom';
import client from './client';
import './teacherMode.css';

export default function TeacherRegistration() {
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState('');
  const [error, setError] = useState('');
  async function apply(event) {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      const response = await client.post('/register', { name: data.get('name'), email: data.get('email') });
      setConfirmation(response.data.data.message);
    } catch (err) {
      setError(err.response?.data?.message || 'We could not submit your application. Please try again.');
    } finally { setBusy(false); }
  }
  return <main className="tm tm-auth">
    <section className="tm-auth-story">
      <div className="tm-auth-brand"><img src="/ego-studio/icon-192.png" width="40" height="40" alt="" /> E.G.O</div>
      <h1>Your teaching.<br /><em>Your own studio.</em></h1>
      <p>Manage your classes, share recordings with families, and track your earnings in one workspace.</p>
    </section>
    <section className="tm-auth-form">
      <span className="tm-eyebrow">Independent teacher registration</span>
      <h2>{confirmation ? 'Application received' : 'Apply for a workspace'}</h2>
      {confirmation ? <p role="status">{confirmation}</p> : <>
        <p className="tm-muted">Our team reviews each application. Once approved, you’ll receive a private link to set your password.</p>
        <form onSubmit={apply}>
          <label>Full name<input name="name" required maxLength={120} autoComplete="name" /></label>
          <label>Email address<input name="email" type="email" required maxLength={254} autoComplete="email" /></label>
          {error && <p className="tm-notice" role="alert">{error}</p>}
          <button className="tm-primary" disabled={busy}>{busy ? 'Submitting…' : 'Submit application'}</button>
        </form>
      </>}
      <Link to="/teacher-mode/login">Sign in to an existing workspace</Link>
    </section>
  </main>;
}

