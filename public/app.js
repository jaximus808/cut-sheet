// Cut Sheet page: open an mp4 by path, step frames with the arrow keys, pick with `m`, drop the last pick with
// Backspace. The server owns the project (source + picks); this page mirrors it.
//
// Picks are applied here at once (so the keys feel instant) and sent to the server one request at a time, in key
// order; when the last queued request answers, the server's project replaces the local copy.

const SHEET_COLUMNS = 4;

const $ = (id) => document.getElementById(id);
const els = {
  form: $('open-form'),
  path: $('open-path'),
  message: $('message'),
  meta: $('video-meta'),
  stage: $('stage'),
  viewer: $('viewer'),
  timecode: $('timecode'),
  frameIndex: $('frame-index'),
  count: $('pick-count'),
  picks: $('picks'),
  picksEmpty: $('picks-empty'),
};

const state = {
  source: null, // the project's mp4 path
  video: null, // { width, height, fps, frameCount, duration } once it is open
  videoKey: 0, // bumped on every open, so answers about a previous video are dropped
  frame: 0,
  picks: [],
};

/* ---- helpers ---- */

const pad2 = (n) => String(n).padStart(2, '0');

/** Non-drop-frame 'HH:MM:SS:FF' at the source rate, the same count the sheet prints (src/sheet.js timecode). */
function timecode(frame, fps) {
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

const frameUrl = (k) => `/api/frame/${k}.png`;

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (r.headers.get('content-type') || '').includes('json') ? await r.json().catch(() => null) : null;
  if (!r.ok) throw new Error(data?.error || `${method} ${url} answered ${r.status}`);
  return data;
}

function showMessage(text, isError = false) {
  els.message.textContent = text;
  els.message.title = text;
  els.message.classList.toggle('is-error', isError && !!text);
}

/* ---- one server change at a time, in the order they were asked for ---- */

let chain = Promise.resolve();
let pending = 0;

function enqueue(task) {
  pending++;
  const run = chain.then(task).finally(() => pending--);
  chain = run.catch(() => {});
  return run;
}

/** Apply a pick change locally now, send it after the changes before it; the last answer is the truth. */
function mutate(apply, send) {
  apply();
  renderPicks();
  enqueue(async () => {
    let project;
    try {
      project = await send();
    } catch (e) {
      showMessage(e.message, true);
      project = await api('GET', '/api/project').catch(() => null);
    }
    if (project && pending === 1) adoptPicks(project);
  });
}

function adoptPicks(project) {
  state.picks = Array.isArray(project.picks) ? project.picks : [];
  renderPicks();
}

/* ---- opening ---- */

/** Make `meta` the open video (at frame 0) with the project's `picks`, and redraw everything for it. */
function setVideo(source, meta, picks) {
  state.videoKey++;
  state.source = source;
  state.video = meta;
  state.frame = 0;
  state.picks = Array.isArray(picks) ? picks : [];
  els.path.value = source;
  els.meta.textContent = `${meta.width} × ${meta.height} · ${+meta.fps.toFixed(3)} fps`;
  els.picks.style.setProperty('--aspect', `${meta.width} / ${meta.height}`);
  els.picks.replaceChildren(); // tiles show frames of the previous video
  viewer.shown = null;
  warm.clear();
  els.viewer.hidden = true;
  els.stage.classList.add('has-video');
  renderFrame();
  renderPicks();
}

function openPath(path) {
  els.path.setAttribute('aria-busy', 'true');
  showMessage('Opening…');
  return enqueue(async () => {
    try {
      const meta = await api('POST', '/api/open', { path });
      // Opening a different file clears the picks; opening the project's own source keeps them.
      const project = await api('GET', '/api/project');
      showMessage('');
      setVideo(path, meta, project.picks);
      if (document.activeElement === els.path) els.path.blur(); // so the frame keys work straight away
    } catch (e) {
      showMessage(e.message, true);
    } finally {
      els.path.removeAttribute('aria-busy');
    }
  });
}

els.form.addEventListener('submit', (e) => {
  e.preventDefault();
  const path = els.path.value.trim();
  if (path) openPath(path);
  else showMessage('Type the absolute path of an mp4.', true);
});

/* ---- the viewer: one frame request at a time, always for the newest frame asked for ---- */

const viewer = { busy: false, shown: null, url: null, failed: false };
const warm = new Set(); // frames the server has extracted for this video (its cache answers them at once)

async function frameBlob(k) {
  const r = await fetch(frameUrl(k));
  if (!r.ok) {
    const data = await r.json().catch(() => null);
    throw new Error(data?.error || `frame ${k} answered ${r.status}`);
  }
  return r.blob();
}

/** Point the viewer at `url` and wait until it has loaded (or failed to). */
function showInViewer(url) {
  return new Promise((resolve) => {
    els.viewer.onload = els.viewer.onerror = () => resolve();
    els.viewer.src = url;
  });
}

async function pump() {
  if (viewer.busy) return;
  viewer.busy = true;
  try {
    while (state.video && viewer.shown !== state.frame) {
      const key = state.videoKey;
      const k = state.frame;
      let blob;
      try {
        blob = await frameBlob(k);
      } catch (e) {
        if (key === state.videoKey) {
          viewer.shown = k; // no retry loop: the next step asks again
          viewer.failed = true;
          showMessage(e.message, true);
        }
        continue;
      }
      if (key !== state.videoKey) continue;
      warm.add(k);
      const url = URL.createObjectURL(blob);
      await showInViewer(url);
      if (viewer.url) URL.revokeObjectURL(viewer.url);
      viewer.url = url;
      if (key !== state.videoKey) continue; // a new video opened meanwhile: setVideo hid the viewer, keep going
      viewer.shown = k;
      els.viewer.alt = `Frame ${k}`;
      els.viewer.hidden = false;
      if (viewer.failed) {
        viewer.failed = false;
        showMessage('');
      }
    }
  } finally {
    viewer.busy = false;
  }
  prefetchNeighbours();
}

