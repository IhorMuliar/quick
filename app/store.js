// The note on the phone, in IndexedDB. Design: docs/storage-design.md §1.
// Rule zero: never destroy unaccounted bytes. Every save is one transaction,
// so a failed copy aborts the overwrite. The only delete is prune().

export const DB_NAME = "quick";
export const MINUTE = 60_000;
const VERSION_GAP = 5 * MINUTE;
const KEEP = { version: 100, daily: 30 };

const blank = (t) => !t || t.trim() === "";
const dayOf = (ms) => new Date(ms).toDateString(); // local calendar day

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
  const range = IDBKeyRange.bound([kind, -Infinity], [kind, Infinity]);
  return new Promise((resolve, reject) => {
    const r = versions.index("kindAt").openCursor(range, "prev");
    r.onsuccess = () => resolve(r.result?.value);
    r.onerror = () => reject(r.error);
  });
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
    return this.db.transaction(stores, mode);
  }

  // One transaction: copy what must be kept, then write. Returns the kinds copied.
  async save(text) {
    const tx = this.#tx(["note", "versions", "meta"]);
    const note = tx.objectStore("note"), versions = tx.objectStore("versions");
    const now = this.now();
    const cur = await req(note.get("current"));
    const old = cur?.text;
    if (old === text) { await done(tx); this.baseline = text; return []; }
    if (cur === undefined && blank(text)) { await done(tx); return []; } // never write blank over nothing
    const copied = [];
    const copy = (kind, t) => { versions.add({ at: now, kind, text: t }); copied.push(kind); };

    // 1. Someone else changed it since this context last saw it.
    if (cur !== undefined && old !== this.baseline && !blank(old)) copy("outside", old);
    if (!blank(old)) {
      // 2. Clearing or halving.
      if (blank(text) || text.length * 2 < old.length) copy("before", old);
      // 3. A timed version before each editing stretch.
      const v = await newestOf(versions, "version");
      if (!v || now - v.at >= VERSION_GAP || v.at > now) {
        if (v?.text !== old) copy("version", old);
      }
      // 4. First save of the day.
      const d = await newestOf(versions, "daily");
      if (!d || dayOf(d.at) !== dayOf(now)) copy("daily", old);
    }
    // 5. Write, and mark the backup as behind.
    note.put({ text, savedAt: now }, "current");
    await this.#markDirty(tx);
    await done(tx);
    this.baseline = text;
    await this.#pruneAfter(copied);
    return copied;
  }

  async #markDirty(tx) {
    const meta = tx.objectStore("meta");
    const sync = await req(meta.get("sync"));
    if (sync) meta.put({ ...sync, dirty: true }, "sync");
  }

  // History page: put an old version back. The current text is kept as a
  // version first, so restoring only ever adds.
  async restoreVersion(text) {
    const tx = this.#tx(["note", "versions", "meta"]);
    const now = this.now();
    const cur = await req(tx.objectStore("note").get("current"));
    const versions = tx.objectStore("versions");
    if (cur !== undefined && cur.text !== this.baseline && !blank(cur.text)) {
      versions.add({ at: now, kind: "outside", text: cur.text });
    }
    if (!blank(cur?.text)) versions.add({ at: now, kind: "version", text: cur.text });
    tx.objectStore("note").put({ text, savedAt: now }, "current");
    await this.#markDirty(tx);
    await done(tx);
    this.baseline = text;
    await this.#pruneAfter(["version"]);
  }

  // Take a text from the backup. Only if the note still holds `expected`;
  // the local text is kept as `remote` first. Throws "changed" otherwise.
  async adoptRemote(text, expected, serverKey) {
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
    meta.put({ ...sync, lastServerKey: serverKey, syncedText: text, dirty: false, lastOkAt: now }, "sync");
    await done(tx);
    this.baseline = text;
  }

  // Keep a text as a version without touching the note (e.g. `conflict`).
  async addVersion(kind, text) {
    const tx = this.#tx(["versions"]);
    tx.objectStore("versions").add({ at: this.now(), kind, text });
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

  // After an upload of `text` as `serverKey`: still dirty if she typed since.
  async markSynced(text, serverKey) {
    const tx = this.#tx(["note", "meta"]);
    const cur = await req(tx.objectStore("note").get("current"));
    const meta = tx.objectStore("meta");
    const sync = await req(meta.get("sync"));
    meta.put({ ...sync, lastServerKey: serverKey, syncedText: text,
      dirty: (cur?.text ?? "") !== text, lastOkAt: this.now() }, "sync");
    await done(tx);
  }

  async #pruneAfter(kinds) {
    for (const kind of kinds) {
      if (KEEP[kind]) await this.prune(kind).catch(() => {}); // a failed prune only keeps more
    }
  }

  // The only delete in the app. Keeps the newest KEEP[kind] of one kind;
  // does nothing while any of them is dated in the future.
  async prune(kind) {
    const keep = KEEP[kind];
    const tx = this.#tx(["versions"]);
    const index = tx.objectStore("versions").index("kindAt");
    const range = IDBKeyRange.bound([kind, -Infinity], [kind, Infinity]);
    const count = await req(index.count(range));
    const newest = await newestOf(tx.objectStore("versions"), kind);
    let extra = count - keep;
    if (extra > 0 && newest.at <= this.now()) {
      await new Promise((resolve, reject) => {
        const r = index.openCursor(range, "next"); // oldest first
        r.onsuccess = () => {
          const c = r.result;
          if (!c || extra <= 0) return resolve();
          c.delete();
          extra--;
          c.continue();
        };
        r.onerror = () => reject(r.error);
      });
    }
    await done(tx);
  }
}

// One editor per storage. Resolves true while this context holds the lock.
export function acquireEditorLock(locks) {
  if (!locks?.request) return Promise.resolve(false);
  return new Promise((resolve) => {
    locks.request("quick-editor", { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise(() => {}) : undefined; // hold until the page goes away
    }).catch(() => resolve(false));
  });
}
