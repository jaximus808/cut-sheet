// Video: probing the opened mp4 and extracting exact frames. Shells out to the ffprobe / ffmpeg on PATH.
//
// Other modules import the opened video from here:
//   getVideo()          -> { path, width, height, fps, frameCount, duration, startTime } or null before anything is
//                          opened (startTime: the presentation time of frame 0, in seconds)
//   openVideo(path)     -> probes an absolute mp4 path, makes it the open video, answers its metadata
//   onVideoOpen(fn)     -> fn(video) runs (and is awaited) after every successful open; returns an unsubscribe
//   framePng(index)     -> Promise<Buffer>: that exact frame (0-based) of the open video as a PNG at source size.
//                          Throws httpError 409 with no video open, 404 for an index outside 0..frameCount-1.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { httpError } from './http.js';

const FFPROBE = process.env.FFPROBE || 'ffprobe';
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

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

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1 << 24, ...opts }, (err, stdout, stderr) => {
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
      '-show_entries', 'stream=width,height,r_frame_rate,avg_frame_rate,nb_frames,nb_read_packets,duration,start_time:format=duration,start_time',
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

  // The presentation time of frame 0, so frame k is at startTime + k / fps (constant frame rate).
  const finite = (v) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
  const startTime = finite(s.start_time) ?? finite(info.format?.start_time) ?? 0;

  return { width: s.width, height: s.height, fps, frameCount: Math.round(frameCount), duration, startTime };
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
  frames = newFrameStore(current);
  for (const fn of listeners) await fn(current);
  return current;
}

/* ---- frames ---- */

const CACHE_BYTES = 64 << 20; // extracted PNGs kept for the open video
const MAX_JOBS = 4; // ffmpeg processes extracting at once; the rest wait their turn

// The open video's extracted frames: PNGs by index (Map order: least recently used first) and extractions in flight.
// Opening a video replaces the store, so an extraction that finishes for a video no longer open lands in its old one.
const newFrameStore = (video) => ({ video, cache: new Map(), bytes: 0, inflight: new Map() });
let frames = newFrameStore(null);

let running = 0;
const waiting = [];
/** Run `fn` once fewer than MAX_JOBS are running. A finishing job hands its slot straight to the next in line. */
async function limited(fn) {
  if (running < MAX_JOBS) running++;
  else await new Promise((resolve) => waiting.push(resolve));
  try {
    return await fn();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

function remember(store, k, png) {
  if (png.length > CACHE_BYTES) return;
  store.cache.set(k, png);
  store.bytes += png.length;
  for (const [old, buf] of store.cache) {
    if (store.bytes <= CACHE_BYTES) break;
    store.cache.delete(old);
    store.bytes -= buf.length;
  }
}

/**
 * Extract frame `k` of `video` as a PNG at source size.
 *
 * Exact for constant frame rate: frame k presents at startTime + k / fps, so it is the first frame at or after
 * half a frame before that time, however its timestamp rounds, and frame k-1 is half a frame too early. ffmpeg
 * first jumps (a plain keyframe seek, no trimming) to a point a pre-roll before the frame, then the select filter
 * drops every decoded frame until that time, on the stream's own timestamps (-copyts). The pre-roll covers mp4
 * B-frame reordering, where the keyframe a seek finds by decode time can present after the time it was asked for.
 */
async function extractFrame(video, k) {
  const at = video.startTime + (k - 0.5) / video.fps;
  const seek = k / video.fps - Math.max(2, 16 / video.fps);
  const args = ['-v', 'error', '-nostdin', '-copyts'];
  if (seek > 0) args.push('-noaccurate_seek', '-ss', seek.toFixed(6));
  args.push(
    '-i', video.path,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `select=gte(t\\,${at.toFixed(6)})`,
    '-frames:v', '1',
    '-fps_mode', 'passthrough',
    '-f', 'image2pipe', '-c:v', 'png', '-pix_fmt', 'rgb24',
    'pipe:1',
  );
  let png;
  try {
    png = await run(FFMPEG, args, { encoding: 'buffer', maxBuffer: 1 << 28, timeout: 120_000 });
  } catch (e) {
    if (e.code === 'ENOENT') throw httpError(500, `${FFMPEG} is not on PATH`);
    throw httpError(500, `ffmpeg could not extract frame ${k}: ${e.stderr || e.message}`);
  }
  if (!png.length) throw httpError(500, `ffmpeg produced no picture for frame ${k} of ${video.path}`);
  return png;
}

/** Frame `index` (0-based) of the open video as a PNG Buffer at source size. Cached per open video. */
export async function framePng(index) {
  const video = current;
  if (!video) throw httpError(409, 'no video is open');
  const k = typeof index === 'number' ? index : /^\d+$/.test(String(index)) ? Number(index) : NaN;
  if (!Number.isSafeInteger(k) || k < 0 || k >= video.frameCount) {
    throw httpError(404, `no frame ${index}: frames run 0..${video.frameCount - 1}`);
  }
  const store = frames;
  const hit = store.cache.get(k);
  if (hit) {
    store.cache.delete(k); // most recently used goes to the end
    store.cache.set(k, hit);
    return hit;
  }
  let job = store.inflight.get(k);
  if (!job) {
    job = limited(() => extractFrame(video, k))
      .then((png) => {
        remember(store, k, png);
        return png;
      })
      .finally(() => store.inflight.delete(k));
    store.inflight.set(k, job);
  }
  return job;
}

export const routes = [
  {
    method: 'GET',
    path: '/api/frame/:index.png',
    handler: async (req, res, { params }) => {
      const png = await framePng(params.index);
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': png.length,
        // The URL names a frame of whichever video is open, so a browser must not reuse it across opens.
        'cache-control': 'no-store',
      });
      res.end(png);
    },
  },
  {
    method: 'POST',
    path: '/api/open',
    handler: async (req, res, { body }) => {
      const { width, height, fps, frameCount, duration } = await openVideo(body?.path);
      return { width, height, fps, frameCount, duration };
    },
  },
];
