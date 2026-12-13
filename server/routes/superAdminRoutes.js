import TeacherWorkspace from '../models/master/TeacherWorkspace.js';
import express from 'express';
import bcrypt from '../utils/passwordHash.js';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import mongoose from 'mongoose';
import SuperAdmin from '../models/master/SuperAdmin.js';
import Center from '../models/master/Center.js';
import AgoraUsage   from '../models/master/AgoraUsage.js';
import AgoraSession from '../models/master/AgoraSession.js';
import MonitorState from '../models/master/MonitorState.js';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { s3Enabled, uploadToS3, s3PublicUrl } from '../utils/s3.js';
import { cleanLandingPage } from '../utils/landingPage.js';
import { activateCenter } from '../utils/centerActivation.js';
import { centerEmailInUse, emailInUseMessage, isEmailTakenError } from '../utils/centerEmail.js';

// Same folder the center admins' logo uploads use (served publicly at /uploads/branding)
const SA_BRANDING_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'uploads', 'branding');
import { verifySuperAdmin } from '../middleware/superAdminMiddleware.js';
import { loginLimiter, strictLimiter, apiLimiter, emailLimiter, trackFailedLogin, isAccountLocked, clearFailedAttempts } from '../middleware/rateLimiter.js';
import { getDb } from '../config/dbManager.js';
import redisClient from '../config/redis.js';
import { config, JWT_STANDARD_CLAIMS, JWT_VERIFY_OPTIONS } from '../config/config.js';
import { getCenterSecret } from '../utils/jwtUtils.js';
import { sendEmail, sendCenterDeletionWarningEmail, getCenterBaseUrl } from '../utils/emailService.js';
import { verifyDomainDns } from '../utils/domainVerifier.js';
import { createSession, pruneSessionsToLimit } from '../utils/sessionManager.js';
import { addToLocalBlacklist, revokeImpersonationLocally } from '../middleware/authMiddleware.js';
import { invalidateCache } from '../utils/cache.js';
import {
  validateSuperAdminLogin,
  validateParamMongoId,
  validateSlugParam,
  validateCenterPlan,
  validateCenterLimits,
  validateBroadcast,
  validateOtpSend,
  validateOtpVerify,
  validateChatCredits,
  validateCenterAction,
} from '../middleware/validation.js';
import { writeAuditLog } from '../utils/auditLog.js';
import { teacherSchema } from '../schemas/teacherSchema.js';
import { studentSchema }  from '../schemas/studentSchema.js';
import { bookingSchema }  from '../schemas/bookingSchema.js';
import logger from "../utils/logger.js";
import { ok, badRequest, unauthorized, notFound, serverError } from '../utils/apiResponse.js';

// OTP store — Redis-backed on production (shared across workers/restarts),
// in-memory Map fallback for local dev without Redis.
const OTP_TTL_SECONDS = 10 * 60; // 10 minutes
const otpMemoryStore  = new Map();

async function storeOtp(email, code) {
  const key = `otp:center:${email.toLowerCase()}`;
  if (redisClient) {
    await redisClient.set(key, code, 'EX', OTP_TTL_SECONDS);
  } else {
    otpMemoryStore.set(email.toLowerCase(), { code, expiresAt: Date.now() + OTP_TTL_SECONDS * 1000 });
  }
}

async function getOtp(email) {
  const key = `otp:center:${email.toLowerCase()}`;
  if (redisClient) {
    return await redisClient.get(key); // returns code string or null
  }
  const entry = otpMemoryStore.get(email.toLowerCase());
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) { otpMemoryStore.delete(email.toLowerCase()); return null; }
  return entry.code;
}

async function deleteOtp(email) {
  const key = `otp:center:${email.toLowerCase()}`;
  if (redisClient) {
    await redisClient.del(key);
  } else {
    otpMemoryStore.delete(email.toLowerCase());
  }
}

const router = express.Router();

// Base rate limit on every super admin route — prevents enumeration and DoS
// regardless of whether the token is valid. Specific endpoints add stricter
// limits on top of this (see individual route definitions below).
router.use(apiLimiter);

// ── Super-admin sign-in: password, then a code sent to the account email ─────
// The super admin controls every center, so a password alone is not enough.
//   1. POST /login          { email, password } → emails a 6-digit code and
//                            returns a short-lived pendingToken (not a login token)
//   2. POST /login/verify   { pendingToken, code } → issues the session token
// SUPERADMIN_EMAIL_2FA=false turns step 2 off (emergency use only, e.g. while
// email delivery is broken).
const SA_CODE_TTL_MS    = 10 * 60 * 1000;
const SA_CODE_MAX_TRIES = 5;
const SA_RESEND_MS      = 60 * 1000;
const superAdmin2faEnabled = () => process.env.SUPERADMIN_EMAIL_2FA !== 'false';

// Own signing key, so a pending token can never pass verifySuperAdmin
const saPendingSecret = () => crypto.createHmac('sha256', config.jwtSecret).update('superadmin-login-2fa').digest('hex');

