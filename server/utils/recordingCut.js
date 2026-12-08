import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat, copyFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const options = { windowsHide: true, timeout: 10 * 60_000 };
const inputFlags = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,matroska,webm,ogg'];
const ffmpeg = args => run('ffmpeg', ['-nostdin', '-v', 'error', '-threads', '2', ...args], options);

export async function prepareReview(rec, directory) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'class-review-'));
  const cleanup = () => rm(tmp, { recursive: true, force: true });
  try {
    let source = path.join(directory, path.basename(rec.filename));
    if (rec.filename.startsWith('centers/')) {
      const { s3 } = await import('./s3.js');
      const { GetObjectCommand } = await import('@aws-sdk/client-s3');
      const object = await s3.send(new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: rec.filename }));
      source = path.join(tmp, 'input');
      await pipeline(object.Body, createWriteStream(source));
    }
    const webm = rec.mimeType?.includes('webm');
    const file = path.join(tmp, webm ? 'review.webm' : 'review.mp4');
    // MediaRecorder files can omit a final seek index and duration. Remux without re-encoding.
    await ffmpeg([...inputFlags, '-i', source, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy',
      '-avoid_negative_ts', 'make_zero', ...(webm ? [] : ['-movflags', '+faststart']), file]);
    return { file, tmp, cleanup, type: webm ? 'video/webm' : 'video/mp4' };
  } catch (err) { await cleanup(); throw err; }
}

async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], options);
  const data = JSON.parse(stdout);
  const duration = Number(data.format.duration);
  if (!(Number.isFinite(duration) && duration > 0)) throw Error('Unreadable recording duration');
  return { duration, audio: data.streams.some(s => s.codec_type === 'audio') };
}

export async function cutReview(review, from, to) {
  const { duration, audio } = await probe(review.file);
  if (!(from >= 0 && from < to && to <= duration + 0.05 && duration - (to - from) >= 0.2)) throw Error('Invalid cut range');
  const ranges = [[0, from], [to, duration]].filter(([a, b]) => b - a >= 0.001);
  const filters = [], labels = [];
  for (const [i, [a, b]] of ranges.entries()) {
    filters.push(`[0:v]trim=start=${a}:end=${b},setpts=PTS-STARTPTS[v${i}]`);
    labels.push(`[v${i}]`);
    if (audio) {
      filters.push(`[0:a]atrim=start=${a}:end=${b},asetpts=PTS-STARTPTS[a${i}]`);
      labels.push(`[a${i}]`);
    }
  }
  filters.push(labels.join('') + `concat=n=${ranges.length}:v=1:a=${Number(audio)}[video]` + (audio ? '[audio]' : ''));
  const file = path.join(review.tmp, 'cut.mp4');
  await ffmpeg(['-i', review.file, '-filter_complex_threads', '1', '-filter_complex', filters.join(';'), '-map', '[video]',
    ...(audio ? ['-map','[audio]','-c:a','aac'] : []), '-threads','2','-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-movflags','+faststart', file]);
  return { file, duration: (await probe(file)).duration, fileSize: (await stat(file)).size };
}

export async function saveCut(output, rec, directory) {
  const name = randomUUID() + '.mp4';
  if (rec.filename.startsWith('centers/')) {
    const { s3 } = await import('./s3.js');
    const { PutObjectCommand } = await import('@aws-sdk/client-s3');
    const key = path.posix.join(path.posix.dirname(rec.filename), name);
    await s3.send(new PutObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key, Body: createReadStream(output.file), ContentLength: output.fileSize, ContentType: 'video/mp4' }));
    return key;
  }
  await copyFile(output.file, path.join(directory, name));
  return name;
}
