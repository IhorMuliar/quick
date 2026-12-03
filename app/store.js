// The note on the phone, in IndexedDB. Design: docs/storage-design.md §1.
// Rule zero: never destroy unaccounted bytes. Every save is one transaction,
// so a failed copy aborts the overwrite. The only delete is prune().

export const DB_NAME = "quick";
export const MINUTE = 60_000;
const VERSION_GAP = 5 * MINUTE;
// Per prunable kind: how many to keep at most, and how many always stay.
// `recovery` (full-note copies from wipe recovery, deduplicated) is bounded
// only by the size budget, and its newest 3 always stay.
const KEEP = { version: 100, daily: 30, recovery: Infinity };
// Local history budget per kind, in characters: beyond it the oldest go,
// but never the newest KEEP_ALWAYS (RECOVERY_ALWAYS for `recovery`). Only
// `version`, `daily` and `recovery` are pruned.
export const SIZE_BUDGET = 4_000_000;
export const KEEP_ALWAYS = 5;
export const RECOVERY_ALWAYS = 3;
const ALWAYS = { version: KEEP_ALWAYS, daily: KEEP_ALWAYS, recovery: RECOVERY_ALWAYS };
// Writes to the note itself ask for a flush to disk before they count as done.
const STRICT = { durability: "strict" };

const blank = (t) => !t || t.trim() === "";
// The greater of two sealed savedAts. Unknown (not a number) is never
// turned into 0: it stays unknown unless the other one is known.
const known = (x) => typeof x === "number" && Number.isFinite(x);
const later = (a, b) => (known(a) && known(b) ? Math.max(a, b) : known(a) ? a : known(b) ? b : null);
// `syncedAt` is the greatest savedAt this phone has synced (the order floor);
// `syncedTextAt` is the savedAt sealed with `syncedText` itself, or null if
// unknown. A pin of `syncedText` is sealed with the latter only: the floor
// may come from another text, and would rank the pin above newer heads.
const own = (x) => (known(x) ? x : null);
const kindRange = (kind) => IDBKeyRange.bound([kind, -Infinity], [kind, Infinity]);
const dayOf = (ms) => new Date(ms).toDateString(); // local calendar day

// Conflicts the Worker reported whose text is not kept here yet, oldest
// first: [{ key, uploaded: { length, blank } }]. `uploaded` describes the
// text whose PUT replaced that head, so the pin decision (did ours cut it
// down?) survives a relaunch. Older builds kept one key in `pendingConflict`.
// One entry per key: a key queued twice is kept once (its first entry).
export function pendingConflicts(sync) {
  const queue = [];
  for (const c of sync?.pendingConflicts ?? []) if (c?.key && !queue.some((q) => q.key === c.key)) queue.push(c);
  const legacy = sync?.pendingConflict;
  if (legacy && !queue.some((c) => c.key === legacy)) queue.unshift({ key: legacy, uploaded: null });
  return queue;
}

// Promise for one IDBRequest.
export const req = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  tx.onerror = () => reject(tx.error);
});

export function openDB(idb) {
  return new Promise((resolve, reject) => {
    let r;
    try { r = idb.open(DB_NAME, 1); } catch (e) { reject(e); return; }
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore("note");
      const v = db.createObjectStore("versions", { autoIncrement: true });
      v.createIndex("kindAt", ["kind", "at"]);
      v.createIndex("at", "at");
      db.createObjectStore("meta");
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error("blocked"));
  });
}

// Newest record of one kind (by `at`), or undefined.
function newestOf(versions, kind) {
  return new Promise((resolve, reject) => {
    const r = versions.index("kindAt").openCursor(kindRange(kind), "prev");
    r.onsuccess = () => resolve(r.result?.value);
    r.onerror = () => reject(r.error);
  });
}

