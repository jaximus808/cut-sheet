// Sheet: the contact sheet's layout (and, later, its PNG export).
//
// The layout is the single source of truth for where everything sits on the sheet. The PNG export must draw from
// exactly the object layoutForProject() / computeLayout() answers, never recompute positions of its own.
//
//   computeLayout({ picks, width, height, fps, columns })  pure: picks are frame indices in pick order, width/height
//                                                          the source size, fps its frame rate. Answers
//                                                          { columns, cellWidth, cellHeight, width, height, cells }
//   layoutForProject(columns)                              the same for the current project and its source video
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
import { httpError } from './http.js';
import { getProject } from './project.js';
import { getVideo, probe } from './video.js';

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

export const routes = [
  {
    method: 'GET',
    path: '/api/sheet/layout',
    handler: (req, res, { query }) => layoutForProject(parseColumns(query.columns)),
  },
];