let prefetching = false;
/** Warm the server's cache with the frames either side, so a single step shows at once. */
async function prefetchNeighbours() {
  if (prefetching) return;
  prefetching = true;
  try {
    for (const d of [1, -1]) {
      const key = state.videoKey;
      const k = state.frame + d;
      if (!state.video || viewer.busy || viewer.shown !== state.frame) break;
      if (k < 0 || k >= state.video.frameCount || warm.has(k)) continue;
      try {
        const r = await fetch(frameUrl(k));
        await r.arrayBuffer();
        if (r.ok && key === state.videoKey) warm.add(k);
      } catch {
        break;
      }
    }
  } finally {
    prefetching = false;
  }
}

/* ---- rendering ---- */

function renderFrame() {
  const v = state.video;
  els.frameIndex.textContent = v ? String(state.frame) : '–';
  els.timecode.textContent = v ? timecode(state.frame, v.fps) : '--:--:--:--';
  for (const li of els.picks.children) li.classList.toggle('is-current', v !== null && Number(li.dataset.frame) === state.frame);
  pump();
}

function makeTile(frame) {
  const li = document.createElement('li');
  li.className = 'pick';
  li.dataset.testid = 'pick';
  li.dataset.frame = String(frame);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tile';
  button.title = `Show frame ${frame}`;

  const img = document.createElement('img');
  img.className = 'thumb';
  img.alt = '';
  img.decoding = 'async';
  img.src = frameUrl(frame);

  const cap = document.createElement('span');
  cap.className = 'cap';
  const pos = document.createElement('span');
  pos.className = 'pos';
  const tc = document.createElement('span');
  tc.className = 'tc';
  tc.textContent = state.video ? timecode(frame, state.video.fps) : '--:--:--:--';
  cap.append(pos, tc);

  button.append(img, cap);
  li.append(button);
  return li;
}

/** Re-render the pick list, reusing the tiles already loaded (a tile per frame occurrence), so nothing refetches. */
function renderPicks() {
  const pool = new Map();
  for (const li of els.picks.children) {
    const f = Number(li.dataset.frame);
    if (!pool.has(f)) pool.set(f, []);
    pool.get(f).push(li);
  }
  const tiles = state.picks.map((frame, i) => {
    const li = pool.get(frame)?.shift() || makeTile(frame);
    li.dataset.position = String(i);
    li.querySelector('.pos').textContent = pad2(i + 1);
    li.classList.toggle('is-current', state.video !== null && frame === state.frame);
    return li;
  });
  els.picks.replaceChildren(...tiles);
  els.picksEmpty.hidden = state.picks.length > 0;
  els.count.textContent = `${state.picks.length} / ${SHEET_COLUMNS} columns`;
  els.count.title = `${state.picks.length} picked, exported ${SHEET_COLUMNS} columns wide`;
}

els.picks.addEventListener('click', (e) => {
  const li = e.target.closest('[data-testid="pick"]');
  if (!li || !state.video) return;
  state.frame = Number(li.dataset.frame);
  renderFrame();
});

/* ---- keys (anywhere but a text field) ---- */

function step(delta) {
  if (!state.video) return;
  const next = Math.min(state.video.frameCount - 1, Math.max(0, state.frame + delta));
  if (next === state.frame) return;
  state.frame = next;
  renderFrame();
}

function markFrame() {
  if (!state.video) return;
  const frame = state.frame;
  mutate(() => state.picks.push(frame), () => api('POST', '/api/picks', { frame }));
}

function removeLastPick() {
  if (!state.picks.length) return;
  const at = state.picks.length - 1;
  mutate(() => state.picks.pop(), () => api('DELETE', `/api/picks/${at}`));
}

const isTextField = (el) => el instanceof HTMLElement && (el.isContentEditable || el.matches('input, textarea, select'));

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTextField(e.target)) {
    if (e.key === 'Escape') e.target.blur();
    return;
  }
  switch (e.key) {
    case 'ArrowRight':
      e.preventDefault();
      step(1);
      break;
    case 'ArrowLeft':
      e.preventDefault();
      step(-1);
      break;
    case 'm':
    case 'M':
      e.preventDefault();
      if (!e.repeat) markFrame();
      break;
    case 'Backspace':
      e.preventDefault();
      removeLastPick();
      break;
  }
});

/* ---- on load: the saved project ---- */

enqueue(async () => {
  let project;
  try {
    project = await api('GET', '/api/project');
  } catch (e) {
    showMessage(`Could not read the project: ${e.message}`, true);
    return;
  }
  state.source = project.source;
  state.picks = Array.isArray(project.picks) ? project.picks : [];
  if (project.source) {
    els.path.value = project.source;
    try {
      // Reopening the project's own source keeps its picks; it answers the size and rate the page needs.
      setVideo(project.source, await api('POST', '/api/open', { path: project.source }), state.picks);
    } catch (e) {
      showMessage(`Cannot reopen ${project.source}: ${e.message}`, true);
    }
  }
  renderFrame();
  renderPicks();
});