// Add a version unless the newest one of its kind is the same text (the same
// conflict reported twice is kept once); a `recovery` text is not added if
// any recovery copy already holds it. Inside the caller's transaction.
// True if it was added.
async function addOnce(versions, kind, text, at) {
  if (kind === "recovery") {
    const all = await req(versions.index("kindAt").getAll(kindRange(kind)));
    if (all.some((v) => v.text === text)) return false;
  } else if ((await newestOf(versions, kind))?.text === text) return false;
  versions.add({ at, kind, text });
  return true;
}

export class Store {
  constructor({ idb, now = () => Date.now() }) {
    this.idb = idb;
    this.now = now;
    this.db = null;
    this.loaded = false;
    this.baseline = null; // the text this context last read or wrote; null = none
  }

  // Throws if the database cannot be opened or read. Never writes.
  async load() {
    this.db = await openDB(this.idb);
    const tx = this.db.transaction(["note", "versions", "meta"], "readonly");
    const cur = await req(tx.objectStore("note").get("current"));
    let text = "", recovered = false;
    if (cur !== undefined) {
      text = cur.text;
      this.baseline = cur.text;
    } else {
      // Wipe guard: the note is gone but its history is not. Show the newest
      // copy; the next real save writes it back.
      const count = await req(tx.objectStore("versions").count());
      const metaCount = await req(tx.objectStore("meta").count());
      if (count > 0) {
        const r = tx.objectStore("versions").index("at").openCursor(null, "prev");
        text = (await req(r))?.value.text ?? "";
        recovered = true;
      } else if (metaCount > 0) {
        recovered = true;
      }
      this.baseline = null;
    }
    await done(tx);
    this.loaded = true;
    return { text, recovered };
  }

