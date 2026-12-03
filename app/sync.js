// Backup: sends only sealed envelopes to the Worker. Design: storage-design.md §3, §4.
// The phone always saves first; nothing here can change the note except
// adoptRemote(), which runs only when nothing local is unsaved or unsynced.

import { seal, open, deriveKeys } from "./crypto.js";

export const DEBOUNCE = 2_000;
export const MAX_WAIT = 20_000;
export const MAX_BACKOFF = 5 * 60_000;
export const KEEPALIVE_LIMIT = 64 * 1024;
export const NOTICE_AFTER = 3 * 24 * 60 * 60_000;

const blank = (t) => !t || t.trim() === "";
// Keys are <9999999999999 − serverMs>-…, so a smaller prefix is newer.
export const keyTime = (key) => 9_999_999_999_999 - Number(key.slice(0, 13));

export class Sync {
  // keys: { encKey, id, writeToken, device }; clock: { now, setTimeout, clearTimeout }
  constructor({ store, keys, baseUrl, fetch, clock, onRemoteText = () => {}, onNotice = () => {} }) {
    Object.assign(this, { store, keys, fetch, clock, onRemoteText, onNotice });
    this.base = `${baseUrl}/v1/n/${keys.id}`;
    this.inFlight = false;
    this.again = false;
    this.inputs = 0;      // counts typing, so a launch check can tell if she typed meanwhile
    this.debounce = null;
    this.maxWait = null;
    this.retry = null;
    this.backoff = 0;
    this.kept = null;     // syncedText already re-uploaded with Quick-Keep
  }

  // ---- triggers ----

  // On every keystroke, before the save lands: a running launch check must
  // not replace the text she is typing.
  typing() {
    this.inputs++;
  }

  // After every successful local save.
  changed() {
    this.inputs++;
    this.clock.clearTimeout(this.debounce);
    this.debounce = this.clock.setTimeout(() => this.upload(), DEBOUNCE);
    this.maxWait ??= this.clock.setTimeout(() => this.upload(), MAX_WAIT);
  }

  // Page hidden: upload now, with keepalive if small enough.
  flush() {
    return this.upload({ keepalive: true });
  }

  // ---- launch: compare the server head with what this phone last synced ----

  async check() {
    const inputsAtStart = this.inputs;
    let res;
    try {
      res = await this.fetch(this.base, { method: "GET", cache: "no-store" });
    } catch {
      return this.#failed(() => this.check());
    }
    const sync = (await this.store.getMeta("sync")) ?? {};
    const local = (await this.store.current())?.text ?? "";
    if (res.status === 404) return sync.dirty || local !== sync.syncedText ? this.upload({ force: true }) : undefined;
    if (!res.ok) return this.#failed(() => this.check());
    const head = res.headers.get("Quick-Key");
    const body = new Uint8Array(await res.arrayBuffer());

    if (head === sync.lastServerKey) {
      if (sync.dirty) return this.upload();
      return this.store.markSynced(sync.syncedText, head);
    }
    let remote;
    try { remote = (await open(this.keys.encKey, this.keys.id, body)).text; } catch { remote = null; }
    if (remote === null) return this.upload({ force: true, parent: head }); // unreadable head: put ours on top

    const untouched = !sync.dirty && local === sync.syncedText && this.inputs === inputsAtStart;
    const newer = sync.lastServerKey && keyTime(head) > keyTime(sync.lastServerKey);
    if (remote === local) return this.store.markSynced(local, head);
    if (untouched && newer) {
      try {
        await this.store.adoptRemote(remote, local, head);
        this.onRemoteText(remote, local);
        return;
      } catch { /* she typed meanwhile: fall through to conflict */ }
    }
    // Conflict (typed, or the head is older: a rollback). Keep both.
    await this.store.addVersion("conflict", remote);
    this.onNotice("conflict");
    return this.upload({ force: true, parent: head });
  }

  // ---- upload ----

