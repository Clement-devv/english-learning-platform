// server/routes/recordingRoutes.js
import { randomUUID } from 'node:crypto';
import { prepareReview, cutReview, saveCut } from '../utils/recordingCut.js';
import express    from "express";
import mongoose   from "mongoose";
import multer     from "multer";
import path       from "path";
import fs         from "fs";
import { fileURLToPath } from "url";
import { verifyToken, verifyTeacher } from "../middleware/authMiddleware.js";
import { tenantMiddleware } from "../middleware/tenantMiddleware.js";
import { recordingSchema }  from "../schemas/recordingSchema.js";
import { bookingSchema }    from "../schemas/bookingSchema.js";
import { studentSchema }    from "../schemas/studentSchema.js";
import { groupClassSchema } from "../schemas/groupClassSchema.js";
import { readPaging, pageMeta, oid } from "../utils/paging.js";
import logger from "../utils/logger.js";
import { sendVideoFile, sendVideoDownload } from "../utils/videoFile.js";
import { badRequest, forbidden, notFound, conflict, serverError } from '../utils/apiResponse.js';
import { wrapUpload } from '../middleware/validateObjectId.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECORDINGS_DIR = path.join(__dirname, "../uploads/recordings");

const AUTO_DELETE_DAYS = 30;
const KEPT_RECORDING_DAYS = 183;
const MAX_KEPT_CLASS_RECORDINGS = 5;

const ALLOWED_VIDEO_TYPES = {
  "video/webm":      ".webm",
  "video/mp4":       ".mp4",
  "video/ogg":       ".ogv",
  "video/quicktime": ".mov",
};

// ── Storage backend ───────────────────────────────────────────────────────────
// Set S3_BUCKET (+ AWS_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) in
// your environment to use S3. Otherwise recordings are saved to local disk.
// Local disk is fine for a single-server setup but does NOT work when running
// multiple instances — use S3 (or an NFS mount) for cluster deployments.

let storage;
let useS3 = false;

if (process.env.S3_BUCKET) {
  try {
    const { s3 } = await import('../utils/s3.js');
    const { default: multerS3 } = await import('multer-s3');
    useS3 = true;

    storage = multerS3({
      s3,
      bucket: process.env.S3_BUCKET,
      contentType: multerS3.AUTO_CONTENT_TYPE,
      key: (req, file, cb) => {
        const ext  = ALLOWED_VIDEO_TYPES[file.mimetype] || '.webm';
        const slug = req.center?.slug || 'unknown';
        const name = `centers/${slug}/recordings/rec_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`;
        cb(null, name);
      },
    });

    logger.info(`✅ Recording storage: S3 bucket "${process.env.S3_BUCKET}"`);
  } catch (err) {
    logger.warn('⚠️ S3_BUCKET set but S3 packages missing — falling back to local disk.', { error: err?.message });
  }
}

if (!useS3) {
  if (!fs.existsSync(RECORDINGS_DIR)) fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
  storage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, RECORDINGS_DIR),
    filename:    (_req, file,  cb) => {
      const ext  = ALLOWED_VIDEO_TYPES[file.mimetype] || ".webm";
      const name = `rec_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`;
      cb(null, name);
    },
  });
  logger.info('📁 Recording storage: local disk (set S3_BUCKET to use S3)');
}

const upload = multer({
  storage,
  // Current clients record eight-minute parts, rather than multi-GB classes.
  limits: { fileSize: 256 * 1024 * 1024, files: 1, fields: 10, fieldSize: 4096, parts: 11 },
  fileFilter: (_req, file, cb) => {
    const baseType = file.mimetype.split(";")[0].trim();
    logger.info(`Recording fileFilter: originalname="${file.originalname}" mimetype="${file.mimetype}" baseType="${baseType}"`);
    if (baseType.startsWith("video/") || ALLOWED_VIDEO_TYPES[baseType]) return cb(null, true);
    cb(new Error(`Only video files are allowed (received: ${baseType})`));
  },
});

const router = express.Router();
router.use(tenantMiddleware);

const getRecording = (db) => db.models.Recording || db.model("Recording", recordingSchema);
const getBooking   = (db) => db.models.Booking   || db.model("Booking",   bookingSchema);

async function purgeRecording(rec) {
  if (rec.source === 'external' || !rec.filename) {
    // Only a saved link — no file of ours to remove
  } else if (useS3) {
    try {
      const { deleteFromS3 } = await import('../utils/s3.js');
      await deleteFromS3(rec.filename);
    } catch (err) {
      logger.warn(`Failed to delete S3 object "${rec.filename}":`, { error: err?.message });
    }
  } else {
    const filePath = path.join(RECORDINGS_DIR, rec.filename);
    if (fs.existsSync(filePath)) {
      try { fs.unlinkSync(filePath); } catch (_) {}
    }
  }
  await rec.deleteOne();
}

