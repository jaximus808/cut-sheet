// Video: probing the opened mp4 (and, later, frame extraction). Shells out to the ffprobe on PATH.
//
// Other modules import the opened video from here:
//   getVideo()          -> { path, width, height, fps, frameCount, duration } or null before anything is opened
//   openVideo(path)     -> probes an absolute mp4 path, makes it the open video, answers its metadata
//   onVideoOpen(fn)     -> fn(video) runs (and is awaited) after every successful open; returns an unsubscribe
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { httpError } from './http.js';

const FFPROBE = process.env.FFPROBE || 'ffprobe';

let current = null;
const listeners = new Set();

export const getVideo = () => current;

export function onVideoOpen(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** "24/1" -> 24, "30000/1001" -> 29.97..., "0/0" or junk -> NaN. */
function parseRate(rate) {
  const [num, den = '1'] = String(rate || '').split('/');
  const n = Number(num), d = Number(den);
  return n > 0 && d > 0 ? n / d : NaN;
}

const positive = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1 << 24 }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '').trim();
        reject(err);
      } else resolve(stdout);
    });
  });
}

/** Probe an mp4's first video stream: { width, height, fps, frameCount, duration }. */
export async function probe(file) {
  let out;
  try {
    // -count_packets demuxes the whole stream without decoding it: one packet per video frame in an mp4, so
    // nb_read_packets is the exact frame count, where the container's nb_frames is only what the header claims.
    out = await run(FFPROBE, [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-count_packets',
      '-show_entries', 'stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_packets,duration:format=duration',
      '-of', 'json',
      file,
    ]);
  } catch (e) {
    if (e.code === 'ENOENT') throw httpError(500, `${FFPROBE} is not on PATH`);
    throw httpError(400, `not a readable video: ${e.stderr || e.message}`);
  }
  const info = JSON.parse(out);
  const s = info.streams?.[0];
  if (!s) throw httpError(400, `no video stream in ${file}`);

  let fps = parseRate(s.r_frame_rate);
  if (!Number.isFinite(fps)) fps = parseRate(s.avg_frame_rate);
  if (!Number.isFinite(fps)) throw httpError(400, `cannot read the frame rate of ${file}`);

  const streamDuration = positive(s.duration) ?? positive(info.format?.duration);
  const frameCount = positive(s.nb_read_packets) ?? positive(s.nb_frames) ?? Math.round((streamDuration || 0) * fps);
  if (!frameCount) throw httpError(400, `no video frames in ${file}`);
  const duration = streamDuration ?? frameCount / fps;

  return { width: s.width, height: s.height, fps, frameCount: Math.round(frameCount), duration };
}

/** Make `file` (an absolute mp4 path) the open video. Errors are httpErrors: 400 for a bad or missing file. */
export async function openVideo(file) {
  if (typeof file !== 'string' || !file) throw httpError(400, 'expected {"path": "<absolute mp4 path>"}');
  if (!path.isAbsolute(file)) throw httpError(400, `path must be absolute: ${file}`);
  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch {
    throw httpError(400, `no such file: ${file}`);
  }
  if (!stat.isFile()) throw httpError(400, `not a file: ${file}`);

  const meta = await probe(file);
  current = { path: file, ...meta };
  for (const fn of listeners) await fn(current);
  return current;
}

export const routes = [
  {
    method: 'POST',
    path: '/api/open',
    handler: async (req, res, { body }) => {
      const { width, height, fps, frameCount, duration } = await openVideo(body?.path);
      return { width, height, fps, frameCount, duration };
    },
  },
];
