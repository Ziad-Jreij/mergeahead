// Who may talk to this server at all.
//
// The server streams everyone's uncommitted code. Two browser attacks would let
// an unrelated web page read it, and neither is stopped by the shared token
// (which is optional on localhost):
//
//   1. Cross-origin. A page on evil.example opens a WebSocket to
//      ws://localhost:4000. WebSockets are NOT covered by CORS, so the browser
//      lets it through unless the server checks the Origin header itself.
//
//   2. DNS rebinding. evil.example re-points its own DNS name at 127.0.0.1.
//      Now Origin and Host agree (both say evil.example), so an origin check
//      alone passes. Checking that the Host header is a loopback name closes it.
//
// Pure functions, no I/O: server/index.js applies them to Express and Socket.IO.

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopback(hostname) {
  if (!hostname) return false;
  const h = String(hostname).toLowerCase();
  return LOOPBACK_NAMES.has(h) || h.startsWith("127.") || h.endsWith(".localhost");
}

// "localhost:4000" -> "localhost", "[::1]:4000" -> "[::1]"
function hostnameOf(hostHeader) {
  if (!hostHeader) return "";
  const h = String(hostHeader).trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0];
}

export function parseList(value) {
  return String(value || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

// Decide one request.
//
//   headers   - { origin, host } as the client sent them
//   bindHost  - the interface the server listens on
//   allowedOrigins - extra browser origins allowed to connect (team mode, when
//                    the dashboard is served from somewhere else)
//
// Returns { ok: true } or { ok: false, reason }.
export function checkRequest({ origin, host } = {}, { bindHost = "127.0.0.1", allowedOrigins = [] } = {}) {
  // Bound to loopback: only loopback names may be used to reach us. This is the
  // DNS-rebinding guard. Bound to a real interface (team mode) the operator has
  // chosen to be reachable by name, and AHEAD_TOKEN is the gate instead.
  if (isLoopback(bindHost) && !isLoopback(hostnameOf(host))) {
    return { ok: false, reason: `host ${host || "(none)"} is not a loopback name` };
  }

  // No Origin header: not a browser (connector daemon, MCP server, curl).
  if (!origin) return { ok: true };

  const o = String(origin).replace(/\/+$/, "");
  if (allowedOrigins.includes(o)) return { ok: true };

  // Same-origin: the dashboard this server itself serves.
  try {
    const u = new URL(o);
    if (u.host.toLowerCase() === String(host || "").toLowerCase()) return { ok: true };
  } catch {
    return { ok: false, reason: `unparseable origin ${origin}` };
  }
  return { ok: false, reason: `cross-origin request from ${origin}` };
}
