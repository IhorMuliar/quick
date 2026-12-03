// Backup: sends only sealed envelopes to the Worker. Design: storage-design.md §3, §4.
// The phone always saves first. Nothing here changes the note except
// adoptRemote() and recoverCurrent(), and only when nothing local is lost.

import { seal, open, deriveKeys } from "./crypto.js";
import { pendingConflicts } from "./store.js";

export const DEBOUNCE = 2_000;
export const MAX_WAIT = 20_000;
export const MAX_BACKOFF = 5 * 60_000;
export const KEEPALIVE_LIMIT = 64 * 1024;
export const NOTICE_AFTER = 3 * 24 * 60 * 60_000;
export const MAX_BODY = 8 * 1024 * 1024; // the Worker refuses larger bodies (413)
export const RESTORE_LOOK = 5;
// A conflict whose text could not be fetched is tried again soon (2 s,
// doubling up to a minute), well before the server could prune it (only
// after 100 newer versions).
export const CONFLICT_RETRY_MAX = 60_000; // a restore reads the head and the newest 5 unpinned and 5 pinned versions

const blank = (t) => !t || t.trim() === "";
// Clearing or halving: the previous text is pinned on the server first.
export const bigCut = (prev, next) => !blank(prev) && (blank(next) || next.length * 2 < prev.length);
// Keys are <9999999999999 − serverMs>-…, so a smaller prefix is newer. Only
// for showing dates: which text is newer is never decided by the server.
export const keyTime = (key) => 9_999_999_999_999 - Number(key.slice(0, 13));

// Is a sealed payload strictly newer than what this phone last synced? Decided
// by the savedAt inside the ciphertext, which the server cannot change.
// A known syncedAt decides (also after a restore from a version that was not
// the head, which leaves no lastServerKey). Never synced (no head key and no
// synced text): anything is. Synced without a known savedAt (also a text
// restored from an undated pin): nothing is, so fail closed, a conflict.
export function isNewer(savedAt, sync) {
  if (typeof savedAt !== "number") return false;
  if (typeof sync.syncedAt === "number") return savedAt > sync.syncedAt;
  return !sync.lastServerKey && blank(sync.syncedText);
}

// A found copy as the store takes it. Only the head's key may become
// lastServerKey (and so the next Quick-Parent): a version restored from a
// pin, a Quick-Fallback or any other non-head key leaves it null.
const asRemote = (found) => ({ text: found.text, key: found.isHead ? found.key : null, savedAt: found.savedAt });

export class Sync {
  // keys: { encKey, id, writeToken, device }; clock: { now, setTimeout, clearTimeout }
  constructor({ store, keys, baseUrl, fetch, clock, onRemoteText = () => {}, onNotice = () => {} }) {
    Object.assign(this, { store, keys, baseUrl, fetch, clock, onRemoteText, onNotice });
    this.base = `${baseUrl}/v1/n/${keys.id}`;
    this.inFlight = false;
    this.again = false;
    this.inputs = 0;      // counts typing, so a launch check can tell if she typed meanwhile
    this.debounce = null;
    this.maxWait = null;
    this.retry = null;    // the next upload attempt
    this.recheck = null;  // the next launch-check attempt (kept apart: an upload must not cancel it)
    this.backoff = 0;
    this.pinned = null;   // the last text pinned with Quick-Keep
    this.refused = null;  // the text the Worker refused for good (413/400)
    this.keeping = new Set();   // conflict keys being fetched now (never twice at once)
    this.conflictRetry = null;  // the next try at queued conflicts
    this.conflictBackoff = 0;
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
    if ((await this.store.getMeta("sync"))?.lookupPending) return this.#lookup(inputsAtStart);
    let res, payload = null;
    try {
      res = await this.fetch(this.base, { method: "GET", cache: "no-store" });
      if (!res.ok && res.status !== 404) throw new Error(`GET ${res.status}`);
      if (res.ok) payload = await open(this.keys.encKey, this.keys.id, await res.arrayBuffer()).catch(() => null);
    } catch {
      return this.#failed(() => this.check(), "recheck");
    }
    // Quick-Fallback: no head, the Worker served its newest version instead.
    // That key is not the head: never a parent, never lastServerKey.
    const head = res.ok && res.headers.get("Quick-Fallback") !== "1" ? res.headers.get("Quick-Key") : null;
    const sync = (await this.store.getMeta("sync")) ?? {};
    await this.#keepQueued();
    const cur = await this.store.current();
    if (cur === undefined) return this.#recover(sync, payload);
    const local = cur.text;

    if (!head) return sync.dirty || local !== sync.syncedText ? this.upload({ force: true }) : undefined;
    if (head === sync.lastServerKey) return sync.dirty ? this.upload() : this.store.markSynced(sync.syncedText, head);
    if (!payload) return this.upload({ force: true, parent: head }); // unreadable head: put ours on top
    const remote = payload.text;
    if (remote === local) return this.store.markSynced(local, head, payload.savedAt);
    const untouched = !sync.dirty && local === sync.syncedText && this.inputs === inputsAtStart;
    if (untouched && isNewer(payload.savedAt, sync)) {
      try {
        await this.store.adoptRemote(remote, local, head, payload.savedAt);
        this.onRemoteText(remote);
        return;
      } catch { /* she typed meanwhile: fall through to conflict */ }
    }
    // Conflict: she typed, or the head is not newer than what this phone last
    // synced (a rollback, or a replayed old copy). Keep both.
    await this.store.addVersion("conflict", remote);
    this.onNotice("conflict");
    return this.upload({ force: true, parent: head, previous: remote, previousAt: payload.savedAt });
  }