// Remove an uploaded file that we decided not to keep (error or duplicate part)
async function discardUploadedFile(file) {
  if (!file) return;
  if (useS3 && file.key) {
    const { deleteFromS3 } = await import('../utils/s3.js');
    deleteFromS3(file.key).catch(() => {});
  } else if (file.path) {
    fs.unlink(file.path, () => {});
  }
}

// Does the stored file behind a recording still exist?
async function recordingFileExists(rec) {
  if (!rec?.filename) return false;
  if (useS3) {
    const { s3ObjectExists } = await import('../utils/s3.js');
    return s3ObjectExists(rec.filename);
  }
  return fs.existsSync(path.join(RECORDINGS_DIR, rec.filename));
}

const SESSION_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

// ── External recording links ─────────────────────────────────────────────────
// A teacher who recorded in Zoom / Google Meet directly saves the share link
// against the class, so admins can open it to confirm the class happened.

const CLASSES_FOR_LINK_DAYS = 90;

// Only plain web links — never javascript:, data:, file: etc.
function cleanExternalUrl(raw) {
  const value = String(raw || "").trim();
  if (!value || value.length > 2000) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

const populateRecording = (query) => query
  .populate("bookingId", "classTitle scheduledTime")
  .populate("groupClassId", "title scheduledTime")
  .populate("teacherId", "firstName lastName")
  .populate("studentId", "firstName lastName");

// GET /api/recordings/classes-for-link — the teacher's recent classes to attach a link to
router.get("/classes-for-link", verifyToken, async (req, res) => {
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") return forbidden(res, "Teachers only");

    const since = new Date(Date.now() - CLASSES_FOR_LINK_DAYS * 24 * 60 * 60 * 1000);
    const until = new Date(Date.now() + 24 * 60 * 60 * 1000); // allow today's upcoming class
    const classes = await getBooking(req.db).find({
      teacherId,
      ...(req.teacherWorkspace && req.query.managedCenterId ? { managedCenterId: req.query.managedCenterId } : {}),
      scheduledTime: { $gte: since, $lte: until },
      status: { $nin: ["rejected", "cancelled"] },
    })
      .select("classTitle scheduledTime duration status studentId")
      .populate("studentId", "firstName lastName")
      .sort({ scheduledTime: -1 })
      .limit(300)
      .lean();

    res.json({ success: true, data: classes });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// POST /api/recordings/external — save a recording link for one of my classes
router.post("/external", verifyToken, async (req, res) => {
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") return forbidden(res, "Teachers only");

    const { url, note, durationMinutes } = req.body || {};
    const groupClassId = req.body?.groupClassId || null;
    const bookingId = groupClassId ? null : req.body?.bookingId;
    if (!mongoose.isValidObjectId(groupClassId || bookingId)) return badRequest(res, "Please choose a class");
    const externalUrl = cleanExternalUrl(url);
    if (!externalUrl) return badRequest(res, "Please paste a valid link starting with https://");

    const booking = groupClassId
      ? await getGroupClassModel(req.db).findOne({ _id: groupClassId, teacherId }).select("title")
      : await getBooking(req.db).findOne({ _id: bookingId, teacherId }).select("studentId classTitle");
    if (!booking) return notFound(res, "Class not found");
    const classRef = groupClassId ? { groupClassId } : { bookingId };

    const Recording = getRecording(req.db);
    const duplicate = await Recording.findOne({ ...classRef, teacherId, source: "external", externalUrl });
    if (duplicate) return conflict(res, "This link is already saved for this class");

    const classmate = await Recording.findOne({ ...classRef, teacherId }).sort({ createdAt: 1 }).select("visibleToStudent");
    const minutes   = Math.min(Math.max(parseFloat(durationMinutes) || 0, 0), 600);

    const rec = await Recording.create({
      ...classRef, teacherId,
      studentId:        booking.studentId || null,
      source:           "external",
      externalUrl,
      note:             String(note || "").trim().slice(0, 500),
      duration:         Math.round(minutes * 60),
      mimeType:         "",
      visibleToStudent: classmate?.visibleToStudent || false,
      // No autoDeleteAt: it is only a link, and admins may need it as proof later
    });

    const saved = await populateRecording(Recording.findById(rec._id)).lean();
    res.status(201).json({ success: true, recording: saved, message: "Recording link saved" });
  } catch (err) {
    logger.error("External recording error:", { error: err?.message });
    serverError(res, undefined, err);
  }
});

// PATCH /api/recordings/:id/external — fix the link or note
router.patch("/:id/external", verifyToken, async (req, res) => {
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") return forbidden(res, "Teachers only");
    if (!mongoose.isValidObjectId(req.params.id)) return badRequest(res, "Invalid id");

    const rec = await getRecording(req.db).findOne({ _id: req.params.id, teacherId, source: "external" });
    if (!rec) return notFound(res, "Recording link not found");

    if (req.body?.url !== undefined) {
      const externalUrl = cleanExternalUrl(req.body.url);
      if (!externalUrl) return badRequest(res, "Please paste a valid link starting with https://");
      rec.externalUrl = externalUrl;
    }
    if (req.body?.note !== undefined) rec.note = String(req.body.note || "").trim().slice(0, 500);
    if (req.body?.durationMinutes !== undefined) {
      rec.duration = Math.round(Math.min(Math.max(parseFloat(req.body.durationMinutes) || 0, 0), 600) * 60);
    }
    await rec.save();

    const saved = await populateRecording(getRecording(req.db).findById(rec._id)).lean();
    res.json({ success: true, recording: saved, message: "Recording link updated" });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// POST /api/recordings/upload
// Accepts a whole recording or one part of a split recording
// (sessionId + partNumber + startOffset). Re-uploading a part that is already
// saved returns the existing record, so client retries are safe.
// Class identity must be available before multipart storage starts. Never trust
// a later multipart field to authorize an upload that has already consumed disk/S3.
async function authorizeRecordingUpload(req, res, next) {
  try {
    const { bookingId, groupClassId } = req.query;
    if (!!bookingId === !!groupClassId) return badRequest(res, 'Specify one bookingId or groupClassId in the upload URL');
    const id = groupClassId || bookingId;
    if (typeof id !== 'string' || !mongoose.isValidObjectId(id)) return badRequest(res, 'Invalid class ID');
    const Model = groupClassId ? getGroupClassModel(req.db) : getBooking(req.db);
    if (!(await Model.exists({ _id: id, teacherId: req.user.id }))) return forbidden(res, 'You can only upload recordings for your own classes');
    req.recordingClass = groupClassId ? { groupClassId: id } : { bookingId: id };
    next();
  } catch (err) { next(err); }
}

router.post("/upload", verifyToken, verifyTeacher, authorizeRecordingUpload, wrapUpload(upload.single("recording")), async (req, res) => {
  let rec = null; // once a record exists, its file must never be discarded
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") { await discardUploadedFile(req.file); return forbidden(res, "Teachers only"); }
    if (!req.file)          return badRequest(res, "No file uploaded");

    const { duration, title } = req.body;
    const groupClassId = req.recordingClass.groupClassId || null;
    const bookingId = req.recordingClass.bookingId || null;
    if (!bookingId && !groupClassId) { await discardUploadedFile(req.file); return badRequest(res, "bookingId is required"); }
    // Group class recording: only that class's own teacher
    if (groupClassId && (!mongoose.isValidObjectId(groupClassId) ||
        !(await getGroupClassModel(req.db).exists({ _id: groupClassId, teacherId })))) {
      await discardUploadedFile(req.file);
      return forbidden(res, "You can only upload recordings for your own classes");
    }
    // Only the class's own teacher may attach a recording to it — otherwise a
    // teacher could push videos onto another teacher's student. (Recording is
    // only offered in 1:1 classes, so bookingId is always a Booking.)
    if (bookingId && (!mongoose.isValidObjectId(bookingId) ||
        !(await getBooking(req.db).exists({ _id: bookingId, teacherId })))) {
      await discardUploadedFile(req.file);
      return forbidden(res, "You can only upload recordings for your own classes");
    }

    const sessionId   = req.body.sessionId ? String(req.body.sessionId) : null;
    const partNumber  = parseInt(req.body.partNumber, 10) || 1;
    const startOffset = parseFloat(req.body.startOffset) || 0;
    if (sessionId && !SESSION_ID_RE.test(sessionId)) {
      await discardUploadedFile(req.file);
      return badRequest(res, "Invalid sessionId");
    }
    if (partNumber < 1 || partNumber > 1000) {
      await discardUploadedFile(req.file);
      return badRequest(res, "Invalid partNumber");
    }

    const Recording = getRecording(req.db);

    // Parts already saved for this session (same teacher only)
    let sibling = null;
    if (sessionId) {
      const existing = await Recording.findOne({ sessionId, teacherId, partNumber });
      if (existing && await recordingFileExists(existing)) {
        // Retry of a part that was already saved — keep the first copy
        await discardUploadedFile(req.file);
        return res.status(200).json({ success: true, recording: existing, duplicate: true });
      }
      // A record whose file is gone is not a saved part — replace it with this upload
      if (existing) await existing.deleteOne();
      sibling = await Recording.findOne({ sessionId, teacherId }).sort({ partNumber: 1 })
        .select("autoDeleteAt keepUntil visibleToStudent");
    }
    // Any earlier video from the same class sets the visibility for new ones
    const classmate = await Recording.findOne({ ...(groupClassId ? { groupClassId } : { bookingId }), teacherId }).sort({ createdAt: 1 })
      .select("visibleToStudent keepUntil");

    const booking   = bookingId ? await getBooking(req.db).findById(bookingId).select("studentId") : null;
    const studentId = booking?.studentId || null; // group classes: shared with every enrolled student

    // All parts of one class share the same expiry and visibility
    let autoDeleteAt = sibling?.autoDeleteAt;
    if (!autoDeleteAt) {
      autoDeleteAt = new Date();
      autoDeleteAt.setDate(autoDeleteAt.getDate() + AUTO_DELETE_DAYS);
    }
    const keepUntil = sibling?.keepUntil || classmate?.keepUntil || null;
    if (keepUntil && keepUntil > new Date()) autoDeleteAt = keepUntil;

    // multer-s3 sets req.file.key; multer disk sets req.file.filename
    const filename = req.file.key || req.file.filename;
    if (!filename) return serverError(res, "File storage error — no filename assigned");

    rec = await Recording.create({
      ...(groupClassId ? { groupClassId } : { bookingId }), teacherId, studentId,
      title:    title?.trim() || "",
      filename,
      duration: parseFloat(duration) || 0,
      fileSize: req.file.size || 0,
      mimeType: (req.file.mimetype || "video/webm").split(";")[0].trim(),
      autoDeleteAt,
      keepUntil,
      visibleToStudent: classmate?.visibleToStudent || sibling?.visibleToStudent || false,
      ...(sessionId ? { sessionId, partNumber, startOffset } : {}),
    });

    if (!res.headersSent) res.status(201).json({ success: true, recording: rec });
  } catch (err) {
    logger.error("Recording upload error:", { error: err?.message });
    // The part is saved: keep its file so a retry finds it as a duplicate
    if (!rec) await discardUploadedFile(req.file);
    serverError(res, "Upload failed", err);
  }
});

// ── Listing ──────────────────────────────────────────────────────────────────
// Recordings are paged by CLASS: every part of a class (split recordings, or
// Record pressed twice) always lands on the same page.
const LEGACY_MAX = 500;
const UNASSIGNED = "__unassigned__";
const GROUP = "__group__"; // group class recordings (shared by the class, no single student)
const classKey = { $ifNull: ["$bookingId", { $ifNull: ["$groupClassId", { $ifNull: ["$sessionId", "$_id"] }] }] };
const getStudentModel = (db) => db.models.Student || db.model("Student", studentSchema);
const getGroupClassModel = (db) => db.models.GroupClass || db.model("GroupClass", groupClassSchema);
/** Group classes this student is enrolled in (to show their shared group recordings) */
const myGroupClassIds = (db, studentId) => getGroupClassModel(db).distinct("_id", { "enrollments.studentId": oid(studentId) });

/** Who can see what: teacher → own, student → own + shared, admin → all (or ?teacherId). */
async function scopeFor(req) {
  const { role, id } = req.user;
  if (role === "teacher") return { teacherId: oid(id), ...req.modeStudentFilter };
  // Students: their own one-to-one recordings + recordings of group classes they're in, once shared
  if (role === "student") return { visibleToStudent: true, cutState: { $exists: false }, $or: [{ studentId: oid(id) }, { groupClassId: { $in: await myGroupClassIds(req.db, id) } }] };
  if (role === "admin") {
    const t = req.query.teacherId;
    if (t && !mongoose.isValidObjectId(t)) return null;
    return t ? { teacherId: oid(t) } : {};
  }
  return null;
}
/** ?studentId= (teacher/admin only); "__unassigned__" = recordings with no student. */
function withStudent(req, filter) {
  const sid = req.query.studentId;
  if (!sid || req.user.role === "student") return filter;
  if (sid === UNASSIGNED) return { ...filter, studentId: null, groupClassId: null };
  if (sid === GROUP) return { ...filter, groupClassId: { $ne: null } };
  if (!mongoose.isValidObjectId(sid)) return null;
  return { ...filter, studentId: oid(sid) };
}
const populateList = (q) => q
  .populate("bookingId", "classTitle scheduledTime")
  .populate("groupClassId", "title scheduledTime")
  .populate("teacherId", "firstName lastName")
  .populate("studentId", "firstName lastName email")
  .sort({ createdAt: -1 })
  .lean();

async function listRecordings(req, res, scope) {
  const filter = withStudent(req, scope);
  if (!filter) return badRequest(res, "Invalid filter");
  const Recording = getRecording(req.db);

  // Old clients (no ?page): everything, but never unbounded
  if (req.query.page === undefined) {
    const recordings = await populateList(Recording.find(filter).select('+keepUntil')).then(r => r.slice(0, LEGACY_MAX));
    return res.json({ success: true, recordings });
  }

  const { page: want, limit } = readPaging(req.query, { defaultLimit: 10, maxLimit: 30 });
  const [agg] = await Recording.aggregate([
    { $match: filter },
    { $group: { _id: classKey, bookingId: { $first: "$bookingId" }, groupClassId: { $first: "$groupClassId" }, firstAt: { $min: "$createdAt" } } },
    { $lookup: { from: getBooking(req.db).collection.name, localField: "bookingId", foreignField: "_id", as: "b",
                 pipeline: [{ $project: { scheduledTime: 1 } }] } },
    { $lookup: { from: getGroupClassModel(req.db).collection.name, localField: "groupClassId", foreignField: "_id", as: "g",
                 pipeline: [{ $project: { scheduledTime: 1 } }] } },
    { $addFields: { classDate: { $ifNull: [{ $arrayElemAt: ["$b.scheduledTime", 0] }, { $ifNull: [{ $arrayElemAt: ["$g.scheduledTime", 0] }, "$firstAt"] }] } } },
    { $sort: { classDate: -1, _id: -1 } },
    { $facet: { keys: [{ $skip: (Math.max(want, 1) - 1) * limit }, { $limit: limit }, { $project: { _id: 1 } }], total: [{ $count: "n" }] } },
  ]);
  const total = agg?.total?.[0]?.n || 0;
  const pagination = pageMeta(want, limit, total);
  const keys = (agg?.keys || []).map(k => k._id);
  const recordings = keys.length
    ? await populateList(Recording.find({ $and: [filter, { $or: [ // $and: the filter may have its own $or
        { bookingId: { $in: keys.filter(k => k instanceof mongoose.Types.ObjectId) } },
        { groupClassId: { $in: keys.filter(k => k instanceof mongoose.Types.ObjectId) } },
        { sessionId: { $in: keys.filter(k => typeof k === "string") } },
        { _id: { $in: keys.filter(k => k instanceof mongoose.Types.ObjectId) } },
      ] }] }).select('+keepUntil'))
    : [];
  res.json({ success: true, recordings, pagination });
}

// GET /api/recordings/students — per-student summary (teacher: own; admin: ?teacherId=)
// [{ id, name, email, count (classes), links (saved links), latest }] most recent first
router.get("/students", verifyToken, async (req, res) => {
  try {
    if (!["teacher", "admin"].includes(req.user.role)) return forbidden(res, "Access denied");
    const scope = await scopeFor(req);
    if (!scope) return badRequest(res, "Invalid filter");
    const rows = await getRecording(req.db).aggregate([
      { $match: scope },
      { $group: { _id: { s: { $cond: [{ $ifNull: ["$groupClassId", false] }, GROUP, "$studentId"] }, k: classKey }, latest: { $max: "$createdAt" },
                  links: { $sum: { $cond: [{ $eq: ["$source", "external"] }, 1, 0] } } } },
      { $group: { _id: "$_id.s", count: { $sum: 1 }, latest: { $max: "$latest" }, links: { $sum: "$links" } } },
      { $lookup: { from: getStudentModel(req.db).collection.name, localField: "_id", foreignField: "_id", as: "st",
                   pipeline: [{ $project: { firstName: 1, lastName: 1, email: 1 } }] } },
      { $sort: { latest: -1 } },
    ]);
    const students = rows.map(r => {
      if (r._id === GROUP) return { id: GROUP, name: "Group classes", email: "", count: r.count, links: r.links, latest: r.latest ? new Date(r.latest).getTime() : 0 };
      const st = r.st?.[0];
      return {
        id: r._id ? String(r._id) : UNASSIGNED,
        name: r._id ? (st ? `${st.firstName || ""} ${st.lastName || ""}`.trim() || "Unknown" : "Unknown") : "Unassigned",
        email: st?.email || "",
        count: r.count,
        links: r.links,
        latest: r.latest ? new Date(r.latest).getTime() : 0,
      };
    });
    res.json({ success: true, students });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// GET /api/recordings — list for current user
//   ?page=&limit= (classes per page)  ?studentId= (teacher/admin)  ?teacherId= (admin)
router.get("/", verifyToken, async (req, res) => {
  try {
    const scope = await scopeFor(req);
    if (!scope) return req.user.role === "admin" ? badRequest(res, "Invalid filter") : forbidden(res, "Access denied");
    await listRecordings(req, res, scope);
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// GET /api/recordings/teacher/:teacherId — admin views one teacher's recordings
router.get("/teacher/:teacherId", verifyToken, async (req, res) => {
  try {
    if (req.user.role !== "admin") return forbidden(res, "Admins only");
    if (!mongoose.isValidObjectId(req.params.teacherId)) return badRequest(res, "Invalid teacher");
    await listRecordings(req, res, { teacherId: oid(req.params.teacherId) });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// PATCH /api/recordings/:id/visibility
// For split recordings the toggle applies to every part of the class.
router.patch("/:id/visibility", verifyToken, async (req, res) => {
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") return forbidden(res, "Teachers only");

    const Recording = getRecording(req.db);
    const rec = await Recording.findOne({ _id: req.params.id, teacherId });
    if (!rec) return notFound(res, "Recording not found");

    const visibleToStudent = !rec.visibleToStudent;
    if (rec.sessionId) {
      await Recording.updateMany({ sessionId: rec.sessionId, teacherId }, { $set: { visibleToStudent } });
    } else {
      rec.visibleToStudent = visibleToStudent;
      await rec.save();
    }

    res.json({ success: true, visibleToStudent, sessionId: rec.sessionId || null });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// Keep or release an entire class recording (all split parts together).
router.patch("/booking/:bookingId/keep", verifyToken, async (req, res) => {
  try {
    if (req.user.role !== 'teacher') return forbidden(res, 'Teachers only');
    if (!mongoose.isValidObjectId(req.params.bookingId)) return badRequest(res, 'Invalid class recording');
    if (typeof req.body?.keep !== 'boolean') return badRequest(res, 'Choose whether to keep this recording');
    const Recording = getRecording(req.db), teacherId = req.user.id, classId = req.params.bookingId;
    const filter = { teacherId, $or: [{ bookingId: classId }, { groupClassId: classId }], source: { $ne: 'external' }, autoDeleteAt: { $gt: new Date() } };
    const parts = await Recording.find(filter).select('_id keepUntil autoDeleteAt sessionId bookingId groupClassId').lean();
    if (!parts.length) return notFound(res, 'This class recording is no longer available to keep');
    const classKey = p => String(p.bookingId || p.groupClassId);
    const keptIds = await Recording.distinct('bookingId', { teacherId, source: { $ne: 'external' }, keepUntil: { $gt: new Date() }, bookingId: { $exists: true } });
    const keptGroupIds = await Recording.distinct('groupClassId', { teacherId, source: { $ne: 'external' }, keepUntil: { $gt: new Date() }, groupClassId: { $exists: true } });
    const kept = new Set([...keptIds, ...keptGroupIds].map(String));
    if (req.body.keep && !kept.has(classKey(parts[0])) && kept.size >= MAX_KEPT_CLASS_RECORDINGS) {
      return res.status(409).json({ success: false, message: 'You can keep up to 5 class recordings for six months. Remove Keep from another class first.' });
    }
    const keepUntil = req.body.keep ? new Date(Date.now() + KEPT_RECORDING_DAYS * 86400000) : null;
    const autoDeleteAt = keepUntil || new Date(Date.now() + AUTO_DELETE_DAYS * 86400000);
    const ids = parts.map(p => p._id);
    await Recording.updateMany({ _id: { $in: ids }, teacherId }, { $set: { keepUntil, autoDeleteAt } });
    res.json({ success: true, kept: req.body.keep, keepUntil, autoDeleteAt, sessionId: parts[0].sessionId || null });
  } catch (err) { serverError(res, undefined, err); }
});

// Standalone teachers can review and edit only their own stored recordings.
const cutWorkers = new Set();
let preparingReviews = 0;
async function editableRecording(req, res) {
  if (!req.teacherWorkspace) { forbidden(res, 'Standalone workspace required'); return null; }
  const rec = mongoose.isValidObjectId(req.params.id) && await getRecording(req.db).findOne({
    _id: req.params.id, teacherId: req.user.id, source: { $ne: 'external' }
  }).lean();
  if (!rec) { notFound(res, 'Recording not found'); return null; }
  return rec;
}
router.get('/:id/review', verifyToken, verifyTeacher, async (req, res, next) => {
  let review;
  try {
    const rec = await editableRecording(req, res);
    if (!rec) return;
    if (preparingReviews >= 3) return res.status(429).json({ message: 'Other recordings are opening. Try again shortly.' });
    preparingReviews++;
    try { review = await prepareReview(rec, RECORDINGS_DIR); } finally { preparingReviews--; }
    res.set('Cache-Control', 'private, no-store').type(review.type);
    res.sendFile(review.file, err => { review.cleanup().catch(() => {}); if (err) next(err); });
  } catch (err) { if (review) await review.cleanup(); next(err); }
});

router.get('/:id/cut', verifyToken, verifyTeacher, async (req, res, next) => {
  try {
    const rec = await editableRecording(req, res);
    if (rec) res.set('Cache-Control','no-store').json({ state: rec.cutState === 'processing' && Date.now() - +rec.cutStarted > 30 * 60000 ? 'failed' : rec.cutState || 'ready', revision: rec.cutRevision || 0, stage: rec.cutStage, range: rec.cutRange });
  } catch (err) { next(err); }
});
router.post('/:id/cut', verifyToken, verifyTeacher, async (req, res, next) => {
  try {
    const rec = await editableRecording(req, res);
    if (!rec) return;
    const { from, to, revision } = req.body;
    if (![from,to].every(Number.isFinite) || from < 0 || to <= from || !Number.isInteger(revision))
      return badRequest(res, 'Choose a valid start and end.');
    if ((rec.cutRevision || 0) !== revision) return conflict(res, 'Recording changed. Reopen it before editing.');
    if (cutWorkers.size) return conflict(res, 'Another cut is being saved. Try again shortly.');
    const key = String(rec._id);
    cutWorkers.add(key);
    const Recording = getRecording(req.db);
    const started = new Date();
    let claimed;
    try {
      claimed = await Recording.updateOne({ _id: rec._id, filename: rec.filename, $or: [
        { cutState: { $ne: 'processing' } }, { cutStarted: { $lt: new Date(Date.now() - 30 * 60000) } }
      ] }, { $set: { cutState: 'processing', cutStarted: started, cutStage: 'preparing', cutRange: { from, to } } });
    } catch (err) { cutWorkers.delete(key); throw err; }
    if (!claimed.modifiedCount) { cutWorkers.delete(key); return conflict(res, 'Recording is being updated.'); }
    const lock = { _id: rec._id, cutStarted: started };
    async function retireSignedSource() {
      if (!rec.filename.startsWith('centers/')) return;
      const { s3 } = await import('../utils/s3.js');
      const { CopyObjectCommand, DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      const Bucket = process.env.S3_BUCKET;
      // Previously issued object URLs bypass our routes. Keep a private retry source,
      // then remove the old object before processing or publishing a replacement.
      if (!rec.cutPreviousKey) {
        const key = path.posix.join(path.posix.dirname(rec.filename), randomUUID() + path.posix.extname(rec.filename));
        await s3.send(new CopyObjectCommand({ Bucket, Key: key, CopySource: Bucket + '/' + rec.filename.split('/').map(encodeURIComponent).join('/') }));
        const changed = await Recording.updateOne(lock, { $set: { filename: key, cutPreviousKey: rec.filename } });
        if (!changed.modifiedCount) {
          await s3.send(new DeleteObjectCommand({ Bucket, Key: key }));
          throw Error('Recording changed while preparing cut');
        }
        rec.cutPreviousKey = rec.filename;
        rec.filename = key;
      }
      await s3.send(new DeleteObjectCommand({ Bucket, Key: rec.cutPreviousKey }));
    }
    async function processCut() {
      let review, newFile;
      const discard = filename => discardUploadedFile({ key: filename, path: path.join(RECORDINGS_DIR, path.basename(filename)) });
      try {
        await retireSignedSource();
        review = await prepareReview(rec, RECORDINGS_DIR);
        await Recording.updateOne(lock, { $set: { cutStage: 'cutting' } });
        const output = await cutReview(review, from, to);
        await Recording.updateOne(lock, { $set: { cutStage: 'saving' } });
        newFile = await saveCut(output, rec, RECORDINGS_DIR);
        const changed = await Recording.updateOne(lock, { $set: { filename: newFile, mimeType: 'video/mp4', duration: output.duration, fileSize: output.fileSize },
          $inc: { cutRevision: 1 }, $unset: { cutState: 1, cutStarted: 1, cutPreviousKey: 1, cutStage: 1, cutRange: 1 } });
        await discard(changed.modifiedCount ? rec.filename : newFile);
      } catch (err) {
        await Recording.updateOne(lock, { $set: { cutState: 'failed' } });
        logger.error('Recording cut failed', { recording: key, error: err.message });
      } finally { cutWorkers.delete(key); if (review) await review.cleanup(); }
    }
    void processCut().catch(err => logger.error('Recording cut cleanup failed', { recording: key, error: err.message }));
    res.status(202).json({ state: 'processing' });
  } catch (err) { next(err); }
});

// GET /api/recordings/:id/stream — stream with range support
router.get("/:id/stream", verifyToken, async (req, res) => {
  try {
    const { role, id: userId } = req.user;
    const rec = await getRecording(req.db).findById(req.params.id);
    if (!rec) return notFound(res, "Recording not found");

    // Allow-list: admin, the recording's teacher, or its student once shared.
    // (Sub-admins use /sub-admin-scope/recordings; parents have no access.)
    const inMyGroupClass = role === "student" && rec.groupClassId && rec.visibleToStudent &&
      !!(await getGroupClassModel(req.db).exists({ _id: rec.groupClassId, "enrollments.studentId": oid(userId) }));
    const allowed =
      role === "admin" ||
      (role === "teacher" && rec.teacherId.toString() === userId) ||
      (role === "student" && rec.studentId?.toString() === userId && rec.visibleToStudent) ||
      inMyGroupClass;
    if (!allowed || (role === "student" && rec.cutState)) return forbidden(res, "Access denied");

    // Recorded elsewhere — hand back the saved link
    if (rec.source === "external") return res.json({ url: rec.externalUrl, external: true });

    // ── S3: return presigned URL as JSON so the browser uses it directly ─────
    // (A redirect causes a cross-origin preflight to S3 which CORS can't satisfy)
    if (useS3) {
      const { getPresignedUrl } = await import('../utils/s3.js');
      const url = await getPresignedUrl(rec.filename, 3600);
      return res.json({ url });
    }

    // ── Local disk: range-request streaming ───────────────────────────────────
    const filePath = path.join(RECORDINGS_DIR, rec.filename);
    if (!fs.existsSync(filePath))
      return notFound(res, "File not found on disk");

    sendVideoFile(req, res, filePath, rec.mimeType || "video/webm");
  } catch (err) {
    logger.error("Recording stream error:", { error: err?.message });
    serverError(res, undefined, err);
  }
});

// GET /api/recordings/:id/download — admin or the owning teacher
router.get("/:id/download", verifyToken, async (req, res) => {
  try {
    const { role, id: userId } = req.user;
    if (role !== "admin" && role !== "teacher") return forbidden(res, "Access denied");

    const rec = await getRecording(req.db).findById(req.params.id);
    if (!rec) return notFound(res, "Recording not found");
    if (role === "teacher" && rec.teacherId.toString() !== userId)
      return forbidden(res, "Access denied");

    if (rec.source === "external") return res.json({ url: rec.externalUrl, external: true });

    const filename = `recording-${rec._id}${rec.mimeType === "video/mp4" ? ".mp4" : ".webm"}`;

    if (useS3) {
      const { s3 } = await import('../utils/s3.js');
      const { GetObjectCommand } = await import('@aws-sdk/client-s3');
      const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner');
      const cmd = new GetObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: rec.filename,
        ResponseContentDisposition: `attachment; filename="${filename}"`,
      });
      const url = await getSignedUrl(s3, cmd, { expiresIn: 300 });
      return res.json({ url });
    }

    const filePath = path.join(RECORDINGS_DIR, rec.filename);
    if (!fs.existsSync(filePath)) return notFound(res, "File not found");

    sendVideoDownload(res, filePath, filename, rec.mimeType || "video/webm");
  } catch (err) {
    logger.error("Recording download error:", { error: err?.message });
    serverError(res, undefined, err);
  }
});

// PATCH /api/recordings/booking/:bookingId/visibility — show/hide every video of a class
router.patch("/booking/:bookingId/visibility", verifyToken, async (req, res) => {
  try {
    const { role, id: teacherId } = req.user;
    if (role !== "teacher") return forbidden(res, "Teachers only");
    if (!mongoose.isValidObjectId(req.params.bookingId)) return badRequest(res, "Invalid bookingId");
    if (typeof req.body?.visibleToStudent !== "boolean") return badRequest(res, "visibleToStudent must be true or false");

    const { visibleToStudent } = req.body;
    const result = await getRecording(req.db).updateMany(
      // :bookingId may also be a group class id (all of that group class's videos)
      { $or: [{ bookingId: req.params.bookingId }, { groupClassId: req.params.bookingId }], teacherId },
      { $set: { visibleToStudent } },
    );
    if (result.matchedCount === 0) return notFound(res, "Recording not found");

    res.json({ success: true, visibleToStudent });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// DELETE /api/recordings/booking/:bookingId — delete every video of a class
router.delete("/booking/:bookingId", verifyToken, async (req, res) => {
  try {
    const { role, id: userId } = req.user;
    if (role !== "teacher" && role !== "admin") return forbidden(res, "Access denied");
    if (!mongoose.isValidObjectId(req.params.bookingId)) return badRequest(res, "Invalid bookingId");

    const filter = { $or: [{ bookingId: req.params.bookingId }, { groupClassId: req.params.bookingId }] }; // or a group class
    if (role === "teacher") filter.teacherId = userId;

    const parts = await getRecording(req.db).find(filter);
    if (parts.length === 0) return notFound(res, "Not found");

    await Promise.all(parts.map(rec => purgeRecording(rec)));
    res.json({ success: true, message: `Deleted ${parts.length} video${parts.length !== 1 ? "s" : ""}` });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// DELETE /api/recordings/session/:sessionId — delete every part of a recording session
router.delete("/session/:sessionId", verifyToken, async (req, res) => {
  try {
    const { role, id: userId } = req.user;
    if (role !== "teacher" && role !== "admin") return forbidden(res, "Access denied");
    if (!SESSION_ID_RE.test(req.params.sessionId)) return badRequest(res, "Invalid sessionId");

    const filter = { sessionId: req.params.sessionId };
    if (role === "teacher") filter.teacherId = userId;

    const parts = await getRecording(req.db).find(filter);
    if (parts.length === 0) return notFound(res, "Not found");

    await Promise.all(parts.map(rec => purgeRecording(rec)));
    res.json({ success: true, message: `Deleted ${parts.length} part${parts.length !== 1 ? "s" : ""}` });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// DELETE /api/recordings/:id
router.delete("/:id", verifyToken, async (req, res) => {
  try {
    const { role, id: userId } = req.user;
    const rec = await getRecording(req.db).findById(req.params.id);
    if (!rec) return notFound(res, "Not found");

    // Allow-list: only an admin or the recording's own teacher may delete
    const allowed = role === "admin" || (role === "teacher" && rec.teacherId.toString() === userId);
    if (!allowed) return forbidden(res, "Access denied");

    await purgeRecording(rec);
    res.json({ success: true, message: "Recording deleted" });
  } catch (err) {
    serverError(res, undefined, err);
  }
});

// Auto-delete scheduler — runs daily, purges expired recordings for a given center db
export function startRecordingCleanup(db) {
  const Recording = getRecording(db);
  const run = async () => {
    try {
      const expired = await Recording.find({ autoDeleteAt: { $lte: new Date() } });
      if (expired.length === 0) return;
      logger.info(`Auto-deleting ${expired.length} expired recording(s)...`);
      await Promise.all(expired.map(rec => purgeRecording(rec)));
      logger.info(`Deleted ${expired.length} recording(s)`);
    } catch (err) {
      logger.error("Recording cleanup error:", { error: err?.message });
    }
  };

  run();
  return [setInterval(run, 24 * 60 * 60 * 1000)];
}

export default router;
