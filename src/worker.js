import { HISTORY_KEY_RE } from "../public/graph-inspector.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, x-e2e-token",
};

const OWN_PEER_REPO = "https://github.com/ankushKun/gun";
// WebSocket close reasons are capped at 123 bytes, so this stays short.
const OWN_PEER_HINT = `Host your own Gun peer: ${OWN_PEER_REPO}`;
const SOUL_BLOCKED_ERR = `soul not allowed. ${OWN_PEER_HINT}`;

function originBlocked() {
  return json(
    { error: "origin not allowed", message: OWN_PEER_HINT, repo: OWN_PEER_REPO },
    { status: 403 },
  );
}

const MESH_ALARM_MS = 5 * 60 * 1000;

const MAX_MESH_PEERS = 20;
// Workers Free caps SQLite-backed DO storage at 5 GB per account; evict well before that.
const STORAGE_LIMIT_BYTES = 5 * 1000 * 1000 * 1000;
const STORAGE_EVICT_AT_BYTES = 4 * 1024 * 1024 * 1024;
const STORAGE_EVICT_BYTES = 512 * 1024 * 1024;

const GRAPH_SOULS_DEFAULT_LIMIT = 100;
const GRAPH_SOULS_MAX_LIMIT = 500;
const GRAPH_SUBGRAPH_DEFAULT_NODES = 200;
const GRAPH_SUBGRAPH_MAX_NODES = 500;
const GRAPH_SUBGRAPH_MAX_DEPTH = 2;
// Tree view: walk down from each root, taking only a node's newest children so the
// whole structure fits the node budget; the rest load when the node is opened.
const GRAPH_TREE_CHILDREN = 8;
const GRAPH_TREE_MAX_DEPTH = 32;
const GRAPH_TREE_BRANCH_PASSES = 4;
const GRAPH_FIELD_PREVIEW_LEN = 80;
const GRAPH_INSPECTOR_COLLAPSE_AT = 12;
const GRAPH_INSPECTOR_MAP_PREVIEW = 15;

// ponytail: hot nodes stay in memory so repeated Gun gets cost no rows_read while the DO is awake.
const NODE_CACHE_MAX_ENTRIES = 2000;
const NODE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SEEN_MESSAGE_TTL_MS = 5 * 60 * 1000;
const SEEN_MESSAGE_MAX = 10_000;

// ponytail: legacy KV nodes move to SQL in small batches; ~3 rows_written per node
// (row + index + KV delete), so 100 per 10 min stays well under the 100k/day free limit.
const NODE_MIGRATION_KEY = "nodeMigration";
const NODE_MIGRATION_BATCH = 100;
const NODE_MIGRATION_INTERVAL_MS = 10 * 60 * 1000;

// ponytail: souls under these prefixes are presence data (cursors, heartbeats,
// reactions) that clients discard within seconds. They live in memory only, so a
// mouse move never costs a SQLite row. Override with EPHEMERAL_PREFIXES (comma list).
const DEFAULT_EPHEMERAL_PREFIXES = ["ankush-one/live"];
// Every live writer beats well inside this (presence 20s, IRC 5s, music 8s).
const EPHEMERAL_TTL_MS = 2 * 60 * 1000;
const EPHEMERAL_MAX_ENTRIES = 5000;
const EPHEMERAL_MAX_BYTES = 24 * 1024 * 1024;

// Free-tier daily limits for SQLite-backed Durable Objects. The guard sheds load in
// stages well before them: Cloudflare blocks *every* storage call once a limit is
// crossed, which took the whole relay down on 2026-10-13.
const ROWS_READ_DAILY_LIMIT = 5_000_000;
const ROWS_WRITTEN_DAILY_LIMIT = 100_000;
const BUDGET_STAGES = [
  { name: "explorer-paused", at: 0.5 }, // explorer listings and housekeeping stop
  { name: "writes-paused", at: 0.8 }, // puts to stored souls are refused
  { name: "reads-paused", at: 0.92 }, // uncached gets of stored souls are refused
];
// Free plan Durable Object requests per UTC day. The docs only state the 20:1 ratio
// for incoming WebSocket messages on Paid, so count every frame (ratio 1) until the
// Cloudflare dashboard shows otherwise. Past LOAD_SHED_AT the relay tells clients
// (a {dam: "load"} message) to stop sending cursors and stretch their beats.
const REQUESTS_DAILY_LIMIT = 100_000;
const FRAME_RATIO = 1;
const LOAD_SHED_AT = 0.7;
const LOAD_STAGE = "live-slow";
const BUDGET_KEY = "rowBudget";
const BUDGET_PERSIST_EVERY_ROWS = 500;
const BUDGET_PERSIST_MIN_ROWS = 50;
const BUDGET_PERSIST_EVERY_MS = 60_000;
const BUDGET_PERSIST_EVERY_FRAMES = 2000;
const BUDGET_PERSIST_MIN_FRAMES = 200;

// Housekeeping: delete the rows that live souls left in SQL before they went
// ephemeral, and collect tombstones nobody can resurrect any more.
const HOUSEKEEPING_KEY = "housekeeping";
const HOUSEKEEPING_INTERVAL_MS = 10 * 60 * 1000;
const EPHEMERAL_SWEEP_BATCH = 500;
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOMBSTONE_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE_GC_BATCH = 500;
const STORAGE_RETRY_MS = 60_000;

// Write-behind for stored souls: a burst of puts to one soul (a sticky note drag,
// typing, a run of paint strokes) costs one row write per flush instead of one per
// put. Relays and acks go out at once; the pending timer keeps the object awake
// (it cannot hibernate with a timer set), so the buffer is not lost to hibernation.
// Puts whose writer waits on an ack (`ok` on the wire) are written before the ack.
const WRITE_BEHIND_IDLE_MS = 1000;
const WRITE_BEHIND_MAX_MS = 5000;

const NODE_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS nodes (
    soul TEXT PRIMARY KEY,
    data TEXT NOT NULL,
    label TEXT NOT NULL,
    updated REAL NOT NULL,
    oldest REAL NOT NULL,
    bytes INTEGER NOT NULL,
    live INTEGER NOT NULL
  )`,
  // ponytail: covering + partial, so "most recent N" reads ~N index rows and skips tombstones.
  `CREATE INDEX IF NOT EXISTS nodes_live_updated ON nodes (updated DESC, soul, label) WHERE live = 1`,
];

const UPSERT_NODE_SQL = `INSERT INTO nodes (soul, data, label, updated, oldest, bytes, live)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(soul) DO UPDATE SET
    data = excluded.data,
    label = excluded.label,
    updated = excluded.updated,
    oldest = excluded.oldest,
    bytes = excluded.bytes,
    live = excluded.live`;

const INSERT_LEGACY_NODE_SQL = `INSERT INTO nodes (soul, data, label, updated, oldest, bytes, live)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(soul) DO NOTHING`;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "permissions-policy": "geolocation=(), microphone=(), camera=()",
};

function json(data, init = {}) {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: {
      ...JSON_HEADERS,
      ...SECURITY_HEADERS,
      ...(init.headers || {}),
    },
  });
}

function routeToPeerObject(request, env) {
  const id = env.GUN_PEER.idFromName("default");
  return env.GUN_PEER.get(id).fetch(request);
}

function detectStorageBackend(storage) {
  // ponytail: CF exposes sqlite vs legacy kv only via storage.sql; no local/prod string
  if (storage?.sql) {
    return "durable-object-sqlite";
  }
  return "durable-object-kv";
}

/** LRU of parsed nodes keyed by soul. `node: null` caches a known miss. */
class NodeCache {
  constructor(maxEntries = NODE_CACHE_MAX_ENTRIES, maxBytes = NODE_CACHE_MAX_BYTES) {
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.bytes = 0;
  }

  get(soul) {
    const entry = this.entries.get(soul);
    if (!entry) {
      return undefined;
    }
    this.entries.delete(soul);
    this.entries.set(soul, entry);
    return entry;
  }

  set(soul, node, json = null) {
    this.delete(soul);
    // ponytail: parsed object + json string ≈ 3× the serialized size
    const size = json ? json.length * 3 : 64;
    if (size > this.maxBytes / 4) {
      return;
    }
    this.entries.set(soul, { node, json, size });
    this.bytes += size;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldest] = this.entries.keys();
      this.delete(oldest);
    }
  }

  delete(soul) {
    const entry = this.entries.get(soul);
    if (entry) {
      this.bytes -= entry.size;
      this.entries.delete(soul);
    }
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}

function parseEphemeralPrefixes(raw) {
  if (typeof raw !== "string") {
    return [...DEFAULT_EPHEMERAL_PREFIXES];
  }
  const list = raw
    .split(",")
    .map((p) => p.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return list;
}

function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now = Date.now()) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}

/**
 * Budget rank at which `action` stops. With protected prefixes set, writes to any other
 * soul stop at the first stage, so a public app cannot spend the protected site's rows.
 */
function storageCeiling(action, soul, protectedPrefixes) {
  if (action === "write" && protectedPrefixes.length && !soulInPrefixes(soul, protectedPrefixes)) {
    return 1;
  }
  return { explorer: 1, housekeeping: 1, write: 2, read: 3 }[action] ?? 3;
}

/** Rows eviction may delete: everything outside the protected prefixes. */
function evictionCandidates(rows, protectedPrefixes) {
  return protectedPrefixes.length ? rows.filter((row) => !soulInPrefixes(row.soul, protectedPrefixes)) : rows;
}

/** Where the daily row budget stands: stage name, rank (0 = ok) and fraction used. */
function budgetStage(budget, limits) {
  const fraction = Math.max(
    limits.rowsRead > 0 ? budget.rowsRead / limits.rowsRead : 0,
    limits.rowsWritten > 0 ? budget.rowsWritten / limits.rowsWritten : 0,
  );
  let stage = "ok";
  let rank = 0;
  BUDGET_STAGES.forEach((s, i) => {
    if (fraction >= s.at) {
      stage = s.name;
      rank = i + 1;
    }
  });
  return { stage, rank, fraction };
}

/**
 * Memory-only graph nodes for presence-style souls. Insertion order is
 * last-touched order (set() re-inserts), so expiry walks from the front.
 */
class EphemeralStore {
  constructor(prefixes = DEFAULT_EPHEMERAL_PREFIXES, { ttlMs = EPHEMERAL_TTL_MS, maxEntries = EPHEMERAL_MAX_ENTRIES, maxBytes = EPHEMERAL_MAX_BYTES } = {}) {
    this.prefixes = [...prefixes];
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.entries = new Map();
    this.bytes = 0;
  }

  matches(soul) {
    return typeof soul === "string" && this.prefixes.some((p) => soul === p || soul.startsWith(`${p}/`));
  }

  /** The prefix root a soul belongs to, so parent refs stop being rebuilt there. */
  rootOf(soul) {
    return this.prefixes.find((p) => soul === p || soul.startsWith(`${p}/`)) ?? null;
  }

  get size() {
    return this.entries.size;
  }

  get(soul, now = Date.now()) {
    const entry = this.entries.get(soul);
    if (!entry) {
      return undefined;
    }
    if (now - entry.touched > this.ttlMs) {
      this.expire(soul);
      return undefined;
    }
    return entry;
  }

  /**
   * The node as a reader should see it: links to live children that have expired
   * (or were never seen since the object woke) are left out, so a new visitor only
   * fetches the people who are actually here. Returns the entry itself when nothing
   * was dropped.
   */
  view(soul, now = Date.now()) {
    const entry = this.get(soul, now);
    if (!entry) {
      return undefined;
    }
    let node = null;
    for (const [field, value] of Object.entries(entry.node)) {
      if (field === "_" || !isGunLink(value) || !this.matches(value["#"]) || this.get(value["#"], now)) {
        continue;
      }
      node ||= { ...entry.node, _: { ...entry.node._, ">": { ...entry.node._?.[">"] } } };
      delete node[field];
      delete node._[">"][field];
    }
    return node ? { ...entry, node, json: JSON.stringify(node) } : entry;
  }

  set(soul, node, json, now = Date.now()) {
    this.delete(soul);
    const entry = { node, json, touched: now, updated: nodeUpdated(node), size: json.length };
    this.entries.set(soul, entry);
    this.bytes += entry.size;
    this.sweep(now);
    return entry;
  }

  /** Keep an entry alive without changing it (a parent whose child just moved). */
  touch(soul, now = Date.now()) {
    const entry = this.entries.get(soul);
    if (!entry) {
      return;
    }
    this.entries.delete(soul);
    entry.touched = now;
    this.entries.set(soul, entry);
  }

  delete(soul) {
    const entry = this.entries.get(soul);
    if (entry) {
      this.bytes -= entry.size;
      this.entries.delete(soul);
    }
  }

  /** Drop an expired node and its key in the parent room, quietly (no relay). */
  expire(soul) {
    this.delete(soul);
    const cut = soul.lastIndexOf("/");
    if (cut <= 0) {
      return;
    }
    const parentSoul = soul.slice(0, cut);
    const key = soul.slice(cut + 1);
    const parent = this.entries.get(parentSoul);
    if (!parent || !isGunLink(parent.node[key]) || parent.node[key]["#"] !== soul) {
      return;
    }
    delete parent.node[key];
    if (parent.node._?.[">"]) {
      delete parent.node._[">"][key];
    }
    const json = JSON.stringify(parent.node);
    this.bytes += json.length - parent.size;
    parent.json = json;
    parent.size = json.length;
  }

  sweep(now = Date.now()) {
    for (const [soul, entry] of this.entries) {
      if (now - entry.touched > this.ttlMs) {
        this.expire(soul);
      } else {
        break;
      }
    }
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const [oldest] = this.entries.keys();
      this.expire(oldest);
    }
  }

  /** Listing rows for the explorer, same shape as the SQL index rows. */
  list({ prefix = "", query = "", now = Date.now() } = {}) {
    this.sweep(now);
    const rows = [];
    for (const [soul, entry] of this.entries) {
      if (prefix && !soul.startsWith(prefix)) {
        continue;
      }
      if (query && !soul.toLowerCase().includes(query)) {
        continue;
      }
      if (!nodeHasContent(entry.node)) {
        continue;
      }
      rows.push({ soul, label: nodeLabel(entry.node, soul), updated: entry.updated, ephemeral: true });
    }
    return rows;
  }

  clear() {
    this.entries.clear();
    this.bytes = 0;
  }
}

function nodeRowValues(soul, node, json) {
  return [
    soul,
    json,
    nodeLabel(node, soul),
    nodeUpdated(node),
    nodeOldestTimestamp(node),
    json.length,
    nodeHasContent(node) ? 1 : 0,
  ];
}

/** Smallest string greater than every string starting with `prefix`, or null if unsafe. */
function prefixUpperBound(prefix) {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (!prefix || last >= 0xd800) {
    return null;
  }
  return prefix.slice(0, -1) + String.fromCharCode(last + 1);
}

/** Comma-separated env values. Empty and missing both mean "not configured". */
function parseCsvList(value) {
  if (typeof value !== "string") {
    return [];
  }
  return value.split(",").map((part) => part.trim()).filter(Boolean);
}

/** True when no write prefixes are configured, or `soul` is one of them or under it. */
function soulInPrefixes(soul, prefixes) {
  if (!prefixes?.length) {
    return true;
  }
  return typeof soul === "string" && prefixes.some((prefix) => soul === prefix || soul.startsWith(`${prefix}/`));
}

/**
 * Narrow a soul listing to the write allowlist.
 * A single configured prefix becomes the listing prefix, so the index range stays on the primary key.
 */
function constrainSoulPrefix(prefix, allowed) {
  if (!allowed.length) {
    return { prefix, empty: false };
  }
  if (!prefix) {
    return allowed.length === 1 ? { prefix: allowed[0], empty: false } : { prefix, empty: false };
  }
  if (allowed.some((item) => prefix === item || prefix.startsWith(`${item}/`))) {
    return { prefix, empty: false };
  }
  const narrowed = allowed.filter((item) => item === prefix || item.startsWith(`${prefix}/`));
  if (narrowed.length === 1) {
    return { prefix: narrowed[0], empty: false };
  }
  return { prefix, empty: true };
}

/** Whether a listed origin (or "*", any browser) covers `origin`. A missing Origin never matches. */
function originListed(origin, allowedOrigins) {
  return Boolean(origin) && (allowedOrigins.includes("*") || allowedOrigins.includes(origin));
}

/** Browser Origin check. An empty allowlist leaves the peer open (local dev and tests). */
function originAllowed(request, allowedOrigins) {
  if (!allowedOrigins.length) {
    return true;
  }
  return originListed(request.headers.get("origin") || "", allowedOrigins);
}

function bearerMatches(request, env) {
  const token = env?.PEERS_EDIT_TOKEN;
  if (!token) {
    return false;
  }
  const auth = request.headers.get("authorization") || "";
  return auth === `Bearer ${token}` || auth === token;
}

function localWorkerHost(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

/**
 * Production: browser Origin must be listed, or the request must carry PEERS_EDIT_TOKEN.
 * Firefox omits Origin on same-origin GET, so the dashboard is recognized by
 * Sec-Fetch-Site instead. A client with neither (another Gun peer, curl) is refused.
 * The local worker host is exempt.
 */
function requestAllowed(request, env) {
  const allowed = parseCsvList(env?.ALLOWED_ORIGINS);
  if (!allowed.length) {
    return true;
  }
  if (localWorkerHost(new URL(request.url).hostname)) {
    return true;
  }
  if (bearerMatches(request, env)) {
    return true;
  }
  if (originAllowed(request, allowed)) {
    return true;
  }
  // Pages cannot set this header. Same-origin means the dashboard on this host.
  return !request.headers.get("origin") && request.headers.get("sec-fetch-site") === "same-origin";
}

function isPeerPath(pathname) {
  return (
    pathname === "/api/stats" ||
    pathname === "/api/peers" ||
    pathname === "/api/peers/verify" ||
    pathname === "/api/peers/reconnect" ||
    pathname.startsWith("/api/e2e/") ||
    pathname === "/api/storage" ||
    pathname.startsWith("/api/storage/") ||
    pathname.startsWith("/api/graph/") ||
    pathname === "/gun"
  );
}

/** WHERE fragments for soul prefix / substring filters; range keeps prefix on the primary key. */
function soulFilterSql(prefix, query) {
  const clauses = [];
  const params = [];
  if (prefix) {
    clauses.push("soul >= ?", "substr(soul, 1, length(?)) = ?");
    params.push(prefix, prefix, prefix);
    const upper = prefixUpperBound(prefix);
    if (upper) {
      clauses.push("soul < ?");
      params.push(upper);
    }
  }
  if (query) {
    clauses.push("instr(lower(soul), ?) > 0");
    params.push(query.toLowerCase());
  }
  return { clauses, params };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      if (isPeerPath(url.pathname) && !requestAllowed(request, env)) {
        return originBlocked();
      }
      return new Response(null, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/health") {
      return json({ status: "healthy", timestamp: Date.now() });
    }

    if (isPeerPath(url.pathname)) {
      if (!requestAllowed(request, env)) {
        return originBlocked();
      }
      return routeToPeerObject(request, env);
    }

    if (env.ASSETS) {
      const response = await env.ASSETS.fetch(request);
      if (response.status !== 404) {
        return withSecurityHeaders(response);
      }
    }

    return new Response("not found", { status: 404, headers: SECURITY_HEADERS });
  },
};

function withSecurityHeaders(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function normalizePeerUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "url required" };
  }

  let input = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    input = `https://${input}`;
  }

  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    return { ok: false, error: "invalid url" };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, error: "only http(s) peer urls allowed" };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "credentials in url not allowed" };
  }

  if (isBlockedHost(parsed.hostname)) {
    return { ok: false, error: "host not allowed" };
  }

  let path = parsed.pathname.replace(/\/+$/, "") || "";
  if (!path.endsWith("/gun")) {
    path = `${path}/gun`.replace(/\/{2,}/g, "/");
  }
  parsed.pathname = path;

  return { ok: true, url: parsed.toString().replace(/\/+$/, "") || `${parsed.origin}/gun` };
}

function isBlockedHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0" ||
    host === "::1"
  ) {
    return true;
  }

  const ipMatch = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipMatch) {
    const octets = ipMatch.slice(1).map(Number);
    if (octets.some((n) => n > 255)) return true;
    const [a, b] = octets;
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }

  if (host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd")) {
    return true;
  }

  return false;
}

async function probeGunPeer(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
      headers: { accept: "application/json,text/plain,*/*" },
    });

    const upgrade = (res.headers.get("upgrade") || "").toLowerCase();
    const body = await res.text().catch(() => "");
    const gunHint =
      res.status === 426 ||
      upgrade === "websocket" ||
      /websocket required|gun|relay peer|\/gun/i.test(body);

    return {
      reachable: true,
      gunLike: gunHint,
      status: res.status,
      verified: gunHint || (res.ok && body.length < 4096),
    };
  } catch (err) {
    return {
      reachable: false,
      gunLike: false,
      verified: false,
      status: 0,
      error: err?.name === "AbortError" ? "timeout" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

// Fails closed: with no PEERS_EDIT_TOKEN configured, edits are disabled outright.
function editAuthError(request, env) {
  const token = env.PEERS_EDIT_TOKEN;
  if (!token) {
    return json({ error: "peer editing disabled" }, { status: 403 });
  }
  const auth = request.headers.get("authorization") || "";
  if (auth === `Bearer ${token}` || auth === token) {
    return null;
  }
  return json({ error: "unauthorized" }, { status: 401 });
}

function e2eAuthorized(request, env) {
  const token = env.E2E_RESET_TOKEN;
  if (!token) {
    return false;
  }
  return request.headers.get("x-e2e-token") === token;
}

export class GunPeerObject {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.remotePeers = new Map();
    this.startTime = Date.now();
    this.nodeCache = new NodeCache();
    this.ephemeral = new EphemeralStore(parseEphemeralPrefixes(env?.EPHEMERAL_PREFIXES));
    this.seenMessages = new Map();
    // Stored souls merged in memory and not yet written (see WRITE_BEHIND_*).
    this.dirty = new Map();
    this.dirtySince = 0;
    this.flushTimer = null;
    this.flushing = null;
    // What clients were last told about the daily request budget.
    this.loadStage = "ok";
    this.sqlUsage = { rowsRead: 0, rowsWritten: 0, since: this.startTime, byCategory: {} };
    this.usageCategory = "gun";
    // Rows counted today (UTC). Loaded from storage on init, persisted in chunks.
    // `frames` are inbound WebSocket messages, `requests` everything else that reached
    // the object (socket upgrades, HTTP); both feed the daily request budget.
    this.budget = { day: utcDay(), rowsRead: 0, rowsWritten: 0, frames: 0, requests: 0 };
    this.budgetLoaded = false;
    // What storage holds for today; the rest of `budget` rides in a socket attachment.
    this.budgetStored = { ...this.budget };
    this.budgetCarrier = null;
    this.budgetDirty = { rows: 0, frames: 0, since: this.startTime };
    this.budgetPersisting = false;
    // Storage can be blocked by Cloudflare once a daily limit is crossed. Memory-only
    // traffic keeps flowing while this says so; stored souls fail soft.
    this.storageHealth = { ready: false, error: null, retryAt: 0 };
    // In-memory defaults so handlers work even before (or without) storage.
    this.stats = { startTime: this.startTime, messagesProcessed: 0, bytesTransferred: 0, graphNodes: 0 };
    this.migration = { done: true, lastBatchAt: 0 };
    this.housekeeping = { ephemeralSweepDone: false, lastSweepAt: 0, sweptRows: 0, lastTombstoneGcAt: 0, tombstonesCollected: 0 };
    this.peerList = [];
    this.initialized = null;
    this.ready().catch(() => {});
  }

  /**
   * Init once per instance. A failed init (quota-blocked storage, say) is retried
   * after STORAGE_RETRY_MS; until then requests run against memory only, so live
   * cursors and presence keep relaying while stored souls answer with an error.
   */
  ready() {
    if (this.initialized) {
      return this.initialized;
    }
    if (!this.storageHealth.ready && this.storageHealth.error && Date.now() < this.storageHealth.retryAt) {
      return Promise.resolve();
    }
    this.initialized = this.initialize()
      .then(() => {
        this.storageHealth = { ready: true, error: null, retryAt: 0 };
      })
      .catch((error) => {
        this.initialized = null;
        this.storageHealth = {
          ready: false,
          error: String(error?.message || error),
          retryAt: Date.now() + STORAGE_RETRY_MS,
        };
      });
    return this.initialized;
  }

  /** A runtime storage error: if it looks like the quota block, stop touching storage for a while. */
  noteStorageError(error) {
    const message = String(error?.message || error);
    if (/quota|limit|exceeded|blocked|exhausted/i.test(message)) {
      this.storageHealth = { ready: false, error: message, retryAt: Date.now() + STORAGE_RETRY_MS };
      this.initialized = null;
    }
    return message;
  }

  budgetLimits() {
    return {
      rowsRead: Number(this.env?.ROWS_READ_DAILY_LIMIT) || ROWS_READ_DAILY_LIMIT,
      rowsWritten: Number(this.env?.ROWS_WRITTEN_DAILY_LIMIT) || ROWS_WRITTEN_DAILY_LIMIT,
    };
  }

  budgetState() {
    this.rollBudgetDay();
    const limits = this.budgetLimits();
    return { ...budgetStage(this.budget, limits), limits };
  }

  rollBudgetDay(now = Date.now()) {
    const day = utcDay(now);
    if (day !== this.budget.day) {
      this.budget = { day, rowsRead: 0, rowsWritten: 0, frames: 0, requests: 0 };
      this.budgetStored = { ...this.budget };
      this.budgetDirty = { rows: 1, frames: 0, since: now };
    }
  }

  requestLimits() {
    return {
      limit: Number(this.env?.REQUESTS_DAILY_LIMIT) || REQUESTS_DAILY_LIMIT,
      ratio: Number(this.env?.FRAME_RATIO) || FRAME_RATIO,
    };
  }

  /** Where today's Durable Object requests stand, with frames billed at the configured ratio. */
  requestState() {
    this.rollBudgetDay();
    const { limit, ratio } = this.requestLimits();
    const billed = (this.budget.requests || 0) + (this.budget.frames || 0) / ratio;
    const fraction = limit > 0 ? billed / limit : 0;
    return { billed: Math.round(billed), limit, ratio, fraction, stage: fraction >= LOAD_SHED_AT ? LOAD_STAGE : "ok" };
  }

  /** Count what reached the object; tell every client when the load stage changes. */
  countRequests({ frames = 0, requests = 0 } = {}) {
    this.rollBudgetDay();
    this.budget.frames = (this.budget.frames || 0) + frames;
    this.budget.requests = (this.budget.requests || 0) + requests;
    this.budgetDirty.frames += frames + requests;
    this.maybePersistBudget();
    const { stage } = this.requestState();
    if (stage !== this.loadStage) {
      this.loadStage = stage;
      this.broadcast(this.loadMessage());
    }
  }

  loadMessage() {
    const { stage, fraction } = this.requestState();
    return { "#": crypto.randomUUID(), dam: "load", stage, fraction: Math.round(fraction * 1000) / 1000 };
  }

  maybePersistBudget() {
    const { rows, frames, since } = this.budgetDirty;
    const elapsed = Date.now() - since;
    if (
      this.budgetLoaded &&
      this.storageHealth.ready &&
      (rows >= BUDGET_PERSIST_EVERY_ROWS ||
        frames >= BUDGET_PERSIST_EVERY_FRAMES ||
        ((rows >= BUDGET_PERSIST_MIN_ROWS || frames >= BUDGET_PERSIST_MIN_FRAMES) && elapsed >= BUDGET_PERSIST_EVERY_MS))
    ) {
      this.persistBudget().catch(() => {});
    }
  }

  /**
   * May this request spend storage rows on `action`?
   * explorer/housekeeping stop first, then writes to stored souls, then uncached reads.
   */
  canUseStorage(action, soul) {
    if (!this.storageHealth.ready) {
      return false;
    }
    return this.budgetState().rank < storageCeiling(action, soul, this.protectedPrefixes());
  }

  budgetRefusal(action) {
    const { stage } = this.budgetState();
    const reason = this.storageHealth.ready ? `relay row budget stage "${stage}"` : "relay storage is blocked";
    return `${reason}: ${action} paused until 00:00 UTC`;
  }

  countRows(rowsRead, rowsWritten) {
    if (!rowsRead && !rowsWritten) {
      return;
    }
    this.rollBudgetDay();
    this.sqlUsage.rowsRead += rowsRead;
    this.sqlUsage.rowsWritten += rowsWritten;
    const cat = (this.sqlUsage.byCategory[this.usageCategory] ||= { rowsRead: 0, rowsWritten: 0 });
    cat.rowsRead += rowsRead;
    cat.rowsWritten += rowsWritten;
    this.budget.rowsRead += rowsRead;
    this.budget.rowsWritten += rowsWritten;
    this.budgetDirty.rows += rowsRead + rowsWritten;
    this.maybePersistBudget();
  }

  async persistBudget(force = false) {
    if (!this.budgetLoaded) {
      return;
    }
    if (this.budgetPersisting) {
      // A forced save must cover counts made after the one in flight took its snapshot.
      if (!force) return;
      await this.budgetPersisting;
      return this.persistBudget(true);
    }
    if (!force && !this.budgetDirty.rows && !this.budgetDirty.frames) {
      return;
    }
    let done;
    this.budgetPersisting = new Promise((resolve) => (done = resolve));
    try {
      this.budgetDirty = { rows: 0, frames: 0, since: Date.now() };
      const value = { ...this.budget };
      await this.kvPut(BUDGET_KEY, value);
      this.budgetStored = value;
      // The put itself is one row; leaving it unpersisted avoids a persist loop.
      this.budgetDirty.rows = 0;
    } catch (error) {
      this.noteStorageError(error);
    } finally {
      this.budgetPersisting = null;
      done();
    }
  }

  async loadBudget() {
    if (this.budgetLoaded) {
      return;
    }
    const stored = await this.kvGet(BUDGET_KEY);
    this.rollBudgetDay();
    const day = this.budget.day;
    const base = stored?.day === day ? stored : { day };
    this.budgetStored = { day, ...pickBudgetCounts(base) };
    // Rows counted during this wake (before the load) stay on top of the stored total,
    // and so do the counts earlier wakes left in a socket's attachment.
    addBudgetCounts(this.budget, base);
    this.budgetCarrier = null;
    for (const ws of this.state.getWebSockets()) {
      const pending = readAttachment(ws)?.budget;
      if (pending?.day !== day) continue;
      addBudgetCounts(this.budget, pending);
      this.budgetCarrier = ws;
    }
    this.budgetLoaded = true;
  }

  /**
   * Hibernation drops the object's memory between messages, and saving the budget every
   * wake would cost a written row per message. So what is not stored yet rides in one open
   * socket's attachment (free, and it survives hibernation) until the next save; the next
   * wake adds it back. With no socket open, the wake saves it instead.
   */
  async stashBudget(closing = null) {
    if (!this.budgetLoaded) {
      return;
    }
    this.rollBudgetDay();
    const pending = { day: this.budget.day };
    let any = false;
    for (const key of BUDGET_COUNTS) {
      pending[key] = (this.budget[key] || 0) - (this.budgetStored[key] || 0);
      any ||= pending[key] > 0;
    }
    // 1 is OPEN; the Workers runtime names it READY_STATE_OPEN, not OPEN.
    const open = (ws) => ws && ws !== closing && ws.readyState === 1;
    const previous = this.budgetCarrier;
    const carrier = !any ? null : open(previous) ? previous : this.state.getWebSockets().find(open) || null;
    if (any && !carrier) {
      await this.persistBudget(true);
    }
    if (previous && previous !== carrier) {
      setAttachmentField(previous, "budget", undefined);
    }
    if (carrier) {
      setAttachmentField(carrier, "budget", pending);
    }
    this.budgetCarrier = carrier;
  }

  /** Run `fn` with its rows attributed to `category` in the since-wake usage breakdown. */
  async withUsage(category, fn) {
    const previous = this.usageCategory;
    this.usageCategory = category;
    try {
      return await fn();
    } finally {
      this.usageCategory = previous;
    }
  }

  // KV calls on a SQLite-backed object are billed as rows too; count them.
  async kvGet(key) {
    this.countRows(Array.isArray(key) ? key.length : 1, 0);
    return this.state.storage.get(key);
  }

  async kvPut(key, value) {
    this.countRows(0, 1);
    return this.state.storage.put(key, value);
  }

  async kvDelete(keys) {
    this.countRows(0, Array.isArray(keys) ? keys.length : 1);
    return this.state.storage.delete(keys);
  }

  async kvList(options) {
    const page = await this.state.storage.list(options);
    this.countRows(Math.max(1, page.size), 0);
    return page;
  }

  ensureSchema() {
    for (const statement of NODE_SCHEMA) {
      this.sqlRun(statement);
    }
  }

  sqlAll(query, ...bindings) {
    const cursor = this.state.storage.sql.exec(query, ...bindings);
    const rows = cursor.toArray();
    this.countRows(cursor.rowsRead, cursor.rowsWritten);
    return rows;
  }

  sqlRun(query, ...bindings) {
    this.sqlAll(query, ...bindings);
  }

  async initialize() {
    await this.withUsage("system", async () => {
      this.ensureSchema();
      await this.loadBudget();
      const stats = await this.kvGet("stats");
      if (stats) {
        this.stats = {
          startTime: stats.startTime || this.startTime,
          messagesProcessed: Math.max(stats.messagesProcessed || 0, this.stats.messagesProcessed),
          bytesTransferred: Math.max(stats.bytesTransferred || 0, this.stats.bytesTransferred),
          graphNodes: stats.graphNodes || 0,
          lastEviction: stats.lastEviction,
        };
      } else {
        await this.persistStats();
      }

      await this.loadNodeMigration();
      await this.loadHousekeeping();
      await this.syncGraphNodeCountIfNeeded();
      await this.loadPeerList();
      await this.purgeUnlistedOnce();
    });
    this.dropUnlistedSockets();
    await this.syncRemoteMesh();
    await this.scheduleAlarm();
  }

  protectedPrefixes() {
    return parseCsvList(this.env?.PROTECTED_PREFIXES);
  }

  writePrefixes() {
    return parseCsvList(this.env?.GUN_WRITE_PREFIXES);
  }

  soulAllowed(soul) {
    return soulInPrefixes(soul, this.writePrefixes());
  }

  /** Close hibernated sockets opened before the origin allowlist, or from an origin that is not listed. */
  dropUnlistedSockets() {
    const allowed = parseCsvList(this.env?.ALLOWED_ORIGINS);
    if (!allowed.length) {
      return;
    }
    for (const ws of this.state.getWebSockets()) {
      let attachment = {};
      try {
        attachment = ws.deserializeAttachment() || {};
      } catch {
        attachment = {};
      }
      if (attachment.localWorker || originListed(attachment.origin, allowed)) {
        continue;
      }
      try {
        ws.close(1008, OWN_PEER_HINT);
      } catch {
        // already closed
      }
    }
  }

  /**
   * Delete stored souls outside the write allowlist once per prefix list.
   * Runs on boot so strangers' data cannot sit on the node until someone calls purge.
   */
  async purgeUnlistedOnce() {
    const prefixes = this.writePrefixes();
    if (!prefixes.length) {
      return { skipped: true };
    }
    const key = prefixes.slice().sort().join(",");
    const marker = await this.kvGet("unlistedPurged");
    if (marker?.prefixes === key) {
      return { skipped: true };
    }
    const result = await this.purgeExcept(prefixes);
    await this.kvPut("unlistedPurged", { prefixes: key, at: Date.now(), deleted: result.deleted });
    return result;
  }

  /** SQL, write-behind, memory, and legacy KV: drop every soul the write allowlist does not name. */
  async purgeExcept(prefixes) {
    await this.flushDirty();
    let deleted = 0;
    for (const row of this.sqlAll("SELECT soul FROM nodes")) {
      if (soulInPrefixes(row.soul, prefixes)) {
        continue;
      }
      this.sqlRun("DELETE FROM nodes WHERE soul = ?", row.soul);
      this.nodeCache.delete(row.soul);
      this.dirty.delete(row.soul);
      deleted += 1;
    }
    for (const soul of [...this.dirty.keys()]) {
      if (!soulInPrefixes(soul, prefixes)) {
        this.dirty.delete(soul);
      }
    }
    for (const soul of [...this.ephemeral.entries.keys()]) {
      if (!soulInPrefixes(soul, prefixes)) {
        this.ephemeral.delete(soul);
      }
    }

    let startAfter;
    for (let pageNo = 0; pageNo < 40; pageNo += 1) {
      const page = await this.kvList({ prefix: "node:", limit: 128, ...(startAfter ? { startAfter } : {}) });
      const drop = [];
      for (const key of page.keys()) {
        startAfter = key;
        const soul = key.slice("node:".length);
        if (!soulInPrefixes(soul, prefixes)) {
          drop.push(key);
        }
      }
      if (drop.length) {
        await this.kvDelete(drop);
        deleted += drop.length;
      }
      if (page.size < 128) {
        break;
      }
    }

    this.stats.graphNodes = this.sqlAll("SELECT COUNT(*) AS n FROM nodes")[0].n;
    await this.persistStats();
    return { ok: true, deleted, kept: this.stats.graphNodes };
  }

  async loadHousekeeping() {
    const stored = await this.kvGet(HOUSEKEEPING_KEY);
    if (stored) {
      this.housekeeping = { ...this.housekeeping, ...stored };
    } else {
      await this.kvPut(HOUSEKEEPING_KEY, this.housekeeping);
    }
  }

  persistHousekeeping() {
    return this.kvPut(HOUSEKEEPING_KEY, this.housekeeping);
  }

  /** Delete one batch of rows that live souls left in SQL before they became memory-only. */
  async sweepEphemeralRows(limit = EPHEMERAL_SWEEP_BATCH) {
    let deleted = 0;
    for (const prefix of this.ephemeral.prefixes) {
      if (deleted >= limit) {
        break;
      }
      const lower = `${prefix}/`;
      const upper = prefixUpperBound(lower);
      const rows = this.sqlAll(
        `SELECT soul FROM nodes WHERE soul = ? OR (soul >= ? AND soul < ?) LIMIT ?`,
        prefix,
        lower,
        upper,
        limit - deleted,
      );
      for (const row of rows) {
        this.sqlRun("DELETE FROM nodes WHERE soul = ?", row.soul);
        this.nodeCache.delete(row.soul);
        deleted += 1;
      }
    }
    this.housekeeping = {
      ...this.housekeeping,
      lastSweepAt: Date.now(),
      ephemeralSweepDone: deleted < limit,
      sweptRows: (this.housekeeping.sweptRows || 0) + deleted,
    };
    await this.persistHousekeeping();
    if (deleted) {
      this.stats.graphNodes = Math.max(0, (this.stats.graphNodes || 0) - deleted);
      await this.persistStats();
    }
    return { deleted, done: this.housekeeping.ephemeralSweepDone };
  }

  /** Tombstones older than TOMBSTONE_TTL_MS: no client keeps data that long, so nothing can resurrect them. */
  async collectTombstones(limit = TOMBSTONE_GC_BATCH, now = Date.now()) {
    // ponytail: full scan (no index on dead rows), so once a day and only with budget to spare.
    const rows = this.sqlAll(
      "SELECT soul FROM nodes WHERE live = 0 AND updated < ? LIMIT ?",
      now - TOMBSTONE_TTL_MS,
      limit,
    );
    for (const row of rows) {
      this.sqlRun("DELETE FROM nodes WHERE soul = ?", row.soul);
      this.nodeCache.delete(row.soul);
    }
    this.housekeeping = {
      ...this.housekeeping,
      lastTombstoneGcAt: now,
      tombstonesCollected: (this.housekeeping.tombstonesCollected || 0) + rows.length,
    };
    await this.persistHousekeeping();
    if (rows.length) {
      this.stats.graphNodes = Math.max(0, (this.stats.graphNodes || 0) - rows.length);
      await this.persistStats();
    }
    return { collected: rows.length };
  }

  /** One housekeeping pass: migration batch, ephemeral sweep, tombstone GC, each only when due. */
  async runHousekeeping({ force = false, now = Date.now() } = {}) {
    const result = {};
    if (!this.canUseStorage("housekeeping")) {
      return { skipped: this.budgetRefusal("housekeeping") };
    }
    await this.withUsage("housekeeping", async () => {
      const due = (last, interval) => force || now - (last || 0) >= interval * 0.9;
      if (!this.migration.done && due(this.migration.lastBatchAt, NODE_MIGRATION_INTERVAL_MS)) {
        result.migration = await this.migrateLegacyNodes();
      }
      if (!this.housekeeping.ephemeralSweepDone && due(this.housekeeping.lastSweepAt, HOUSEKEEPING_INTERVAL_MS)) {
        result.sweep = await this.sweepEphemeralRows();
      }
      if (due(this.housekeeping.lastTombstoneGcAt, TOMBSTONE_GC_INTERVAL_MS)) {
        result.tombstones = await this.collectTombstones(TOMBSTONE_GC_BATCH, now);
      }
    });
    return result;
  }

  /** One alarm drives both mesh upkeep and legacy node migration; none when neither is needed. */
  async scheduleAlarm({ fromAlarm = false } = {}) {
    const now = Date.now();
    const due = [];
    if (this.peerList?.length) {
      due.push(now + MESH_ALARM_MS);
    }
    if (!this.migration.done) {
      due.push(Math.max(now + 1000, (this.migration.lastBatchAt || 0) + NODE_MIGRATION_INTERVAL_MS));
    }
    if (!this.housekeeping.ephemeralSweepDone) {
      due.push(Math.max(now + 1000, (this.housekeeping.lastSweepAt || 0) + HOUSEKEEPING_INTERVAL_MS));
    }
    due.push(Math.max(now + 1000, (this.housekeeping.lastTombstoneGcAt || 0) + TOMBSTONE_GC_INTERVAL_MS));
    if (!due.length) {
      await this.state.storage.deleteAlarm();
      return;
    }
    const next = Math.min(...due);
    const existing = fromAlarm ? null : await this.state.storage.getAlarm();
    if (existing == null || existing > next) {
      await this.state.storage.setAlarm(next);
    }
  }

  async loadNodeMigration() {
    let migration = await this.kvGet(NODE_MIGRATION_KEY);
    if (!migration) {
      const legacy = await this.kvList({ prefix: "node:", limit: 1 });
      migration = { done: legacy.size === 0, lastBatchAt: 0 };
      await this.kvPut(NODE_MIGRATION_KEY, migration);
    }
    this.migration = migration;
  }

  /** Move one batch of pre-SQL `node:` KV entries into the nodes table. */
  async migrateLegacyNodes(limit = NODE_MIGRATION_BATCH) {
    const page = await this.kvList({ prefix: "node:", limit });
    for (const [key, node] of page) {
      const soul = key.slice("node:".length);
      if (!node || typeof node !== "object" || this.ephemeral.matches(soul) || !this.soulAllowed(soul)) {
        continue;
      }
      // DO NOTHING: a newer copy may already be in SQL from a put during migration.
      this.sqlRun(INSERT_LEGACY_NODE_SQL, ...nodeRowValues(soul, node, JSON.stringify(node)));
      this.nodeCache.delete(soul);
    }
    const keys = [...page.keys()];
    for (let i = 0; i < keys.length; i += 128) {
      await this.kvDelete(keys.slice(i, i + 128));
    }

    this.migration = { done: page.size < limit, lastBatchAt: Date.now() };
    await this.kvPut(NODE_MIGRATION_KEY, this.migration);
    if (this.migration.done) {
      // ponytail: one count after migration heals any drift in the graphNodes counter
      this.stats.graphNodes = this.sqlAll("SELECT COUNT(*) AS n FROM nodes")[0].n;
      await this.persistStats();
    }
    return { migrated: keys.length, done: this.migration.done };
  }

  async loadPeerList() {
    const stored = await this.kvGet("peerList");
    this.peerList = Array.isArray(stored) ? stored : [];
  }

  persistPeerList() {
    return this.kvPut("peerList", this.peerList);
  }

  async alarm() {
    try {
      await this.runAlarm();
    } finally {
      await this.stashBudget();
    }
  }

  async runAlarm() {
    await this.ready();
    if (!this.storageHealth.ready) {
      // Storage is blocked; the next successful init re-schedules.
      return;
    }
    // ponytail: mesh upkeep + housekeeping only.
    await this.runHousekeeping();
    await this.persistBudget(true);
    if (this.peerList?.length) {
      await this.syncRemoteMesh();
    }
    await this.scheduleAlarm({ fromAlarm: true });
  }

  /**
   * Message totals. A hibernating object loses its memory between messages, so each
   * socket counts its own traffic in its attachment, which survives hibernation.
   */
  countTraffic(ws, bytes) {
    const attachment = readAttachment(ws);
    if (attachment) {
      attachment.msgs = (attachment.msgs || 0) + 1;
      attachment.bytes = (attachment.bytes || 0) + bytes;
      ws.serializeAttachment(attachment);
      return;
    }
    this.stats.messagesProcessed += 1;
    this.stats.bytesTransferred += bytes;
  }

  /** Stored totals plus what the open sockets have counted. */
  trafficTotals() {
    let messages = this.stats.messagesProcessed;
    let bytes = this.stats.bytesTransferred;
    for (const ws of this.state.getWebSockets()) {
      const attachment = readAttachment(ws);
      messages += attachment?.msgs || 0;
      bytes += attachment?.bytes || 0;
    }
    return { messages, bytes };
  }

  /** A closing socket's counts move into the stored totals. */
  async foldTraffic(ws) {
    const attachment = readAttachment(ws);
    if (!attachment?.msgs && !attachment?.bytes) {
      return;
    }
    this.stats.messagesProcessed += attachment.msgs || 0;
    this.stats.bytesTransferred += attachment.bytes || 0;
    try {
      ws.serializeAttachment({ ...attachment, msgs: 0, bytes: 0 });
    } catch {
      // closed sockets may refuse; they leave getWebSockets() anyway
    }
    await this.persistStats().catch((error) => this.noteStorageError(error));
  }

  async syncGraphNodeCountIfNeeded() {
    if (this.stats.graphNodes > 0) {
      return;
    }

    // ponytail: one O(n) count on cold start when counter missing; not per poll
    const count = this.sqlAll("SELECT COUNT(*) AS n FROM nodes")[0].n;
    if (count > 0) {
      this.stats.graphNodes = count;
      await this.persistStats();
    }
  }

  // Every entry point ends by stashing the budget, since the object may hibernate right after.
  async fetch(request) {
    try {
      return await this.handleFetch(request);
    } finally {
      await this.stashBudget();
    }
  }

  async handleFetch(request) {
    await this.ready();
    this.dropUnlistedSockets();
    // Socket upgrades and HTTP calls are one Durable Object request each.
    this.countRequests({ requests: 1 });

    const url = new URL(request.url);
    if (!requestAllowed(request, this.env)) {
      return originBlocked();
    }
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: JSON_HEADERS });
    }

    if (url.pathname === "/api/stats") {
      return json(this.statsPayload());
    }

    if (url.pathname === "/api/peers" && request.method === "GET") {
      return json({
        peers: this.peerListWithMeshStatus(),
        maxPeers: MAX_MESH_PEERS,
        editProtected: Boolean(this.env.PEERS_EDIT_TOKEN),
      });
    }

    if (url.pathname === "/api/peers/reconnect" && request.method === "POST") {
      const authError = editAuthError(request, this.env);
      if (authError) {
        return authError;
      }
      await this.syncRemoteMesh(true);
      return json({ ok: true, peers: this.peerListWithMeshStatus() });
    }

    if (url.pathname === "/api/peers/verify" && request.method === "POST") {
      return json(await this.verifyPeerRequest(request));
    }

    if (url.pathname === "/api/peers" && request.method === "POST") {
      const authError = editAuthError(request, this.env);
      if (authError) {
        return authError;
      }
      return json(await this.addPeerRequest(request));
    }

    if (url.pathname === "/api/peers" && request.method === "DELETE") {
      const authError = editAuthError(request, this.env);
      if (authError) {
        return authError;
      }
      return json(await this.removePeerRequest(url));
    }

    if (url.pathname === "/api/storage" && request.method === "DELETE") {
      const authError = editAuthError(request, this.env);
      if (authError) {
        return authError;
      }
      return json(await this.e2eReset());
    }

    if (url.pathname === "/api/storage/purge" && request.method === "POST") {
      const authError = editAuthError(request, this.env);
      if (authError) {
        return authError;
      }
      const prefixes = this.writePrefixes();
      if (!prefixes.length) {
        return json({ ok: false, error: "write prefixes are not set" }, { status: 400 });
      }
      const result = await this.purgeExcept(prefixes);
      await this.kvPut("unlistedPurged", {
        prefixes: prefixes.slice().sort().join(","),
        at: Date.now(),
        deleted: result.deleted,
      });
      return json(result);
    }

    if (url.pathname.startsWith("/api/e2e/")) {
      if (!e2eAuthorized(request, this.env)) {
        return json({ error: "e2e disabled" }, { status: 404 });
      }
      if (url.pathname === "/api/e2e/reset" && request.method === "POST") {
        return json(await this.e2eReset());
      }
      if (url.pathname === "/api/e2e/nodes" && request.method === "GET") {
        return json(await this.e2eListNodes());
      }
      if (url.pathname === "/api/e2e/seed" && request.method === "POST") {
        return json(await this.e2eSeed());
      }
      if (url.pathname === "/api/e2e/system" && request.method === "GET") {
        return json(await this.e2eSystemSnapshot());
      }
      if (url.pathname === "/api/e2e/legacy" && request.method === "POST") {
        return json(await this.e2eSeedLegacy(request));
      }
      if (url.pathname === "/api/e2e/migrate" && request.method === "POST") {
        return json(await this.e2eMigrate(url));
      }
      if (url.pathname === "/api/e2e/wake" && request.method === "POST") {
        return json(await this.e2eWake());
      }
      if (url.pathname === "/api/e2e/budget" && request.method === "POST") {
        return json(await this.e2eSetBudget(request));
      }
      if (url.pathname === "/api/e2e/housekeep" && request.method === "POST") {
        return json(await this.runHousekeeping({ force: true }));
      }
      if (url.pathname === "/api/e2e/flush" && request.method === "POST") {
        return json(await this.flushDirty());
      }
      if (url.pathname === "/api/e2e/rows" && request.method === "POST") {
        return json(await this.e2eSeedRows(request));
      }
    }

    if (url.pathname.startsWith("/api/graph/") && request.method === "GET") {
      return this.withUsage("explorer", async () => {
        if (url.pathname === "/api/graph/souls") {
          if (!this.canUseStorage("explorer")) {
            return this.budgetPausedResponse("explorer");
          }
          return json(await this.graphListSouls(url));
        }
        if (url.pathname === "/api/graph/node") {
          return json(await this.graphGetNode(url));
        }
        if (url.pathname === "/api/graph/subgraph") {
          return this.graphSubgraph(url);
        }
        return new Response("not found", { status: 404, headers: SECURITY_HEADERS });
      });
    }

    if (url.pathname === "/gun") {
      if (request.headers.get("upgrade") === "websocket") {
        return this.handleWebSocket(request);
      }

      if (request.method === "POST") {
        return this.handleHttpMessage(request);
      }

      return json(
        {
          status: "websocket required",
          peer: "/gun",
        },
        { status: 426, headers: { upgrade: "websocket" } },
      );
    }

    return new Response("not found", { status: 404, headers: SECURITY_HEADERS });
  }

  budgetPausedResponse(action) {
    return json(
      { error: this.budgetRefusal(action), paused: true, budget: this.budgetPayload() },
      { status: 429, headers: { "retry-after": String(Math.ceil((nextUtcMidnight() - Date.now()) / 1000)) } },
    );
  }

  budgetPayload() {
    const state = this.budgetState();
    return {
      day: this.budget.day,
      rowsRead: this.budget.rowsRead,
      rowsWritten: this.budget.rowsWritten,
      limits: state.limits,
      stage: state.stage,
      fraction: Math.round(state.fraction * 1000) / 1000,
      stages: BUDGET_STAGES,
      resetsAt: nextUtcMidnight(),
      requests: this.requestPayload(),
    };
  }

  requestPayload() {
    const state = this.requestState();
    return {
      frames: this.budget.frames || 0,
      requests: this.budget.requests || 0,
      billed: state.billed,
      limit: state.limit,
      frameRatio: state.ratio,
      fraction: Math.round(state.fraction * 1000) / 1000,
      stage: state.stage,
      shedAt: LOAD_SHED_AT,
    };
  }

  async handleWebSocket(request) {
    const allowed = parseCsvList(this.env?.ALLOWED_ORIGINS);
    const origin = request.headers.get("origin") || "";
    const localWorker = localWorkerHost(new URL(request.url).hostname);
    if (allowed.length && !localWorker && !originListed(origin, allowed)) {
      return originBlocked();
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Hibernation API: DO can sleep while clients stay connected (cuts free-tier duration).
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ id: crypto.randomUUID(), origin, localWorker });
    // Browsers configured with this relay never send a dam hi; connecting is their
    // hi, so a slow day is announced as soon as the socket is accepted.
    if (this.loadStage !== "ok") {
      safeSend(server, this.loadMessage());
    }

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(ws, message) {
    try {
      await this.handleSocketMessage(ws, message);
    } finally {
      await this.stashBudget();
    }
  }

  async handleSocketMessage(ws, message) {
    await this.ready();
    this.dropUnlistedSockets();
    let attachment = {};
    try {
      attachment = ws.deserializeAttachment() || {};
    } catch {
      attachment = {};
    }
    const allowed = parseCsvList(this.env?.ALLOWED_ORIGINS);
    if (allowed.length && !attachment.localWorker && !originListed(attachment.origin, allowed)) {
      try {
        ws.close(1008, OWN_PEER_HINT);
      } catch {
        // already closed
      }
      return;
    }
    this.countRequests({ frames: 1 });
    try {
      await this.handleRawMessage(message, ws);
    } catch {
      safeSend(ws, { err: "message processing failed" });
    }
  }

  async webSocketClose(ws, code, reason) {
    await this.ready();
    await this.foldTraffic(ws);
    try {
      ws.close(code, reason);
    } catch {
      // already closed
    }
    await this.stashBudget(ws);
  }

  async webSocketError(ws) {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // already closed
    }
    await this.stashBudget(ws);
  }

  async handleHttpMessage(request) {
    const text = await request.text();
    this.stats.messagesProcessed += 1;
    this.stats.bytesTransferred += text.length;

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return json({ err: "invalid json" }, { status: 400 });
    }

    const replies = await this.processPayload(payload);
    return json(replies.length === 1 ? replies[0] : replies);
  }

  async handleRawMessage(raw, sender) {
    const text = await messageToText(raw);
    this.countTraffic(sender, text.length);

    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      safeSend(sender, { err: "invalid json" });
      return;
    }

    const replies = await this.processPayload(payload, sender);
    for (const reply of replies) {
      safeSend(sender, reply);
    }
  }

  async processPayload(payload, sender) {
    const messages = Array.isArray(payload) ? payload : [payload];
    const replies = [];

    for (const message of messages) {
      if (!message || typeof message !== "object") {
        continue;
      }

      if (message.put && typeof message.put === "object") {
        const id = typeof message["#"] === "string" && message["#"] ? message["#"] : null;
        let refused = [];
        let blocked = [];
        // Duplicate ids are mesh echoes of a put we already merged and relayed.
        if (!id || !this.markSeen(id)) {
          const merge = await this.mergeGraph(message.put);
          refused = merge.refused;
          blocked = merge.blocked;
          if (Object.keys(merge.changed).length) {
            this.relayPut(merge.changed, sender, id);
          }
          // The writer passed a callback and waits on this ack: make it durable first.
          if (message.ok && this.dirty.size) {
            await this.flushDirty();
          }
        }
        if (blocked.length) {
          replies.push({ "@": message["#"], err: SOUL_BLOCKED_ERR, repo: OWN_PEER_REPO });
        } else if (refused.length) {
          replies.push({ "@": message["#"], err: `${this.budgetRefusal("writes")} (${refused.length} not stored)` });
        } else {
          replies.push({ "@": message["#"], ok: 1 });
        }
      }

      if (message.get && typeof message.get === "object") {
        replies.push(await this.readGraph(message));
      }

      // A client saying hi learns straight away if live traffic should slow down.
      if (message.dam === "?" && sender && this.loadStage !== "ok") {
        replies.push(this.loadMessage());
      }
    }

    return replies;
  }

  /** Returns true if `id` was already seen recently; records it otherwise. */
  markSeen(id, now = Date.now()) {
    const seenAt = this.seenMessages.get(id);
    if (seenAt !== undefined && now - seenAt < SEEN_MESSAGE_TTL_MS) {
      return true;
    }
    this.seenMessages.delete(id);
    this.seenMessages.set(id, now);
    while (this.seenMessages.size > SEEN_MESSAGE_MAX) {
      const [oldest] = this.seenMessages.keys();
      this.seenMessages.delete(oldest);
    }
    return false;
  }

  /**
   * Memory (live souls) → cache → SQL → (until migrated) legacy KV.
   * `legacy` marks a node still living in KV; `deferred` means the answer would
   * have needed storage rows the budget (or a storage block) does not allow right now.
   */
  async loadNodeEntry(soul, { allowStorage = true } = {}) {
    if (this.ephemeral.matches(soul)) {
      const entry = this.ephemeral.view(soul);
      return { node: entry?.node ?? null, json: entry?.json ?? null, legacy: false, ephemeral: true };
    }

    const pending = this.dirty.get(soul);
    if (pending) {
      return { node: pending.node, json: pending.json, legacy: false, pending: true };
    }

    const cached = this.nodeCache.get(soul);
    if (cached) {
      return { node: cached.node, json: cached.json, legacy: false };
    }

    if (!allowStorage) {
      return { node: null, json: null, legacy: false, deferred: true };
    }

    const [row] = this.sqlAll("SELECT data FROM nodes WHERE soul = ?", soul);
    if (row) {
      const node = JSON.parse(row.data);
      this.nodeCache.set(soul, node, row.data);
      return { node, json: row.data, legacy: false };
    }

    if (!this.migration.done) {
      const node = await this.kvGet(nodeKey(soul));
      if (node) {
        return { node, json: JSON.stringify(node), legacy: true };
      }
    }

    this.nodeCache.set(soul, null);
    return { node: null, json: null, legacy: false };
  }

  async loadNode(soul, options) {
    return (await this.loadNodeEntry(soul, options)).node;
  }

  /**
   * Live souls are path-shaped (`…/cursors/home/<id>`). When the object wakes
   * with an empty memory, a child put must put its key back into the parent
   * room, or new visitors never learn who else is here.
   */
  rebuildEphemeralParents(soul, changed, now = Date.now()) {
    const root = this.ephemeral.rootOf(soul);
    let child = soul;
    while (child !== root) {
      const cut = child.lastIndexOf("/");
      if (cut <= 0) {
        break;
      }
      const parent = child.slice(0, cut);
      const key = child.slice(cut + 1);
      if (!this.ephemeral.matches(parent)) {
        break;
      }
      const existing = this.ephemeral.get(parent, now);
      const ref = existing?.node?.[key];
      if (ref && typeof ref === "object" && ref["#"] === child) {
        this.ephemeral.touch(parent, now);
        break;
      }
      const patch = { _: { "#": parent, ">": { [key]: now } }, [key]: { "#": child } };
      const merged = mergeNode(parent, existing?.node || { _: { "#": parent, ">": {} } }, patch);
      this.ephemeral.set(parent, merged, JSON.stringify(merged), now);
      changed[parent] = { ...(changed[parent] || {}), _: patch._, [key]: patch[key] };
      child = parent;
    }
  }

  /**
   * Merge a put graph. `changed` holds only the souls whose node actually changed
   * (what gets relayed); `refused` lists stored souls skipped because the row
   * budget or a storage block does not allow writes right now. `blocked` lists
   * souls outside the write allowlist, which are never stored or relayed.
   */
  async mergeGraph(graph) {
    const changed = {};
    const refused = [];
    const blocked = [];
    const now = Date.now();
    for (const [soul, incomingNode] of Object.entries(graph)) {
      if (!incomingNode || typeof incomingNode !== "object") {
        continue;
      }
      if (!this.soulAllowed(soul)) {
        blocked.push(soul);
        continue;
      }

      if (this.ephemeral.matches(soul)) {
        const existing = this.ephemeral.get(soul, now);
        const incoming = dropRepeatedLinks(existing?.node, incomingNode);
        if (!incoming) {
          this.ephemeral.touch(soul, now);
          continue;
        }
        const merged = mergeNode(soul, existing?.node || { _: { "#": soul, ">": {} } }, incoming);
        const json = JSON.stringify(merged);
        if (existing && existing.json === json) {
          this.ephemeral.touch(soul, now);
          continue;
        }
        this.ephemeral.set(soul, merged, json, now);
        changed[soul] = incoming;
        if (nodeHasContent(incoming)) {
          this.rebuildEphemeralParents(soul, changed, now);
        }
        continue;
      }

      if (!this.canUseStorage("write", soul)) {
        refused.push(soul);
        continue;
      }
      try {
        const existing = await this.loadNodeEntry(soul);
        const incoming = dropRepeatedLinks(existing.node, incomingNode);
        if (!incoming) {
          continue;
        }
        const merged = mergeNode(soul, existing.node || { _: { "#": soul, ">": {} } }, incoming);
        const json = JSON.stringify(merged);
        if (existing.node && existing.json === json) {
          continue;
        }
        this.markDirty(soul, merged, json, { legacy: existing.legacy, added: !existing.node });
        changed[soul] = incoming;
      } catch (error) {
        this.noteStorageError(error);
        refused.push(soul);
      }
    }

    return { changed, refused, blocked };
  }

  markDirty(soul, node, json, { legacy = false, added = false } = {}) {
    const held = this.dirty.get(soul);
    this.dirty.set(soul, { node, json, legacy: Boolean(held?.legacy || legacy), added: Boolean(held?.added || added) });
    this.nodeCache.delete(soul);
    if (!this.dirtySince) {
      this.dirtySince = Date.now();
    }
    this.scheduleFlush();
  }

  /** 1s after the last change, and never later than 5s after the first unwritten one. */
  scheduleFlush(delay = null) {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
    }
    const wait = delay ?? Math.max(0, Math.min(WRITE_BEHIND_IDLE_MS, this.dirtySince + WRITE_BEHIND_MAX_MS - Date.now()));
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      // Runs outside any handler, so it stashes the rows it wrote itself.
      this.flushDirty()
        .catch(() => {})
        .then(() => this.stashBudget());
    }, wait);
  }

  /** Write every dirty soul to SQLite. Safe to call any time; concurrent calls share one pass. */
  async flushDirty() {
    if (this.flushing) {
      await this.flushing;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.dirty.size) {
      this.dirtySince = 0;
      return { written: 0 };
    }
    this.flushing = this.withUsage("gun", () => this.writeDirty());
    try {
      return await this.flushing;
    } finally {
      this.flushing = null;
    }
  }

  async writeDirty() {
    const batch = [...this.dirty];
    this.dirty.clear();
    this.dirtySince = 0;
    let added = 0;
    let written = 0;
    const failed = [];
    for (const [soul, entry] of batch) {
      if (!this.storageHealth.ready) {
        failed.push([soul, entry]);
        continue;
      }
      try {
        await this.putNode(soul, entry.node, entry.json);
        written += 1;
        if (entry.legacy) {
          await this.kvDelete(nodeKey(soul));
        }
        if (entry.added) {
          added += 1;
        }
      } catch (error) {
        this.noteStorageError(error);
        failed.push([soul, entry]);
      }
    }
    // Storage blocked: keep what could not be written (a newer put of the same
    // soul wins) and try again once the block is due to lift.
    for (const [soul, entry] of failed) {
      if (!this.dirty.has(soul)) {
        this.dirty.set(soul, entry);
      }
    }
    if (this.dirty.size) {
      this.dirtySince ||= Date.now();
      this.scheduleFlush(failed.length ? STORAGE_RETRY_MS : null);
    }
    if (added) {
      this.stats.graphNodes += added;
      await this.persistStats().catch((error) => this.noteStorageError(error));
    }
    if (written) {
      await this.evictOldGraphDataIfNeeded();
    }
    return { written, pending: this.dirty.size };
  }

  async putNode(soul, node, json) {
    const values = nodeRowValues(soul, node, json);
    try {
      this.sqlRun(UPSERT_NODE_SQL, ...values);
    } catch {
      await this.evictOldGraphDataIfNeeded();
      this.sqlRun(UPSERT_NODE_SQL, ...values);
    }
    this.nodeCache.set(soul, node, json);
  }

  listGraphNodeCandidates() {
    // ponytail: full scan, but only when storage is past the eviction threshold
    return evictionCandidates(this.sqlAll("SELECT soul, bytes FROM nodes ORDER BY oldest, soul"), this.protectedPrefixes());
  }

  async evictOldGraphDataIfNeeded() {
    const { evictAt, evictBytes } = this.storageLimits();
    let bytesUsed = this.state.storage.sql?.databaseSize ?? 0;
    if (bytesUsed < evictAt) {
      return { evicted: 0 };
    }

    let totalEvicted = 0;
    let totalFreed = 0;

    // ponytail: O(n) scan over node keys only when >= threshold; deletes oldest nodes until target freed
    while (bytesUsed >= evictAt) {
      const candidates = this.listGraphNodeCandidates();
      if (!candidates.length) {
        break;
      }

      let batchFreed = 0;
      let batchEvicted = 0;
      for (const candidate of candidates) {
        if (batchFreed >= evictBytes) {
          break;
        }
        this.sqlRun("DELETE FROM nodes WHERE soul = ?", candidate.soul);
        this.nodeCache.delete(candidate.soul);
        batchFreed += candidate.bytes;
        batchEvicted += 1;
        this.stats.graphNodes = Math.max(0, (this.stats.graphNodes || 0) - 1);
      }

      if (batchEvicted === 0) {
        break;
      }

      totalEvicted += batchEvicted;
      totalFreed += batchFreed;
      this.stats.lastEviction = {
        at: Date.now(),
        nodes: batchEvicted,
        bytesEstimate: batchFreed,
      };
      await this.persistStats();

      bytesUsed = this.state.storage.sql?.databaseSize ?? 0;
      if (bytesUsed >= evictAt && batchFreed < evictBytes / 10) {
        break;
      }
    }

    return { evicted: totalEvicted, freed: totalFreed };
  }

  storageLimits() {
    const evictAt = Number(this.env?.STORAGE_EVICT_AT_BYTES) || STORAGE_EVICT_AT_BYTES;
    const evictBytes = Number(this.env?.STORAGE_EVICT_BYTES) || STORAGE_EVICT_BYTES;
    const limitBytes = Number(this.env?.STORAGE_LIMIT_BYTES) || STORAGE_LIMIT_BYTES;
    return { evictAt, evictBytes, limitBytes };
  }

  async e2eReset() {
    // deleteAll() drops SQL tables too on SQLite-backed objects.
    await this.state.storage.deleteAll();
    this.ensureSchema();
    this.nodeCache.clear();
    this.ephemeral.clear();
    this.seenMessages.clear();
    this.dirty.clear();
    this.dirtySince = 0;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.migration = { done: true, lastBatchAt: 0 };
    await this.kvPut(NODE_MIGRATION_KEY, this.migration);
    this.housekeeping = { ephemeralSweepDone: true, lastSweepAt: 0, sweptRows: 0, lastTombstoneGcAt: Date.now(), tombstonesCollected: 0 };
    await this.persistHousekeeping();
    this.budget = { day: utcDay(), rowsRead: 0, rowsWritten: 0, frames: 0, requests: 0 };
    this.budgetDirty = { rows: 0, frames: 0, since: Date.now() };
    this.budgetLoaded = true;
    this.loadStage = "ok";
    await this.kvPut(BUDGET_KEY, { ...this.budget });
    this.budgetStored = { ...this.budget };
    for (const ws of this.state.getWebSockets()) setAttachmentField(ws, "budget", undefined);
    this.budgetCarrier = null;
    this.sqlUsage = { rowsRead: 0, rowsWritten: 0, since: Date.now(), byCategory: {} };
    this.startTime = Date.now();
    this.stats = {
      startTime: this.startTime,
      messagesProcessed: 0,
      bytesTransferred: 0,
      graphNodes: 0,
    };
    this.peerList = [];
    await this.persistStats();
    await this.persistPeerList();
    await this.state.storage.deleteAlarm();
    return { ok: true };
  }

  async e2eListNodes() {
    await this.flushDirty();
    const souls = this.sqlAll("SELECT soul FROM nodes ORDER BY soul").map((row) => row.soul);
    return { souls };
  }

  async e2eSeed() {
    await this.kvPut("peerList", [{ id: "p1", url: "https://example.com/gun" }]);
    await this.loadPeerList();
    await this.scheduleAlarm();
    return { ok: true };
  }

  /** Test hook: write pre-SQL `node:` KV entries and reopen migration. */
  async e2eSeedLegacy(request) {
    const body = await request.json().catch(() => ({}));
    const nodes = body.nodes && typeof body.nodes === "object" ? body.nodes : {};
    for (const [soul, node] of Object.entries(nodes)) {
      await this.kvPut(nodeKey(soul), node);
    }
    this.migration = { done: false, lastBatchAt: 0 };
    await this.kvPut(NODE_MIGRATION_KEY, this.migration);
    this.nodeCache.clear();
    return { ok: true, count: Object.keys(nodes).length };
  }

  async e2eMigrate(url) {
    const limit = clampInt(url.searchParams.get("limit"), NODE_MIGRATION_BATCH, 1, 1000);
    return this.migrateLegacyNodes(limit);
  }

  async e2eSystemSnapshot() {
    return {
      stats: await this.kvGet("stats"),
      peerList: await this.kvGet("peerList"),
      alarm: await this.state.storage.getAlarm(),
      budget: await this.kvGet(BUDGET_KEY),
      housekeeping: await this.kvGet(HOUSEKEEPING_KEY),
    };
  }

  /** Test hook: pretend today's budget already stands at these counts. */
  /** Test hook: forget the budget held in memory, as hibernation does, and load it again. */
  async e2eWake() {
    this.budget = { day: utcDay(), rowsRead: 0, rowsWritten: 0, frames: 0, requests: 0 };
    this.budgetLoaded = false;
    await this.loadBudget();
    return { budget: this.budgetPayload() };
  }

  async e2eSetBudget(request) {
    const body = await request.json().catch(() => ({}));
    this.budget = {
      day: utcDay(),
      rowsRead: Math.max(0, Number(body.rowsRead) || 0),
      rowsWritten: Math.max(0, Number(body.rowsWritten) || 0),
      frames: Math.max(0, Number(body.frames) || 0),
      requests: Math.max(0, Number(body.requests) || 0),
    };
    this.budgetLoaded = true;
    await this.persistBudget(true);
    this.countRequests();
    return { ok: true, budget: this.budgetPayload() };
  }

  /** Test hook: write raw rows straight into SQL (even under a live prefix) to exercise housekeeping. */
  async e2eSeedRows(request) {
    const body = await request.json().catch(() => ({}));
    const nodes = body.nodes && typeof body.nodes === "object" ? body.nodes : {};
    let count = 0;
    for (const [soul, node] of Object.entries(nodes)) {
      if (!node || typeof node !== "object") {
        continue;
      }
      this.sqlRun(UPSERT_NODE_SQL, ...nodeRowValues(soul, node, JSON.stringify(node)));
      this.nodeCache.delete(soul);
      count += 1;
    }
    this.stats.graphNodes = this.sqlAll("SELECT COUNT(*) AS n FROM nodes")[0].n;
    await this.persistStats();
    if (body.reopenSweep) {
      this.housekeeping = { ...this.housekeeping, ephemeralSweepDone: false, lastSweepAt: 0 };
      await this.persistHousekeeping();
    }
    return { ok: true, count };
  }

  async graphListSouls(url) {
    const limit = clampInt(
      url.searchParams.get("limit"),
      GRAPH_SOULS_DEFAULT_LIMIT,
      1,
      GRAPH_SOULS_MAX_LIMIT,
    );
    let prefix = url.searchParams.get("prefix") || "";
    const query = (url.searchParams.get("q") || "").trim().toLowerCase();
    const sort = url.searchParams.get("sort") || "";
    const startCursor = url.searchParams.get("cursor") || undefined;
    const constrained = constrainSoulPrefix(prefix, this.writePrefixes());
    if (constrained.empty) {
      return { souls: [], truncated: false };
    }
    prefix = constrained.prefix;

    if (sort === "updated") {
      return this.graphListSoulsByUpdated(limit, prefix, query);
    }
    return this.graphListSoulsBySoul(limit, prefix, query, startCursor);
  }

  /** Index-ordered page of live souls; `cursor` is the last soul of the previous page. */
  graphListSoulsBySoul(limit, prefix = "", query = "", startCursor = undefined) {
    const { clauses, params } = soulFilterSql(prefix, query);
    if (startCursor) {
      clauses.push("soul > ?");
      params.push(startCursor);
    }
    const rows = this.sqlAll(
      `SELECT soul, label, updated FROM nodes
        WHERE live = 1${clauses.map((c) => ` AND ${c}`).join("")}
        ORDER BY soul LIMIT ?`,
      ...params,
      limit + 1,
    ).filter((row) => !this.ephemeral.matches(row.soul) && !this.dirty.has(row.soul));
    const memory = [...this.ephemeral.list({ prefix, query }), ...this.pendingRows(prefix, query)]
      .filter((row) => !startCursor || row.soul > startCursor);
    const merged = [...rows, ...memory].sort((a, b) => a.soul.localeCompare(b.soul));
    const truncated = merged.length > limit;
    const souls = merged.slice(0, limit);
    return {
      souls,
      cursor: truncated ? souls[souls.length - 1].soul : undefined,
      truncated,
    };
  }

  /** Listing rows for stored souls still waiting in the write-behind buffer. */
  pendingRows(prefix = "", query = "") {
    const rows = [];
    for (const [soul, entry] of this.dirty) {
      if ((prefix && !soul.startsWith(prefix)) || (query && !soul.toLowerCase().includes(query))) {
        continue;
      }
      if (nodeHasContent(entry.node)) {
        rows.push({ soul, label: nodeLabel(entry.node, soul), updated: nodeUpdated(entry.node) });
      }
    }
    return rows;
  }

  /** Most recently updated live souls; served from the partial covering index. */
  graphListSoulsByUpdated(limit, prefix = "", query = "") {
    const { clauses, params } = soulFilterSql(prefix, query);
    const rows = this.sqlAll(
      `SELECT soul, label, updated FROM nodes
        WHERE live = 1${clauses.map((c) => ` AND ${c}`).join("")}
        ORDER BY updated DESC, soul LIMIT ?`,
      ...params,
      limit + 1,
    ).filter((row) => !this.ephemeral.matches(row.soul) && !this.dirty.has(row.soul));
    // ponytail: live souls (and stored ones not yet flushed) come from memory at zero rows.
    const merged = [...rows, ...this.ephemeral.list({ prefix, query }), ...this.pendingRows(prefix, query)].sort(
      (a, b) => b.updated - a.updated || a.soul.localeCompare(b.soul),
    );
    return {
      souls: merged.slice(0, limit),
      truncated: merged.length > limit,
    };
  }

  async graphGetNode(url) {
    const soul = (url.searchParams.get("soul") || "").trim();
    if (!soul) {
      return { error: "soul required" };
    }
    if (!this.soulAllowed(soul)) {
      return { error: "soul not allowed", message: OWN_PEER_HINT, repo: OWN_PEER_REPO, soul };
    }

    const entry = await this.loadNodeEntry(soul, { allowStorage: this.canUseStorage("explorer") });
    if (entry.deferred) {
      return { error: this.budgetRefusal("explorer"), paused: true, soul };
    }
    const node = entry.node;
    if (!nodeHasContent(node)) {
      return { error: "not found", soul };
    }

    const { fields, refs } = summarizeNodeFields(node);
    return {
      soul,
      label: nodeLabel(node, soul),
      updated: nodeUpdated(node),
      ephemeral: Boolean(entry.ephemeral),
      fields,
      refs,
      raw: node,
    };
  }

  async graphSubgraph(url) {
    const maxNodes = clampInt(
      url.searchParams.get("maxNodes"),
      GRAPH_SUBGRAPH_DEFAULT_NODES,
      1,
      GRAPH_SUBGRAPH_MAX_NODES,
    );
    const depth = clampInt(
      url.searchParams.get("depth"),
      1,
      0,
      GRAPH_SUBGRAPH_MAX_DEPTH,
    );
    // ponytail: `list` returns the sidebar soul list from the same index read (explorer makes one call).
    const listLimit = clampInt(url.searchParams.get("list"), 0, 0, GRAPH_SOULS_MAX_LIMIT);
    const constrained = constrainSoulPrefix(url.searchParams.get("prefix") || "", this.writePrefixes());
    const prefix = constrained.prefix;
    const query = (url.searchParams.get("q") || "").trim().toLowerCase();
    const rootsParam = url.searchParams.get("roots") || "";
    const tree = url.searchParams.get("tree") === "1" && !rootsParam && !query;
    let truncated = false;
    let listed = null;
    let seedSouls = rootsParam
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    // Paused: only a live patch whose roots are all in memory costs nothing, so it still goes through.
    const allowStorage = this.canUseStorage("explorer");
    if (!allowStorage && (!seedSouls.length || listLimit || !seedSouls.every((soul) => this.ephemeral.matches(soul)))) {
      return this.budgetPausedResponse("explorer");
    }

    if (!seedSouls.length || listLimit) {
      listed = constrained.empty
        ? { souls: [], truncated: false }
        : this.graphListSoulsByUpdated(Math.max(maxNodes, listLimit), prefix, query);
    }
    if (!tree && !seedSouls.length) {
      seedSouls = listed.souls.slice(0, maxNodes).map((row) => row.soul);
      truncated = listed.truncated || listed.souls.length > maxNodes;
    }

    const subgraph = tree
      ? await this.buildTree(listed.souls, maxNodes, allowStorage)
      : await this.buildSubgraph(seedSouls, depth, maxNodes, allowStorage);
    delete subgraph.linked;
    if (truncated) {
      subgraph.truncated = true;
    }
    if (listLimit) {
      subgraph.souls = listed.souls.slice(0, listLimit);
      subgraph.soulsTruncated = listed.truncated || listed.souls.length > listLimit;
    }
    subgraph.liveNodes = this.ephemeral.size;
    return json(subgraph);
  }

  /**
   * The roots (first path segment) of recently active souls, most recent first. A root
   * that is not stored is replaced by that tree's recent souls, so its data still shows.
   */
  async treeSeeds(rows, allowStorage) {
    const trees = new Map();
    for (const { soul } of rows) {
      const root = soul.split("/")[0] || soul;
      if (!trees.has(root)) trees.set(root, []);
      trees.get(root).push(soul);
    }
    const seeds = [];
    for (const [root, souls] of trees) {
      const entry = await this.loadNodeEntry(root, { allowStorage });
      if (nodeHasContent(entry.node)) seeds.push(root);
      else seeds.push(...souls);
    }
    return seeds;
  }

  /**
   * Tree view: the links down from each root. Apps often address a path directly
   * (gun.get("a/b/c")) without linking it from its parent, so each recent soul the links
   * missed has its nearest unlinked ancestor walked too, hung under its path parent.
   */
  async buildTree(rows, maxNodes, allowStorage) {
    const walk = (seeds, budget) =>
      this.buildSubgraph(seeds, GRAPH_TREE_MAX_DEPTH, budget, allowStorage, GRAPH_TREE_CHILDREN);
    const graph = await walk(await this.treeSeeds(rows, allowStorage), maxNodes);
    for (let pass = 0; pass < GRAPH_TREE_BRANCH_PASSES && graph.nodes.length < maxNodes; pass++) {
      const have = new Set(graph.nodes.map((node) => node.soul));
      const linked = new Set(graph.linked);
      const branches = new Map();
      for (const { soul } of rows) {
        const parts = soul.split("/");
        for (let i = 2; i <= parts.length; i++) {
          const path = parts.slice(0, i).join("/");
          if (have.has(path)) continue;
          const parent = parts.slice(0, i - 1).join("/");
          // A linked child is only unloaded (past the child limit), not a branch.
          if (have.has(parent) && !linked.has(path)) branches.set(path, parent);
          break;
        }
      }
      if (!branches.size) break;
      const more = await walk([...branches.keys()], maxNodes - graph.nodes.length);
      const added = more.nodes.filter((node) => !have.has(node.soul));
      if (!added.length) break;
      graph.nodes.push(...added);
      graph.edges.push(...more.edges);
      graph.linked.push(...more.linked);
      graph.truncated ||= more.truncated;
      for (const node of added) {
        const parent = branches.get(node.soul);
        if (parent) graph.edges.push({ from: parent, to: node.soul, field: node.soul.slice(parent.length + 1), path: true });
      }
    }
    return graph;
  }

  async buildSubgraph(seedSouls, maxDepth, maxNodes, allowStorage = true, childLimit = Infinity) {
    const nodesMap = new Map();
    const edges = [];
    const edgeKeys = new Set();
    const missingTargets = new Set();
    const linked = new Set();
    let truncated = false;

    const visited = new Set();
    const queue = [...new Set(seedSouls)].map((soul) => ({ soul, hop: 0 }));

    while (queue.length > 0 && nodesMap.size < maxNodes) {
      const { soul, hop } = queue.shift();
      if (nodesMap.has(soul) || !this.soulAllowed(soul)) {
        continue;
      }

      const entry = await this.loadNodeEntry(soul, { allowStorage });
      const node = entry.node;
      if (!nodeHasContent(node)) {
        continue;
      }
      visited.add(soul);

      const refs = extractGunRefs(node, soul);
      for (const edge of refs) linked.add(edge.to);
      nodesMap.set(soul, {
        soul,
        label: nodeLabel(node, soul),
        fields: nodePreviewFields(node),
        updated: nodeUpdated(node),
        bytes: nodeBytes(node),
        refs: new Set(refs.map((edge) => edge.to)).size,
        ...(entry.ephemeral ? { ephemeral: true } : {}),
      });

      // The newest children by Gun state, when only some of them are walked.
      const states = node._?.[">"] || {};
      const walked = refs.length > childLimit
        ? refs.slice().sort((a, b) => (states[a.field] || 0) - (states[b.field] || 0)).slice(-childLimit)
        : refs;
      for (const edge of walked) {
        const key = `${edge.from}|${edge.field}|${edge.to}`;
        if (!edgeKeys.has(key)) {
          edgeKeys.add(key);
          edges.push(edge);
        }
        if (!this.soulAllowed(edge.to)) {
          continue;
        }
        if (hop < maxDepth) {
          if (!nodesMap.has(edge.to)) {
            queue.push({ soul: edge.to, hop: hop + 1 });
          }
        } else if (!nodesMap.has(edge.to)) {
          missingTargets.add(edge.to);
        }
      }
    }

    if (queue.length > 0 && nodesMap.size >= maxNodes) {
      truncated = true;
    }

    for (const target of missingTargets) {
      if (nodesMap.size >= maxNodes) {
        truncated = true;
        break;
      }
      if (!nodesMap.has(target)) {
        nodesMap.set(target, {
          soul: target,
          label: nodeLabel(null, target),
          fields: {},
          updated: 0,
          ghost: true,
        });
      }
    }

    return {
      nodes: [...nodesMap.values()],
      edges,
      truncated,
      missingTargets: [...missingTargets],
      linked: [...linked],
    };
  }

  async readGraph(message) {
    const requestId = message["#"];
    const get = message.get || {};
    const soul = normalizeSoul(get["#"]);
    const field = typeof get["."] === "string" ? get["."] : null;

    if (!soul) {
      return { "@": requestId, put: null, err: "soul required" };
    }
    if (!this.soulAllowed(soul)) {
      return { "@": requestId, put: null, err: SOUL_BLOCKED_ERR, repo: OWN_PEER_REPO };
    }

    let entry;
    try {
      entry = await this.loadNodeEntry(soul, { allowStorage: this.canUseStorage("read") });
    } catch (error) {
      return { "@": requestId, put: null, err: this.noteStorageError(error) };
    }
    if (entry.deferred) {
      return { "@": requestId, put: null, err: this.budgetRefusal("reads") };
    }
    const node = entry.node;
    if (!node) {
      return { "@": requestId, put: null };
    }

    if (field) {
      if (!(field in node)) {
        return { "@": requestId, put: null };
      }

      return {
        "@": requestId,
        put: {
          [soul]: {
            _: {
              "#": soul,
              ">": {
              [field]: node._?.[">"]?.[field] ?? Date.now(),
              },
            },
            [field]: node[field],
          },
        },
      };
    }

    return { "@": requestId, put: { [soul]: node } };
  }

  async verifyPeerRequest(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return { ok: false, error: "invalid json" };
    }

    const normalized = normalizePeerUrl(body.url);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }

    const probe = await probeGunPeer(normalized.url);
    return {
      ok: true,
      url: normalized.url,
      ...probe,
    };
  }

  async addPeerRequest(request) {
    let body;
    try {
      body = await request.json();
    } catch {
      return { ok: false, error: "invalid json" };
    }

    const normalized = normalizePeerUrl(body.url);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error };
    }

    if (this.peerList.some((p) => p.url === normalized.url)) {
      return { ok: false, error: "peer already listed" };
    }

    if (this.peerList.length >= MAX_MESH_PEERS) {
      return { ok: false, error: `max ${MAX_MESH_PEERS} peers` };
    }

    const probe = await probeGunPeer(normalized.url);
    if (!probe.reachable || !probe.verified) {
      return { ok: false, error: "peer failed verification", probe };
    }

    const entry = {
      id: crypto.randomUUID(),
      url: normalized.url,
      addedAt: Date.now(),
      lastChecked: Date.now(),
      verified: true,
      lastStatus: probe.status,
    };
    this.peerList.push(entry);
    await this.persistPeerList();
    await this.connectRemotePeer(entry);
    await this.scheduleAlarm();
    return { ok: true, peer: { ...entry, meshStatus: entry.meshStatus || "connecting" } };
  }

  async removePeerRequest(url) {
    const id = url.searchParams.get("id");
    if (!id) {
      return { ok: false, error: "id required" };
    }

    const before = this.peerList.length;
    this.peerList = this.peerList.filter((p) => p.id !== id);
    if (this.peerList.length === before) {
      return { ok: false, error: "peer not found" };
    }

    this.disconnectRemotePeer(id);
    await this.persistPeerList();
    await this.scheduleAlarm();
    return { ok: true };
  }

  peerUrlToWs(url) {
    const parsed = new URL(url);
    parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return parsed.toString();
  }

  remoteStatus(peerId) {
    const conn = this.remotePeers.get(peerId);
    if (conn?.ws?.readyState === WebSocket.OPEN) {
      return "connected";
    }
    return conn?.status || "disconnected";
  }

  peerListWithMeshStatus() {
    return (this.peerList ?? []).map((peer) => ({
      ...peer,
      meshStatus: this.remoteStatus(peer.id),
    }));
  }

  disconnectRemotePeer(peerId) {
    const conn = this.remotePeers.get(peerId);
    if (conn?.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
    }
    if (conn?.ws) {
      try {
        conn.ws.close();
      } catch {
        // already closed
      }
    }
    this.remotePeers.delete(peerId);
  }

  scheduleRemoteReconnect(peer) {
    const conn = this.remotePeers.get(peer.id);
    if (conn?.reconnectTimer) {
      return;
    }
    const timer = setTimeout(() => {
      const current = this.remotePeers.get(peer.id);
      if (current) {
        current.reconnectTimer = undefined;
      }
      this.connectRemotePeer(peer).catch(() => {});
    }, 30_000);
    if (conn) {
      conn.reconnectTimer = timer;
      conn.status = "reconnecting";
    }
  }

  async connectRemotePeer(peer) {
    const existing = this.remotePeers.get(peer.id);
    if (existing?.ws?.readyState === WebSocket.OPEN) {
      return;
    }
    if (existing) {
      this.disconnectRemotePeer(peer.id);
    }

    const wsUrl = this.peerUrlToWs(peer.url);
    const ws = new WebSocket(wsUrl);

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 10_000);
      ws.addEventListener(
        "open",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("websocket error"));
        },
        { once: true },
      );
    });

    ws.addEventListener("message", (event) => {
      this.handleRawMessage(event.data, ws).catch(() => {});
    });

    ws.addEventListener("close", () => {
      this.remotePeers.delete(peer.id);
      if (this.peerList.some((p) => p.id === peer.id)) {
        this.scheduleRemoteReconnect(peer);
      }
    });

    this.remotePeers.set(peer.id, { ws, peer, status: "connected" });
  }

  async syncRemoteMesh(force = false) {
    const listed = new Set(this.peerList.map((p) => p.id));
    for (const id of [...this.remotePeers.keys()]) {
      if (!listed.has(id)) {
        this.disconnectRemotePeer(id);
      }
    }

    for (const peer of this.peerList) {
      if (force) {
        this.disconnectRemotePeer(peer.id);
      }
      try {
        await this.connectRemotePeer(peer);
      } catch {
        this.remotePeers.set(peer.id, { ws: null, peer, status: "disconnected" });
        this.scheduleRemoteReconnect(peer);
      }
    }
  }

  relayPut(graph, sender, id = null) {
    // Keep the original id so Gun peers (and our own markSeen) drop echoes.
    const messageId = id || crypto.randomUUID();
    if (!id) {
      this.markSeen(messageId);
    }
    const message = { "#": messageId, put: graph };
    this.broadcast(message, sender);
    this.forwardToRemotes(message, sender);
  }

  forwardToRemotes(message, sender) {
    for (const { ws } of this.remotePeers.values()) {
      if (ws && ws !== sender && ws.readyState === WebSocket.OPEN) {
        safeSend(ws, message);
      }
    }
  }

  broadcast(message, sender) {
    for (const socket of this.state.getWebSockets()) {
      if (socket !== sender) {
        safeSend(socket, message);
      }
    }
  }

  statsPayload() {
    const uptime = Date.now() - this.stats.startTime;
    const seconds = Math.floor(uptime / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const days = Math.floor(hours / 24);
    const live = this.state.getWebSockets().length;
    const traffic = this.trafficTotals();
    const bytesUsed = this.state.storage.sql?.databaseSize ?? null;

    return {
      status: "online",
      uptime: {
        ms: uptime,
        seconds,
        minutes,
        hours,
        days,
        formatted: `${days}d ${hours % 24}h ${minutes % 60}m ${seconds % 60}s`,
      },
      connections: {
        live,
        current: live,
        activePeers: live,
      },
      performance: {
        messagesProcessed: traffic.messages,
        bytesTransferred: traffic.bytes,
      },
      storage: {
        backend: detectStorageBackend(this.state.storage),
        durableObjectClass: "GunPeerObject",
        persistent: true,
        bytesUsed,
        limitBytes: this.storageLimits().limitBytes,
        evictAtBytes: this.storageLimits().evictAt,
        evictBytes: this.storageLimits().evictBytes,
        graphNodes: this.stats.graphNodes,
        // Memory-only live souls (cursors, presence); never stored.
        liveNodes: this.ephemeral.size,
        liveBytes: this.ephemeral.bytes,
        // Stored souls merged in memory and waiting for the next write-behind flush.
        pendingWrites: this.dirty.size,
        livePrefixes: this.ephemeral.prefixes,
        lastEviction: this.stats.lastEviction ?? null,
        // Rows since this instance woke (SQL and KV), with a per-source breakdown.
        sqlUsage: { ...this.sqlUsage, byCategory: { ...this.sqlUsage.byCategory } },
        budget: this.budgetPayload(),
        health: { ...this.storageHealth },
        migration: { ...this.migration },
        housekeeping: { ...this.housekeeping },
      },
      mesh: {
        peers: this.peerListWithMeshStatus(),
        connected: [...this.remotePeers.values()].filter(
          (c) => c.ws?.readyState === WebSocket.OPEN,
        ).length,
        maxPeers: MAX_MESH_PEERS,
        editProtected: Boolean(this.env.PEERS_EDIT_TOKEN),
        mode: "server",
      },
    };
  }

  persistStats() {
    return this.kvPut("stats", this.stats);
  }
}