  // The note record is gone (a partial wipe) but the key is not. Nothing is
  // uploaded until it is written back. Fail-closed: the backup's head is
  // taken only if its sealed savedAt is a number at least this phone's last
  // synced savedAt (also a number); otherwise the last synced text, else the
  // newest local version, and only then the head. Every other candidate that
  // differs is kept as a version in the same transaction: the head as
  // `conflict`, the last synced text and a prunable newest version as
  // `recovery`. Then the usual check runs.
  async #recover(sync, payload) {
    const headText = payload?.text;
    const fresh = typeof payload?.savedAt === "number" && typeof sync.syncedAt === "number"
      && payload.savedAt >= sync.syncedAt;
    const newest = (await this.store.listVersions())[0];
    const text = [fresh ? headText : undefined, sync.syncedText, newest?.text, headText].find((t) => !blank(t));
    if (text === undefined) return; // nothing to recover, so nothing to upload
    const keep = [];
    const other = (kind, t) => {
      if (!blank(t) && t !== text && !keep.some((k) => k.text === t)) keep.push({ kind, text: t });
    };
    other("conflict", headText);
    other("recovery", sync.syncedText);
    if (newest && (newest.kind === "version" || newest.kind === "daily")) other("recovery", newest.text);
    try {
      await this.store.recoverCurrent(text, {}, keep);
      this.onRemoteText(text);
    } catch (e) {
      if (e.message !== "changed") return this.#failed(() => this.check(), "recheck");
      // a save got there first: the usual check handles it
    }
    return this.check();
  }

  // Setup could not look the id up (offline, or a server error): nothing is
  // uploaded until a lookup completes. A copy found then is taken like a
  // restore (a blank, untouched note takes it; otherwise it is kept as
  // `conflict`); only "no versions at all" lets this phone start the copy.
  // Versions that cannot be read (or were all pruned since the list) still
  // mean a copy exists: the lookup stays pending, so nothing is uploaded over
  // it, and is tried again.
  async #lookup(inputsAtStart) {
    let found;
    try {
      found = await findBackup({ keys: this.keys, baseUrl: this.baseUrl, fetch: this.fetch });
    } catch {
      return this.#failed(() => this.check(), "recheck");
    }
    if (found.found && found.unreadable) {
      this.onNotice("unreadable");
      return this.#later(() => this.check(), "recheck");
    }
    try {
      const r = await this.store.settleLookup(found.found ? asRemote(found) : null, { mayTake: this.inputs === inputsAtStart });
      if (r.took) this.onRemoteText(r.text);
      if (r.conflict) this.onNotice("conflict");
      this.onNotice("looked-up");
    } catch {
      return this.#failed(() => this.check(), "recheck");
    }
    return this.check();
  }

  // ---- upload ----

  async upload(opts = {}) {
    for (const t of [this.debounce, this.maxWait, this.retry]) this.clock.clearTimeout(t);
    this.debounce = this.maxWait = this.retry = null;
    if (this.inFlight) { this.again = true; return; }
    this.inFlight = true;
    let error = null;
    try {
      await this.#send(opts);
    } catch (e) {
      error = e;
    } finally {
      this.inFlight = false;
    }
    // Refused for good (too big, or malformed): no retries until the text changes.
    if (error?.permanent) this.onNotice(error.status === 413 ? "too-big" : "refused");
    else if (error) return this.#failed(() => this.upload(opts));
    if (this.again) { this.again = false; return this.upload(); }
  }

  async #send({ keepalive = false, force = false, parent, previous, previousAt }) {
    const sync = (await this.store.getMeta("sync")) ?? {};
    const cur = await this.store.current();
    if (cur === undefined) return;                       // no note record: never upload (see #recover)
    if (sync.lookupPending) return;                      // setup has not looked the id up yet (see #lookup)
    const text = cur.text;
    if (!force && !sync.dirty && text === sync.syncedText) return;
    // A backup never starts blank, and a blank note that never took the copy
    // is not sent over it. But clearing a copy this phone has synced (a head,
    // or a text restored from a pin or a fallback, which leaves no
    // lastServerKey) is her change: uploaded, the old text pinned first.
    if (blank(text) && !sync.lastServerKey && (blank(sync.syncedText) || !sync.dirty)) return;
    if (text === this.refused) return;
    const savedAt = Math.max(this.clock.now(), (sync.syncedAt ?? 0) + 1);
    try {
      // Before a big deletion, pin the previous text. A pin never becomes the
      // head, and is sealed with the savedAt of exactly the text it holds
      // (syncedTextAt, not the syncedAt floor, which may be another text's,
      // nor this write's; null if unknown), so a restore never ranks it above
      // a newer head.
      const prev = previous ?? sync.syncedText;
      if (bigCut(prev, text) && this.pinned !== prev) {
        await this.#put(prev, { keep: true, savedAt: sealedAt(previous === undefined ? sync.syncedTextAt : previousAt) });
        this.pinned = prev;
      }
      const result = await this.#put(text, { parent: parent ?? sync.lastServerKey, keepalive, savedAt });
      const other = result.conflict && result.prevHead
        ? { key: result.prevHead, uploaded: { length: text.length, blank: blank(text) } } : null;
      await this.store.markSynced(text, result.key, savedAt, other);
      this.backoff = 0;
      this.refused = null;
      this.onNotice("ok");
      if (other && (await this.#keepOther(other)) === "retry") this.#retryConflicts();
    } catch (e) {
      if (e.permanent) this.refused = text;
      throw e;
    }
  }

  #put(text, opts) {
    return putText({ keys: this.keys, base: this.base, fetch: this.fetch, text, ...opts });
  }

  // Every queued conflict, once. Those whose fetch failed are tried again soon.
  async #keepQueued() {
    const sync = (await this.store.getMeta("sync")) ?? {};
    let again = false;
    for (const c of pendingConflicts(sync)) if ((await this.#keepOther(c)) === "retry") again = true;
    if (again) this.#retryConflicts();
    else this.conflictBackoff = 0;
  }

  #retryConflicts() {
    this.conflictBackoff = Math.min(CONFLICT_RETRY_MAX, this.conflictBackoff ? this.conflictBackoff * 2 : DEBOUNCE);
    this.clock.clearTimeout(this.conflictRetry);
    this.conflictRetry = this.clock.setTimeout(() => {
      this.conflictRetry = null;
      this.#keepQueued().catch(() => this.#retryConflicts());
    }, this.conflictBackoff);
  }

  // A normal PUT replaced another head (a conflict): keep that text here too,
  // and pin it if ours cut it down. Every such key waits in the persistent
  // queue (store.js pendingConflicts, one entry per key) with the size of the
  // text that replaced it, so the pin decision survives a relaunch. Only the
  // key whose text is now kept here (or is a definite 404) leaves the queue.
  // Returns "kept", "retry" (offline, a server error, or the pin did not
  // land: tried again soon), "stay" (unreadable: tried at each check) or
  // "busy" (already being fetched).
  async #keepOther({ key, uploaded }) {
    if (this.keeping.has(key)) return "busy";
    this.keeping.add(key);
    try {
      let res, bytes = null;
      try {
        res = await this.fetch(`${this.base}/v/${key}`, { method: "GET" });
        if (!res.ok && res.status !== 404) return "retry";
        if (res.ok) bytes = await res.arrayBuffer();
      } catch {
        return "retry";
      }
      let payload = null;
      if (bytes) {
        try { payload = await open(this.keys.encKey, this.keys.id, bytes); } catch { return "stay"; }
      }
      const text = payload?.text;
      try {
        const local = (await this.store.current())?.text ?? "";
        // Unknown (queued by an older build): judge by the note as it is now.
        const cut = uploaded ? !blank(text) && (uploaded.blank || uploaded.length * 2 < text.length) : bigCut(text, local);
        if (text !== undefined && cut) {
          // Sealed with its own savedAt (unknown stays unknown), so a pin never
          // looks newer than it was. Refused for good (too big): kept here anyway.
          await this.#put(text, { keep: true, savedAt: sealedAt(payload.savedAt) }).catch((e) => {
            if (!e.permanent) throw e;
          });
        }
        const differs = text !== undefined && text !== local;
        await this.store.settleConflict(key, differs ? text : undefined); // a 404: nothing to keep
        if (differs) this.onNotice("conflict");
        return "kept";
      } catch {
        return "retry";
      }
    } finally {
      this.keeping.delete(key);
    }
  }

  #failed(again, slot = "retry") {
    this.#later(again, slot);
    this.onNotice("failed");
  }

  // Try `again` after the next back-off step (2 s doubling to 5 min).
  #later(again, slot) {
    this.backoff = Math.min(MAX_BACKOFF, this.backoff ? this.backoff * 2 : DEBOUNCE);
    this.clock.clearTimeout(this[slot]);
    this[slot] = this.clock.setTimeout(again, this.backoff);
  }
}

