// Small HTTP helpers shared by server.js and the route modules. This module exports no `routes`, so the router
// imports it like any other file in src/ and mounts nothing from it.

/** An error that answers with its own status. Throw it from a route handler: `throw httpError(400, 'no path')`. */
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const httpError = (status, message) => new HttpError(status, message);

/** Answer `body` as JSON with `status`. */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/** Answer `{ "error": message }` with `status`. */
export const sendError = (res, status, message) => sendJson(res, status, { error: message });