function isGunLink(value) {
  return Boolean(value) && typeof value === "object" && typeof value["#"] === "string" && Object.keys(value).length === 1;
}

/**
 * Gun's chained put (`gun.get(a).get(b).get(c).put(x)`) re-sends every ancestor
 * link with a fresh state. Merging that as a change rewrote the stored root row
 * on every cursor move. A field that repeats the link already held is dropped:
 * no state bump, no write, no relay. Links only; primitives and nulls keep plain
 * HAM, where a newer state on the same value can still matter.
 * Returns the node to merge, or null when nothing is left.
 */
function dropRepeatedLinks(existingNode, incomingNode) {
  if (!existingNode) {
    return incomingNode;
  }
  const kept = {};
  let dropped = false;
  let count = 0;
  for (const [field, value] of Object.entries(incomingNode)) {
    if (field === "_") {
      continue;
    }
    const held = existingNode[field];
    if (isGunLink(value) && isGunLink(held) && value["#"] === held["#"]) {
      dropped = true;
      continue;
    }
    kept[field] = value;
    count += 1;
  }
  if (!dropped) {
    return incomingNode;
  }
  if (!count) {
    return null;
  }
  const states = incomingNode._?.[">"] || {};
  const keptStates = {};
  for (const field of Object.keys(kept)) {
    if (field in states) {
      keptStates[field] = states[field];
    }
  }
  return { ...kept, _: { ...incomingNode._, ">": keptStates } };
}

