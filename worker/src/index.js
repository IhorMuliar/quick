// Quick backup Worker.
//
// It stores opaque envelopes (0x01 | IV | AES-GCM ciphertext) that the phone
// encrypted with a key the server never receives. Nothing here decrypts,
// parses or logs a body: bytes go into R2 and come back out unchanged.
// There is no console.* call in this file, and observability is off in
// wrangler.toml. Design: ../docs/storage-design.md, section 3.

// The only origin allowed to call this Worker from a browser. The app has its
// own origin: a shared github.io origin would let any other Pages site read it.
const APP_ORIGIN = "https://quick.oakline.me";
const MAX_BODY = 8 * 1024 * 1024; // larger bodies get 413
const MIN_PADDED = 16 * 1024; // plaintext is padded to max(16 KiB, next power of two)
const OVERHEAD = 1 + 12 + 16; // version byte + IV + GCM tag
const KEEP_NEWEST = 100;
const KEEP_DAYS = 365;
const DAY_MS = 86_400_000;
const MAX_MS = 9_999_999_999_999;
const HEAD_TRIES = 8; // a failed try means another write won, so this serves 8 simultaneous writers

const ID_RE = /^[0-9a-f]{32}$/; // 128-bit id, lowercase hex
const TOKEN_RE = /^Bearer ([0-9a-f]{64})$/; // 256-bit write token, lowercase hex
const KEY_RE = /^(\d{13})-([0-9a-f]{16})(-k)?$/; // version name, see makeKey
const ROUTE_RE = /^\/v1\/n\/([^/]+)(?:\/(list|look)|\/v\/([^/]+))?$/;

export default {
  fetch: (request, env) => handle(request, env, Date.now()),
};

// `now` is injected so tests can control the clock.
export async function handle(request, env, now) {
  const origin = request.headers.get("Origin");
  if (origin !== null && !originAllowed(origin, env)) {
    return respond(null, "Origin not allowed\n", 403);
  }
  const reply = (body, status, headers) => respond(origin, body, status, headers);
  try {
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (!(await env.IP_LIMIT.limit({ key: ip })).success) return reply("Too many requests\n", 429);
    if (request.method === "OPTIONS") return preflight(origin);

    const route = ROUTE_RE.exec(new URL(request.url).pathname);
    if (!route) return reply("Not found\n", 404);
    const [, id, view, key] = route;
    if (!ID_RE.test(id)) return reply("Bad id\n", 400);
    if (key !== undefined && !KEY_RE.test(key)) return reply("Bad version key\n", 400);

    if (request.method === "PUT" && !view && key === undefined) return await put(request, env, id, ip, now, reply);
    if (request.method !== "GET") return reply("Method not allowed\n", 405);
    if (view === "list") {
      const [head, versions] = await Promise.all([readHead(env, id), listVersions(env, id)]);
      return reply(json({ head: head.key, versions }), 200, JSON_TYPE);
    }
    return await read(env, id, key, view === "look", reply);
  } catch {
    return reply("Server error\n", 500);
  }
}

function originAllowed(origin, env) {
  if (origin === APP_ORIGIN) return true;
  return env.DEV === "1" && /^http:\/\/localhost(:\d{1,5})?$/.test(origin);
}

function respond(origin, body, status, headers = {}) {
  const h = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Vary": "Origin",
    ...headers,
  });
  if (origin) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Access-Control-Expose-Headers", "Quick-Key, Quick-Fallback");
  }
  return new Response(body, { status, headers: h });
}

function preflight(origin) {
  return respond(origin, null, 204, origin ? {
    "Access-Control-Allow-Methods": "GET, PUT",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Quick-Parent, Quick-Keep",
    "Access-Control-Max-Age": "600",
  } : {});
}

const JSON_TYPE = { "Content-Type": "application/json" };
const json = (value) => JSON.stringify(value);

// ---- Reads: anyone holding the id may read the ciphertext. ----

async function read(env, id, key, look, reply) {
  let object = null;
  const headers = {};
  if (key !== undefined) {
    object = await env.BUCKET.get(`n/${id}/v/${key}`);
  } else {
    key = (await readHead(env, id)).key;
    object = key && (await env.BUCKET.get(`n/${id}/v/${key}`));
    if (!object) {
      // No readable head (only pins so far, or a head pointer that names a
      // missing version, which put and prune never produce): serve the newest
      // unpinned version, else the newest pin, and say it is not the head.
      const all = await listVersions(env, id);
      for (const v of [...all.filter((v) => !v.keep), ...all.filter((v) => v.keep)]) {
        object = await env.BUCKET.get(`n/${id}/v/${v.key}`);
        if (object) {
          key = v.key;
          headers["Quick-Fallback"] = "1";
          break;
        }
      }
    }
  }
  if (!object) return reply("Not found\n", 404);
  headers["Quick-Key"] = key;
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (look) return reply(base64(bytes) + "\n", 200, headers);
  return reply(bytes, 200, { "Content-Type": "application/octet-stream", ...headers });
}

