// Cut Sheet server: a plain node:http server with a small router.
//
// Environment
//   PORT            HTTP port (default 3000)
//   HOST            interface to bind (default 127.0.0.1: the API reads files by path, keep it local)
//   CUT_SHEET_DATA  folder the app owns for project state (default ./data); created if missing. server.js
//                   writes the resolved absolute path back to process.env.CUT_SHEET_DATA, so modules can read it.
//
// Route modules
//   Every .js file in src/ is imported at startup. A module that exports `routes` gets them mounted; one that
//   doesn't (a helper such as src/http.js) is simply imported. Missing modules are fine: nothing is hard-wired.
//
//   export const routes = [
//     { method: 'POST', path: '/api/picks',               handler: async (req, res, ctx) => project },
//     { method: 'GET',  path: '/api/frame/:index.png',    handler: async (req, res, ctx) => { res.end(png) } },
//     { method: 'DELETE', path: /^\/api\/picks\/(?<position>\d+)$/, handler },
//   ];
//
//   path      a string, where `:name` matches one path segment (up to the next `/` or literal text after it),
//             or a RegExp whose named groups become params. Matched against the URL path, without the query.
//   ctx       { params, query, body, dataDir, url }. The same params, query and body are also set on `req`.
//             body is the parsed JSON request body (undefined when there is none; invalid JSON answers 400).
//   handler   return a value to answer it as JSON 200, or write to `res` yourself and return nothing (the router
//             then leaves `res` alone, so a handler may stream after it returns, and must end `res` itself).
//             Throw httpError(status, message) from src/http.js to answer `{ "error": message }` with that
//             status; any other throw answers 500.
//
// Anything not under /api/ is a static file from public/ (`/` is public/index.html).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sendError, sendJson } from './src/http.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(ROOT, 'src');
const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const DATA = path.resolve(process.env.CUT_SHEET_DATA || path.join(ROOT, 'data'));
const MAX_BODY = 1 << 20;

fs.mkdirSync(DATA, { recursive: true });
process.env.CUT_SHEET_DATA = DATA;

/* ---- routes ---- */

/** Compile a route path to a RegExp with named groups. `:name` matches up to the next `/` or literal. */
function compilePath(p) {
  if (p instanceof RegExp) return p;
  let src = '';
  let last = 0;
  for (const m of p.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
    src += escapeRegExp(p.slice(last, m.index)) + `(?<${m[1]}>[^/]+?)`;
    last = m.index + m[0].length;
  }
  src += escapeRegExp(p.slice(last));
  return new RegExp(`^${src}$`);
}
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Accepts `routes` as an array of { method, path, handler } or an object { 'GET /api/x': handler }. */
function normalizeRoutes(routes, file) {
  const list = Array.isArray(routes)
    ? routes
    : Object.entries(routes).map(([key, handler]) => {
        const [method, p] = key.trim().split(/\s+/);
        return { method, path: p, handler };
      });
  return list.map((r) => {
    if (!r || typeof r.handler !== 'function' || !r.path) throw new Error(`${file}: a route needs a path and a handler`);
    return { method: String(r.method || 'GET').toUpperCase(), pattern: compilePath(r.path), handler: r.handler, file };
  });
}

async function loadRoutes() {
  const files = fs.existsSync(SRC) ? fs.readdirSync(SRC).filter((f) => f.endsWith('.js')).sort() : [];
  const table = [];
  for (const file of files) {
    let mod;
    try {
      mod = await import(pathToFileURL(path.join(SRC, file)).href);
    } catch (e) {
      console.error(`src/${file} failed to load; its routes are not mounted:\n${e.stack || e}`);
      continue;
    }
    if (!mod.routes) continue;
    const routes = normalizeRoutes(mod.routes, `src/${file}`);
    table.push(...routes);
    for (const r of routes) console.log(`mounted ${r.method.padEnd(6)} ${r.pattern.source}  (src/${file})`);
  }
  return table;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) reject(Object.assign(new Error('request body too large'), { status: 413 }));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

async function handleApi(table, req, res, url) {
  let methodMismatch = false;
  for (const route of table) {
    const m = route.pattern.exec(url.pathname);
    if (!m) continue;
    if (route.method !== req.method && !(route.method === 'GET' && req.method === 'HEAD')) {
      methodMismatch = true;
      continue;
    }
    const params = {};
    try {
      for (const [k, v] of Object.entries(m.groups || {})) params[k] = v === undefined ? v : decodeURIComponent(v);
    } catch {
      return sendError(res, 400, 'bad path');
    }
    let body;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const text = await readBody(req);
      if (text.trim()) {
        try {
          body = JSON.parse(text);
        } catch {
          return sendError(res, 400, 'request body is not valid JSON');
        }
      }
    }
    const query = Object.fromEntries(url.searchParams);
    Object.assign(req, { params, query, body });
    const result = await route.handler(req, res, { params, query, body, dataDir: DATA, url });
    // Returning nothing means the handler owns `res` (it may still be streaming), so leave it alone.
    if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
    return;
  }
  if (methodMismatch) return sendError(res, 405, `${req.method} is not allowed on ${url.pathname}`);
  sendError(res, 404, `no route for ${req.method} ${url.pathname}`);
}

/* ---- static files ---- */

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, `${req.method} is not allowed on ${url.pathname}`);
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    return sendError(res, 400, 'bad path');
  }
  let file = path.join(PUBLIC, path.normalize(rel));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return sendError(res, 403, 'outside public/');
  let stat;
  try {
    stat = fs.statSync(file);
    if (stat.isDirectory()) {
      file = path.join(file, 'index.html');
      stat = fs.statSync(file);
    }
  } catch {
    return sendError(res, 404, `not found: ${url.pathname}`);
  }
  if (!stat.isFile()) return sendError(res, 404, `not found: ${url.pathname}`);
  res.writeHead(200, {
    'content-type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'content-length': stat.size,
    'cache-control': 'no-store',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

/* ---- server ---- */

const table = [
  ...normalizeRoutes(
    [
      { method: 'GET', path: '/api/health', handler: () => ({ ok: true }) },
      // The page cannot know CUT_SHEET_DATA; it builds the export path (<dataDir>/sheet.png) from this.
      { method: 'GET', path: '/api/config', handler: () => ({ dataDir: DATA }) },
    ],
    'server.js',
  ),
  ...(await loadRoutes()),
];

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) await handleApi(table, req, res, url);
    else serveStatic(req, res, url);
  } catch (e) {
    const status = Number.isInteger(e?.status) && e.status >= 400 && e.status < 600 ? e.status : 500;
    if (status >= 500) console.error(`${req.method} ${url.pathname} failed:\n${e?.stack || e}`);
    if (!res.headersSent) sendError(res, status, e?.message || 'internal error');
    else res.destroy();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Cut Sheet on http://${HOST}:${PORT}  (data: ${DATA})`);
});

function shutdown() {
  server.close(() => process.exit(0));
  server.closeAllConnections?.();
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