function mergeNode(soul, existingNode, incomingNode) {
  const existingState = existingNode._?.[">"] || {};
  const incomingState = incomingNode._?.[">"] || {};
  const merged = {
    ...existingNode,
    _: {
      "#": soul,
      ">": {
        ...existingState,
      },
    },
  };

  for (const [field, value] of Object.entries(incomingNode)) {
    if (field === "_") {
      continue;
    }

    const nextState = incomingState[field] ?? Date.now();
    const previousState = merged._[">"][field] ?? 0;
    if (nextState >= previousState) {
      merged[field] = value;
      merged._[">"][field] = nextState;
    }
  }

  return merged;
}

function normalizeSoul(value) {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object" && typeof value["="] === "string") {
    return value["="];
  }

  return null;
}

function nodeKey(soul) {
  return `node:${soul}`;
}

function nodeOldestTimestamp(node) {
  const states = node._?.[">"] || {};
  const times = Object.values(states).filter((n) => typeof n === "number");
  return times.length ? Math.min(...times) : 0;
}

function nodeUpdated(node) {
  const states = node._?.[">"] || {};
  const times = Object.values(states).filter((n) => typeof n === "number");
  return times.length ? Math.max(...times) : 0;
}

function nodeHasContent(node) {
  return Boolean(node && Object.entries(node).some(([field, value]) => field !== "_" && value !== null));
}

