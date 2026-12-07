// Sheet: the contact sheet's layout and its PNG export.
//
// The layout is the single source of truth for where everything sits on the sheet. The PNG export draws from
// exactly the object layoutForProject() / computeLayout() answers, never recomputing positions of its own.
//
//   computeLayout({ picks, width, height, fps, columns })  pure: picks are frame indices in pick order, width/height
//                                                          the source size, fps its frame rate. Answers
//                                                          { columns, cellWidth, cellHeight, width, height, cells }
//   layoutForProject(columns)                              the same for the current project and its source video
//   exportSheet(columns, file)                             writes the current project's sheet to `file` (an absolute
//                                                          path) as a PNG; answers { path }
//   timecode(frame, fps)                                   'HH:MM:SS:FF'
//
// Geometry (all integer pixels, origin top-left of the sheet):
//
//   +-- MARGIN ------------------------------------------------------------+
//   |  +-----------+  GAP  +-----------+  GAP  +-----------+  GAP  +-----  |
//   |  |  picture  |       |  picture  |       |  picture  |       |       |
//   |  | (x,y,w,h) |       |           |       |           |       |       |
//   |  +-----------+       +-----------+       +-----------+       +-----  |
//   |  | timecode  |  LABEL_HEIGHT strip under each picture                |
//   |  +-----------+                                                       |
//   |      GAP                                                             |
//   |  +-----------+  (a partial last row starts at the left)              |
//   ...
//
// A cell is { frame, x, y, width, height, timecode }: x,y,width,height is the picture; its label strip is the
// rectangle { x, y: y + height, width, height: LABEL_HEIGHT } directly below it. cellWidth is the picture width and
// cellHeight the picture height plus LABEL_HEIGHT. The sheet's width and height include the margins and gaps.
//
// Export: a SHEET_BACKGROUND sheet; each cell's picture is its frame from the same extraction as /api/frame
// (framePng), scaled by ffmpeg to the cell's width x height as raw RGB and copied in at x,y; the cell's timecode is
// drawn in LABEL_TEXT with the bitmap font from src/png.js, centred in the strip below the picture.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { httpError } from './http.js';
import { blit, createImage, drawText, encodePng, FONT_HEIGHT, textWidth } from './png.js';
import { getProject } from './project.js';
import { framePng, getVideo, openVideo, probe } from './video.js';

export const MARGIN = 24;
export const GAP = 16;
export const LABEL_HEIGHT = 28;
/** Pictures keep the source width, clamped to this range (scaled with the source aspect). */
export const MAX_PICTURE_WIDTH = 480;
export const MIN_PICTURE_WIDTH = 160;
export const DEFAULT_COLUMNS = 4;
export const MAX_COLUMNS = 64;

const pad2 = (n) => String(n).padStart(2, '0');

/**
 * Non-drop-frame timecode at the source rate: frame 121 at 2 fps is '00:01:00:01'. A fractional rate counts frames
 * at its nominal whole rate (29.97 -> 30), as NDF timecode does. Rates under 1 fps have one frame per tick: FF is 00.
 */
export function timecode(frame, fps) {
  let seconds, ff;
  if (fps >= 1) {
    const base = Math.round(fps);
    seconds = Math.floor(frame / base);
    ff = frame % base;
  } else {
    seconds = Math.floor(frame / fps);
    ff = 0;
  }
  return `${pad2(Math.floor(seconds / 3600))}:${pad2(Math.floor(seconds / 60) % 60)}:${pad2(seconds % 60)}:${pad2(ff)}`;
}

/** The picture size for a source: its own width clamped to [MIN, MAX]_PICTURE_WIDTH, height from its aspect. */
function pictureSize(width, height) {
  const w = Math.min(MAX_PICTURE_WIDTH, Math.max(MIN_PICTURE_WIDTH, Math.round(width)));
  return { width: w, height: Math.max(1, Math.round((w * height) / width)) };
}