  async upload({ keepalive = false, force = false, parent } = {}) {
    this.clock.clearTimeout(this.debounce);
    this.clock.clearTimeout(this.maxWait);
    this.clock.clearTimeout(this.retry);
    this.debounce = this.maxWait = this.retry = null;
    if (this.inFlight) { this.again = true; return; }
    this.inFlight = true;
    let failed = false;
    try {
      const sync = (await this.store.getMeta("sync")) ?? {};
      const text = (await this.store.current())?.text ?? "";
      if (force || sync.dirty || text !== sync.syncedText) {
        let parentKey = parent ?? sync.lastServerKey;
        // Before a big deletion, put the previous text back on top, marked to keep.
        if (!blank(sync.syncedText) && (blank(text) || text.length * 2 < sync.syncedText.length)
            && this.kept !== sync.syncedText) {
          parentKey = (await this.#put(sync.syncedText, parentKey, { keep: true })).key;
          this.kept = sync.syncedText;
        }
        const result = await this.#put(text, parentKey, { keepalive });
        await this.store.markSynced(text, result.key);
        this.backoff = 0;
        this.onNotice("ok");
        if (result.conflict && result.prevHead) await this.#keepOther(result.prevHead);
      }
    } catch {
      failed = true;
    } finally {
      this.inFlight = false;
    }
    if (failed) return this.#failed(() => this.upload({ force, parent }));
    if (this.again) { this.again = false; return this.upload(); }
  }

  #put(text, parentKey, { keep = false, keepalive = false } = {}) {
    return putText({ keys: this.keys, base: this.base, fetch: this.fetch, now: this.clock.now(),
      text, parentKey, keep, keepalive });
  }

  // Another device uploaded in between: keep its text here too.
  async #keepOther(key) {
    try {
      const res = await this.fetch(`${this.base}/v/${key}`, { method: "GET" });
      if (!res.ok) return;
      const { text } = await open(this.keys.encKey, this.keys.id, await res.arrayBuffer());
      const local = (await this.store.current())?.text ?? "";
      if (text !== local) { await this.store.addVersion("conflict", text); this.onNotice("conflict"); }
    } catch { /* it is still on the server */ }
  }

  #failed(again) {
    this.backoff = Math.min(MAX_BACKOFF, this.backoff ? this.backoff * 2 : DEBOUNCE);
    this.clock.clearTimeout(this.retry);
    this.retry = this.clock.setTimeout(again, this.backoff);
    this.onNotice("failed");
  }
}

// Seal `text` and store it as a new version. Returns { key, prevHead, conflict }.
export async function putText({ keys, base, fetch, now, text, parentKey, keep = false, keepalive = false }) {
  const body = await seal(keys.encKey, keys.id, { text, savedAt: now, device: keys.device });
  const headers = { "Authorization": `Bearer ${keys.writeToken}`, "Content-Type": "application/octet-stream" };
  if (parentKey) headers["Quick-Parent"] = parentKey;
  if (keep) headers["Quick-Keep"] = "1";
  const res = await fetch(base, { method: "PUT", headers, body,
    keepalive: keepalive && body.byteLength <= KEEPALIVE_LIMIT });
  if (!res.ok) throw new Error(`PUT ${res.status}`);
  return await res.json();
}

// Days the backup has been behind, or 0 when there is nothing to report.
export function behindDays(sync, localText, now) {
  if (!sync || (!sync.dirty && localText === sync.syncedText)) return 0;
  const since = now - (sync.lastOkAt ?? now);
  return since >= NOTICE_AFTER ? Math.floor(since / (24 * 60 * 60_000)) : 0;
}

// New phone or re-entered password: find the newest readable version.
// Only reads; a missing copy is reported, never created.
export async function findBackup({ password, baseUrl, fetch, iterations }) {
  const keys = await deriveKeys(password, iterations);
  const base = `${baseUrl}/v1/n/${keys.id}`;
  const res = await fetch(base, { method: "GET", cache: "no-store" });
  if (res.status === 404) return { found: false, keys };
  if (!res.ok) throw new Error(`GET ${res.status}`);
  const head = res.headers.get("Quick-Key");
  try {
    return { found: true, keys, key: head, ...(await open(keys.encKey, keys.id, await res.arrayBuffer())) };
  } catch { /* try older versions */ }
  for (const v of await listBackup({ id: keys.id, baseUrl, fetch })) {
    if (v.key === head) continue;
    try {
      const r = await fetch(`${base}/v/${v.key}`, { method: "GET" });
      if (r.ok) return { found: true, keys, key: v.key, ...(await open(keys.encKey, keys.id, await r.arrayBuffer())) };
    } catch { /* next */ }
  }
  return { found: true, keys, unreadable: true };
}

export async function listBackup({ id, baseUrl, fetch }) {
  const res = await fetch(`${baseUrl}/v1/n/${id}/list`, { method: "GET", cache: "no-store" });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(`list ${res.status}`);
  const { versions } = await res.json();
  return versions.map((v) => ({ key: v.key, at: keyTime(v.key), size: v.size }));
}

// What the main screen does after loading. Key lost but text present:
// editing goes on and the backup waits for the password.
export function launchMode({ locked, key, text, recovered }) {
  if (!locked) return "read-only";
  if (key) return "sync";
  if (blank(text) && !recovered) return "setup";
  return "paused";
}