function nodeBytes(node) {
  return JSON.stringify(node).length;
}

function clampInt(raw, fallback, min, max) {
  if (raw === null || raw === undefined || raw === "") {
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}

function extractRefSoul(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const soul = value["#"];
  if (typeof soul === "string" && soul) {
    return soul;
  }
  return null;
}

function extractGunRefs(node, sourceSoul) {
  const edges = [];
  for (const [field, value] of Object.entries(node || {})) {
    if (field === "_") {
      continue;
    }
    collectGunRefEdges(edges, sourceSoul, field, value);
  }
  return edges;
}

function collectGunRefEdges(edges, sourceSoul, field, value, depth = 0) {
  const target = extractRefSoul(value);
  if (target) {
    edges.push({ from: sourceSoul, to: target, field });
    return;
  }
  if (!value || typeof value !== "object" || depth >= 12) {
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      collectGunRefEdges(edges, sourceSoul, `${field}[${index}]`, value[index], depth + 1);
    }
    return;
  }
  for (const [nestedField, nestedValue] of Object.entries(value)) {
    collectGunRefEdges(edges, sourceSoul, `${field}.${nestedField}`, nestedValue, depth + 1);
  }
}

function truncatePreview(text, maxLen = GRAPH_FIELD_PREVIEW_LEN) {
  if (typeof text !== "string") {
    text = String(text);
  }
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text;
}

