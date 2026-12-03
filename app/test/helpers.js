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

export async function settle() {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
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

// The Worker as the contract describes it. `log` records every request.
export function mockWorker(clock) {
  const notes = new Map(); // id -> { auth, versions: Map(key -> bytes) }
  const log = [];
  const state = { offline: false, failPuts: 0, seq: 0 };
  const reply = (body, status, headers = {}) => new Response(body, { status, headers });
  const sorted = (n) => [...n.versions.keys()].sort();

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
      if (state.failPuts > 0) { state.failPuts--; return reply("busy", 503); }
      const token = /^Bearer ([0-9a-f]{64})$/.exec(headers.authorization ?? "")?.[1];
      if (!token) return reply("", 401);
      const body = new Uint8Array(init.body);
      const padded = body.length - 29;
      if (body.length > 8 * 1024 * 1024) return reply("", 413);
      if (body[0] !== 1 || padded < 16384 || (padded & (padded - 1)) !== 0) return reply("", 400);
      const hash = await sha256(token);
      const note = n ?? { auth: hash, versions: new Map() };
      if (note.auth !== hash) return reply("", 403);
      notes.set(id, note);
      const prevHead = sorted(note)[0] ?? null;
      const k = `${String(9_999_999_999_999 - clock.now()).padStart(13, "0")}-${String(1e15 - ++state.seq).padStart(16, "0")}${headers["quick-keep"] === "1" ? "-k" : ""}`;
      note.versions.set(k, body.slice());
      const parent = headers["quick-parent"] ?? "";
      return reply(JSON.stringify({ key: k, prevHead, conflict: parent !== (prevHead ?? "") }), 201,
        { "Content-Type": "application/json" });
    }
    if (!n || !n.versions.size) return view === "list" ? reply(JSON.stringify({ versions: [] }), 200) : reply("", 404);
    if (view === "list") {
      return reply(JSON.stringify({ versions: sorted(n).map((k) => ({
        key: k, at: 9_999_999_999_999 - Number(k.slice(0, 13)), size: n.versions.get(k).length, keep: k.endsWith("-k") })) }), 200);
    }
    const k = key ?? sorted(n)[0];
    const bytes = n.versions.get(k);
    if (!bytes) return reply("", 404);
    if (view === "look") return reply(Buffer.from(bytes).toString("base64"), 200, { "Quick-Key": k });
    return reply(bytes.slice(), 200, { "Quick-Key": k, "Content-Type": "application/octet-stream" });
  }

  return {
    fetch, log, state, notes,
    puts: () => log.filter((r) => r.method === "PUT"),
    versions: (id) => (notes.get(id) ? sorted(notes.get(id)) : []),
    // Simulate a server that lost its newest versions (a rollback).
    dropNewest: (id, count) => { const n = notes.get(id); for (const k of sorted(n).slice(0, count)) n.versions.delete(k); },
  };
}
