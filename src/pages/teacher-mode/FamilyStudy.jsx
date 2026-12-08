import { useState } from 'react';
import FamilyActivities from './FamilyActivities';
import { studioText } from './studioLanguage';

export default function FamilyStudy({ studentId, lists, activities, children }) {
  const storageKey = 'family-study-seen:' + studentId;
  const [seen, setSeen] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem(storageKey) || '[]')); }
    catch { return new Set(); }
  });
  const markSeen = key => {
    const updated = new Set(seen);
    updated.add(key);
    try { localStorage.setItem(storageKey, JSON.stringify([...updated])); } catch { /* private browsing */ }
    setSeen(updated);
  };
  const homework = activities.filter(a => a.kind === 'hw' && a.url && !['submitted', 'graded'].includes(a.status) && !seen.has('hw:' + a.id));
  const wordKey = (list, word) => list.id + ':' + word._id;
  const fresh = lists.reduce((n, list) => n + list.words.filter(word => !seen.has(wordKey(list, word))).length, 0);
  return <>
    {(homework.length > 0 || fresh > 0) && <nav aria-label="New assignments" className="tm-actions">
      {homework.length > 0 && <a className="tm-tag" href="#family-activities">{homework.length} new homework {homework.length === 1 ? 'assignment' : 'assignments'}</a>}
      {fresh > 0 && <a className="tm-tag" href="#family-vocabulary">{fresh} new {fresh === 1 ? 'word' : 'words'}</a>}
    </nav>}
    {children}
    <section id="family-vocabulary" className="tm-family-section">
      <h2>{studioText('Vocabulary')}</h2>
      {!lists.length && <p>Your teacher’s word lists will appear here.</p>}
      {lists.map(list => <details className="tm-card tm-study-list" key={list.id}>
        <summary><strong>{list.title}</strong> · {list.words.length} {list.words.length === 1 ? "word" : "words"}</summary>
        {list.words.map(word => <details key={word._id} onToggle={event => {
          const key = wordKey(list, word);
          if (event.currentTarget.open && !seen.has(key)) markSeen(key);
        }}>
          <summary><strong>{word.word}</strong> {!seen.has(wordKey(list, word)) && <small className="tm-tag">New</small>}</summary>
          <p>{word.definition}</p>{word.example && <p><em>{word.example}</em></p>}
        </details>)}
      </details>)}
    </section>
    <FamilyActivities activities={activities} onOpen={activity => { if (activity.kind === 'hw') markSeen('hw:' + activity.id); }} />
  </>;
}
