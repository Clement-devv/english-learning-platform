import { expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import sharp from 'sharp';
import router from '../routes/superAdminRoutes.js';
import { sendEmail } from '../utils/emailService.js';

vi.mock('../middleware/superAdminMiddleware.js', () => ({ verifySuperAdmin: (req, res, next) => { req.superAdmin = {}; next(); } }));
vi.mock('../utils/auditLog.js', () => ({ writeAuditLog: vi.fn() }));
vi.mock('../utils/emailService.js', async original => ({ ...await original(), sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('../models/master/TeacherWorkspace.js', () => ({ default: { find: () => ({
  select: () => ({ lean: async () => [{ name: 'Teacher', email: 'teacher@example.test' }] })
}) } }));

const app = express();
app.use('/super-admin', router);
it('embeds eight photos in the themed announcement and rejects nine before sending', async () => {
  const photo = await sharp({create:{width:3,height:3,channels:3,background:'#336633'}}).png().toBuffer();
  function broadcast(count) {
    const post = request(app).post('/super-admin/broadcast').field('subject','December update').field('message','Classes begin Monday.')
      .field('audience','teachers').field('template','christmas');
    for (let i = 0; i < count; i++) post.attach('images', photo, 'photo.png');
    return post;
  }
  expect((await broadcast(8)).status).toBe(200);
  const [mail] = sendEmail.mock.calls[0];
  expect(mail.centerName).toBe('Team Clemify');
  expect(mail.subject).toBe('December update');
  expect(mail.html).not.toContain(mail.subject);
  expect(mail.html).toContain('Merry Christmas');
  expect(mail.html).toContain('&zwnj;&nbsp;');
  expect(mail.attachments).toHaveLength(8);
  for (const image of mail.attachments) expect(mail.html).toContain('cid:' + image.cid);
  expect((await broadcast(9)).status).toBe(400);
  expect(sendEmail).toHaveBeenCalledTimes(1);
});
