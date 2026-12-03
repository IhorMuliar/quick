// Test doubles: an in-memory IndexedDB, a hand-driven clock, Web Locks, and a
// mock of the backup Worker that follows the contract in docs/storage-design.md §3.

import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { Store } from "../store.js";
import { deriveKeys } from "../crypto.js";

globalThis.IDBKeyRange ??= IDBKeyRange;

export const BASE = "https://quick-backup.test.workers.dev";
export const T0 = new Date(2026, 11, 3, 10, 0, 0).getTime(); // local 10:00
export const MIN = 60_000;

export function freshIdb() {
  return new IDBFactory();
}

export async function loadedStore(idb = freshIdb(), clock = new Clock()) {
  const store = new Store({ idb, now: () => clock.now() });
  await store.load();
  return { store, idb, clock };
}

// Everything in the database, for "nothing was written" comparisons.
export async function dump(idb) {
  const s = new Store({ idb });
  await s.load();
  return JSON.stringify({
    current: await s.current(),
    versions: await s.listVersions(),
    sync: await s.getMeta("sync"),
  });
}

export class Clock {
  constructor(t = T0) { this.t = t; this.timers = new Map(); this.seq = 0; }
  now() { return this.t; }
  setTimeout(fn, ms) { const id = ++this.seq; this.timers.set(id, { at: this.t + ms, fn }); return id; }
  clearTimeout(id) { this.timers.delete(id); }
  // Run timers due within `ms`, in order, letting async work settle between them.
  async advance(ms) {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const next = [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
    }
    this.t = end;
    await settle();
  }
  pending() { return this.timers.size; }
}

// WebCrypto runs on the libuv thread pool, so its results arrive after some
// wall-clock time, not after a fixed number of event-loop turns: on a slow or
// busy machine 30 turns can pass first. Every call is tracked, so settle()
// waits for it instead of guessing how long it takes.
const cryptoPending = new Set();
let cryptoStarted = 0;
{
  const subtle = globalThis.crypto.subtle;
  for (const name of ["encrypt", "decrypt", "digest", "importKey", "exportKey", "deriveBits", "deriveKey",
    "generateKey", "sign", "verify", "wrapKey", "unwrapKey"]) {
    const real = subtle[name];
    Object.defineProperty(subtle, name, {
      configurable: true, writable: true,
      value(...args) {
        cryptoStarted++;
        const result = real.apply(subtle, args);
        const done = result.then(() => cryptoPending.delete(done), () => cryptoPending.delete(done));
        cryptoPending.add(done);
        return result;
      },
    });
  }
}

// Let async work settle: no WebCrypto call in flight, and 30 event-loop turns
// in a row (IndexedDB requests, microtasks) with none started.
export async function settle() {
  let seen = -1;
  for (let idle = 0; idle < 30; idle++) {
    if (cryptoPending.size) await Promise.all(cryptoPending);
    if (seen !== cryptoStarted) { seen = cryptoStarted; idle = 0; }
    await new Promise((r) => setImmediate(r));
  }
}

export function fakeLocks() {
  const held = new Set();
  return {
    request(name, opts, cb) {
      if (held.has(name)) return Promise.resolve(cb(null));
      held.add(name);
      return Promise.resolve(cb({ name })).finally(() => held.delete(name));
    },
  };
}

const keyCache = new Map();
// Low iteration count keeps tests fast; the test vector uses the real count.
export async function testKeys(password = "test password, long enough!") {
  if (!keyCache.has(password)) keyCache.set(password, { ...(await deriveKeys(password, 1000)), device: "dev1" });
  return keyCache.get(password);
}

const sha256 = async (s) => Buffer.from(await crypto.subtle.digest("SHA-256", Buffer.from(s, "hex"))).toString("hex");