async function issueSuperAdminSession(req, res, superAdmin) {
  const token = jwt.sign(
    { ...JWT_STANDARD_CLAIMS, id: superAdmin._id, role: 'superadmin', email: superAdmin.email },
    config.jwtSecret,
    { expiresIn: process.env.JWT_SA_EXPIRY || '8h' }
  );

  // Record a per-device session — required for /super-admin/logout-session
  // and /super-admin/logout-all-devices to revoke this specific JWT via
  // the blacklist that verifySuperAdmin now checks.
  const session = createSession(req, token);
  superAdmin.sessions.push(session);
  superAdmin.sessions = pruneSessionsToLimit(superAdmin.sessions);
  superAdmin.lastLogin = new Date();
  await superAdmin.save();

  await writeAuditLog({ action: 'SUPERADMIN_LOGIN', superAdmin, ip: req.ip });

  res.json({
    success: true,
    token,
    sessionToken: session.token,
    superAdmin: {
      id: superAdmin._id,
      firstName: superAdmin.firstName,
      lastName: superAdmin.lastName,
      email: superAdmin.email,
      role: 'superadmin',
    },
  });
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// POST /api/super-admin/login
router.post('/login', loginLimiter, validateSuperAdminLogin, async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return badRequest(res, 'Email and password are required');
    }

    // DB-backed lockout — scoped to "superadmin" so it never collides with a
    // center admin who happens to share the same email address.
    const lockScope = 'superadmin';
    const lockStatus = await isAccountLocked(email, lockScope);
    if (lockStatus.isLocked) {
      return res.status(423).json({
        success: false,
        message: `Account locked due to too many failed attempts. Try again in ${lockStatus.remainingTime} minute(s).`,
      });
    }

    const superAdmin = await SuperAdmin.findOne({ email });
    if (!superAdmin || !superAdmin.active) {
      await trackFailedLogin(email, lockScope);
      return unauthorized(res, 'Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(password, superAdmin.password);
    if (!isPasswordValid) {
      await trackFailedLogin(email, lockScope);
      return unauthorized(res, 'Invalid credentials');
    }

    await clearFailedAttempts(email, lockScope);

    if (!superAdmin2faEnabled()) return issueSuperAdminSession(req, res, superAdmin);

    // Step 2: email a one-time code. Reuse a code sent under a minute ago
    // instead of mailing a new one on every double-click.
    const pendingToken = jwt.sign(
      { ...JWT_STANDARD_CLAIMS, typ: 'sa-2fa', id: String(superAdmin._id) },
      saPendingSecret(),
      { algorithm: 'HS256', expiresIn: Math.floor(SA_CODE_TTL_MS / 1000) },
    );
    const current = (await SuperAdmin.findById(superAdmin._id).select('+loginCode').lean())?.loginCode;
    const recentlySent = current?.sentAt && Date.now() - new Date(current.sentAt).getTime() < SA_RESEND_MS
      && new Date(current.expiresAt) > new Date();
    if (!recentlySent) {
      const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
      const codeHash = await bcrypt.hash(code, 10);
      await SuperAdmin.updateOne({ _id: superAdmin._id }, { $set: { loginCode: {
        codeHash,
        expiresAt: new Date(Date.now() + SA_CODE_TTL_MS),
        sentAt: new Date(),
        attempts: 0,
      } } });
      let mail;
      try { mail = await sendEmail({
        to: superAdmin.email,
        subject: `${config.appName} — your super admin sign-in code`,
        html: `
          <p>Hello ${escHtml(superAdmin.firstName)},</p>
          <p>Your sign-in code is:</p>
          <h2 style="letter-spacing:6px;color:#d97706;">${code}</h2>
          <p>It expires in <strong>10 minutes</strong>.</p>
          <p>If you did not just try to sign in, someone knows your password — change it now.</p>
        `,
      }); } catch (error) { mail = { success: false, error: error?.message }; }
      if (!mail?.success || mail.skipped) {
        // Only clear the code from this attempt; a concurrent retry may have
        // already issued a newer one. A failed delivery must not start cooldown.
        await SuperAdmin.updateOne({ _id: superAdmin._id, 'loginCode.codeHash': codeHash }, { $unset: { loginCode: 1 } });
        logger.error('Super admin sign-in code email failed', { error: mail?.error || 'Email was not sent' });
        return serverError(res, 'Could not send the sign-in code. Please try again shortly.');
      }
    }

    res.status(202).json({
      success: false,
      requires2FA: true,
      pendingToken,
      message: 'Enter the 6-digit code we emailed you',
    });
  } catch (err) {
    logger.error('❌ Super admin login error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/login/verify  { pendingToken, code }
router.post('/login/verify', loginLimiter, async (req, res) => {
  try {
    const { pendingToken } = req.body || {};
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (typeof pendingToken !== 'string' || !/^\d{6}$/.test(code)) {
      return badRequest(res, 'Enter the 6-digit code from the email');
    }

    let pending;
    try {
      pending = jwt.verify(pendingToken, saPendingSecret(), { ...JWT_VERIFY_OPTIONS });
    } catch {
      return unauthorized(res, 'Your sign-in expired. Please enter your password again.');
    }
    if (pending.typ !== 'sa-2fa' || !mongoose.isValidObjectId(pending.id)) {
      return unauthorized(res, 'Your sign-in expired. Please enter your password again.');
    }

    // Reserve an attempt atomically so parallel guesses can't exceed the limit.
    // active: $ne false — accounts saved without the field (scripts/createSuperAdmin.js
    // before it set one) are active by the schema default, same as the password step.
    const withCode = await SuperAdmin.findOneAndUpdate(
      { _id: pending.id, active: { $ne: false }, 'loginCode.expiresAt': { $gt: new Date() } },
      { $inc: { 'loginCode.attempts': 1 } },
      { new: true },
    ).select('+loginCode');
    if (!withCode?.loginCode?.codeHash) {
      return unauthorized(res, 'This code has expired. Please enter your password again.');
    }
    if (withCode.loginCode.attempts > SA_CODE_MAX_TRIES) {
      await SuperAdmin.updateOne({ _id: withCode._id }, { $unset: { loginCode: 1 } });
      return res.status(429).json({ success: false, message: 'Too many wrong codes. Please enter your password again.' });
    }
    if (!(await bcrypt.compare(code, withCode.loginCode.codeHash))) {
      const left = SA_CODE_MAX_TRIES - withCode.loginCode.attempts;
      return badRequest(res, left > 0 ? `Incorrect code. ${left} attempt${left > 1 ? 's' : ''} left.` : 'Incorrect code. Please enter your password again.');
    }

    // One-time: consume the code, then sign in
    await SuperAdmin.updateOne({ _id: withCode._id }, { $unset: { loginCode: 1 } });
    const superAdmin = await SuperAdmin.findById(withCode._id);
    return issueSuperAdminSession(req, res, superAdmin);
  } catch (err) {
    logger.error('❌ Super admin login verify error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/logout-session
// Revokes the current device's super-admin JWT.  Marks the session inactive
// and adds the raw JWT to the in-memory + Redis blacklist that
// verifySuperAdmin checks on every request.
router.post('/logout-session', verifySuperAdmin, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const { sessionToken } = req.body;
    if (!sessionToken) {
      return res.status(400).json({ success: false, message: 'Session token required' });
    }

    const superAdmin = req.superAdmin;
    const session = superAdmin.sessions.find(s => s.token === sessionToken);
    if (!session) {
      return res.status(404).json({ success: false, message: 'Session not found' });
    }

    session.isActive = false;

    // Blacklist the JWT — in-memory first (covers Redis outages), then Redis.
    const jwtToRevoke = session.jwtToken || token;
    if (jwtToRevoke) {
      addToLocalBlacklist(jwtToRevoke);
      if (redisClient) {
        try {
          const decoded = jwt.decode(jwtToRevoke);
          const ttl = decoded?.exp ? decoded.exp - Math.floor(Date.now() / 1000) : 900;
          if (ttl > 0) {
            const sig = jwtToRevoke.split('.')[2];
            await redisClient.setex(`bl:${sig}`, ttl, '1');
          }
        } catch (_) {}
      }
    }

    await superAdmin.save();
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    logger.error('Super-admin logout-session error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/logout-all-devices
// Revokes every other active super-admin session (keeps the current one alive).
router.post('/logout-all-devices', verifySuperAdmin, async (req, res) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    const superAdmin = req.superAdmin;

    const otherSessions = (superAdmin.sessions || []).filter(
      s => s.jwtToken && s.jwtToken !== token && s.isActive
    );
    otherSessions.forEach(s => addToLocalBlacklist(s.jwtToken));
    if (redisClient) {
      await Promise.allSettled(
        otherSessions.map(async (s) => {
          try {
            const decoded = jwt.decode(s.jwtToken);
            const ttl = decoded?.exp ? decoded.exp - Math.floor(Date.now() / 1000) : 900;
            if (ttl > 0) {
              const sig = s.jwtToken.split('.')[2];
              await redisClient.setex(`bl:${sig}`, ttl, '1');
            }
          } catch (_) {}
        })
      );
    }

    superAdmin.sessions = (superAdmin.sessions || []).map(s => {
      if (s.jwtToken !== token) s.isActive = false;
      return s;
    });
    await superAdmin.save();

    res.json({ success: true, message: 'Logged out from all other devices' });
  } catch (err) {
    logger.error('Super-admin logout-all-devices error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers — all centers with optional status filter
// Query params: ?status=active&limit=50&skip=0
// GET /api/super-admin/centers
//   ?all=1                       → every center (used for the dashboard's center pickers)
//   ?page&limit&status&plan&q    → one page for the Centers tab, pending centers first,
//                                  plus counts per status
//   &withUsage=1                 → teacher/student counts + App Health signals for that page
const CENTER_STATUSES = ['pending', 'active', 'suspended', 'rejected'];
const CENTER_PLANS = ['free', 'basic', 'pro', 'enterprise'];
const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

router.get('/centers', verifySuperAdmin, async (req, res) => {
  try {
    const { status } = req.query;
    // Never send the pending admin's password hash to the browser
    const HIDDEN = '-pendingPasswordHash';

    if (req.query.all === '1') {
      const centers = await Center.find({ status: { $ne: 'deleted' } }).select(HIDDEN).sort({ createdAt: -1 }).limit(5000).lean();
      return res.json({ success: true, centers, total: centers.length, hasMore: false });
    }

    // Legacy callers: ?skip&limit
    if (req.query.page === undefined) {
      const limit = Math.min(parseInt(req.query.limit) || 50, 200);
      const skip  = Math.max(parseInt(req.query.skip)  || 0,   0);
      const filter = status ? { status } : {};
      const [centers, total] = await Promise.all([
        Center.find(filter).select(HIDDEN).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
        Center.countDocuments(filter),
      ]);
      return res.json({ success: true, centers, total, hasMore: skip + centers.length < total });
    }

    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    let page    = Math.max(parseInt(req.query.page) || 1, 1);
    const base = { status: { $ne: 'deleted' } };
    if (CENTER_PLANS.includes(req.query.plan)) base.plan = req.query.plan;
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q) {
      const re = new RegExp(escapeRegex(q), 'i');
      base.$or = [{ centerName: re }, { slug: re }, { adminEmail: re }, { customDomain: re }];
    }
    const match = CENTER_STATUSES.includes(status) ? { ...base, status } : base;

    const [countRows, total] = await Promise.all([
      Center.aggregate([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
      Center.countDocuments(match),
    ]);
    const counts = { all: 0, pending: 0, active: 0, suspended: 0, rejected: 0 };
    for (const r of countRows) { counts.all += r.n; if (r._id in counts) counts[r._id] = r.n; }
    const totalPages = Math.max(1, Math.ceil(total / limit));
    page = Math.min(page, totalPages);

    const ids = await Center.aggregate([
      { $match: match },
      { $addFields: { _pendingFirst: { $cond: [{ $eq: ['$status', 'pending'] }, 0, 1] } } },
      { $sort: { _pendingFirst: 1, createdAt: -1 } },
      { $skip: (page - 1) * limit },
      { $limit: limit },
      { $project: { _id: 1 } },
    ]);
    const order = ids.map(d => String(d._id));
    const docs = await Center.find({ _id: { $in: order } }).select(HIDDEN).lean();
    const byId = new Map(docs.map(d => [String(d._id), d]));
    const centers = order.map(id => byId.get(id)).filter(Boolean);

    if (req.query.withUsage === '1') {
      const monitor = await MonitorState.findById('status').select('scan.centers').lean();
      const signals = new Map((monitor?.scan?.centers || []).map(c => [c.slug, c]));
      await Promise.all(centers.map(async (c) => {
        const sig = signals.get(c.slug);
        if (sig) c.health = { ok: sig.ok, missed24h: sig.missed24h || 0, unanswered: sig.unanswered || 0, error: sig.error || null };
        if (c.status !== 'active') return;
        try {
          const db = await getDb(c.slug);
          const Teacher = db.models.Teacher || db.model('Teacher', teacherSchema);
          const Student = db.models.Student || db.model('Student', studentSchema);
          const [teachers, students] = await Promise.all([
            Teacher.countDocuments(),
            Student.countDocuments({ status: { $ne: 'disabled' } }),
          ]);
          c.usage = { teachers, students };
        } catch {
          c.usage = null;
          c.health = { ...(c.health || {}), ok: false, error: 'Database unreachable' };
        }
      }));
    }

    res.json({ success: true, centers, counts, pagination: { page, limit, total, totalPages } });
  } catch (err) {
    logger.error('❌ Get centers error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers/pending — pending registrations only
router.get('/centers/pending', verifySuperAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const skip  = Math.max(parseInt(req.query.skip)  || 0,   0);
    const [centers, total] = await Promise.all([
      Center.find({ status: 'pending' }).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      Center.countDocuments({ status: 'pending' }),
    ]);
    res.json({ success: true, centers, total, hasMore: skip + centers.length < total });
  } catch (err) {
    logger.error('❌ Get pending centers error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/approve
router.patch('/centers/:id/approve', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id).select('+pendingPasswordHash');
    if (!center) {
      return notFound(res, 'Center not found');
    }
    if (center.status !== 'pending') {
      return res.status(400).json({ success: false, message: `Center is already ${center.status}` });
    }
    if (!center.pendingPasswordHash) {
      // Invited centers go live when their admin accepts the emailed invite
      return badRequest(res, center.invite?.sentAt
        ? 'This center is waiting for its admin to accept the invite. Use "Resend invite" if they lost the email.'
        : 'No pending password hash found for this center');
    }

    // One email = one center admin: don't create a second center for an email in use
    const taken = await centerEmailInUse(center.adminEmail, { excludeId: center._id });
    if (taken && taken.reason !== 'invited' && taken.reason !== 'pending') {
      return res.status(409).json({ success: false, message: `${emailInUseMessage(taken)} Reject this registration or change its email first.` });
    }

    // Create the center's database and admin account (utils/centerActivation.js)
    await activateCenter(center, { passwordHash: center.pendingPasswordHash, approvedBy: req.superAdmin._id.toString() });

    await writeAuditLog({
      action: 'CENTER_APPROVED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName, ip: req.ip,
    });

    // Welcome email to center admin
    try {
      await sendEmail({
        to: center.adminEmail,
        subject: `Your ${config.appName} center is approved!`,
        html: `
          <p>Congratulations! Your center <strong>${escHtml(center.centerName)}</strong> has been approved.</p>
          <p>You can now log in to your admin dashboard at: <a href="${getCenterBaseUrl(center).baseUrl}/admin/login">${getCenterBaseUrl(center).baseUrl}/admin/login</a></p>
          <p>Use your registered email address and the password you set during registration.</p>
          <p>— The ${config.appName} Team</p>
        `,
      });
    } catch (e) {
      logger.error('Approval welcome email failed:', { error: e?.message });
    }

    res.json({ success: true, message: 'Center approved and admin account created', center });
  } catch (err) {
    logger.error('❌ Approve center error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/reject
router.patch('/centers/:id/reject', verifySuperAdmin, strictLimiter, validateCenterAction, async (req, res) => {
  try {
    const { rejectReason } = req.body;
    const center = await Center.findById(req.params.id).select('+pendingPasswordHash');
    if (!center) {
      return notFound(res, 'Center not found');
    }

    center.status       = 'rejected';
    center.rejectedAt   = new Date();
    center.rejectReason = rejectReason || '';
    center.pendingPasswordHash = null;
    await center.save();

    await writeAuditLog({
      action: 'CENTER_REJECTED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { rejectReason }, ip: req.ip,
    });

    try {
      await sendEmail({
        to: center.adminEmail,
        subject: `Update on your ${config.appName} registration`,
        html: `
          <p>Hi,</p>
          <p>Unfortunately, we were unable to approve the registration for <strong>${escHtml(center.centerName)}</strong>.</p>
          ${rejectReason ? `<p><strong>Reason:</strong> ${escHtml(rejectReason)}</p>` : ''}
          <p>If you believe this is a mistake, please contact us.</p>
          <p>— The ${config.appName} Team</p>
        `,
      });
    } catch (e) {
      logger.error('Rejection email failed:', { error: e?.message });
    }

    res.json({ success: true, message: 'Center rejected', center });
  } catch (err) {
    logger.error('❌ Reject center error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/suspend
router.patch('/centers/:id/suspend', verifySuperAdmin, strictLimiter, validateCenterAction, async (req, res) => {
  try {
    const center = await Center.findByIdAndUpdate(
      req.params.id,
      { status: 'suspended' },
      { new: true }
    );
    if (!center) return notFound(res, 'Center not found');

    await invalidateCache(`tenant:slug:${center.slug}`);

    await writeAuditLog({
      action: 'CENTER_SUSPENDED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName, ip: req.ip,
    });

    res.json({ success: true, message: 'Center suspended', center });
  } catch (err) {
    logger.error('❌ Suspend center error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/activate
router.patch('/centers/:id/activate', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findByIdAndUpdate(
      req.params.id,
      { status: 'active' },
      { new: true }
    );
    if (!center) return notFound(res, 'Center not found');

    await invalidateCache(`tenant:slug:${center.slug}`);

    await writeAuditLog({
      action: 'CENTER_ACTIVATED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName, ip: req.ip,
    });

    res.json({ success: true, message: 'Center activated', center });
  } catch (err) {
    logger.error('❌ Activate center error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/stats — platform-wide counts
router.get('/stats', verifySuperAdmin, async (req, res) => {
  try {
    const [total, active, pending, suspended, rejected] = await Promise.all([
      Center.countDocuments(),
      Center.countDocuments({ status: 'active' }),
      Center.countDocuments({ status: 'pending' }),
      Center.countDocuments({ status: 'suspended' }),
      Center.countDocuments({ status: 'rejected' }),
    ]);

    res.json({
      success: true,
      stats: { total, active, pending, suspended, rejected },
    });
  } catch (err) {
    logger.error('❌ Stats error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers/health — per-center teacher/student/booking counts
router.get('/centers/health', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: 'active' })
      .select('_id centerName slug maxTeachers maxStudents')
      .lean();

    const health = await Promise.all(centers.map(async (center) => {
      try {
        const db      = await getDb(center.slug);
        const Teacher = db.models.Teacher || db.model('Teacher', teacherSchema);
        const Student = db.models.Student || db.model('Student', studentSchema);
        const Booking = db.models.Booking || db.model('Booking', bookingSchema);

        const now          = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

        const [teachers, students, bookingsThisMonth, lastBooking] = await Promise.all([
          Teacher.countDocuments(),
          Student.countDocuments({ status: { $ne: 'disabled' } }),
          Booking.countDocuments({ createdAt: { $gte: startOfMonth } }),
          Booking.findOne().sort({ createdAt: -1 }).select('createdAt').lean(),
        ]);

        return {
          _id:              center._id,
          slug:             center.slug,
          teachers,
          students,
          maxTeachers:      center.maxTeachers,
          maxStudents:      center.maxStudents,
          bookingsThisMonth,
          lastActivity:     lastBooking?.createdAt || null,
        };
      } catch {
        return { _id: center._id, slug: center.slug, error: true, teachers: 0, students: 0, bookingsThisMonth: 0, lastActivity: null };
      }
    }));

    res.json({ success: true, health });
  } catch (err) {
    logger.error('❌ Health error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/impersonate/:slug — returns a 10-minute admin token
router.post('/impersonate/:slug', verifySuperAdmin, loginLimiter, validateSlugParam, async (req, res) => {
  try {
    const center = await Center.findOne({ slug: req.params.slug, status: 'active' });
    if (!center) {
      return notFound(res, 'Center not found or inactive');
    }

    const token = jwt.sign(
      {
        ...JWT_STANDARD_CLAIMS,
        // A real ObjectId (the super admin's own id — not a user in this center): routes write
        // req.user.id into ObjectId fields (paidBy, decidedBy, adminRejectedBy…), and the old
        // 'superadmin-impersonation' string made those writes fail mid-action.
        id: req.superAdmin._id.toString(),
        role: 'admin',
        centerId: center.slug,
        isImpersonation: true,
        impersonatedBy: req.superAdmin._id.toString(),
      },
      getCenterSecret(center.slug),
      { expiresIn: '10m' }
    );

    // Whitelist the token in Redis so it can be revoked before natural expiry.
    // One active impersonation per center at a time — issuing a new one replaces the old.
    const sig = token.split('.')[2];
    if (redisClient) {
      try {
        await redisClient.setex(`impers:${center.slug}`, 600, sig);
      } catch (e) {
        logger.warn('Could not register impersonation token in Redis:', { error: e?.message });
      }
    }

    await writeAuditLog({
      action: 'IMPERSONATION_STARTED',
      superAdmin: req.superAdmin,
      targetId: center._id.toString(),
      targetName: center.centerName,
      details: { userAgent: req.headers['user-agent'], tokenSig: sig },
      ip: req.ip,
    });

    res.json({ success: true, token, center: { centerName: center.centerName, slug: center.slug } });
  } catch (err) {
    logger.error('❌ Impersonate error:', { error: err?.message });
    serverError(res);
  }
});

// DELETE /api/super-admin/impersonate/:slug — revoke an active impersonation session early
router.delete('/impersonate/:slug', verifySuperAdmin, strictLimiter, validateSlugParam, async (req, res) => {
  try {
    revokeImpersonationLocally(req.params.slug);
    if (redisClient) {
      try {
        await redisClient.del(`impers:${req.params.slug}`);
      } catch (e) {
        logger.warn('Could not delete impersonation key from Redis:', { error: e?.message });
      }
    }

    await writeAuditLog({
      action: 'IMPERSONATION_REVOKED',
      superAdmin: req.superAdmin,
      targetName: req.params.slug,
      details: { userAgent: req.headers['user-agent'] },
      ip: req.ip,
    });

    res.json({ success: true, message: 'Impersonation session revoked' });
  } catch (err) {
    logger.error('❌ Revoke impersonation error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/plan
router.patch('/centers/:id/plan', verifySuperAdmin, strictLimiter, validateCenterPlan, async (req, res) => {
  try {
    const { plan } = req.body;
    if (!['free', 'basic', 'pro', 'enterprise'].includes(plan)) {
      return badRequest(res, 'Invalid plan value');
    }
    const center = await Center.findByIdAndUpdate(req.params.id, { plan }, { new: true });
    if (!center) return notFound(res, 'Center not found');

    // Plan controls which student types the center can create — apply it now, not after the tenant cache TTL
    await invalidateCache(`tenant:slug:${center.slug}`);
    if (center.customDomain) await invalidateCache(`tenant:domain:${center.customDomain}`);

    await writeAuditLog({
      action: 'CENTER_PLAN_UPDATED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { plan }, ip: req.ip,
    });

    res.json({ success: true, message: 'Plan updated', center });
  } catch (err) {
    logger.error('❌ Update plan error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/features — toggle features on/off for a center
router.patch('/centers/:id/features', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { agora, googleMeet, recording, pronunciation } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    const update = {};
    if (agora         !== undefined) update['features.agora']         = !!agora;
    if (googleMeet    !== undefined) update['features.googleMeet']    = !!googleMeet;
    if (recording     !== undefined) update['features.recording']     = !!recording;
    if (pronunciation !== undefined) update['features.pronunciation'] = !!pronunciation;

    const updated = await Center.findByIdAndUpdate(req.params.id, update, { new: true });

    await writeAuditLog({
      action: 'CENTER_FEATURES_UPDATED', superAdmin: req.superAdmin,
      targetId: req.params.id, targetName: updated.centerName,
      details: update, ip: req.ip,
    });

    res.json({ success: true, message: 'Features updated', features: updated.features });
  } catch (err) {
    logger.error('❌ Update features error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/theme — apply a full theme preset to a center
router.patch('/centers/:id/theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { primaryColor, secondaryColor, fontFamily, borderRadius, shadowStyle, spacing, theme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    await Center.findByIdAndUpdate(req.params.id, {
      'branding.primaryColor':   primaryColor,
      'branding.secondaryColor': secondaryColor,
      'branding.fontFamily':     fontFamily,
      'branding.borderRadius':   borderRadius,
      'branding.shadowStyle':    shadowStyle,
      'branding.spacing':        spacing,
      'branding.theme':          theme,
    });

    res.json({ success: true, message: `Theme "${theme}" applied to ${center.centerName}` });
  } catch (err) {
    logger.error('❌ Apply theme error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/branding
router.patch('/centers/:id/branding', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { primaryColor, secondaryColor, fontFamily, logo, favicon, partnershipText } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    await Center.findByIdAndUpdate(req.params.id, {
      'branding.primaryColor':    primaryColor    !== undefined ? primaryColor    : center.branding.primaryColor,
      'branding.secondaryColor':  secondaryColor  !== undefined ? secondaryColor  : center.branding.secondaryColor,
      'branding.fontFamily':      fontFamily      !== undefined ? fontFamily      : center.branding.fontFamily,
      'branding.logo':            logo            !== undefined ? logo            : center.branding.logo,
      'branding.favicon':         favicon         !== undefined ? favicon         : center.branding.favicon,
      'branding.partnershipText': partnershipText !== undefined ? partnershipText : center.branding.partnershipText,
    });

    res.json({ success: true, message: 'Branding updated' });
  } catch (err) {
    logger.error('❌ Update branding error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/dashboard-themes — list all dashboard theme assignments
router.get('/dashboard-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.dashboardTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.dashboardTheme) {
        assignments[c.branding.dashboardTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Dashboard themes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/dashboard-theme — exclusively assign a dashboard theme
router.patch('/centers/:id/dashboard-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { dashboardTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (dashboardTheme) {
      const conflict = await Center.findOne({
        'branding.dashboardTheme': dashboardTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Dashboard theme "${dashboardTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.dashboardTheme': dashboardTheme || null });

    await writeAuditLog({
      action: 'DASHBOARD_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { dashboardTheme: dashboardTheme || null }, ip: req.ip,
    });

    res.json({ success: true, message: dashboardTheme ? `Dashboard theme "${dashboardTheme}" assigned to ${center.centerName}` : 'Dashboard theme unassigned' });
  } catch (err) {
    logger.error('❌ Dashboard theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/teacher-dashboard-themes — list all teacher dashboard theme assignments
router.get('/teacher-dashboard-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.teacherDashboardTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.teacherDashboardTheme) {
        assignments[c.branding.teacherDashboardTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Teacher dashboard themes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/teacher-dashboard-theme — exclusively assign a teacher dashboard theme
router.patch('/centers/:id/teacher-dashboard-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { teacherDashboardTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (teacherDashboardTheme) {
      const conflict = await Center.findOne({
        'branding.teacherDashboardTheme': teacherDashboardTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Teacher dashboard theme "${teacherDashboardTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.teacherDashboardTheme': teacherDashboardTheme || null });

    await writeAuditLog({
      action: 'TEACHER_DASHBOARD_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { teacherDashboardTheme: teacherDashboardTheme || null }, ip: req.ip,
    });

    res.json({
      success: true,
      message: teacherDashboardTheme
        ? `Teacher dashboard theme "${teacherDashboardTheme}" assigned to ${center.centerName}`
        : 'Teacher dashboard theme unassigned',
    });
  } catch (err) {
    logger.error('❌ Teacher dashboard theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/admin-dashboard-themes — list all admin dashboard theme assignments
router.get('/admin-dashboard-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.adminDashboardTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.adminDashboardTheme) {
        assignments[c.branding.adminDashboardTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Admin dashboard themes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/admin-dashboard-theme — exclusively assign an admin dashboard theme
router.patch('/centers/:id/admin-dashboard-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { adminDashboardTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (adminDashboardTheme) {
      const conflict = await Center.findOne({
        'branding.adminDashboardTheme': adminDashboardTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Admin dashboard theme "${adminDashboardTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.adminDashboardTheme': adminDashboardTheme || null });

    await writeAuditLog({
      action: 'ADMIN_DASHBOARD_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { adminDashboardTheme: adminDashboardTheme || null }, ip: req.ip,
    });

    res.json({
      success: true,
      message: adminDashboardTheme
        ? `Admin dashboard theme "${adminDashboardTheme}" assigned to ${center.centerName}`
        : 'Admin dashboard theme unassigned',
    });
  } catch (err) {
    logger.error('❌ Admin dashboard theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/sub-admin-dashboard-themes — list all sub-admin dashboard theme assignments
router.get('/sub-admin-dashboard-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.subAdminDashboardTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.subAdminDashboardTheme) {
        assignments[c.branding.subAdminDashboardTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Sub-admin dashboard themes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/sub-admin-dashboard-theme — exclusively assign a sub-admin dashboard theme
router.patch('/centers/:id/sub-admin-dashboard-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { subAdminDashboardTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (subAdminDashboardTheme) {
      const conflict = await Center.findOne({
        'branding.subAdminDashboardTheme': subAdminDashboardTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Sub-admin dashboard theme "${subAdminDashboardTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.subAdminDashboardTheme': subAdminDashboardTheme || null });

    await writeAuditLog({
      action: 'SUBADMIN_DASHBOARD_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { subAdminDashboardTheme: subAdminDashboardTheme || null }, ip: req.ip,
    });

    res.json({
      success: true,
      message: subAdminDashboardTheme
        ? `Sub-admin dashboard theme "${subAdminDashboardTheme}" assigned to ${center.centerName}`
        : 'Sub-admin dashboard theme unassigned',
    });
  } catch (err) {
    logger.error('❌ Sub-admin dashboard theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/login-themes — list all login theme assignments
router.get('/login-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.loginTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.loginTheme) {
        assignments[c.branding.loginTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Login themes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/login-theme — exclusively assign a login theme
router.patch('/centers/:id/login-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { loginTheme } = req.body;   // null to unassign
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (loginTheme) {
      const conflict = await Center.findOne({
        'branding.loginTheme': loginTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Theme "${loginTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.loginTheme': loginTheme || null });

    await writeAuditLog({
      action: 'LOGIN_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { loginTheme: loginTheme || null }, ip: req.ip,
    });

    res.json({ success: true, message: loginTheme ? `Login theme "${loginTheme}" assigned to ${center.centerName}` : 'Login theme unassigned' });
  } catch (err) {
    logger.error('❌ Login theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/teacher-login-themes — list all teacher login theme assignments
router.get('/teacher-login-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.teacherLoginTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.teacherLoginTheme) {
        assignments[c.branding.teacherLoginTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Teacher login themes fetch error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/teacher-login-theme — exclusively assign a teacher login theme
router.patch('/centers/:id/teacher-login-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { teacherLoginTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (teacherLoginTheme) {
      const conflict = await Center.findOne({
        'branding.teacherLoginTheme': teacherLoginTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Theme "${teacherLoginTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.teacherLoginTheme': teacherLoginTheme || null });

    await writeAuditLog({
      action: 'TEACHER_LOGIN_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { teacherLoginTheme: teacherLoginTheme || null }, ip: req.ip,
    });

    res.json({ success: true, message: teacherLoginTheme ? `Teacher login theme "${teacherLoginTheme}" assigned to ${center.centerName}` : 'Teacher login theme unassigned' });
  } catch (err) {
    logger.error('❌ Teacher login theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// GET  /api/super-admin/admin-login-themes — list all admin login theme assignments
router.get('/admin-login-themes', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: { $ne: 'deleted' } })
      .select('centerName slug branding.adminLoginTheme').lean();
    const assignments = {};
    centers.forEach(c => {
      if (c.branding?.adminLoginTheme) {
        assignments[c.branding.adminLoginTheme] = { id: c._id, name: c.centerName, slug: c.slug };
      }
    });
    res.json({ success: true, assignments });
  } catch (err) {
    logger.error('❌ Admin login themes fetch error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/admin-login-theme — exclusively assign an admin login theme
router.patch('/centers/:id/admin-login-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { adminLoginTheme } = req.body;
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    if (adminLoginTheme) {
      const conflict = await Center.findOne({
        'branding.adminLoginTheme': adminLoginTheme,
        _id: { $ne: req.params.id },
        status: { $ne: 'deleted' },
      });
      if (conflict) {
        return res.status(409).json({
          success: false,
          message: `Theme "${adminLoginTheme}" is already assigned to ${conflict.centerName}`,
        });
      }
    }

    await Center.findByIdAndUpdate(req.params.id, { 'branding.adminLoginTheme': adminLoginTheme || null });

    await writeAuditLog({
      action: 'ADMIN_LOGIN_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { adminLoginTheme: adminLoginTheme || null }, ip: req.ip,
    });

    res.json({ success: true, message: adminLoginTheme ? `Admin login theme "${adminLoginTheme}" assigned to ${center.centerName}` : 'Admin login theme unassigned' });
  } catch (err) {
    logger.error('❌ Admin login theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/classroom-theme — assign classroom theme (non-exclusive)
router.patch('/centers/:id/classroom-theme', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { classroomTheme } = req.body;   // null to unassign
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    await Center.findByIdAndUpdate(req.params.id, { 'branding.classroomTheme': classroomTheme || null });

    // Bust the tenant cache so the next branding fetch returns the new theme immediately
    await invalidateCache(`tenant:slug:${center.slug}`);
    if (center.customDomain && center.domainVerified) {
      await invalidateCache(`tenant:domain:${center.customDomain}`);
    }

    await writeAuditLog({
      action: 'CLASSROOM_THEME_ASSIGNED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { classroomTheme: classroomTheme || null }, ip: req.ip,
    });

    res.json({
      success: true,
      message: classroomTheme
        ? `Classroom theme "${classroomTheme}" assigned to ${center.centerName}`
        : 'Classroom theme unassigned (using default)',
    });
  } catch (err) {
    logger.error('❌ Classroom theme assign error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/send-otp — email OTP to verify admin email before center creation
router.post('/send-otp', verifySuperAdmin, emailLimiter, validateOtpSend, async (req, res) => {
  try {
    const { adminEmail } = req.body;
    if (!adminEmail?.trim()) {
      return badRequest(res, 'adminEmail is required');
    }

    const code = String(crypto.randomInt(100000, 1000000));
    await storeOtp(adminEmail, code);

    await sendEmail({
      to: adminEmail,
      subject: `${config.appName} — Email Verification Code`,
      html: `
        <p>Hello,</p>
        <p>Your verification code for center registration is:</p>
        <h2 style="letter-spacing:4px;color:#d97706;">${code}</h2>
        <p>This code expires in <strong>10 minutes</strong>.</p>
        <p>If you did not request this, please ignore this email.</p>
        <p>— The ${config.appName} Team</p>
      `,
    });

    res.json({ success: true, message: 'OTP sent to ' + adminEmail });
  } catch (err) {
    logger.error('❌ Send OTP error:', { error: err?.message });
    res.status(500).json({ success: false, message: 'Failed to send OTP' });
  }
});

// POST /api/super-admin/verify-otp — confirm OTP code
router.post('/verify-otp', verifySuperAdmin, validateOtpVerify, async (req, res) => {
  try {
    const { adminEmail, code } = req.body;
    if (!adminEmail || !code) {
      return badRequest(res, 'adminEmail and code are required');
    }

    const stored = await getOtp(adminEmail);
    if (!stored) {
      return badRequest(res, 'No OTP found for this email. Please request a new code.');
    }
    if (stored !== String(code).trim()) {
      return badRequest(res, 'Incorrect code. Please try again.');
    }

    await deleteOtp(adminEmail);
    res.json({ success: true, message: 'Email verified' });
  } catch (err) {
    logger.error('❌ Verify OTP error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers/domains — all centers with custom domain info
router.get('/centers/domains', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find(
      { customDomain: { $exists: true, $ne: null } },
      'centerName slug customDomain domainVerified domainRequestedAt domainVerifiedAt plan status'
    ).sort({ domainRequestedAt: -1 });
    res.json({ success: true, centers });
  } catch (err) {
    logger.error('❌ Get domains error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/verify-domain — run DNS check and mark verified
router.patch('/centers/:id/verify-domain', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');
    if (!center.customDomain) {
      return badRequest(res, 'No custom domain set for this center');
    }
    if (!config.serverIp) {
      return res.status(500).json({ success: false, message: 'SERVER_IP not configured on this server' });
    }

    const dnsOk = await verifyDomainDns(center.customDomain, config.serverIp);
    if (!dnsOk) {
      return res.status(422).json({
        success: false,
        message: `DNS A record for ${center.customDomain} does not point to ${config.serverIp}. DNS may still be propagating.`,
      });
    }

    await Center.findByIdAndUpdate(req.params.id, {
      domainVerified:  true,
      domainVerifiedAt: new Date(),
      domainVerifiedBy: req.superAdmin._id.toString(),
    });

    // Bust CORS + tenant caches so the domain is immediately allowed
    // without waiting for the cached denied result to expire.
    await invalidateCache(`cors:${center.customDomain}`, `tenant:domain:${center.customDomain}`);

    await writeAuditLog({
      action: 'DOMAIN_VERIFIED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { domain: center.customDomain }, ip: req.ip,
    });

    res.json({ success: true, message: `Domain ${center.customDomain} verified successfully` });
  } catch (err) {
    logger.error('❌ Verify domain error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/remove-domain — remove custom domain
router.patch('/centers/:id/remove-domain', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    await Center.findByIdAndUpdate(req.params.id, {
      $unset: {
        customDomain:       '',
        domainVerified:     '',
        domainRequestedAt:  '',
        domainVerifiedAt:   '',
        domainVerifiedBy:   '',
        domainInstructions: '',
      },
    });

    // Bust CORS + tenant caches so the domain is immediately denied
    // without waiting for the cached allowed result to expire.
    if (center.customDomain) await invalidateCache(`cors:${center.customDomain}`, `tenant:domain:${center.customDomain}`);

    await writeAuditLog({
      action: 'DOMAIN_REMOVED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { domain: center.customDomain }, ip: req.ip,
    });

    res.json({ success: true, message: 'Custom domain removed' });
  } catch (err) {
    logger.error('❌ Remove domain error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers/deleted — centers in soft-delete waiting period
router.get('/centers/deleted', verifySuperAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const skip  = Math.max(parseInt(req.query.skip)  || 0,   0);
    const [centers, total] = await Promise.all([
      Center.find({ status: 'deleted' }).select('-pendingPasswordHash').sort({ deletedAt: -1 }).skip(skip).limit(limit).lean(),
      Center.countDocuments({ status: 'deleted' }),
    ]);
    res.json({ success: true, centers, total, hasMore: skip + centers.length < total });
  } catch (err) {
    logger.error('❌ Get deleted centers error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/soft-delete — mark for deletion in 7 days + email admin
router.patch('/centers/:id/soft-delete', verifySuperAdmin, strictLimiter, validateCenterAction, async (req, res) => {
  try {
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');
    if (center.status === 'deleted') {
      return badRequest(res, 'Center is already scheduled for deletion');
    }

    const deletedAt           = new Date();
    const scheduledDeletionAt = new Date(deletedAt.getTime() + 7 * 24 * 60 * 60 * 1000); // +7 days

    await Center.findByIdAndUpdate(req.params.id, {
      status:              'deleted',
      deletedAt,
      scheduledDeletionAt,
      deletedBy:           req.superAdmin._id.toString(),
    });

    await invalidateCache(`tenant:slug:${center.slug}`);

    // Send warning email to center admin — non-blocking
    try {
      await sendCenterDeletionWarningEmail(center, scheduledDeletionAt, config.emailFrom);
    } catch (e) {
      logger.error('Deletion warning email failed:', { error: e?.message });
    }

    await writeAuditLog({
      action: 'CENTER_SOFT_DELETED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { scheduledDeletionAt }, ip: req.ip,
    });

    res.json({ success: true, message: 'Center scheduled for deletion in 7 days. Warning email sent.', scheduledDeletionAt });
  } catch (err) {
    logger.error('❌ Soft delete error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/restore — bring a soft-deleted center back to active
router.patch('/centers/:id/restore', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');
    if (center.status !== 'deleted') {
      return badRequest(res, 'Center is not in deleted state');
    }

    await Center.findByIdAndUpdate(req.params.id, {
      status:              'active',
      $unset: { deletedAt: '', scheduledDeletionAt: '', deletedBy: '' },
    });

    await invalidateCache(`tenant:slug:${center.slug}`);

    // Notify center admin that their account has been restored
    try {
      await sendEmail({
        to:      center.adminEmail,
        subject: `✅ Your ${config.appName} center has been restored`,
        html: `
          <p>Hi,</p>
          <p>Great news! Your center <strong>${escHtml(center.centerName)}</strong> has been restored and is now active again.</p>
          <p>You can log in to your admin dashboard immediately.</p>
          <p>— The ${config.appName} Team</p>
        `,
      });
    } catch (e) {
      logger.error('Restore email failed:', { error: e?.message });
    }

    await writeAuditLog({
      action: 'CENTER_RESTORED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName, ip: req.ip,
    });

    res.json({ success: true, message: 'Center restored to active' });
  } catch (err) {
    logger.error('❌ Restore center error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/usage — per-center Agora minutes summary (accurate, from AgoraSession)
// Returns thisMonth, lastMonth, and allTime totals for each center that has usage.
router.get('/usage', verifySuperAdmin, async (req, res) => {
  try {
    const now       = new Date();
    const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const lastDate  = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const lastMonth = `${lastDate.getFullYear()}-${String(lastDate.getMonth() + 1).padStart(2, '0')}`;

    // Auto-abandon sessions that have been active for > 4 hours (browser crash / missed end)
    // Duration is calculated from startedAt so these minutes are not lost.
    const fourHoursAgo  = new Date(Date.now() - 4 * 60 * 60 * 1000);
    const staleSessions = await AgoraSession.find({
      status: 'active', startedAt: { $lt: fourHoursAgo },
    }).lean();

    if (staleSessions.length > 0) {
      const abandonTime = new Date();
      await Promise.all(staleSessions.map(s => {
        const durationSeconds = Math.max(0, Math.floor((abandonTime - s.startedAt) / 1000));
        const durationMinutes = durationSeconds > 0 ? Math.ceil(durationSeconds / 60) : 0;
        return AgoraSession.findByIdAndUpdate(s._id, {
          $set: { status: 'abandoned', endedAt: abandonTime, durationSeconds, durationMinutes },
        });
      }));
    }

    // All-time totals grouped by center (completed + abandoned — both have real duration)
    const allTime = await AgoraSession.aggregate([
      { $match: { status: { $in: ['completed', 'abandoned'] } } },
      { $group: {
        _id:          '$centerId',
        centerName:   { $last: '$centerName' },
        totalMinutes: { $sum: '$durationMinutes' },
        sessions:     { $sum: 1 },
      }},
      { $sort: { totalMinutes: -1 } },
    ]);

    // This month totals (completed + abandoned)
    const thisMonthData = await AgoraSession.aggregate([
      { $match: { status: { $in: ['completed', 'abandoned'] }, month: thisMonth } },
      { $group: { _id: '$centerId', minutes: { $sum: '$durationMinutes' } } },
    ]);

    // Last month totals (completed + abandoned)
    const lastMonthData = await AgoraSession.aggregate([
      { $match: { status: { $in: ['completed', 'abandoned'] }, month: lastMonth } },
      { $group: { _id: '$centerId', minutes: { $sum: '$durationMinutes' } } },
    ]);

    // Count of currently active sessions per center
    const activeSessions = await AgoraSession.aggregate([
      { $match: { status: 'active' } },
      { $group: { _id: '$centerId', active: { $sum: 1 } } },
    ]);

    const thisMonthMap  = Object.fromEntries(thisMonthData.map(r => [r._id, r.minutes]));
    const lastMonthMap  = Object.fromEntries(lastMonthData.map(r => [r._id, r.minutes]));
    const activeMap     = Object.fromEntries(activeSessions.map(r => [r._id, r.active]));

    const summary = allTime.map(c => ({
      centerId:         c._id,
      centerName:       c.centerName,
      totalMinutes:     c.totalMinutes,
      sessions:         c.sessions,
      thisMonthMinutes: thisMonthMap[c._id] || 0,
      lastMonthMinutes: lastMonthMap[c._id] || 0,
      activeSessions:   activeMap[c._id] || 0,
    }));

    // Also include centers with active-only sessions (no completed yet)
    for (const [centerId, active] of Object.entries(activeMap)) {
      if (!summary.find(s => s.centerId === centerId)) {
        const sess = await AgoraSession.findOne({ centerId, status: 'active' }).lean();
        if (sess) summary.push({
          centerId,
          centerName:       sess.centerName,
          totalMinutes:     0,
          sessions:         0,
          thisMonthMinutes: 0,
          lastMonthMinutes: 0,
          activeSessions:   active,
        });
      }
    }

    res.json({ success: true, summary, thisMonth, lastMonth });
  } catch (err) {
    logger.error('❌ Usage summary error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/usage/:centerId — session-level detail for one center
// Query params: ?month=2026-03 (optional, defaults to current month)
router.get('/usage/:centerId', verifySuperAdmin, async (req, res) => {
  try {
    const { centerId } = req.params;
    const now          = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const month        = req.query.month || defaultMonth;

    const sessions = await AgoraSession.find({ centerId, month })
      .sort({ startedAt: -1 })
      .limit(200)
      .lean();

    const completedSessions = sessions.filter(s => s.status === 'completed' || s.status === 'abandoned');
    const totalMinutes = completedSessions.reduce((sum, s) => sum + s.durationMinutes, 0);

    res.json({ success: true, sessions, totalMinutes, month, centerId });
  } catch (err) {
    logger.error('❌ Center usage detail error:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/migrate-legacy-usage
// One-time idempotent migration: converts AgoraUsage (legacy /log endpoint) records
// into AgoraSession records so they appear in the usage dashboard.
// Safe to run multiple times — already-migrated records are skipped.
router.post('/migrate-legacy-usage', verifySuperAdmin, strictLimiter, async (req, res) => {
  try {
    const legacyRecords = await AgoraUsage.find({}).lean();
    let migrated = 0, skipped = 0;

    for (const r of legacyRecords) {
      const bookingId = r.bookingId ? `legacy-${r.bookingId}` : `legacy-usage-${r._id}`;
      const exists    = await AgoraSession.findOne({ bookingId }).lean();
      if (exists) { skipped++; continue; }

      const endedAt   = r.sessionDate || r.createdAt || new Date();
      const startedAt = new Date(endedAt.getTime() - (r.durationMinutes || 0) * 60 * 1000);

      await AgoraSession.create({
        bookingId,
        centerId:        r.centerId,
        centerName:      r.centerName,
        channelName:     r.channelName || null,
        startedAt,
        endedAt,
        durationSeconds: (r.durationMinutes || 0) * 60,
        durationMinutes: r.durationMinutes || 0,
        status:          'completed',
        month:           r.month,
      });
      migrated++;
    }

    res.json({ success: true, migrated, skipped, total: legacyRecords.length });
  } catch (err) {
    logger.error('❌ Legacy usage migration error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/limits — update seat limits (-1 = unlimited)
router.patch('/centers/:id/limits', verifySuperAdmin, strictLimiter, validateCenterLimits, async (req, res) => {
  try {
    const { maxTeachers, maxStudents } = req.body;
    const update = {};

    if (maxTeachers !== undefined) {
      const v = Number(maxTeachers);
      if (isNaN(v) || (v !== -1 && v < 1))
        return badRequest(res, 'maxTeachers must be -1 (unlimited) or ≥ 1');
      update.maxTeachers = v;
    }
    if (maxStudents !== undefined) {
      const v = Number(maxStudents);
      if (isNaN(v) || (v !== -1 && v < 1))
        return badRequest(res, 'maxStudents must be -1 (unlimited) or ≥ 1');
      update.maxStudents = v;
    }

    const center = await Center.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!center) return notFound(res, 'Center not found');

    await writeAuditLog({
      action: 'CENTER_LIMITS_UPDATED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: update, ip: req.ip,
    });

    res.json({ success: true, maxTeachers: center.maxTeachers, maxStudents: center.maxStudents });
  } catch (err) {
    logger.error('❌ Update limits error:', { error: err?.message });
    serverError(res);
  }
});

const broadcastThemes = {
  "classic": [
    "Announcement",
    "",
    "#265446"
  ],
  "christmas": [
    "Merry Christmas",
    "🔔",
    "#a32232"
  ],
  "newYear": [
    "Happy New Year",
    "🎆",
    "#233768"
  ],
  "lunar": [
    "Happy Lunar New Year",
    "🏮",
    "#a33424"
  ],
  "eid": [
    "Eid Mubarak",
    "🌙",
    "#176452"
  ],
  "diwali": [
    "Happy Diwali",
    "🪔",
    "#793562"
  ],
  "easter": [
    "Happy Easter",
    "🌷",
    "#714d80"
  ]
};
const activeTeachers = { status: 'active', ownerId: { $ne: null } };
router.get('/broadcast/options', verifySuperAdmin, async (_req, res) => {
  try {
    const teachers = await TeacherWorkspace.find(activeTeachers).select('name email').sort({ name: 1 }).lean();
    res.json({ teachers, themes: broadcastThemes });
  } catch { serverError(res); }
});
// POST /api/super-admin/broadcast — email all active centers, or a specific one
const maxAnnouncementImages = 8;
const announcementUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: maxAnnouncementImages, fileSize: 3 * 1024 * 1024, fields: 8, parts: maxAnnouncementImages + 9, fieldSize: 50000 },
}).array('images', maxAnnouncementImages);

router.post('/broadcast', verifySuperAdmin, emailLimiter, (req, res, next) =>
  announcementUpload(req, res, err => err ? badRequest(res, `Choose up to ${maxAnnouncementImages} images, at most 3 MB each.`) : next()), validateBroadcast, async (req, res) => {
  try {
    const { subject, message, centerId, teacherId, audience = 'centers', template = 'classic' } = req.body;
    if (!['teachers', 'centers'].includes(audience) || !Object.hasOwn(broadcastThemes, template))
      return badRequest(res, 'Invalid announcement options');
    const validId = id => typeof id === 'string' && /^[a-f0-9]{24}$/i.test(id);
    if ((teacherId !== undefined && (audience !== 'teachers' || !validId(teacherId))) ||
        (centerId !== undefined && (audience !== 'centers' || !validId(centerId))))
      return badRequest(res, 'Invalid recipient');
    const recipients = audience === 'teachers'
      ? await TeacherWorkspace.find({ ...activeTeachers, ...(teacherId && { _id: teacherId }) }).select('name email').lean()
      : (await Center.find({ status: 'active', ...(centerId && { _id: centerId }) }).select('centerName adminEmail').lean())
        .map(c => ({ name: c.centerName + ' Admin', email: c.adminEmail }));
    if (!recipients.length) return badRequest(res, 'No active recipients found');
    const attachments = [];
    if (req.files?.length) {
      const { default: sharp } = await import('sharp');
      try {
        for (const file of req.files) {
          const image = sharp(file.buffer, { limitInputPixels: 24000000 });
          const { format } = await image.metadata();
          if (!['jpeg', 'png', 'webp'].includes(format)) throw new Error('Unsupported image');
          const content = await image.rotate().resize({ width: 1200, height: 1600, fit: 'inside', withoutEnlargement: true })
            .flatten({ background: '#fff' }).jpeg({ quality: 85 }).toBuffer();
          attachments.push({ filename: 'announcement-' + (attachments.length + 1) + '.jpg', content,
            contentType: 'image/jpeg', cid: crypto.randomUUID() + '@announcement', contentDisposition: 'inline' });
        }
      } catch { return badRequest(res, 'Use a readable JPG, PNG or WebP image under 24 megapixels.'); }
    }
    const gallery = attachments.map((a, i) =>
      `<p><img src="cid:${a.cid}" alt="Announcement image ${i + 1}" width="520" style="display:block;width:100%;max-width:520px;height:auto"></p>`
    ).join('');
    const [heading, symbol, color] = broadcastThemes[template];
    // Fill the inbox snippet with invisible spacing before the visible banner.
    const previewPadding = '&zwnj;&nbsp;'.repeat(160);
    let sent = 0, failed = 0;
    for (let offset = 0; offset < recipients.length; offset += 10) {
      await Promise.all(recipients.slice(offset, offset + 10).map(async recipient => {
        try {
          const delivery = await sendEmail({
            centerName: 'Team Clemify',
            to: recipient.email, subject: subject.trim(), attachments,
            html: `<!doctype html><html lang="en"><body style="margin:0;padding:16px;background:#f3f5f4">
              <div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all">${previewPadding}</div>
              <table role="presentation" align="center" width="100%" cellspacing="0" cellpadding="0" style="max-width:580px;background:#fff;border:1px solid #dbe2df;border-radius:12px;font:16px/1.6 Arial,sans-serif;color:#24332e">
                <tr><td bgcolor="${color}" style="padding:20px 24px;border-radius:12px 12px 0 0;color:#fff">
                  <div style="font:600 13px Arial,sans-serif;letter-spacing:.5px">Team Clemify</div>
                  <div style="margin-top:12px;border-top:1px solid #ffffff55;padding-top:10px;font:600 24px Georgia,serif">${symbol ? symbol + ' ' : ''}${heading}</div>
                </td></tr>
                <tr><td style="padding:20px 24px"><p style="margin-top:0">Dear ${escHtml(recipient.name)},</p>
                  <p>${escHtml(message.trim()).replace(/\r?\n/g, '<br>')}</p>${gallery}<p>Team Clemify</p>
                </td></tr>
              </table></body></html>`,
          });
          if (delivery?.success && !delivery.skipped) sent++;
          else failed++;
        } catch { failed++; }
      }));
    }
    await writeAuditLog({
      action: 'BROADCAST_SENT', superAdmin: req.superAdmin,
      details: { subject: subject.trim(), sent, failed, total: recipients.length, audience, template, recipientId: teacherId || centerId || 'all' }, ip: req.ip,
    });

    res.json({ success: true, sent, failed, total: recipients.length });
  } catch (err) {
    logger.error('❌ Broadcast error:', { error: err?.message });
    serverError(res);
  }
});

// ── GET /api/super-admin/chat-credits  — all centers' credit balances ─────────
router.get('/chat-credits', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: 'active' })
      .select('centerName slug adminEmail plan chatCredits')
      .lean();

    const data = centers.map(c => ({
      _id:            c._id,
      centerName:     c.centerName,
      slug:           c.slug,
      adminEmail:     c.adminEmail,
      plan:           c.plan,
      balance:        c.chatCredits?.balance        ?? 0,
      totalAllocated: c.chatCredits?.totalAllocated ?? 0,
      used:           (c.chatCredits?.totalAllocated ?? 0) - (c.chatCredits?.balance ?? 0),
      log:            (c.chatCredits?.log || []).slice(-10).reverse(), // last 10, newest first
    }));

    // Summary totals
    const totalBalance   = data.reduce((n, c) => n + c.balance, 0);
    const totalAllocated = data.reduce((n, c) => n + c.totalAllocated, 0);
    const totalUsed      = data.reduce((n, c) => n + c.used, 0);

    res.json({ success: true, centers: data, totals: { totalBalance, totalAllocated, totalUsed } });
  } catch (err) {
    logger.error('Chat credits list error:', { error: err?.message });
    serverError(res);
  }
});

// ── POST /api/super-admin/chat-credits/:centerId  — allocate credits ──────────
router.post('/chat-credits/:centerId', verifySuperAdmin, strictLimiter, validateChatCredits, async (req, res) => {
  try {
    const { amount, note } = req.body;
    if (!amount || typeof amount !== 'number' || amount < 1 || amount > 100000) {
      return badRequest(res, 'amount must be a number between 1 and 100,000');
    }

    const center = await Center.findById(req.params.centerId);
    if (!center || center.status !== 'active') {
      return notFound(res, 'Center not found or inactive');
    }

    const logEntry = {
      amount,
      note:      note || 'Allocated by super admin',
      by:        req.user?.username || 'superadmin',
      createdAt: new Date(),
    };

    // Cap log at 50 entries
    const currentLog = center.chatCredits?.log || [];
    const trimmedLog = currentLog.length >= 50
      ? currentLog.slice(-49)
      : currentLog;

    await Center.findByIdAndUpdate(center._id, {
      $inc: {
        'chatCredits.balance':        amount,
        'chatCredits.totalAllocated': amount,
      },
      $set: {
        'chatCredits.log': [...trimmedLog, logEntry],
      },
    });

    const updated = await Center.findById(center._id).select('chatCredits centerName').lean();

    await writeAuditLog({
      action: 'CHAT_CREDITS_ALLOCATED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName,
      details: { amount, note }, ip: req.ip,
    });

    res.json({
      success:  true,
      message:  `${amount} credits allocated to ${center.centerName}`,
      balance:  updated.chatCredits.balance,
      totalAllocated: updated.chatCredits.totalAllocated,
    });
  } catch (err) {
    logger.error('Allocate chat credits error:', { error: err?.message });
    serverError(res);
  }
});

// ── GET /api/super-admin/pronunciation-credits  — all centers' balances ───────
router.get('/pronunciation-credits', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: 'active' })
      .select('centerName slug adminEmail plan pronunciationCredits')
      .lean();

    const data = centers.map(c => ({
      _id:            c._id,
      centerName:     c.centerName,
      slug:           c.slug,
      adminEmail:     c.adminEmail,
      plan:           c.plan,
      balance:        c.pronunciationCredits?.balance        ?? 0,
      totalAllocated: c.pronunciationCredits?.totalAllocated ?? 0,
      used:           (c.pronunciationCredits?.totalAllocated ?? 0) - (c.pronunciationCredits?.balance ?? 0),
      log:            (c.pronunciationCredits?.log || []).slice(-10).reverse(),
    }));

    const totalBalance   = data.reduce((n, c) => n + c.balance, 0);
    const totalAllocated = data.reduce((n, c) => n + c.totalAllocated, 0);
    const totalUsed      = data.reduce((n, c) => n + c.used, 0);

    res.json({ success: true, centers: data, totals: { totalBalance, totalAllocated, totalUsed } });
  } catch (err) {
    logger.error('Pronunciation credits list error:', { error: err?.message });
    serverError(res);
  }
});

// ── POST /api/super-admin/pronunciation-credits/:centerId  — allocate ─────────
router.post('/pronunciation-credits/:centerId', verifySuperAdmin, async (req, res) => {
  try {
    const { amount, note } = req.body;
    if (!amount || typeof amount !== 'number' || amount < 1 || amount > 100000) {
      return badRequest(res, 'amount must be a number between 1 and 100,000');
    }

    const center = await Center.findById(req.params.centerId);
    if (!center || center.status !== 'active') return notFound(res, 'Center not found or inactive');

    const logEntry = {
      amount,
      note:      note || 'Allocated by super admin',
      by:        req.user?.username || 'superadmin',
      createdAt: new Date(),
    };

    const currentLog = center.pronunciationCredits?.log || [];
    const trimmedLog = currentLog.length >= 50 ? currentLog.slice(-49) : currentLog;

    await Center.findByIdAndUpdate(center._id, {
      $inc: {
        'pronunciationCredits.balance':        amount,
        'pronunciationCredits.totalAllocated': amount,
      },
      $set: { 'pronunciationCredits.log': [...trimmedLog, logEntry] },
    });

    const updated = await Center.findById(center._id).select('pronunciationCredits centerName').lean();

    res.json({
      success:        true,
      message:        `${amount} pronunciation credits allocated to ${center.centerName}`,
      balance:        updated.pronunciationCredits.balance,
      totalAllocated: updated.pronunciationCredits.totalAllocated,
    });
  } catch (err) {
    logger.error('Allocate pronunciation credits error:', { error: err?.message });
    serverError(res);
  }
});

// ── GET /api/super-admin/ai-credits  — teacher AI tool budgets (Word Squad questions) ──
router.get('/ai-credits', verifySuperAdmin, async (req, res) => {
  try {
    const centers = await Center.find({ status: 'active' }).select('centerName slug adminEmail plan aiCredits').lean();
    const data = centers.map(c => ({
      _id: c._id, centerName: c.centerName, slug: c.slug, adminEmail: c.adminEmail, plan: c.plan,
      balance: c.aiCredits?.balance ?? 0,
      totalAllocated: c.aiCredits?.totalAllocated ?? 0,
      used: (c.aiCredits?.totalAllocated ?? 0) - (c.aiCredits?.balance ?? 0),
      log: (c.aiCredits?.log || []).slice(-10).reverse(),
    }));
    const totals = {
      totalBalance: data.reduce((n, c) => n + c.balance, 0),
      totalAllocated: data.reduce((n, c) => n + c.totalAllocated, 0),
      totalUsed: data.reduce((n, c) => n + c.used, 0),
    };
    res.json({ success: true, centers: data, totals });
  } catch (err) {
    logger.error('AI credits list error:', { error: err?.message });
    serverError(res);
  }
});

// ── POST /api/super-admin/ai-credits/:centerId  — allocate ────────────────────
router.post('/ai-credits/:centerId', verifySuperAdmin, strictLimiter, validateParamMongoId('centerId'), async (req, res) => {
  try {
    const { amount, note } = req.body;
    if (!amount || typeof amount !== 'number' || !Number.isInteger(amount) || amount < 1 || amount > 100000) {
      return badRequest(res, 'amount must be a whole number between 1 and 100,000');
    }
    const center = await Center.findById(req.params.centerId);
    if (!center || center.status !== 'active') return notFound(res, 'Center not found or inactive');
    const logEntry = { amount, note: String(note || 'Allocated by super admin').slice(0, 200), by: req.user?.username || 'superadmin', createdAt: new Date() };
    const updated = await Center.findByIdAndUpdate(center._id, {
      $inc: { 'aiCredits.balance': amount, 'aiCredits.totalAllocated': amount },
      $push: { 'aiCredits.log': { $each: [logEntry], $slice: -50 } },
    }, { new: true }).select('aiCredits centerName').lean();
    await writeAuditLog({
      action: 'AI_CREDITS_ALLOCATED', superAdmin: req.superAdmin,
      targetId: center._id.toString(), targetName: center.centerName, details: { amount, note }, ip: req.ip,
    });
    res.json({
      success: true, message: `${amount} AI credits allocated to ${center.centerName}`,
      balance: updated.aiCredits.balance, totalAllocated: updated.aiCredits.totalAllocated,
    });
  } catch (err) {
    logger.error('Allocate AI credits error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/centers/:id/people — active teachers + students for one center
router.get('/centers/:id/people', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    // One page of teachers or students (?type=teachers|students&page&limit&q),
    // plus how many of each the center has.
    const db      = await getDb(center.slug);
    const Teacher = db.models.Teacher || db.model('Teacher', teacherSchema);
    const Student = db.models.Student || db.model('Student', studentSchema);
    const type    = req.query.type === 'students' ? 'students' : 'teachers';
    const limit   = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
    let page      = Math.max(parseInt(req.query.page) || 1, 1);
    const ACTIVE  = { $or: [{ active: true }, { status: 'active' }] };

    const q = String(req.query.q || '').trim().slice(0, 60);
    const search = (codeField) => {
      if (!q) return ACTIVE;
      const re = new RegExp(escapeRegex(q), 'i');
      const or = [{ firstName: re }, { lastName: re }, { email: re }, { [codeField]: re }];
      const parts = q.split(/\s+/);
      if (parts.length > 1) or.push({ firstName: new RegExp(escapeRegex(parts[0]), 'i'), lastName: new RegExp(escapeRegex(parts.slice(1).join(' ')), 'i') });
      return { $and: [ACTIVE, { $or: or }] };
    };
    const Model = type === 'teachers' ? Teacher : Student;
    const filter = type === 'teachers' ? search('teacherCode') : search('studentId');

    const [teacherCount, studentCount, total] = await Promise.all([
      Teacher.countDocuments(ACTIVE),
      Student.countDocuments(ACTIVE),
      Model.countDocuments(filter),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    page = Math.min(page, totalPages);

    const rows = await Model.find(filter)
      .select(type === 'teachers'
        ? 'firstName lastName email teacherCode continent specializations lessonsCompleted createdAt'
        : 'firstName lastName email studentId country classCredits isManaged createdAt')
      .sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean();

    const items = rows.map(p => type === 'teachers'
      ? {
          _id: p._id, code: p.teacherCode || null,
          name: `${p.firstName || ''} ${p.lastName || ''}`.trim() || p.email,
          email: p.email, continent: p.continent || '',
          specializations: p.specializations || [], lessonsCompleted: p.lessonsCompleted || 0, joinedAt: p.createdAt,
        }
      : {
          _id: p._id, code: p.studentId || null,
          name: `${p.firstName || ''} ${p.lastName || ''}`.trim() || p.email,
          email: p.email, country: p.country || '', classes: p.classCredits || 0, isManaged: !!p.isManaged, joinedAt: p.createdAt,
        });

    res.json({
      success: true,
      data: {
        centerName: center.centerName,
        counts: { teachers: teacherCount, students: studentCount },
        type, items,
        pagination: { page, limit, total, totalPages },
      },
    });
  } catch (err) {
    logger.error('❌ People error:', { error: err?.message });
    serverError(res);
  }
});

// GET /api/super-admin/classes — completed bookings across centers with optional date + center filter
// Query: from (ISO date), to (ISO date), centerId (optional – single center)
router.get('/classes', verifySuperAdmin, async (req, res) => {
  try {
    const { from, to } = req.query;
    const centerId = req.query.centerId || req.query.center; // the dashboard sends ?center=

    let targetCenters = await Center.find({ status: 'active' })
      .select('_id centerName slug').lean();

    if (centerId) {
      targetCenters = targetCenters.filter(c => c._id.toString() === centerId);
    }

    const dateFilter = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) {
      const toDate = new Date(to);
      toDate.setHours(23, 59, 59, 999);
      dateFilter.$lte = toDate;
    }

    const results = await Promise.all(targetCenters.map(async (center) => {
      try {
        const db      = await getDb(center.slug);
        const Booking = db.models.Booking || db.model('Booking', bookingSchema);
        const Teacher = db.models.Teacher || db.model('Teacher', teacherSchema);
        const Student = db.models.Student || db.model('Student', studentSchema);

        const query = { status: 'completed' };
        if (Object.keys(dateFilter).length > 0) query.scheduledTime = dateFilter;

        // Real total (not capped); the first page of classes comes with it and
        // the rest is paged through GET /classes/:centerId
        const PAGE = 25;
        const [total, bookings] = await Promise.all([
          Booking.countDocuments(query),
          Booking.find(query).sort({ scheduledTime: -1 }).limit(PAGE).lean(),
        ]);
        if (!bookings.length) {
          return { centerId: center._id, centerName: center.centerName, slug: center.slug, total: 0, classes: [] };
        }

        const tIds = [...new Set(bookings.map(b => b.teacherId?.toString()).filter(Boolean))];
        const sIds = [...new Set(bookings.map(b => b.studentId?.toString()).filter(Boolean))];

        const [teachers, students] = await Promise.all([
          Teacher.find({ _id: { $in: tIds } }).select('firstName lastName').lean(),
          Student.find({ _id: { $in: sIds } }).select('firstName lastName').lean(),
        ]);

        const tMap = Object.fromEntries(teachers.map(t => [t._id.toString(), `${t.firstName || ''} ${t.lastName || ''}`.trim()]));
        const sMap = Object.fromEntries(students.map(s => [s._id.toString(), `${s.firstName || ''} ${s.lastName || ''}`.trim()]));

        return {
          centerId:   center._id,
          centerName: center.centerName,
          slug:       center.slug,
          total,
          classes:    bookings.map(b => classRow(b, tMap, sMap)),
        };
      } catch {
        return { centerId: center._id, centerName: center.centerName, slug: center.slug, total: 0, classes: [], error: true };
      }
    }));

    // If no center filter, only return centers that have classes
    const filtered    = centerId ? results : results.filter(c => c.total > 0);
    const grandTotal  = filtered.reduce((sum, c) => sum + c.total, 0);

    res.json({ success: true, centers: filtered, grandTotal });
  } catch (err) {
    logger.error('❌ Classes error:', { error: err?.message });
    serverError(res);
  }
});

function classRow(b, tMap, sMap) {
  return {
    _id:           b._id,
    classTitle:    b.classTitle || 'Untitled',
    topic:         b.topic || '',
    teacherName:   tMap[b.teacherId?.toString()] || 'Unknown',
    studentName:   sMap[b.studentId?.toString()] || 'Unknown',
    scheduledTime: b.scheduledTime,
    duration:      b.duration || 60,
    completedAt:   b.completedAt || null,
  };
}

// GET /api/super-admin/classes/:centerId?page&limit&from&to — one page of a center's completed classes
router.get('/classes/:centerId', verifySuperAdmin, validateParamMongoId('centerId'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.centerId).select('slug centerName').lean();
    if (!center) return notFound(res, 'Center not found');
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 25, 1), 100);
    let page    = Math.max(parseInt(req.query.page) || 1, 1);

    const query = { status: 'completed' };
    const dateFilter = {};
    if (req.query.from) dateFilter.$gte = new Date(req.query.from);
    if (req.query.to) { const t = new Date(req.query.to); t.setHours(23, 59, 59, 999); dateFilter.$lte = t; }
    if (Object.keys(dateFilter).length) query.scheduledTime = dateFilter;

    const db      = await getDb(center.slug);
    const Booking = db.models.Booking || db.model('Booking', bookingSchema);
    const Teacher = db.models.Teacher || db.model('Teacher', teacherSchema);
    const Student = db.models.Student || db.model('Student', studentSchema);

    const total = await Booking.countDocuments(query);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    page = Math.min(page, totalPages);
    const bookings = await Booking.find(query).sort({ scheduledTime: -1 }).skip((page - 1) * limit).limit(limit).lean();

    const tIds = [...new Set(bookings.map(b => b.teacherId?.toString()).filter(Boolean))];
    const sIds = [...new Set(bookings.map(b => b.studentId?.toString()).filter(Boolean))];
    const [teachers, students] = await Promise.all([
      Teacher.find({ _id: { $in: tIds } }).select('firstName lastName').lean(),
      Student.find({ _id: { $in: sIds } }).select('firstName lastName').lean(),
    ]);
    const tMap = Object.fromEntries(teachers.map(t => [t._id.toString(), `${t.firstName || ''} ${t.lastName || ''}`.trim()]));
    const sMap = Object.fromEntries(students.map(s => [s._id.toString(), `${s.firstName || ''} ${s.lastName || ''}`.trim()]));

    res.json({ success: true, classes: bookings.map(b => classRow(b, tMap, sMap)), pagination: { page, limit, total, totalPages } });
  } catch (err) {
    logger.error('❌ Center classes error:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/certificate-template
router.patch('/centers/:id/certificate-template', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { certificateTemplate } = req.body;
    if (!certificateTemplate) return badRequest(res, 'certificateTemplate is required');

    // Sanitise milestones
    if (Array.isArray(certificateTemplate.completionMilestones)) {
      certificateTemplate.completionMilestones = certificateTemplate.completionMilestones
        .filter(m => m.count > 0 && m.title)
        .sort((a, b) => a.count - b.count);
    }

    const center = await Center.findByIdAndUpdate(
      req.params.id,
      { $set: { certificateTemplate } },
      { new: true, runValidators: true }
    );
    if (!center) return notFound(res, 'Center not found');

    await writeAuditLog({ action: 'CERT_TEMPLATE_UPDATED', targetId: center._id, by: req.superAdmin?.email });
    res.json({ success: true, message: 'Certificate template saved', center });
  } catch (err) {
    logger.error('Error saving certificate template:', { error: err?.message });
    serverError(res, 'Error saving certificate template');
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Landing page management (super admin only)
// ─────────────────────────────────────────────────────────────────────────────

// GET /api/super-admin/centers/:id/landing-page
router.get('/centers/:id/landing-page', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const center = await Center.findById(req.params.id).lean();
    if (!center) return notFound(res, 'Center not found');
    res.json({ success: true, landingPage: center.landingPage || {} });
  } catch (err) {
    logger.error('Error fetching landing page:', { error: err?.message });
    serverError(res);
  }
});

// PATCH /api/super-admin/centers/:id/landing-page
// Updates design + content (does not publish — use the /publish endpoint)
router.patch('/centers/:id/landing-page', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { landingPage } = req.body;
    if (!landingPage || typeof landingPage !== 'object') return badRequest(res, 'landingPage object required');

    // Keep only known sections, safe links/images and sensible lengths (utils/landingPage.js).
    // published/publishedAt are not editable here — use /publish.
    const clean = cleanLandingPage(landingPage);
    const setPayload = {};
    for (const [key, val] of Object.entries(clean)) setPayload[`landingPage.${key}`] = val;
    setPayload['landingPage.updatedBy'] = req.superAdmin?.email || 'superadmin';

    const center = await Center.findByIdAndUpdate(
      req.params.id,
      { $set: setPayload },
      { new: true, runValidators: true }
    );
    if (!center) return notFound(res, 'Center not found');

    await writeAuditLog({ action: 'LANDING_PAGE_UPDATED', targetId: center._id, by: req.superAdmin?.email });
    res.json({ success: true, message: 'Landing page saved', landingPage: center.landingPage });
  } catch (err) {
    logger.error('Error saving landing page:', { error: err?.message });
    serverError(res);
  }
});

// POST /api/super-admin/centers/:id/landing-page/upload — one website photo (hero, about,
// programs, teachers, gallery…). Returns { url } to put in the field; saved with the page.
const SITE_IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' }; // no SVG (can carry scripts)
const siteImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => (SITE_IMAGE_TYPES[file.mimetype] ? cb(null, true) : cb(new Error('Only JPG, PNG, WebP or GIF images are allowed'))),
});
router.post('/centers/:id/landing-page/upload', verifySuperAdmin, strictLimiter, validateParamMongoId('id'),
  (req, res, next) => siteImageUpload.single('image')(req, res, (err) => {
    if (err) return badRequest(res, err.code === 'LIMIT_FILE_SIZE' ? 'Image is too large (max 5 MB)' : err.message);
    next();
  }),
  async (req, res) => {
    try {
      if (!req.file) return badRequest(res, 'No image uploaded');
      const center = await Center.findById(req.params.id).select('slug').lean();
      if (!center) return notFound(res, 'Center not found');
      const ext = SITE_IMAGE_TYPES[req.file.mimetype];
      const name = `site-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`;
      let url;
      if (s3Enabled()) {
        const key = `centers/${center.slug}/branding/${name}`;
        await uploadToS3(req.file.buffer, key, req.file.mimetype);
        url = s3PublicUrl(key);
      } else {
        const dir = path.join(SA_BRANDING_DIR, center.slug);
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(path.join(dir, name), req.file.buffer);
        url = `/uploads/branding/${center.slug}/${name}`;
      }
      res.json({ success: true, data: { url }, message: 'Image uploaded' });
    } catch (err) {
      logger.error('Website image upload failed:', { error: err?.message });
      serverError(res);
    }
  });

// PATCH /api/super-admin/centers/:id/landing-page/publish
// Toggles published flag
router.patch('/centers/:id/landing-page/publish', verifySuperAdmin, validateParamMongoId('id'), async (req, res) => {
  try {
    const { published } = req.body;
    if (typeof published !== 'boolean') return badRequest(res, 'published (boolean) required');

    const center = await Center.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          'landingPage.published':    published,
          'landingPage.publishedAt':  published ? new Date() : null,
          'landingPage.updatedBy':    req.superAdmin?.email || 'superadmin',
        },
      },
      { new: true }
    );
    if (!center) return notFound(res, 'Center not found');

    const action = published ? 'LANDING_PAGE_PUBLISHED' : 'LANDING_PAGE_UNPUBLISHED';
    await writeAuditLog({ action, targetId: center._id, by: req.superAdmin?.email });
    res.json({ success: true, message: published ? 'Landing page published' : 'Landing page unpublished', published });
  } catch (err) {
    logger.error('Error toggling landing page publish:', { error: err?.message });
    serverError(res);
  }
});

// ── PATCH /centers/:id/override-email ────────────────────────────────────────
// Emergency: super admin forces the admin login email for a center.
// Requires a documented reason. Notifies both old and new addresses.
router.patch('/centers/:id/override-email', verifySuperAdmin, strictLimiter, validateParamMongoId('id'), async (req, res) => {
  try {
    const { newEmail, reason } = req.body;

    if (!newEmail || typeof newEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
      return badRequest(res, 'A valid newEmail is required');
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length < 10) {
      return badRequest(res, 'A reason of at least 10 characters is required');
    }

    const normalizedNew = newEmail.toLowerCase().trim();
    const center = await Center.findById(req.params.id);
    if (!center) return notFound(res, 'Center not found');

    // Block if already in use by another center
    const conflict = await Center.findOne({ adminEmail: normalizedNew, _id: { $ne: center._id } });
    if (conflict) {
      return res.status(409).json({ success: false, message: 'This email is already in use by another center' });
    }

    const previousEmail = center.adminEmail;
    center.adminEmail = normalizedNew;
    center.pendingEmailChange = {}; // clear any in-progress change
    try {
      await center.save();
    } catch (err) {
      if (isEmailTakenError(err)) return res.status(409).json({ success: false, message: 'This email is already in use by another center' });
      throw err;
    }

    // Update Admin doc in the center's tenant DB + clear all sessions
    try {
      const { adminSchema: aSchema } = await import('../schemas/adminSchema.js');
      const db    = await getDb(center.slug);
      const Admin = db.models.Admin || db.model('Admin', aSchema);
      const admin = await Admin.findOne({ role: 'admin' });
      if (admin) {
        admin.email    = normalizedNew;
        admin.username = normalizedNew.split('@')[0];
        admin.sessions = [];
        await admin.save();
      }
    } catch (e) {
      logger.warn('Could not update admin tenant doc during override:', { error: e?.message });
    }

    // Notify both addresses
    const { sendOverrideNotification } = await import('../emails/adminEmailChangeEmails.js');
    const notifyTargets = [...new Set([previousEmail, normalizedNew])];
    await Promise.allSettled(
      notifyTargets.map(to => sendOverrideNotification(center, previousEmail, normalizedNew, reason.trim(), to))
    );

    await writeAuditLog({
      action:     'ADMIN_EMAIL_OVERRIDDEN',
      superAdmin: req.superAdmin,
      targetId:   center._id.toString(),
      targetName: center.centerName,
      details:    { previousEmail, newEmail: normalizedNew, reason: reason.trim() },
      ip:         req.ip,
    });

    return ok(res, {
      message: 'Admin email overridden successfully',
      previousEmail,
      newEmail: normalizedNew,
    });
  } catch (err) {
    logger.error('❌ Override email error:', { error: err?.message });
    serverError(res, 'Failed to override email', err);
  }
});

export default router;