  #tx(stores, mode = "readwrite") {
    if (!this.loaded) throw new Error("not loaded");
    const strict = mode === "readwrite" && stores.includes("note");
    return this.db.transaction(stores, mode, strict ? STRICT : undefined);
  }

  // Runs fn(tx) as one read-write transaction. Any exception aborts it, so
  // either everything fn wrote lands or nothing does.
  async #write(stores, fn) {
    const tx = this.#tx(stores);
    try {
      const result = await fn(tx);
      await done(tx);
      return result;
    } catch (e) {
      try { tx.abort(); } catch { /* already finished */ }
      throw e;
    }
  }

  // One transaction: copy what must be kept, then write. Returns the kinds copied.
  // `keep` (restoring an old version) always keeps the current text as a version.
  async save(text, { keep = false } = {}) {
    const copied = await this.#write(["note", "versions", "meta"], async (tx) => {
      const note = tx.objectStore("note"), versions = tx.objectStore("versions");
      const now = this.now();
      const cur = await req(note.get("current"));
      const old = cur?.text;
      if (old === text) return [];
      if (cur === undefined && blank(text)) return null; // never write blank over nothing
      const copied = [];
      const copy = (kind, t) => { versions.add({ at: now, kind, text: t }); copied.push(kind); };

      // 1. Someone else changed it since this context last saw it.
      if (cur !== undefined && old !== this.baseline && !blank(old)) copy("outside", old);
      if (!blank(old)) {
        // 2. Clearing or halving.
        if (blank(text) || text.length * 2 < old.length) copy("before", old);
        // 3. A timed version before each editing stretch (and before a restore).
        const v = await newestOf(versions, "version");
        if (keep || !v || now - v.at >= VERSION_GAP || v.at > now) {
          if (v?.text !== old) copy("version", old);
        }
        // 4. First save of the day.
        const d = await newestOf(versions, "daily");
        if (!d || dayOf(d.at) !== dayOf(now)) copy("daily", old);
      }
      // 5. Write, and mark the backup as behind.
      note.put({ text, savedAt: now }, "current");
      const meta = tx.objectStore("meta");
      const sync = await req(meta.get("sync"));
      if (sync) meta.put({ ...sync, dirty: true }, "sync");
      return copied;
    });
    if (copied === null) return [];
    this.baseline = text;
    await this.#pruneAfter(copied);
    return copied;
  }

  // History page: put an old version back through the normal save, with the
  // current text always kept as a version first, so restoring only ever adds.
  restoreVersion(text) {
    return this.save(text, { keep: true });
  }

  // Take a text from the backup. Only if the note still holds `expected`;
  // the local text is kept as `remote` first. Throws "changed" otherwise.
  async adoptRemote(text, expected, serverKey, savedAt) {
    const tx = this.#tx(["note", "versions", "meta"]);
    const now = this.now();
    const cur = await req(tx.objectStore("note").get("current"));
    if ((cur?.text ?? "") !== expected || (cur !== undefined && cur.text !== this.baseline)) {
      tx.abort();
      await done(tx).catch(() => {});
      throw new Error("changed");
    }
    if (!blank(cur?.text) && cur.text !== text) {
      tx.objectStore("versions").add({ at: now, kind: "remote", text: cur.text });
    }
    tx.objectStore("note").put({ text, savedAt: now }, "current");
    const meta = tx.objectStore("meta");
    const sync = await req(meta.get("sync"));
    meta.put({ ...sync, lastServerKey: serverKey, syncedText: text, syncedAt: later(sync?.syncedAt, savedAt),
      syncedTextAt: own(savedAt), dirty: false, lastOkAt: now }, "sync");
    await done(tx);
    this.baseline = text;
  }

  // Wipe recovery: the note record is gone. Write `text` back as the note,
  // with the sync state that goes with it, only while the note is still
  // missing. `keep` ([{ kind, text }]): the candidates not chosen, kept as
  // versions in the same transaction. Throws "changed" if a save got there first.
  async recoverCurrent(text, syncPatch, keep = []) {
    if (blank(text)) throw new Error("blank");
    const added = await this.#write(["note", "versions", "meta"], async (tx) => {
      if (await req(tx.objectStore("note").get("current")) !== undefined) throw new Error("changed");
      const added = [];
      for (const k of keep) if (await addOnce(tx.objectStore("versions"), k.kind, k.text, this.now())) added.push(k.kind);
      tx.objectStore("note").put({ text, savedAt: this.now() }, "current");
      const meta = tx.objectStore("meta");
      meta.put({ ...(await req(meta.get("sync"))), ...syncPatch }, "sync");
      return added;
    });
    this.baseline = text;
    await this.#pruneAfter(added);
  }

  // Setup and restore: the key, the sync state and (if a copy was found) its
  // text go in one transaction, so a kill in between cannot leave a key
  // without the note it belongs to. A blank note takes the copy's text; a
  // non-blank one stays, and the copy's text is kept as `conflict`.
  // `remote` = { text, key, savedAt } or null. `lookupPending`: setup could
  // not look the id up, so nothing may be uploaded until a lookup completes
  // (settleLookup). Returns { text, conflict }.
  async connect(key, remote, { lookupPending = false } = {}) {
    const r = await this.#write(["note", "versions", "meta"], async (tx) => {
      const sync = { lastServerKey: null, syncedText: "", syncedAt: null, syncedTextAt: null, dirty: false, lastOkAt: this.now(),
        pendingConflicts: [], lookupPending };
      const r = await this.#take(tx, sync, remote, true);
      tx.objectStore("meta").put(key, "key");
      tx.objectStore("meta").put(sync, "sync");
      return r;
    });
    if (r.wrote) this.baseline = r.text;
    return { text: r.text, conflict: r.conflict };
  }

  // The lookup setup could not do has completed: `remote` is the copy found,
  // or null for "no copy". Taken as in connect(), unless `mayTake` is false
  // (she typed meanwhile): then even a blank note keeps hers and the copy is
  // kept as `conflict`. Does nothing if no lookup is pending any more.
  // Returns { took, text, conflict }.
  async settleLookup(remote, { mayTake }) {
    const r = await this.#write(["note", "versions", "meta"], async (tx) => {
      const meta = tx.objectStore("meta");
      const sync = await req(meta.get("sync"));
      if (!sync?.lookupPending) return { wrote: false, conflict: false };
      sync.lookupPending = false;
      const r = await this.#take(tx, sync, remote, mayTake);
      meta.put(sync, "sync");
      return r;
    });
    if (r.wrote) this.baseline = r.text;
    return { took: r.wrote, text: r.text, conflict: r.conflict };
  }

  // A copy found by a lookup, inside the caller's transaction: a blank note
  // takes its text (if `mayTake`); a different note stays and the copy's text
  // is kept as `conflict`. Updates `sync` in place.
  async #take(tx, sync, remote, mayTake) {
    const now = this.now();
    const cur = await req(tx.objectStore("note").get("current"));
    const local = cur?.text ?? "";
    let text = local, conflict = false;
    sync.dirty ||= !blank(local);
    if (remote) {
      Object.assign(sync, { lastServerKey: remote.key, syncedText: remote.text, syncedAt: own(remote.savedAt),
        syncedTextAt: own(remote.savedAt), dirty: false });
      if (mayTake && blank(local) && !blank(remote.text)) {
        tx.objectStore("note").put({ text: remote.text, savedAt: now }, "current");
        text = remote.text;
      } else if (local !== remote.text && !blank(remote.text)) {
        await addOnce(tx.objectStore("versions"), "conflict", remote.text, now);
        conflict = true;
        sync.dirty = !blank(local); // a blank note is never uploaded over the copy
      }
    }
    return { text, conflict, wrote: text !== local };
  }

  // Keep a text as a version without touching the note (e.g. `conflict`).
  // A `conflict` text already newest of its kind, or a `recovery` text
  // already kept, is not added twice. A new `recovery` copy prunes that kind.
  async addVersion(kind, text) {
    const tx = this.#tx(["versions"]);
    let added = true;
    if (kind === "conflict" || kind === "recovery") added = await addOnce(tx.objectStore("versions"), kind, text, this.now());
    else tx.objectStore("versions").add({ at: this.now(), kind, text });
    await done(tx);
    if (added && kind === "recovery") await this.#pruneAfter([kind]);
  }

  // The Worker reported a conflict and the text at `key` has been fetched:
  // keep the text (unless undefined: gone, or the same as the note) and take
  // only that key off the queue, together. Other pending keys stay.
  async settleConflict(key, text) {
    const tx = this.#tx(["versions", "meta"]);
    if (text !== undefined) await addOnce(tx.objectStore("versions"), "conflict", text, this.now());
    const meta = tx.objectStore("meta");
    const sync = await req(meta.get("sync"));
    meta.put({ ...sync, pendingConflict: null,
      pendingConflicts: pendingConflicts(sync).filter((c) => c.key !== key) }, "sync");
    await done(tx);
  }

  async current() {
    const tx = this.#tx(["note"], "readonly");
    return await req(tx.objectStore("note").get("current"));
  }

  async listVersions() {
    const tx = this.#tx(["versions"], "readonly");
    const all = await req(tx.objectStore("versions").getAll());
    return all.sort((a, b) => b.at - a.at);
  }

  async getMeta(key) {
    const tx = this.#tx(["meta"], "readonly");
    return await req(tx.objectStore("meta").get(key));
  }

  async setMeta(key, value) {
    const tx = this.#tx(["meta"]);
    tx.objectStore("meta").put(value, key);
    await done(tx);
  }

  // After an upload of `text` as `serverKey` (sealed with `savedAt`), or a
  // head found to hold `text` already (its own savedAt, possibly unknown):
  // still dirty if she typed since. `syncedTextAt` is `text`'s own savedAt;
  // with none given, it is kept only if the text did not change.
  // `conflict` ({ key, uploaded }): the other head the Worker reported,
  // queued until its text is kept here.
  async markSynced(text, serverKey, savedAt, conflict) {
    const tx = this.#tx(["note", "meta"]);
    const cur = await req(tx.objectStore("note").get("current"));
    const meta = tx.objectStore("meta");
    const sync = await req(meta.get("sync"));
    const queue = pendingConflicts(sync);
    if (conflict && !queue.some((c) => c.key === conflict.key)) queue.push(conflict);
    const textAt = known(savedAt) ? savedAt : text === sync?.syncedText ? own(sync?.syncedTextAt) : null;
    meta.put({ ...sync, lastServerKey: serverKey, syncedText: text, syncedAt: later(sync?.syncedAt, savedAt),
      syncedTextAt: textAt, dirty: (cur?.text ?? "") !== text, lastOkAt: this.now(), pendingConflict: null, pendingConflicts: queue }, "sync");
    await done(tx);
  }

  async #pruneAfter(kinds) {
    for (const kind of kinds) {
      if (KEEP[kind]) await this.prune(kind).catch(() => {}); // a failed prune only keeps more
    }
  }

  // The only delete in the app. Walking newest first, it keeps the newest
  // KEEP[kind] of one kind, and of those only as many as fit SIZE_BUDGET,
  // but always the newest ALWAYS[kind]. Does nothing while any of them is
  // dated in the future.
  async prune(kind) {
    const tx = this.#tx(["versions"]);
    const versions = tx.objectStore("versions");
    const newest = await newestOf(versions, kind);
    if (newest && newest.at <= this.now()) {
      await new Promise((resolve, reject) => {
        let i = 0, size = 0;
        const r = versions.index("kindAt").openCursor(kindRange(kind), "prev");
        r.onsuccess = () => {
          const c = r.result;
          if (!c) return resolve();
          size += c.value.text.length;
          if (i >= KEEP[kind] || (i >= ALWAYS[kind] && size > SIZE_BUDGET)) c.delete();
          i++;
          c.continue();
        };
        r.onerror = () => reject(r.error);
      });
    }
    await done(tx);
  }
}

