import { needsSeekablePreview } from './needsSeekablePreview';
import { modeBase } from '../../pages/teacher-mode/client';
import { useEffect, useRef, useState } from 'react';
import api from '../../api';
import './RecordingCutPlayer.css';

const clock = value => Math.floor(value / 60) + ':' + (value % 60).toFixed(1).padStart(4, '0');

export default function RecordingCutPlayer({ recording, onEnded, onSaved }) {
  const video = useRef(null);
  const [revision, setRevision] = useState(recording.cutRevision || 0);
  const [state, setState] = useState(recording.cutState || 'ready');
  const [stage, setStage] = useState(recording.cutStage || 'preparing');
  const [retryRange, setRetryRange] = useState(recording.cutRange?.to > recording.cutRange?.from ? recording.cutRange : null);
  const [didSave, setDidSave] = useState(false);
  const [src, setSrc] = useState('');
  const [loadingKey, retryLoad] = useState(0);
  const [accurate, setAccurate] = useState(false);
  const resumeAt = useRef(0);
  const [speed, setSpeed] = useState(1);
  const [duration, setDuration] = useState(0);
  const [from, setFrom] = useState(0), [to, setTo] = useState(0);
  const [editing, setEditing] = useState(false), [confirm, setConfirm] = useState(false);
  const preview = useRef(false);
  const [error, setError] = useState('');
  const saved = useRef(onSaved);
  saved.current = onSaved;
  const route = '/recordings/' + recording._id;

  useEffect(() => {
    const controller = new AbortController();
    let url;
    setSrc(''); setError(''); setDuration(0);
    const request = accurate
      ? api.get(route + '/review', { responseType: 'blob', signal: controller.signal })
      : api.get(route + '/playback', { signal: controller.signal });
    request.then(({ data }) => {
      if (controller.signal.aborted) return;
      if (accurate) { url = URL.createObjectURL(data); setSrc(url); }
      else setSrc(data.url || modeBase + data.path);
    }).catch(() => { if (!controller.signal.aborted) setError(accurate ? 'Could not prepare this video for review.' : 'Could not open this recording.'); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [route, revision, loadingKey, accurate]);

  useEffect(() => {
    if (state !== 'processing') return;
    let cancelled = false, timer;
    const poll = async () => {
      try {
        const { data } = await api.get(route + '/cut');
        if (cancelled) return;
        setStage(data.stage || 'preparing');
        setError('');
        if (data.range?.to > data.range?.from) setRetryRange(data.range);
        if (data.state !== 'processing') {
          setState(data.state); setError(''); setConfirm(false);
          if (data.state === 'ready') { resumeAt.current = 0; setAccurate(false); setDidSave(true); setRetryRange(null); setEditing(false); setRevision(data.revision); saved.current(); }
          return;
        }
      } catch { if (!cancelled) setError('Waiting to reconnect for the save result…'); }
      if (!cancelled) timer = setTimeout(poll, 2000);
    };
    poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [route, state]);

  function prepare(edit) {
    resumeAt.current = video.current?.currentTime || 0;
    video.current?.pause();
    setAccurate(true); setEditing(edit);
  }

  function previewCut() {
    preview.current = true;
    video.current.currentTime = from > 0 ? Math.max(0, from - 3) : to;
    video.current.play().catch(() => setError('Press play to preview the cut.'));
  }
  async function save(range) {
    setRetryRange(range); setStage('preparing'); setDidSave(false);
    setConfirm(false); setState('submitting'); setError('');
    try {
      await api.post(route + '/cut', { ...range, revision });
      setState('processing');
    } catch (err) {
      setState('failed');
      setError(err.response?.data?.message || 'Could not confirm the save. Reopen the recording to check its status.');
    }
  }
  const busy = state === 'processing' || state === 'submitting';
  return <div className="recording-cut-player">
    {src && <video ref={video} src={src} controls autoPlay={!editing} playsInline preload="auto"
      onError={() => {
        if (!accurate) { prepare(false); return; }
        setSrc('');
        setError('This recording could not be played.');
      }}
      onLoadedMetadata={e => {
        const player = e.currentTarget;
        const d = player.duration;
        const expected = Number(recording.duration);
        const missingDuration = !Number.isFinite(d) || d <= 0;
        if (!accurate && needsSeekablePreview(d, expected)) {
          prepare(false);
          return;
        }
        player.playbackRate = speed;
        if (missingDuration) return;
        if (resumeAt.current) {
          player.currentTime = Math.min(d, resumeAt.current);
          resumeAt.current = 0;
        }
        setDuration(d);
        setFrom(0);
        setTo(Math.min(1, d));
      }}
      onTimeUpdate={e => { const v = e.currentTarget; if (preview.current && v.currentTime >= from && v.currentTime < to) v.currentTime = to; }}
      onEnded={() => { if (!editing && !busy) onEnded(); preview.current = false; }} />}
    {src && <label>Preview speed
      <select value={speed} onChange={e => {
        const rate = Number(e.target.value);
        video.current.playbackRate = rate;
        setSpeed(rate);
      }}>
        {[1, 2, 3].map(rate => <option key={rate} value={rate}>{rate}×</option>)}
      </select>
    </label>}
    {!src && !error && <p role="status">{accurate ? 'Preparing video for review…' : 'Opening recording…'}</p>}
    {error && <p role="alert">{error} {!src && <button onClick={() => retryLoad(k => k + 1)}>Retry</button>}</p>}
    {busy ? <div role="status">
      <p>Saving cut · {{ preparing: 'Preparing video', cutting: 'Removing selected section', saving: 'Saving edited video' }[stage]}</p>
      <progress aria-label="Recording save progress" max={3} value={{ preparing: 0, cutting: 1, saving: 2 }[stage]} style={{ width: '100%' }} />
    </div> : <>
      {didSave && <p role="status">Edited recording saved.</p>}
      {state === 'failed' && retryRange && <button onClick={() => save(retryRange)}>Retry save · {clock(retryRange.from)} – {clock(retryRange.to)}</button>}
      {state === 'failed' && !error && <p role="alert">The cut failed. This part stays hidden from families until a cut is saved.</p>}
      {!editing && src && <button onClick={() => prepare(true)}>{state === 'failed' ? 'Retry cut' : 'Trim recording'}</button>}
      {!accurate && src && <span className="accurate-viewing-control">
        <button type="button" aria-describedby={'viewing-help-' + recording._id} onClick={() => prepare(false)}>Prepare for accurate viewing</button>
        <span role="tooltip" id={'viewing-help-' + recording._id}>Use this if the timer looks wrong or the slider skips when you jump to a moment in the recording.</span>
      </span>}
      {editing && accurate && src && duration > 0 && <fieldset disabled={confirm}>
        <legend>Remove this section</legend>
        <p>{clock(from)} – {clock(to)} · {clock(to - from)} to remove</p>
        <div className="recording-cut-track" style={{ '--from': (from / duration * 100) + '%', '--to': (to / duration * 100) + '%' }}>
          <input aria-label="Cut start" type="range" min="0" max={duration} step="any" value={from} onChange={e => { preview.current = false; const n = Math.min(+e.target.value, to - 0.05); setFrom(Math.max(0,n)); video.current.currentTime = Math.max(0,n); }} />
          <input aria-label="Cut end" type="range" min="0" max={duration} step="any" value={to} onChange={e => { preview.current = false; const n = Math.min(duration, Math.max(+e.target.value, from + 0.05)); setTo(n); video.current.currentTime = n; }} />
        </div>
        <button onClick={previewCut}>Preview cut</button>
        <button disabled={to <= from || duration - (to - from) < 0.2} onClick={() => { video.current.pause(); preview.current = false; setConfirm(true); }}>Save</button>
        <button onClick={() => { preview.current = false; setEditing(false); }}>Cancel</button>
      </fieldset>}
      {confirm && <div role="group" aria-label="Confirm recording cut"><p>Remove {clock(to - from)} from this recording? This updates the family page and its shared link.</p>
        <button onClick={() => setConfirm(false)}>Cancel</button><button onClick={() => save({ from, to })}>Save cut</button></div>}
    </>}
  </div>;
}