function tryParseJsonValue(value) {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return value;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return value;
  }
}

function isTimestampMapNode(node) {
  const keys = Object.keys(node || {}).filter((k) => k !== "_");
  if (keys.length < GRAPH_INSPECTOR_COLLAPSE_AT) {
    return false;
  }
  const tsKeys = keys.filter((k) => HISTORY_KEY_RE.test(k));
  return tsKeys.length >= keys.length * 0.7;
}

function summarizeFieldValue(key, value, maxLen = GRAPH_FIELD_PREVIEW_LEN) {
  const ref = extractRefSoul(value);
  if (ref) {
    return {
      key,
      type: "ref",
      preview: ref,
      ref,
    };
  }
  if (typeof value === "string") {
    const parsed = tryParseJsonValue(value);
    if (parsed !== value) {
      const inner = summarizeFieldValue(key, parsed, maxLen);
      return { ...inner, key };
    }
    return {
      key,
      type: "string",
      preview: truncatePreview(value, maxLen),
    };
  }
  if (typeof value === "number") {
    return { key, type: "number", preview: String(value) };
  }
  if (typeof value === "boolean") {
    return { key, type: "boolean", preview: String(value) };
  }
  if (Array.isArray(value)) {
    const sample = value.slice(0, 3).map((item) => {
      const itemRef = extractRefSoul(item);
      if (itemRef) {
        return `#${itemRef}`;
      }
      if (typeof item === "string") {
        return truncatePreview(item, 24);
      }
      return typeof item;
    });
    return {
      key,
      type: "array",
      preview: `${value.length} items`,
      keyCount: value.length,
      sampleKeys: sample,
    };
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    return {
      key,
      type: "object",
      preview: `${keys.length} entries`,
      keyCount: keys.length,
      sampleKeys: keys.slice(0, 5),
    };
  }
  return { key, type: "string", preview: String(value) };
}

