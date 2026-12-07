// Project: the opened source and the pick list (frame indices, in pick order), persisted in CUT_SHEET_DATA.
//
// Other modules read and follow the project through:
//   getProject()          -> { source, picks } (a copy: source is the opened mp4 path or null, picks are frame indices)
//   onProjectChange(fn)   -> fn(project) runs (and is awaited) after every change; returns an unsubscribe
//
// The source follows POST /api/open (src/video.js): opening a different path makes it the source and clears the picks;
// opening the same path again keeps them.
//
// Persistence: every change is written to <CUT_SHEET_DATA>/project.json (a temp file, then a rename, so a crash
// leaves the old file or the new one, never half of one) before the request answers. At startup this module loads
// that file and, when it names a source, reopens the video with openVideo() (the probe POST /api/open uses), so
// frames, layout and export work after a restart without the page opening it again. The server answers nothing
// until this module has loaded, so that is done before /api/health first answers. A missing or unreadable
// project.json starts an empty project.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpError } from './http.js';
import { getVideo, onVideoOpen, openVideo } from './video.js';

// server.js resolves CUT_SHEET_DATA (default <repo>/data), creates it, and writes it back to the env before it
// imports src/. The fallback only matters when this module is imported on its own.
const DATA = path.resolve(process.env.CUT_SHEET_DATA || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data'));
const FILE = path.join(DATA, 'project.json');

let source = null;
let picks = [];
const listeners = new Set();

export const getProject = () => ({ source, picks: [...picks] });

export function onProjectChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/* ---- persistence ---- */

let tmpSeq = 0;
let writing = Promise.resolve();

/** Write `project` to project.json atomically: a unique temp file in the same folder, flushed, then renamed over. */
async function write(project) {
  const tmp = `${FILE}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    await fs.promises.mkdir(DATA, { recursive: true });
    const fh = await fs.promises.open(tmp, 'w');
    try {
      await fh.writeFile(JSON.stringify(project, null, 2) + '\n');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.promises.rename(tmp, FILE);
  } catch (e) {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
    throw httpError(500, `could not save ${FILE}: ${e.message}`);
  }
}

/** Saves run one at a time, in the order the changes happened, so an older state never lands after a newer one. */
function save(project) {
  const done = writing.catch(() => {}).then(() => write(project));
  writing = done;
  return done;
}

/** The saved project, or null when project.json is missing or unreadable (logged, then an empty project). */
function load() {
  let text;
  try {
    text = fs.readFileSync(FILE, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`project: cannot read ${FILE} (${e.message}); starting an empty project`);
    return null;
  }
  try {
    const saved = JSON.parse(text);
    const okSource = saved?.source === null || (typeof saved?.source === 'string' && path.isAbsolute(saved.source));
    const okPicks = Array.isArray(saved?.picks) && saved.picks.every((f) => Number.isInteger(f) && f >= 0);
    if (!okSource || !okPicks) throw new Error('expected {"source": <absolute path> or null, "picks": [frame, ...]}');
    return { source: saved.source, picks: saved.source === null ? [] : saved.picks };
  } catch (e) {
    console.error(`project: ${FILE} is unreadable (${e.message}); starting an empty project`);
    return null;
  }
}

/** Every mutation ends here: saves, tells the listeners, then answers the project. */
async function changed() {
  const project = getProject();
  await save(project);
  for (const fn of listeners) await fn(project);
  return project;
}

onVideoOpen(async (video) => {
  if (video.path !== source) {
    source = video.path;
    picks = [];
  }
  await changed();
});

/* ---- startup: load the saved project and reopen its video ---- */

const saved = load();
if (saved) {
  source = saved.source;
  picks = saved.picks;
  if (source) {
    try {
      await openVideo(source);
      console.log(`project: reopened ${source} with ${picks.length} pick(s)`);
    } catch (e) {
      // Keep the saved source and picks: POST /api/open with the same path (once the file is back) restores them.
      console.error(`project: cannot reopen ${source} (${e.message}); open it again to keep working on the picks`);
    }
  }
}

/** A frame index of the open video, or a 400. */
function frameIndex(value) {
  const video = getVideo();
  if (!video || video.path !== source) throw httpError(400, 'no video is open: POST /api/open first');
  if (!Number.isInteger(value)) throw httpError(400, `frame must be an integer, got ${JSON.stringify(value)}`);
  if (value < 0 || value >= video.frameCount) {
    throw httpError(400, `frame ${value} is out of range: the video has frames 0 to ${video.frameCount - 1}`);
  }
  return value;
}

/** A position in a list of `length` items, or a 400. */
function position(value, name, length) {
  if (!Number.isInteger(value)) throw httpError(400, `${name} must be an integer, got ${JSON.stringify(value)}`);
  if (value < 0 || value >= length) {
    throw httpError(400, length
      ? `${name} ${value} is out of range: positions are 0 to ${length - 1}`
      : `${name} ${value} is out of range: there are no picks`);
  }
  return value;
}

export function appendPick(frame) {
  picks.push(frameIndex(frame));
  return changed();
}

export function removePick(at) {
  picks.splice(position(at, 'position', picks.length), 1);
  return changed();
}

/** Remove the pick at `from` and insert it at `to` (a position in the list after the removal). */
export function movePick(from, to) {
  position(from, 'from', picks.length);
  position(to, 'to', picks.length);
  const [frame] = picks.splice(from, 1);
  picks.splice(to, 0, frame);
  return changed();
}

export const routes = [
  { method: 'GET', path: '/api/project', handler: () => getProject() },
  { method: 'POST', path: '/api/picks', handler: (req, res, { body }) => appendPick(body?.frame) },
  { method: 'POST', path: '/api/picks/move', handler: (req, res, { body }) => movePick(body?.from, body?.to) },
  {
    method: 'DELETE',
    path: '/api/picks/:position',
    handler: (req, res, { params }) => {
      const at = /^\d+$/.test(params.position) ? Number(params.position) : params.position;
      return removePick(at);
    },
  },
];
