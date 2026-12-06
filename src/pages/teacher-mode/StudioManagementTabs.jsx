import { useClassConfirmation } from './ClassConfirmation';
import { classTimeToUtc } from './classTime';
import { studioText } from './studioLanguage';
import { useEffect, useState } from 'react';
import { ArrowUpRight, Building2, Check, Clock3, ExternalLink, Link2, MessageCircle, Plus, Send, ShieldCheck, Users, Video, Wallet } from 'lucide-react';
import api from '../../api';
import GroupLessonForm from './GroupLessonForm';
import ClassModal from '../teacher/components/classes/ClassModal';
import TeacherEarningsHistory from './TeacherEarningsHistory';
import TeacherEarningsStatement from './TeacherEarningsStatement';
import { PanelHeading, StudioEmpty, StudioIntro } from './StudioUI';
import { currencyFactor, studioMoney } from './studioFormatting';

const time = date => new Date(date).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

const joinOpensAt = lesson => Date.parse(lesson.scheduledTime) - 30 * 60000;
const isActive = (lesson, now) => lesson.status === "in-progress" || now >= joinOpensAt(lesson);

function LessonRecord({ work, now, center, busy, onSave, onJoin, onRecord, liveBookingId }) {
  const { ask, dialog } = useClassConfirmation();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(() => ({ title: work.classTitle, scheduledTime: new Date(+new Date(work.scheduledTime) - new Date(work.scheduledTime).getTimezoneOffset() * 60000).toISOString().slice(0, 16), duration: work.duration }));
  const accepted = ['accepted', 'open', 'full', 'in-progress'].includes(work.status);
  const classInProgress = String(work._id) === String(liveBookingId) || work.status === 'in-progress';
  const changeable = ['accepted', 'open', 'full', 'missed'].includes(work.status);
  return <article className="tm-card tm-lesson-record">{dialog}<div className="tm-row"><span className="tm-tag">{center?.name || 'Managed center'}</span><span className={`tm-status-label ${work.status === 'completed' ? 'is-active' : ''}`}><span />{work.status === 'completed' ? 'Taught' : classInProgress ? 'Class in progress' : accepted ? 'Scheduled' : work.status}</span></div><h3>{work.classTitle}</h3>{changeable && !classInProgress && <button disabled={busy} onClick={() => setEditing(!editing)}>{editing ? 'Hide lesson editor' : 'Class settings'}</button>}{editing && <form onSubmit={e => { e.preventDefault(); onSave(work._id, { action: 'edit', ...draft, duration: Number(draft.duration), scheduledTime: classTimeToUtc(draft.scheduledTime) }); }}><label>Lesson title<input required maxLength={200} value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label><label>New date and time<input required type="datetime-local" value={draft.scheduledTime} onChange={e => setDraft({ ...draft, scheduledTime: e.target.value })} /><small>Time on this device: {Intl.DateTimeFormat().resolvedOptions().timeZone}</small></label><label>Duration in minutes<input required type="number" min="15" max="180" value={draft.duration} onChange={e => setDraft({ ...draft, duration: e.target.value })} /></label><div className="tm-actions"><button disabled={busy}>Save lesson changes</button><button type="button" onClick={() => setEditing(false)}>Close editor</button></div></form>}<div className="tm-lesson-meta"><span><Users size={14} />{work.isGroupClass ? `${work.enrollments?.length || ''} students · Group` : work.studentId?.firstName}</span><span><Clock3 size={14} />{time(work.scheduledTime)} · {work.duration} min</span></div>{accepted && <button disabled={!isActive(work, now) || (!!liveBookingId && String(work._id) !== String(liveBookingId))} title={isActive(work, now) ? undefined : "Join opens at " + time(joinOpensAt(work))} className="tm-primary tm-class-join" onClick={() => onJoin(work)}><Video size={15} />{studioText(classInProgress ? "Class in progress — Return" : "Join class")}<ArrowUpRight size={14} /></button>}{!classInProgress && <><p className="tm-muted">After marking this class taught, write and share its summary in Class summaries.</p><details className="tm-lesson-actions"><summary>{studioText("Lesson actions")}</summary><div className="tm-actions">{accepted && <><button disabled={busy} className="tm-primary" onClick={async () => { if (await ask({ title: 'Mark class as taught?', message: work.classTitle + ' · Its booked earnings and attendance credits will be applied.', action: 'Mark as taught' })) onSave(work._id, { complete: true }); }}><Check size={15} />{studioText("Mark taught")}</button></>}</div>{changeable && <div className="tm-actions"><button disabled={busy} onClick={async () => { const reason = await ask({ title: 'Mark lesson missed?', message: work.classTitle, reason: true, action: 'Mark missed' }); if (reason !== null) onSave(work._id, { action: 'missed', reason: reason.trim() }); }}>{studioText("Mark missed")}</button><button disabled={busy} onClick={async () => { if (await ask({ title: 'Cancel lesson?', message: work.classTitle + ' will stay in your lesson record.', action: 'Cancel lesson' })) onSave(work._id, { action: 'cancel' }); }}>{studioText("Cancel lesson")}</button>{work.status === 'missed' && <button disabled={busy} onClick={async () => { if (await ask({ title: 'Mark class as taught?', message: work.classTitle + ' · Its booked earnings and attendance credits will be applied.', action: 'Mark as taught' })) onSave(work._id, { complete: true }); }}>Mark taught instead</button>}</div>}<div className="tm-record-footer"><button className="tm-text-button" onClick={onRecord}><Video size={14} />Add or share a recording</button>{isActive(work, now) && center?.meetingUrl && <a href={center.meetingUrl} target="_blank" rel="noreferrer">Meeting room<ExternalLink size={12} /></a>}</div></details></>}{work.update?.attended && work.update.attended !== 'unanswered' && <p className="tm-notice">Parent attendance response: {work.update.attended}{work.update.parentComment ? ` — ${work.update.parentComment}` : ''}</p>}</article>;
}
export function LessonsSection({ centerId, center, centers, students, work, busy, run, refresh, onJoin, onNavigate, onCenterChange, isDarkMode, liveBookingId }) {
  const [modal, setModal] = useState(false), [createError, setCreateError] = useState(''), [filter, setFilter] = useState('active');
  const [, tick] = useState(0);
  const now = Date.now();
  const nextBoundary = work.reduce((next, w) => {
    for (const boundary of [joinOpensAt(w), Date.parse(w.scheduledTime) + (w.duration || 60) * 60000]) {
      if (boundary > now && boundary < next) next = boundary;
    }
    return next;
  }, Infinity);
  useEffect(() => {
    if (!Number.isFinite(nextBoundary)) return;
    const timer = setTimeout(() => tick(n => n + 1), Math.min(2147483647, Math.max(0, nextBoundary - Date.now())));
    return () => clearTimeout(timer);
  }, [nextBoundary, work]);
  const createClass = async cls => {
    setCreateError('');
    try {
      const ids = cls.students.map(s => s.id);
      await api.post('/work', { centerId, title: cls.title, topic: cls.topic, scheduledTime: classTimeToUtc(cls.time), recurrenceTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone, scheduledDates: cls.scheduledDates, duration: cls.duration, classAmountMinor: cls.classAmountMinor, ...(ids.length > 1 ? { group: true, studentIds: ids } : { studentId: ids[0] }) });
      await refresh(); return true;
    } catch (e) { setCreateError(e.response?.data?.message || 'Could not create the class. Please try again.'); return false; }
  };
  const activeWork = work.filter(w => String(w._id) === String(liveBookingId) || w.status === 'in-progress' || (['accepted', 'pending', 'open', 'full'].includes(w.status) && +new Date(w.scheduledTime) + (w.duration || 60) * 60000 > now));
  const lessons = activeWork.filter(w => filter === 'all' || (filter === 'active' ? isActive(w, now) : !isActive(w, now)));
  lessons.sort((a, b) => Date.parse(a.scheduledTime) - Date.parse(b.scheduledTime));
  return <><StudioIntro eyebrow="A CLEAR RECORD OF YOUR CRAFT" title="Make room for the next breakthrough.">Plan and join current or future lessons. Finished lessons move to class history.</StudioIntro>
    <section className="tm-card tm-lesson-form"><PanelHeading icon={Plus} eyebrow="PLAN YOUR TEACHING" title="Create a class">Choose a managed center, then add a class and open its classroom when you are ready.</PanelHeading><label>{studioText("Managed center")}<select value={centerId} onChange={e => onCenterChange(e.target.value)}><option value="">{studioText("Choose a center")}</option>{centers.filter(c => !c.archived).map(c => <option value={c._id} key={c._id}>{c.name}</option>)}</select></label><button className="tm-primary" disabled={!center || center.archived || busy} onClick={() => setModal(true)}><Plus size={15} />{studioText("Create class")}</button>{createError && <p role="alert" className="tm-notice tm-error">{createError}</p>}</section>
    {modal && center && <ClassModal center={center} studio isOpen={modal} onClose={() => setModal(false)} onSave={createClass} saveError={createError} awaitSave isDarkMode={isDarkMode} students={students.filter(s => s.active).map(s => ({ ...s, id: s._id, name: [s.firstName, s.lastName].filter(Boolean).join(' '), isManaged: true }))} />}
    <div className="tm-actions"><button onClick={() => onNavigate('completed-classes')}>Completed / Not completed</button><button onClick={() => onNavigate('class-summaries')}>Class summaries</button></div><GroupLessonForm key={centerId} centerId={centerId} students={students} onSaved={refresh} />
    <div className="tm-list-toolbar"><h3>Active and upcoming classes <span>{activeWork.length}</span></h3><div className="tm-segmented" aria-label="Filter lessons">{[['active', 'Active'], ['scheduled', 'Upcoming'], ['all', 'All active / upcoming']].map(([id, label]) => <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}</div></div>
    {!lessons.length ? <StudioEmpty icon={Video} title={filter === 'active' ? 'No active classes right now.' : 'No classes in this view.'}>Classes appear in Active 30 minutes before their start time.</StudioEmpty> : <div className="tm-lesson-records">{lessons.map(w => <LessonRecord key={w._id} work={w} now={now} center={centers.find(c => c._id === w.managedCenterId)} busy={busy} onSave={(id, body) => run(() => api.patch(`/work/${id}`, body))} onJoin={onJoin} liveBookingId={liveBookingId} onRecord={() => onNavigate('recordings')} />)}</div>}
  </>;
}

export function EarningsSection({ earnings, centerId, onCenterChange, busy, run }) {
  const selected = earnings.filter(c => !centerId || c._id === centerId);
  const paymentCenter = earnings.find(c => c._id === centerId);
  const factor = paymentCenter ? currencyFactor(paymentCenter.currency) : 1;
  const [statementVersion, setStatementVersion] = useState(0);
  function recordPayment(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    run(async () => {
      const note = [data.get('kind'), data.get('note').trim()].filter(Boolean).join(' — ');
      await api.post('/receipts', {
        centerId, amountMinor: Math.round(Number(data.get('amount')) * factor),
        receivedAt: data.get('date'), note,
      });
      form.reset();
      setStatementVersion(v => v + 1);
    });
  }
  return <><StudioIntro eyebrow="YOUR WORK, ACCOUNTED FOR" title="A clearer picture of your earnings.">Completed classes automatically add earnings using the rate saved for each center.</StudioIntro>
    <details className="tm-card"><summary>Record a payment from a center</summary>
      <label>Paying center<select value={centerId || ''} disabled={busy} onChange={e => onCenterChange(e.target.value)}>
        <option value="">Choose a center</option>
        {earnings.map(c => <option key={c._id} value={c._id}>{c.name}</option>)}
      </select></label>
      {paymentCenter && <form key={centerId} onSubmit={recordPayment}><fieldset disabled={busy} style={{ border: 0, padding: 0 }}>
        <label>Payment type<select name="kind"><option>Salary payment</option><option>Salary advance</option><option>Loan</option><option>Other payment</option></select></label>
        <label>Amount received ({paymentCenter.currency})<input name="amount" type="number" min={1 / factor} step={1 / factor} max={1000000000 / factor} required /></label>
        <label>Date received<input name="date" type="date" required /></label>
        <label>Note (optional)<input name="note" maxLength={950} /></label>
        <p className="tm-muted">The date received determines which payday this payment counts toward.</p>
        <button className="tm-primary">Record payment</button>
      </fieldset></form>}
    </details>
    <TeacherEarningsStatement key={statementVersion} centerId={centerId} centers={earnings} onCenterChange={onCenterChange} /><div className="tm-earnings-layout">
      <section className="tm-records-panel"><div className="tm-list-toolbar"><h3>Earnings by center</h3><span className="tm-muted">Booked rates are preserved</span></div>{!selected.length ? <StudioEmpty icon={Wallet} title="Your work adds up.">Earnings appear as you complete lessons. Add your first managed center to begin.</StudioEmpty> : selected.map(c => <article className="tm-card tm-earnings-record" key={c._id}><div className="tm-row"><h3><Building2 size={17} />{c.name}</h3><span className="tm-tag">{c.archived ? 'Archived center' : 'Managed center'}</span></div>{(c.currentTotals || c.totals).map(t => <div className="tm-currency-block" key={t.currency}><span className="tm-eyebrow">{t.currency} · LESSON EARNINGS</span>{c.salaryPeriod && <div className="tm-salary-period"><strong>Current pay period</strong><p>{new Date(c.salaryPeriod.start).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })} – {new Date(c.salaryPeriod.end).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" })} · Payday {new Date(c.salaryPeriod.payDate).toLocaleDateString(undefined, { timeZone: "UTC", day: "numeric", month: "short" })}</p></div>}<div className="tm-earnings-amounts"><div><span>Earned · {t.lessons || 0} classes</span><strong>{studioMoney(t.earned, t.currency)}</strong></div><div><span>Charges</span><strong>{studioMoney(t.chargesTotal || 0, t.currency)}</strong></div><div><span>After charges</span><strong>{studioMoney(t.net ?? t.earned, t.currency)}</strong></div><div><span>Received</span><strong>{studioMoney(t.received, t.currency)}</strong></div></div>{t.charges?.length > 0 && <details className="tm-salary-charge-details"><summary>View calendar-month charges</summary>{t.charges.map((charge, i) => <div className="tm-row" key={`${charge.month}-${i}`}><span>{charge.month} · {charge.name}{charge.kind === "percent" ? ` (${charge.value / 100}%)` : ""}</span><strong>{studioMoney(charge.amountMinor, t.currency)}</strong></div>)}</details>}<div className="tm-payment-meter" aria-hidden="true"><span style={{ width: `${t.earned ? Math.min(100, t.received / Math.max(1, t.net ?? t.earned) * 100) : 0}%` }} /></div><div className="tm-row tm-payment-balance"><span>{t.outstanding < 0 ? 'Advance received' : 'Outstanding'}</span><strong>{studioMoney(Math.abs(t.outstanding), t.currency)}</strong></div></div>)}{c.periodHistory?.length > 0 && <details><summary>Previous pay periods</summary>{c.periodHistory.map(p => <section key={p.start + p.currency} className="tm-currency-block"><strong>{p.start.slice(0, 10)} – {p.end.slice(0, 10)} · Payday {p.payDate.slice(0, 10)} · {p.currency}</strong><p>{p.lessons} classes · Earned {studioMoney(p.earned, p.currency)} · Charges {studioMoney(p.chargesTotal, p.currency)}</p><p>Final salary {studioMoney(p.net, p.currency)} · Received {studioMoney(p.received, p.currency)} · Balance {studioMoney(p.outstanding, p.currency)}</p></section>)}</details>}</article>)}</section>
    </div><TeacherEarningsHistory centerId={centerId} refreshKey={earnings} /></>;
}

export function ConversationsSection({ platform, students, messages, recipient, setRecipient, busy, run }) {
  const [draft, setDraft] = useState('');
  const visible = messages.filter(m => platform ? !m.studentId : m.studentId && (!recipient || m.studentId === recipient));
  const student = students.find(s => s._id === recipient);
  return <><StudioIntro eyebrow={platform ? 'YOUR DIRECT LINE TO CLEMIFY' : 'THE CONVERSATION CONTINUES'} title={platform ? 'A little support, whenever you need it.' : 'Keep families in the conversation.'}>{platform ? 'A private space to talk with Super Admin about your teaching workspace.' : 'Questions, progress, and the little things that matter. All connected to each student’s parent link.'}</StudioIntro>
    <section className={`tm-conversations ${platform ? 'tm-platform-conversation' : ''}`}>
      {!platform && <aside className="tm-conversation-roster"><div className="tm-roster-heading"><MessageCircle size={18} /><h3>Families</h3><span>{students.length}</span></div><label className="tm-sr-only">Student<select value={recipient} onChange={e => { setRecipient(e.target.value); setDraft(''); }}><option value="">All student conversations</option>{students.map(s => <option key={s._id} value={s._id}>{s.firstName}</option>)}</select></label><button className={!recipient ? 'selected' : ''} onClick={() => { setRecipient(''); setDraft(''); }}><span className="tm-roster-avatar"><Users size={16} /></span><span><strong>All conversations</strong><small>Every family, together</small></span></button>{students.map((s, i) => { const notes = messages.filter(m => m.studentId === s._id); return <button className={recipient === s._id ? 'selected' : ''} key={s._id} onClick={() => { setRecipient(s._id); setDraft(''); }}><span className={`tm-roster-avatar tone-${i % 3}`}>{s.firstName.slice(0, 1)}</span><span><strong>{s.firstName}’s family</strong><small>{notes[0]?.text || 'No messages yet'}</small></span></button>; })}{!students.length && <p className="tm-muted">Create a student to start a family conversation.</p>}</aside>}
      <div className="tm-conversation-main"><header className="tm-conversation-heading"><span className="tm-roster-avatar">{platform ? 'E.G.O' : student?.firstName.slice(0, 1) || <Users size={18} />}</span><div><h3>{platform ? 'E.G.O support' : student ? `${student.firstName}’s family` : 'All family conversations'}</h3><p><ShieldCheck size={11} />{platform ? 'Private · Super Admin and you' : 'Private · Shared through the parent learning link'}</p></div></header><div className="tm-thread" aria-label="Conversation messages">{visible.length ? visible.slice().reverse().map(m => <article className={`tm-bubble ${m.sender === 'teacher' ? 'mine' : ''}`} key={m._id}><small>{m.sender === 'family' ? `${students.find(s => s._id === m.studentId)?.firstName || 'Student'}’s family` : m.sender === 'superadmin' ? 'E.G.O' : 'You'} · {time(m.createdAt)}</small><p>{m.text}</p></article>) : <StudioEmpty icon={MessageCircle} title={platform ? 'We’re here for your next chapter.' : 'A little hello goes a long way.'}>{platform ? 'Send your first message to E.G.O below.' : student ? 'Messages from this family will appear here.' : 'Choose a family to send a message, or share a parent link from Parent links.'}</StudioEmpty>}</div><form className="tm-message-composer" onSubmit={e => { e.preventDefault(); run(async () => { if (!platform && !recipient) throw new Error('Choose a student before replying.'); await api.post('/messages', { text: draft, studentId: platform ? null : recipient }); setDraft(''); }); }}><label>{studioText("Your message")}<textarea required maxLength={3000} disabled={!platform && !recipient} placeholder={!platform && !recipient ? 'Choose a family to reply…' : 'Write something thoughtful…'} value={draft} onChange={e => setDraft(e.target.value)} /></label><div className="tm-composer-bottom"><span><ShieldCheck size={12} />Only the intended recipient can see this conversation.</span><button className="tm-primary" disabled={busy || (!platform && !recipient)}>Send message<Send size={14} /></button></div></form></div>
    </section>
  </>;
}