// The savedAt a pin is sealed with: that of the text it holds, or null
// (unknown: a restore ranks it below every dated version).
const sealedAt = (at) => (typeof at === "number" && Number.isFinite(at) ? at : null);

const refusal = (status) => Object.assign(new Error(`PUT ${status}`), { status, permanent: true });

// Seal `text` and store it as a new version. A normal PUT returns
// { key, prevHead, conflict }; a pin (`keep`) returns { key, pinned: true }
// and never becomes the head. 413/400 (or a body that would get 413) throw a
// permanent error: retrying cannot help.
export async function putText({ keys, base, fetch, text, savedAt, parent, keep = false, keepalive = false }) {
  const body = await seal(keys.encKey, keys.id, { text, savedAt, device: keys.device });
  if (body.byteLength > MAX_BODY) throw refusal(413);
  const headers = { "Authorization": `Bearer ${keys.writeToken}`, "Content-Type": "application/octet-stream" };
  if (keep) headers["Quick-Keep"] = "1";
  else if (parent) headers["Quick-Parent"] = parent;
  const res = await fetch(base, { method: "PUT", headers, body,
    keepalive: keepalive && body.byteLength <= KEEPALIVE_LIMIT });
  if (res.status === 413 || res.status === 400) throw refusal(res.status);
  if (!res.ok) throw new Error(`PUT ${res.status}`);
  return await res.json();
}