/** Pure: lay out `picks` (frame indices, in pick order) for a width x height source at `fps`, `columns` wide. */
export function computeLayout({ picks, width, height, fps, columns = DEFAULT_COLUMNS }) {
  if (!(width > 0 && height > 0)) throw new Error(`computeLayout: bad source size ${width}x${height}`);
  if (!(fps > 0)) throw new Error(`computeLayout: bad frame rate ${fps}`);
  if (!Number.isInteger(columns) || columns < 1) throw new Error(`computeLayout: bad column count ${columns}`);

  const picture = pictureSize(width, height);
  const cellWidth = picture.width;
  const cellHeight = picture.height + LABEL_HEIGHT;

  const cells = picks.map((frame, i) => {
    const col = i % columns;
    const row = Math.floor(i / columns);
    return {
      frame,
      x: MARGIN + col * (cellWidth + GAP),
      y: MARGIN + row * (cellHeight + GAP),
      width: picture.width,
      height: picture.height,
      timecode: timecode(frame, fps),
    };
  });

  // The sheet is as wide as the columns it uses (fewer picks than columns: no empty space on the right) and as tall
  // as its rows. With no picks it is just the margins.
  const usedColumns = Math.min(columns, picks.length);
  const rows = Math.ceil(picks.length / columns);
  const span = (n, size) => (n ? n * size + (n - 1) * GAP : 0);
  return {
    columns,
    cellWidth,
    cellHeight,
    width: 2 * MARGIN + span(usedColumns, cellWidth),
    height: 2 * MARGIN + span(rows, cellHeight),
    cells,
  };
}

/** `columns` from a query string or JSON body: absent means DEFAULT_COLUMNS, anything else must be 1..MAX_COLUMNS. */
export function parseColumns(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_COLUMNS;
  const n = typeof value === 'string' && /^\s*\d+\s*$/.test(value) ? Number(value) : value;
  if (!Number.isInteger(n) || n < 1 || n > MAX_COLUMNS) {
    throw httpError(400, `columns must be an integer from 1 to ${MAX_COLUMNS}, got ${JSON.stringify(value)}`);
  }
  return n;
}

/** The layout of the current project's picks. 400 when there is no source. */
export async function layoutForProject(columns = DEFAULT_COLUMNS) {
  const { source, picks } = getProject();
  if (!source) throw httpError(400, 'no video is open: POST /api/open first');
  // The open video is normally the project's source; if it is not open (say, the project was restored from disk
  // without reopening it), probe the source for its size and rate without changing what is open.
  const open = getVideo();
  const video = open && open.path === source ? open : await probe(source);
  return computeLayout({ picks, width: video.width, height: video.height, fps: video.fps, columns });
}

/* ---- export ---- */

const FFMPEG = process.env.FFMPEG || 'ffmpeg';
export const SHEET_BACKGROUND = [0x14, 0x14, 0x17]; // #141417
export const LABEL_TEXT = [0xe8, 0xe8, 0xec];
const LABEL_PADDING = 4; // px kept clear around the timecode inside its strip
const MAX_JOBS = 4; // ffmpeg scaling processes at once

/** Run ffmpeg with `input` on stdin; answers its stdout. */
function ffmpegPipe(args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => (err += d));
    child.stdin.on('error', () => {}); // ffmpeg exiting early (EPIPE) is reported by its exit code
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? httpError(500, `${FFMPEG} is not on PATH`) : e);
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out));
      else reject(httpError(500, `ffmpeg failed (${signal || `exit ${code}`}): ${err.trim().slice(-500)}`));
    });
    child.stdin.end(input);
  });
}

/** Frame `frame` of the open video (the /api/frame extraction) scaled to width x height, as raw RGB. */
async function frameRgb(frame, width, height) {
  const png = await framePng(frame);
  const data = await ffmpegPipe(
    [
      '-v', 'error',
      '-f', 'png_pipe', '-i', 'pipe:0',
      '-vf', `scale=${width}:${height}:flags=bicubic`,
      '-frames:v', '1',
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
    ],
    png,
  );
  if (data.length !== width * height * 3) {
    throw httpError(500, `ffmpeg gave ${data.length} bytes for frame ${frame}, expected ${width}x${height} RGB`);
  }
  return { width, height, data };
}