// Versions of one id, newest first (names sort newest first by construction).
// Only names that match KEY_RE exactly are reported, and so only they can be pruned.
async function listVersions(env, id, limit = Infinity) {
  const prefix = `n/${id}/v/`;
  const out = [];
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix, cursor, limit: Math.min(limit, 1000) });
    for (const object of page.objects) {
      const name = object.key.slice(prefix.length);
      const m = KEY_RE.exec(name);
      if (!m) continue;
      const pinned = m[3] === "-k";
      out.push({ key: name, at: MAX_MS - Number(m[1]), size: object.size, keep: pinned, pinned });
      if (out.length >= limit) return out;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

// ---- Writes: every PUT creates a new object; nothing is ever overwritten. ----

async function put(request, env, id, ip, now, reply) {
  const parent = request.headers.get("Quick-Parent") ?? "";
  if (parent !== "" && !KEY_RE.test(parent)) return reply("Bad Quick-Parent\n", 400);
  const keepHeader = request.headers.get("Quick-Keep");
  if (keepHeader !== null && keepHeader !== "1") return reply("Bad Quick-Keep\n", 400);

  // Failed auth is counted per IP, never against the id's write allowance,
  // so junk with a wrong token cannot block real saves.
  const refuse = async (text, status) =>
    (await env.AUTH_FAIL_LIMIT.limit({ key: ip })).success ? reply(text, status) : reply("Too many requests\n", 429);
  const token = TOKEN_RE.exec(request.headers.get("Authorization") ?? "");
  if (!token) return await refuse("Missing or malformed write token\n", 401);

  // The server stores only SHA-256(writeToken), never the token itself.
  const authKey = `n/${id}/auth`;
  const digest = await sha256(hexToBytes(token[1]));
  const stored = await env.BUCKET.get(authKey);
  if (stored && !sameDigest(await stored.text(), digest)) return await refuse("Wrong write token\n", 403);

  const body = await readCapped(request);
  if (!body) return reply("Body over 8 MiB\n", 413);
  if (!isEnvelope(body)) return reply("Body is not a padded envelope\n", 400);

  if (!stored) {
    // First write claims the id. Never claim an id that already has versions:
    // a missing auth object there means something is wrong, not a fresh start.
    if ((await listVersions(env, id, 1)).length) return reply("Id has versions but no auth\n", 409);
    await env.BUCKET.put(authKey, toHex(digest), { onlyIf: { etagDoesNotMatch: "*" } });
    const winner = await env.BUCKET.get(authKey);
    if (!winner || !sameDigest(await winner.text(), digest)) return await refuse("Wrong write token\n", 403);
  }
  // Charged only now, when the token matched (or just claimed the id), so a
  // failed claim or a wrong token never uses up the id's write allowance.
  if (!(await env.PUT_LIMIT.limit({ key: id })).success) return reply("Too many requests\n", 429);

  // A pin is a side copy: stored and never pruned, but it never becomes the head.
  const pinned = keepHeader === "1";
  let key, prevHead;
  const store = async (k) => Boolean(await env.BUCKET.put(`n/${id}/v/${k}`, body, { onlyIf: { etagDoesNotMatch: "*" } }));
  if (pinned) {
    key = makeKey(now, true);
    if (!(await store(key))) return reply("Version name collision, retry\n", 503);
  } else {
    // The head pointer only ever moves to a strictly newer name, and pruning
    // deletes only names older than the head it read, so nothing pruning may
    // delete can ever become the head (see prune). Move it by conditional put:
    // it succeeds only if nobody moved it since we read it. On a lost race,
    // re-read; if the head is now newer than our version (we were delayed),
    // store the body again under a name newer than that head and go again.
    for (let i = 0; i < HEAD_TRIES && prevHead === undefined; i++) {
      const head = await readHead(env, id);
      if (key === undefined || !isNewer(key, head.key)) {
        key = makeKey(Math.max(now, keyTime(head.key) + 1), false);
        if (!(await store(key))) return reply("Version name collision, retry\n", 503);
      }
      if (await env.BUCKET.put(`n/${id}/head`, key, { onlyIf: head.onlyIf })) prevHead = head.key;
    }
    if (prevHead === undefined) return reply("Busy, retry\n", 503);
  }

  try {
    await prune(env, id, now, key);
  } catch {
    // The write succeeded; a failed prune only means more copies are kept.
  }
  // A conflict means this write replaced a head the phone had not seen; with
  // no head before it (a new id, or only pins) there is nothing to keep.
  const result = pinned ? { key, pinned: true } : { key, prevHead, conflict: prevHead !== null && parent !== prevHead };
  return reply(json(result), 201, JSON_TYPE);
}

// The head is the key stored in n/<id>/head, plus the condition under which it
// may be replaced. Ids written before the pointer existed fall back to their
// newest unpinned version.
async function readHead(env, id) {
  const object = await env.BUCKET.get(`n/${id}/head`);
  if (object) return { key: await object.text(), onlyIf: { etagMatches: object.etag } };
  const key = (await listVersions(env, id)).find((v) => !v.keep)?.key ?? null;
  return { key, onlyIf: { etagDoesNotMatch: "*" } };
}

// Version names sort newest first, so "a is newer than b" is a < b. Every
// name is newer than no head (null) or a malformed one.
const isNewer = (a, b) => !KEY_RE.test(b ?? "") || a < b;
const keyTime = (key) => {
  const m = KEY_RE.exec(key ?? "");
  return m ? MAX_MS - Number(m[1]) : -Infinity;
};

// <9999999999999 - serverMs>-<16 hex random>[-k]: newest sorts first, names are unique.
function makeKey(now, keep) {
  const random = toHex(crypto.getRandomValues(new Uint8Array(8)));
  return `${String(MAX_MS - now).padStart(13, "0")}-${random}${keep ? "-k" : ""}`;
}

// 0x01 | IV(12) | ciphertext of a padded plaintext | tag(16), where the padded
// length is 16 KiB or a larger power of two. Anything else (empty, truncated,
// unpadded) is refused, so a broken client cannot store an unusable head.
function isEnvelope(bytes) {
  const padded = bytes.length - OVERHEAD;
  return bytes[0] === 1 && padded >= MIN_PADDED && (padded & (padded - 1)) === 0;
}

async function readCapped(request) {
  if (Number(request.headers.get("Content-Length")) > MAX_BODY) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

// ---- Pruning: the only code that deletes anything. ----
// Runs only after a successful PUT, for that id only. Keeps:
//   - every pinned (-k) version, forever,
//   - the head and every version newer than it (writes about to become the head),
//   - the version just written,
//   - the newest 100 unpinned versions,
//   - the newest unpinned version of each UTC day within the last 365 days.
// Skipped entirely while any version is dated later than now, and while the id
// has no head pointer. Never touches n/<id>/auth, n/<id>/head or any name that
// does not match KEY_RE.
//
// Why the head can never point at a deleted version: the pointer only moves to
// strictly newer names (see put), so from the moment it is read here it is this
// head or newer. Everything deleted is older than this head, so none of it can
// be the head then or become it later.
async function prune(env, id, now, justWritten) {
  const pointer = await env.BUCKET.get(`n/${id}/head`);
  if (!pointer) return;
  const head = await pointer.text();
  if (!KEY_RE.test(head)) return;
  const all = await listVersions(env, id);
  if (all.some((v) => v.at > now)) return;
  const plain = all.filter((v) => !v.keep);
  const keep = new Set(plain.slice(0, KEEP_NEWEST).map((v) => v.key));
  keep.add(justWritten);
  const days = new Set();
  for (const v of plain) {
    const day = Math.floor(v.at / DAY_MS);
    if (now - v.at <= KEEP_DAYS * DAY_MS && !days.has(day)) keep.add(v.key);
    days.add(day);
  }
  const doomed = plain.filter((v) => isNewer(head, v.key) && !keep.has(v.key)).map((v) => `n/${id}/v/${v.key}`);
  for (let i = 0; i < doomed.length; i += 1000) await env.BUCKET.delete(doomed.slice(i, i + 1000));
}

// ---- Small helpers ----

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}

async function sha256(bytes) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
}

const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

// Stored hash (hex) vs a fresh 32-byte digest, compared in constant time.
function sameDigest(storedHex, digest) {
  return /^[0-9a-f]{64}$/.test(storedHex) && crypto.subtle.timingSafeEqual(hexToBytes(storedHex), digest);
}

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}
