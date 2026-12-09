import { stat } from 'node:fs/promises';
import { prepareReview } from './recordingCut.js';

// Authorization is checked by the caller on every request. Entries only hold
// temporary seekable copies and are never public file paths.
const entries = new Map();
const ttl = 15 * 60_000;
const budget = 256 * 1024 * 1024;
let preparing = 0;
function retire(entry) {
  if (entries.get(entry.key) !== entry) return;
  entries.delete(entry.key);
  clearTimeout(entry.timer);
  entry.retired = true;
  if (!entry.users && entry.review) void entry.review.cleanup().catch(() => {});
}
// The route verifies the family grant or share link before serving each range.
export async function sendSeekableReview(res, workspace, recording, directory) {
  const lease = await acquireReview(workspace, recording, directory);
  try {
    if (res.destroyed) return;
    res.set('Cache-Control', 'private, no-store').type(lease.review.type);
    await new Promise((resolve, reject) => res.sendFile(lease.review.file, err => err ? reject(err) : resolve()));
  } finally {
    lease.release();
  }
}

export async function acquireReview(workspace, rec, directory) {
  const key = JSON.stringify([workspace, String(rec._id), rec.filename, rec.cutRevision || 0]);
  let entry = entries.get(key);
  if (!entry) {
    if (preparing >= 3) throw Object.assign(new Error('Other recordings are opening. Try again shortly.'), { status: 429 });
    entry = { key, users: 0, bytes: 0 };
    entries.set(key, entry);
    preparing++;
    entry.ready = prepareReview(rec, directory).then(async review => {
      entry.review = review;
      entry.bytes = (await stat(review.file)).size;
      let size = [...entries.values()].reduce((n,e) => n + e.bytes, 0);
      for (const old of entries.values()) {
        if (size <= budget && entries.size <= 12) break;
        if (!old.review) continue;
        size -= old.bytes; retire(old);
      }
      return review;
    }).catch(err => { retire(entry); throw err; }).finally(() => { preparing--; });
  }
  entry.users++;
  clearTimeout(entry.timer);
  const release = () => {
    if (--entry.users) return;
    if (entry.retired) { if (entry.review) void entry.review.cleanup().catch(() => {}); }
    else { entry.timer = setTimeout(() => retire(entry), ttl); entry.timer.unref(); }
  };
  try { return { review: await entry.ready, release }; }
  catch (err) { release(); throw err; }
}
