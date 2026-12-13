import TeacherWorkspace from '../models/master/TeacherWorkspace.js';
import { sendEmail } from '../emails/core.js';
import { config } from '../config/config.js';
import logger from './logger.js';

const day = 86400000;
export const deletionGrace = 7 * day;
export async function processTeacherDeletion(workspace, now = new Date()) {
  const due = workspace.deletionDueAt;
  if (!due) return;
  const filter = { _id: workspace._id, deletionDueAt: due };
  const zone = workspace.timezone || 'UTC';
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, dateStyle: 'long' });
  const expired = now >= due;
  const finalDay = expired || date.format(now) === date.format(due);
  if (expired) await TeacherWorkspace.updateOne({ ...filter, status: 'active' }, { $set: { status: 'suspended' } });
  const field = finalDay ? 'deletionFinalSent' : 'deletionFirstSent';
  const claim = await TeacherWorkspace.findOneAndUpdate({ ...filter, [field]: { $ne: true },
    $or: [{ deletionMailLease: null }, { deletionMailLease: { $lte: now } }],
  }, { $set: { deletionMailLease: new Date(+now + 300000) } });
  if (!claim) return;
  try {
    const subject = expired ? 'Your teacher workspace has been suspended' : finalDay ? 'Your teacher workspace is scheduled for deletion today' : 'Your teacher workspace is scheduled for deletion in 7 days';
    const explanation = expired ? 'Your workspace has been suspended.' : 'Access to your workspace is scheduled to end on ' + date.format(due) + '.';
    const sent = await sendEmail({ to: workspace.email, centerName: 'E.G.O', subject, html: '<p>' + explanation + '</p><p>For help or to request restoration, sign in and choose <strong>Message E.G.O</strong>.</p><p><a href="' + config.frontendUrl + '/teacher-mode/login">Open teacher sign-in</a></p>' });
    if (!sent?.success || sent.skipped) throw new Error('Deletion notification could not be delivered');
    await TeacherWorkspace.updateOne(filter, { $set: { [field]: true }, $unset: { deletionMailLease: '' } });
  } catch (err) {
    logger.warn('Teacher deletion notification pending', { workspace: String(workspace._id), error: err.message });
  }
}

export async function sweepTeacherDeletions(now = new Date()) {
  const rows = TeacherWorkspace.find({ deletionDueAt: { $ne: null }, $or: [{ status: 'active' }, { deletionFinalSent: { $ne: true } }] }).cursor();
  for await (const row of rows) await processTeacherDeletion(row, now);
}
