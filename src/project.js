// Project: the opened source and the pick list (frame indices, in pick order). Held in memory here.
//
// Other modules read and follow the project through:
//   getProject()          -> { source, picks } (a copy: source is the opened mp4 path or null, picks are frame indices)
//   onProjectChange(fn)   -> fn(project) runs (and is awaited) after every change; returns an unsubscribe
//
// The source follows POST /api/open (src/video.js): opening a different path makes it the source and clears the picks;
// opening the same path again keeps them.
import { httpError } from './http.js';
import { getVideo, onVideoOpen } from './video.js';

let source = null;
let picks = [];
const listeners = new Set();

export const getProject = () => ({ source, picks: [...picks] });

export function onProjectChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Every mutation ends here: tells the listeners, then answers the project. */
async function changed() {
  const project = getProject();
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