// history.html with no note on this phone: make `text` the copy's head by the
// same rules as an upload: newer savedAt, the old head pinned before a big
// cut, and the Worker's conflict flag passed back.
export async function restoreToCopy({ keys, baseUrl, fetch, now, text }) {
  const base = `${baseUrl}/v1/n/${keys.id}`;
  const res = await fetch(base, { method: "GET", cache: "no-store" });
  if (!res.ok && res.status !== 404) throw new Error(`GET ${res.status}`);
  const head = res.ok && res.headers.get("Quick-Fallback") !== "1" ? res.headers.get("Quick-Key") : null;
  const prev = res.ok ? await open(keys.encKey, keys.id, await res.arrayBuffer()).catch(() => null) : null;
  const savedAt = Math.max(now, (prev?.savedAt ?? 0) + 1);
  if (bigCut(prev?.text, text)) await putText({ keys, base, fetch, text: prev.text, savedAt: sealedAt(prev.savedAt), keep: true });
  return await putText({ keys, base, fetch, text, savedAt, parent: head });
}

// Days the backup has been behind, or 0 when there is nothing to report.
export function behindDays(sync, localText, now) {
  if (!sync || (!sync.dirty && localText === sync.syncedText)) return 0;
  const since = now - (sync.lastOkAt ?? now);
  return since >= NOTICE_AFTER ? Math.floor(since / (24 * 60 * 60_000)) : 0;
}