function summarizeNodeFields(node, maxLen = GRAPH_FIELD_PREVIEW_LEN) {
  const refs = [];
  for (const [key, value] of Object.entries(node || {})) {
    if (key === "_") {
      continue;
    }
    const summary = summarizeFieldValue(key, tryParseJsonValue(value), maxLen);
    if (summary.type === "ref" && summary.ref) {
      refs.push({ field: key, to: summary.ref });
    }
  }

  if (isTimestampMapNode(node)) {
    const allKeys = Object.keys(node).filter((k) => k !== "_");
    const entries = allKeys
      .sort((a, b) => b.localeCompare(a))
      .slice(0, GRAPH_INSPECTOR_MAP_PREVIEW)
      .map((key) => summarizeFieldValue(key, tryParseJsonValue(node[key]), maxLen));
    return {
      fields: [{
        key: "entries",
        type: "map",
        preview: `${allKeys.length} timestamp entries (newest first)`,
        keyCount: allKeys.length,
        entries,
      }],
      refs,
    };
  }

  const fields = [];
  for (const [key, value] of Object.entries(node || {})) {
    if (key === "_") {
      continue;
    }
    fields.push(summarizeFieldValue(key, tryParseJsonValue(value), maxLen));
  }
  fields.sort((a, b) => a.key.localeCompare(b.key));
  return { fields, refs };
}