// The Worker as the contract describes it: a head pointer that only normal
// PUTs move, pins (`Quick-Keep: 1`) that never become the head, conflict =
// Quick-Parent ≠ the replaced head (and a head was there), `/list` = { head,
// versions } with `keep` = `pinned`, and GET with no head serves the newest
// unpinned version, else the newest pin, marked `Quick-Fallback: 1`.
// `log` records every request.
export function mockWorker(clock) {
  const notes = new Map(); // id -> { auth, head, versions: Map(key -> bytes) }
  const log = [];
  const state = { offline: false, failPuts: 0, putStatus: 0, getStatus: 0, seq: 0 };
  const reply = (body, status, headers = {}) => new Response(body, { status, headers });
  const sorted = (n) => [...n.versions.keys()].sort();
  const newKey = (pinned) => `${String(9_999_999_999_999 - clock.now()).padStart(13, "0")}-${String(1e15 - ++state.seq).padStart(16, "0")}${pinned ? "-k" : ""}`;

  async function fetch(url, init = {}) {
    const method = init.method ?? "GET";
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    log.push({ url, method, headers, body: init.body, keepalive: init.keepalive, at: clock.now() });
    if (state.offline) throw new TypeError("Failed to fetch");
    const m = /^\/v1\/n\/([0-9a-f]{32})(?:\/(list|look)|\/v\/([^/]+))?$/.exec(new URL(url).pathname);
    if (!m) return reply("Not found", 404);
    const [, id, view, key] = m;
    const n = notes.get(id);
    if (method === "PUT") {
      if (state.putStatus) return reply("", state.putStatus);
      if (state.failPuts > 0) { state.failPuts--; return reply("busy", 503); }
      const token = /^Bearer ([0-9a-f]{64})$/.exec(headers.authorization ?? "")?.[1];
      if (!token) return reply("", 401);
      const body = new Uint8Array(init.body);
      const padded = body.length - 29;
      if (body.length > 8 * 1024 * 1024) return reply("", 413);
      if (body[0] !== 1 || padded < 16384 || (padded & (padded - 1)) !== 0) return reply("", 400);
      const hash = await sha256(token);
      const note = n ?? { auth: hash, head: null, versions: new Map() };
      if (note.auth !== hash) return reply("", 403);
      notes.set(id, note);
      const pinned = headers["quick-keep"] === "1";
      const k = newKey(pinned);
      note.versions.set(k, body.slice());
      const json = { "Content-Type": "application/json" };
      if (pinned) return reply(JSON.stringify({ key: k, pinned: true }), 201, json);
      const prevHead = note.head;
      note.head = k;
      const parent = headers["quick-parent"] ?? "";
      return reply(JSON.stringify({ key: k, prevHead, conflict: prevHead !== null && parent !== prevHead }), 201, json);
    }
    if (state.getStatus) return reply("", state.getStatus);
    if (view === "list") {
      if (!n) return reply(JSON.stringify({ head: null, versions: [] }), 200);
      return reply(JSON.stringify({ head: n.head, versions: sorted(n).map((k) => ({
        key: k, at: 9_999_999_999_999 - Number(k.slice(0, 13)), size: n.versions.get(k).length,
        keep: k.endsWith("-k"), pinned: k.endsWith("-k") })) }), 200);
    }
    let k = key ?? n?.head;
    const extra = {};
    if (!key && n && !n.versions.has(k)) {
      const all = sorted(n);
      k = [...all.filter((v) => !v.endsWith("-k")), ...all.filter((v) => v.endsWith("-k"))][0];
      extra["Quick-Fallback"] = "1";
    }
    const bytes = k && n?.versions.get(k);
    if (!bytes) return reply("", 404);
    if (view === "look") return reply(Buffer.from(bytes).toString("base64"), 200, { "Quick-Key": k, ...extra });
    return reply(bytes.slice(), 200, { "Quick-Key": k, "Content-Type": "application/octet-stream", ...extra });
  }

  const unpinned = (id) => sorted(notes.get(id)).filter((k) => !k.endsWith("-k"));
  return {
    fetch, log, state, notes,
    puts: () => log.filter((r) => r.method === "PUT"),
    versions: (id) => (notes.get(id) ? sorted(notes.get(id)) : []),
    head: (id) => notes.get(id)?.head ?? null,
    bytes: (id, k) => notes.get(id).versions.get(k),
    // Simulate a server that lost its newest versions (a rollback).
    dropNewest: (id, count) => {
      const n = notes.get(id);
      for (const k of unpinned(id).slice(0, count)) n.versions.delete(k);
      n.head = unpinned(id)[0] ?? null;
    },
    // The head pointer is gone (or was never set): only versions remain.
    dropHead: (id) => { notes.get(id).head = null; },
    // A hostile server re-serves an old version as a brand-new head (newest key).
    replayAsHead: (id, oldKey) => {
      const n = notes.get(id), k = newKey(false);
      n.versions.set(k, n.versions.get(oldKey).slice());
      n.head = k;
      return k;
    },
  };
}