// The editor's saves, one at a time; only the newest text waits its turn.
// A failed save leaves `failed` set until a later one lands; the text stays
// on screen and the caller retries.
export class SaveQueue {
  constructor(store, { onSaved = () => {}, onFailed = () => {} } = {}) {
    Object.assign(this, { store, onSaved, onFailed });
    this.want = null;
    this.running = null;
    this.failed = false;
  }

  request(text) {
    this.want = text;
    this.running ??= this.#run().finally(() => { this.running = null; });
    return this.running;
  }

  async #run() {
    while (this.want !== null) {
      const t = this.want;
      this.want = null;
      try {
        await this.store.save(t); // resolves only after the transaction committed
      } catch (e) {
        this.failed = true;
        this.onFailed(e);
        return;
      }
      this.failed = false;
      this.onSaved(t);
    }
  }

  // Before leaving the editor for another page: save what is on screen and
  // wait for the commit. `read()` returns the text on screen now (a plain
  // string is read once); `shown` is the text the app itself put there
  // (already stored, or a recovered copy the launch check writes back), so
  // it needs no save. Typing that reached the screen while a save was
  // committing is saved too. True only if, after the last commit, the text
  // on screen still is what is stored (or `shown`); false means stay.
  async settle(read, shown) {
    if (typeof read !== "function") { const t = read; read = () => t; }
    for (let i = 0; i < 3; i++) {
      const text = read();
      const stored = () => text === this.store.baseline || text === shown;
      if (!stored() || this.failed || this.want !== null) await this.request(text);
      else await this.running;
      if (this.failed || this.want !== null) return false;
      if (read() === text && stored()) return true;
    }
    return false; // still changing: stay
  }
}

// One editor per storage. Resolves true while this context holds the lock,
// which it keeps until releaseEditorLock() or until the page goes away.
let releaseLock = () => {};
export function acquireEditorLock(locks) {
  if (!locks?.request) return Promise.resolve(false);
  return new Promise((resolve) => {
    locks.request("quick-editor", { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise((r) => { releaseLock = r; }) : undefined;
    }).catch(() => resolve(false));
  });
}

// Leaving for another page of the app (which may keep this one in the
// back-forward cache): let that page take the lock.
export function releaseEditorLock() {
  releaseLock();
}