function nodePreviewFields(node, maxLen = GRAPH_FIELD_PREVIEW_LEN) {
  const fields = {};
  for (const [field, value] of Object.entries(node || {})) {
    if (field === "_") {
      continue;
    }
    if (typeof value === "string") {
      fields[field] = value.length > maxLen ? `${value.slice(0, maxLen)}…` : value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      fields[field] = value;
    } else {
      const ref = extractRefSoul(value);
      if (ref) {
        fields[field] = `# → ${ref}`;
      }
    }
  }
  return fields;
}

function nodeLabel(node, soul) {
  for (const [field, value] of Object.entries(node || {})) {
    if (field === "_") {
      continue;
    }
    if (typeof value === "string" && value.length > 0 && value.length <= 40) {
      return value;
    }
  }
  const parts = soul.split("/");
  return parts[parts.length - 1] || soul;
}

export {
  NodeCache,
  EphemeralStore,
  dropRepeatedLinks,
  isGunLink,
  budgetStage,
  storageCeiling,
  evictionCandidates,
  parseEphemeralPrefixes,
  utcDay,
  prefixUpperBound,
  soulFilterSql,
  nodeOldestTimestamp,
  extractGunRefs,
  extractRefSoul,
  nodeLabel,
  nodePreviewFields,
  nodeUpdated,
  nodeHasContent,
  nodeBytes,
  parseCsvList,
  soulInPrefixes,
  constrainSoulPrefix,
  originAllowed,
  bearerMatches,
  requestAllowed,
  OWN_PEER_REPO,
  OWN_PEER_HINT,
  clampInt,
  summarizeNodeFields,
  summarizeFieldValue,
  tryParseJsonValue,
  isTimestampMapNode,
};

const BUDGET_COUNTS = ["rowsRead", "rowsWritten", "frames", "requests"];

function pickBudgetCounts(source) {
  return Object.fromEntries(BUDGET_COUNTS.map((key) => [key, source?.[key] || 0]));
}

function addBudgetCounts(target, source) {
  for (const key of BUDGET_COUNTS) {
    target[key] = (target[key] || 0) + (source?.[key] || 0);
  }
}

/** Set one attachment field; a closed socket may refuse, which only drops a hint. */
function setAttachmentField(ws, key, value) {
  const attachment = readAttachment(ws);
  if (!attachment) {
    return;
  }
  if (value === undefined) delete attachment[key];
  else attachment[key] = value;
  try {
    ws.serializeAttachment(attachment);
  } catch {
    // closed
  }
}

/** A hibernatable socket's attachment, or null for outbound mesh sockets. */
function readAttachment(ws) {
  try {
    return ws?.deserializeAttachment?.() || null;
  } catch {
    return null;
  }
}

async function messageToText(raw) {
  if (typeof raw === "string") {
    return raw;
  }

  if (raw instanceof ArrayBuffer) {
    return new TextDecoder().decode(raw);
  }

  if (ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(raw);
  }

  if (raw && typeof raw.text === "function") {
    return raw.text();
  }

  return String(raw);
}

function safeSend(socket, message) {
  try {
    socket.send(JSON.stringify(message));
  } catch {
    // Closed sockets are removed by their close/error handlers.
  }
}

// ponytail: self-checks (worker bundle only; skip when imported by vitest in node)
if (typeof WebSocketPair !== "undefined" && typeof console !== "undefined" && console.assert) {
  console.assert(MESH_ALARM_MS === 300_000, "mesh maintenance every 5min");
  console.assert(isBlockedHost("127.0.0.1"), "blocks loopback");
  console.assert(isBlockedHost("10.0.0.5"), "blocks private ip");
  console.assert(normalizePeerUrl("relay.example.com").url.endsWith("/gun"), "normalizes gun path");
  console.assert(soulInPrefixes("ankush-one/apps", ["ankush-one"]), "write prefix covers children");
  console.assert(!soulInPrefixes("school_loop_v2_secret_2026_room", ["ankush-one"]), "write prefix refuses other apps");
  console.assert(constrainSoulPrefix("school_loop", ["ankush-one"]).empty, "listing prefix outside the allowlist is empty");
  console.assert(OWN_PEER_HINT.includes(OWN_PEER_REPO) && OWN_PEER_HINT.length < 123, "blocked clients get a short repo hint");
  console.assert(nodeOldestTimestamp({ _: { ">": { a: 5, b: 10 } } }) === 5, "oldest node timestamp");
  console.assert(
    extractGunRefs({ friend: { "#": "b" } }, "a").length === 1,
    "extractGunRefs finds soul link",
  );
}