/** Map `items` through async `fn`, at most `limit` at a time. */
async function mapLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/**
 * The largest font scale at which `text` fits a strip `width` wide and LABEL_HEIGHT tall, inside LABEL_PADDING
 * (2 at the current sizes: 14 px tall digits, a 112 px wide timecode, so it fits the narrowest picture).
 */
function labelScale(text, width) {
  const byHeight = Math.floor((LABEL_HEIGHT - 2 * LABEL_PADDING) / FONT_HEIGHT);
  const byWidth = Math.floor((width - 2 * LABEL_PADDING) / textWidth(text, 1));
  return Math.max(1, Math.min(byHeight, byWidth));
}

/** Draw the sheet for `layout` (pictures from the open video) into a new RGB image. */
async function renderSheet(layout) {
  const sheet = createImage(layout.width, layout.height, SHEET_BACKGROUND);
  // A frame picked twice (at the same cell size) is extracted and scaled once.
  const key = (c) => `${c.frame}@${c.width}x${c.height}`;
  const unique = [...new Map(layout.cells.map((c) => [key(c), c])).values()];
  const pictures = new Map(
    await mapLimited(unique, MAX_JOBS, async (c) => [key(c), await frameRgb(c.frame, c.width, c.height)]),
  );
  for (const cell of layout.cells) {
    blit(sheet, pictures.get(key(cell)), cell.x, cell.y);

    const scale = labelScale(cell.timecode, cell.width);
    const tx = cell.x + Math.floor((cell.width - textWidth(cell.timecode, scale)) / 2);
    const ty = cell.y + cell.height + Math.floor((LABEL_HEIGHT - FONT_HEIGHT * scale) / 2);
    drawText(sheet, cell.timecode, tx, ty, scale, LABEL_TEXT);
  }
  return sheet;
}

/** `file` checked as somewhere a PNG can be written: an absolute path in an existing folder, not a folder itself. */
async function exportTarget(file) {
  if (typeof file !== 'string' || !file) throw httpError(400, 'expected {"columns": n, "path": "<absolute png path>"}');
  if (!path.isAbsolute(file)) throw httpError(400, `path must be absolute: ${file}`);
  const dir = path.dirname(file);
  const dirStat = await fs.promises.stat(dir).catch(() => null);
  if (!dirStat?.isDirectory()) throw httpError(400, `no such folder: ${dir}`);
  const fileStat = await fs.promises.stat(file).catch(() => null);
  if (fileStat && !fileStat.isFile()) throw httpError(400, `not a file: ${file}`);
  return file;
}

/** Write `buf` to `file` through a temp file in the same folder and a rename, so a reader never sees half a PNG. */
async function writeAtomic(file, buf) {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, file);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    const status = ['EACCES', 'EPERM', 'EROFS', 'ENOENT', 'ENOTDIR', 'EISDIR'].includes(e.code) ? 400 : 500;
    throw httpError(status, `cannot write ${file}: ${e.message}`);
  }
}

export async function exportSheet(columns, file) {
  await exportTarget(file);
  const { source } = getProject();
  if (!source) throw httpError(400, 'no video is open: POST /api/open first');
  // Pictures come from the open video, so the source must be it. It normally is; if reopening it at startup failed,
  // try again now (opening the source's own path keeps the picks).
  if (getVideo()?.path !== source) await openVideo(source);

  const layout = await layoutForProject(columns);
  if (!layout.cells.length) throw httpError(400, 'there are no picks to export: mark a frame first');

  const sheet = await renderSheet(layout);
  if (getVideo()?.path !== source) throw httpError(409, 'a different video was opened during the export; export again');
  await writeAtomic(file, await encodePng(sheet));
  return { path: file };
}

export const routes = [
  {
    method: 'GET',
    path: '/api/sheet/layout',
    handler: (req, res, { query }) => layoutForProject(parseColumns(query.columns)),
  },
  {
    method: 'POST',
    path: '/api/sheet/export',
    handler: (req, res, { body }) => exportSheet(parseColumns(body?.columns), body?.path),
  },
];