// The copy to restore. Only reads; a missing copy is reported, never
// created. Which text is newest is decided by the savedAt sealed inside each
// envelope, never by the server's keys or its head pointer (a hostile server
// could re-serve an old version as the head). So it reads the head and the
// newest RESTORE_LOOK unpinned and pinned versions from `/list`, and takes
// the greatest sealed savedAt; on a tie the head, then an unpinned version,
// and a pin last (a pin is sealed with the savedAt of the text it holds).
// The others stay in the copy, listed on history.html. A head that is
// missing is fine: versions are enough. Throws if any of them cannot be
// fetched (offline, server error), so a lookup is complete or not at all.
// Returns { found: false }, { found: true, unreadable: true } or
// { found: true, key, text, savedAt, isHead }.
export async function findBackup({ keys, baseUrl, fetch }) {
  const base = `${baseUrl}/v1/n/${keys.id}`;
  const { head, versions } = await listBackup({ id: keys.id, baseUrl, fetch });
  if (!versions.length) return { found: false };
  const newest = (pinned) => versions.filter((v) => v.keep === pinned).slice(0, RESTORE_LOOK).map((v) => v.key);
  const candidates = [...new Set([head, ...newest(false), ...newest(true)].filter(Boolean))];
  const rank = (p) => (typeof p.savedAt === "number" && Number.isFinite(p.savedAt) ? p.savedAt : -Infinity);
  const pins = new Set(versions.filter((v) => v.keep).map((v) => v.key));
  const kind = (key) => (key === head ? 0 : pins.has(key) ? 2 : 1); // on a tie, lower wins
  const better = (a, b) => rank(a) > rank(b) || (rank(a) === rank(b) && kind(a.key) < kind(b.key));
  let best = null;
  for (const key of candidates) {
    const r = await fetch(`${base}/v/${key}`, { method: "GET" });
    if (r.status === 404) continue; // pruned since the list
    if (!r.ok) throw new Error(`GET ${r.status}`);
    const payload = await open(keys.encKey, keys.id, await r.arrayBuffer()).catch(() => null);
    if (payload && (!best || better({ key, ...payload }, best))) best = { key, ...payload };
  }
  if (!best) return { found: true, unreadable: true };
  return { found: true, key: best.key, text: best.text, savedAt: rank(best) === -Infinity ? null : best.savedAt,
    isHead: best.key === head };
}

// Setup and restore. The id is looked up first, so an existing copy is
// restored and never overwritten; only setup (`create`) may start a new one,
// and only after a 404 (or offline: the launch check then restores the copy
// before anything is uploaded). Key, sync state and the restored text are
// committed in one transaction. Returns { result: "restored" | "created" |
// "missing" | "unreadable", text, conflict, offline }.
export async function connect({ password, store, baseUrl, fetch, device, create = false, iterations }) {
  const keys = { ...(await deriveKeys(password, iterations)), device };
  let found;
  try {
    found = await findBackup({ keys, baseUrl, fetch });
  } catch {
    if (!create) throw Object.assign(new Error("offline"), { offline: true });
    // Not a "no copy": the key is kept so she can go on, but nothing is
    // uploaded until a lookup completes (Sync #lookup).
    found = { found: false, offline: true };
  }
  if (found.unreadable) return { result: "unreadable" };
  if (!found.found && !create) return { result: "missing" };
  const remote = found.found ? asRemote(found) : null;
  const r = await store.connect(keys, remote, { lookupPending: Boolean(found.offline) });
  return { result: remote ? "restored" : "created", offline: Boolean(found.offline), ...r };
}

// { head, versions: [{ key, at, size, keep }] }, newest first by the server's
// keys (only for showing). A pinned (`keep`/`pinned`) version is never the head.
export async function listBackup({ id, baseUrl, fetch }) {
  const res = await fetch(`${baseUrl}/v1/n/${id}/list`, { method: "GET", cache: "no-store" });
  if (res.status === 404) return { head: null, versions: [] };
  if (!res.ok) throw new Error(`list ${res.status}`);
  const { head, versions } = await res.json();
  return { head: head ?? null,
    versions: versions.map((v) => ({ key: v.key, at: keyTime(v.key), size: v.size, keep: Boolean(v.keep || v.pinned) })) };
}

// What the main screen does after loading. Key lost but text present:
// editing goes on and the backup waits for the password.
export function launchMode({ locked, key, text, recovered }) {
  if (!locked) return "read-only";
  if (key) return "sync";
  if (blank(text) && !recovered) return "setup";
  return "paused";
}
