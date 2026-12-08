import { Resend } from "resend";
import nodemailer from "nodemailer";
import { config } from "../config/config.js";
import logger from "../utils/logger.js";
import { isManagedEmail } from "../utils/managedStudent.js";
import { recordEvent, centerForEmail, emailActor } from "../utils/monitor.js";
import { wrapHtml } from "./layout.js";

// Read by the super admin's App Health checks (utils/monitorChecks.js)
export const emailHealth = { configured: null, provider: null, detail: "", checkedAt: null };

/**
 * Resolve the correct base URL for email links sent to a center's users.
 * - Custom domain verified → https://www.sunshine.com
 * - Slug known            → https://slug.clemify.com  (subdomain that always works)
 * - Neither               → FRONTEND_URL (last resort)
 */
export const getCenterBaseUrl = (center) => {
  if (center?.kind === 'teacher-workspace') return { baseUrl: config.frontendUrl, needsSlug: false };
  if (center?.customDomain && center?.domainVerified) {
    return { baseUrl: `https://${center.customDomain}`, needsSlug: false };
  }
  const slug = typeof center === "string" ? center : center?.slug;
  const rootDomain = config.frontendUrl.replace(/^https?:\/\//, "").split("/")[0];
  // Local dev: no center subdomains exist, so link straight to the local frontend
  if (/^(localhost|127\.0\.0\.1)(:|$)/.test(rootDomain)) {
    return { baseUrl: config.frontendUrl, needsSlug: false };
  }
  if (slug) {
    return { baseUrl: `https://${slug}.${rootDomain}`, needsSlug: false };
  }
  return { baseUrl: config.frontendUrl, needsSlug: false };
};

// ── Transport selection ───────────────────────────────────────────────────────
export const centerPublicLink = (center, pathname) => `${getCenterBaseUrl(center).baseUrl}${pathname}${center?.kind === 'teacher-workspace' ? `?workspace=${encodeURIComponent(center.slug)}` : ''}`;

// Use Resend HTTP API (port 443) when RESEND_API_KEY is set — works on VPS
// providers that block all outbound SMTP ports.
// Falls back to nodemailer for local development.

const useResend = !!process.env.RESEND_API_KEY;
const resendClient = useResend ? new Resend(process.env.RESEND_API_KEY) : null;

const smtpTransporter = !useResend
  ? nodemailer.createTransport({
      host:              config.emailHost,
      port:              config.emailPort,
      secure:            config.emailPort === 465,
      requireTLS:        config.emailPort === 587,
      connectionTimeout: 10_000,
      greetingTimeout:   10_000,
      socketTimeout:     15_000,
      auth: { user: config.emailUser, pass: config.emailPassword },
      tls: { rejectUnauthorized: false },
    })
  : null;

// ── Sender ("From") ───────────────────────────────────────────────────────────
// Resend (and SMTP servers) want `address` or `Name <address>`. EMAIL_FROM may be set
// either way ("noreply@x.com" or "Clemify <noreply@x.com>") — take just the address
// from it, then put the center's name in front. A name containing , ; : " etc. must be
// quoted, and <, >, quotes and line breaks are removed so a center name can't break it.
const SENDER_MISSING = "EMAIL_FROM is not set to a valid address (e.g. EMAIL_FROM=noreply@yourdomain.com)";
export const senderAddress = () => {
  const raw = String(process.env.EMAIL_FROM || config.emailFrom || config.emailUser || "").trim();
  const addr = (raw.match(/<([^<>]+)>/)?.[1] ?? raw).trim().replace(/^["']|["']$/g, "");
  return /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(addr) ? addr : null;
};
export const buildFrom = (name) => {
  const addr = senderAddress();
  if (!addr) return null;
  const display = String(name || config.appName || "").replace(/[\r\n]+/g, " ").replace(/[<>"\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 70);
  if (!display) return addr;
  return /[,;:()[\]@.]/.test(display) ? `"${display}" <${addr}>` : `${display} <${addr}>`;
};

// ── verifyEmailConfig ─────────────────────────────────────────────────────────
export const verifyEmailConfig = async () => {
  emailHealth.checkedAt = new Date();
  emailHealth.provider = useResend ? "Resend" : "SMTP";
  if (!senderAddress()) {
    logger.error(`❌ ${SENDER_MISSING} — current value: "${process.env.EMAIL_FROM || config.emailFrom || ""}"`);
    emailHealth.configured = false;
    emailHealth.detail = SENDER_MISSING;
    return false;
  }
  if (useResend) {
    emailHealth.configured = true;
    logger.info(`📧 Email via Resend HTTP API — from: ${buildFrom(config.appName)}`);
    logger.info("✅ Email service is ready (Resend)");
    return true;
  }
  logger.info(`📧 Email via SMTP — host: ${config.emailHost}, port: ${config.emailPort}, user: ${config.emailUser || "(not set)"}`);
  try {
    await smtpTransporter.verify();
    logger.info("✅ Email service is ready (SMTP)");
    emailHealth.configured = true;
    return true;
  } catch (error) {
    logger.error("❌ Email service error:", { error: error?.message });
    emailHealth.configured = false;
    emailHealth.detail = String(error?.message || "SMTP connection failed").slice(0, 200);
    return false;
  }
};

// ── sendEmail ─────────────────────────────────────────────────────────────────
// Every real send (not managed-student placeholders) is recorded for the App
// Health tab: which email, which center, sent or failed. Pass `kind` to give an
// email a clear name there; otherwise the subject (minus numbers) is used.
export const sendEmail = async (mailOptions) => {
  // Short emails built inside route files pass a bare HTML fragment — dress them in
  // the shared Sunshine layout (layout.js), with the subject as the headline. Emails
  // already built with renderEmail carry data-em-layout and pass through untouched.
  if (mailOptions?.html && !/data-em-layout|<html/i.test(mailOptions.html)) {
    mailOptions = {
      ...mailOptions,
      html: wrapHtml({
        title: String(mailOptions.subject || "").replace(/^[^\p{L}\p{N}]+/u, ""),   // drop leading emoji
        centerName: mailOptions.centerName || config.appName,
        html: mailOptions.html,
        preheader: mailOptions.preheader,
      }),
    };
  }
  const result = await deliver(mailOptions);
  if (!result?.skipped) {
    const first = [].concat(mailOptions?.to || [])[0];
    recordEvent({
      kind: "email",
      action: mailOptions?.kind || emailName(mailOptions?.subject),
      ok: !!result?.success,
      msg: result?.success ? "" : result?.error,
      center: mailOptions?.centerSlug || centerForEmail(mailOptions?.centerName),
      actor: emailActor(first),
      meta: { provider: useResend ? "Resend" : "SMTP" },
    });
  }
  return result;
};

/** "Your class with Anna starts in 15 minutes" → "Your class with Anna starts in # minutes" */
const emailName = (subject) => String(subject || "Email").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 80);

const deliver = async (mailOptions) => {
  const { centerName, subject, html, text, replyTo } = mailOptions;

  // Managed students have placeholder addresses — drop them so every email
  // flow (bookings, reminders, homework…) works unchanged for managed accounts.
  const recipients = (Array.isArray(mailOptions.to) ? mailOptions.to : [mailOptions.to]).filter(r => !isManagedEmail(r));
  if (recipients.length === 0) return { success: true, skipped: true };
  const to = Array.isArray(mailOptions.to) ? recipients : recipients[0];
  const from = buildFrom(centerName);
  if (!from) return { success: false, error: SENDER_MISSING };

  // Attachments (PDF reports, records…) — previously dropped here, so emails
  // arrived without their PDF. Shape: [{ filename, content: Buffer|string, contentType? }]
  const attachments = (Array.isArray(mailOptions.attachments) ? mailOptions.attachments : [])
    .filter(a => a?.filename && a?.content);

  if (useResend) {
    try {
      const { data, error } = await resendClient.emails.send({
        from,
        to: Array.isArray(to) ? to : [to],
        subject,
        html,
        ...(text   && { text }),
        ...(replyTo && { replyTo }),
        ...(attachments.length && {
          attachments: attachments.map(a => ({
            filename:    a.filename,
            content:     Buffer.isBuffer(a.content) ? a.content.toString("base64") : a.content,
            ...(a.contentType && { contentType: a.contentType }),
            ...(a.cid && { contentId: a.cid }),
          })),
        }),
      });
      if (error) {
        logger.error("❌ Resend send failed:", { error: error.message });
        return { success: false, error: error.message };
      }
      logger.info("📧 Email sent via Resend:", data.id);
      return { success: true, messageId: data.id };
    } catch (err) {
      logger.error("❌ Resend exception:", { error: err?.message });
      return { success: false, error: err.message };
    }
  }

  try {
    const info = await smtpTransporter.sendMail({
      from, to, subject, html, text, replyTo,
      ...(attachments.length && { attachments }),
    });
    logger.info("📧 Email sent via SMTP:", info.messageId);
    return { success: true, messageId: info.messageId };
  } catch (error) {
    logger.error("❌ SMTP send failed:", { error: error?.message });
    return { success: false, error: error.message };
  }
};
