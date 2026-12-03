import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, DAY, envelope, listKeys, newId, newToken, put, seedAuth, seedVersion, T0, testEnv, wrapBucket } from "./helpers.js";

async function r2Keys(prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix, cursor });
    keys.push(...page.objects.map((o) => o.key));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

describe("pruning after a PUT", () => {
  it("keeps the newest 100, the newest per day for 365 days and every -k forever, nothing else", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    const recent = [];
    for (let i = 1; i <= 150; i++) recent.push(await seedVersion(id, T0 - i * 1000)); // all on T0's day
    const dailyNewest = new Map(); // days back -> key of that day's newest copy
    const olderSameDay = [];
    for (let d = 1; d <= 400; d++) {
      dailyNewest.set(d, await seedVersion(id, T0 - d * DAY)); // 12:00
      olderSameDay.push(await seedVersion(id, T0 - d * DAY - 3 * 3600_000)); // 09:00
      olderSameDay.push(await seedVersion(id, T0 - d * DAY - 6 * 3600_000)); // 06:00
    }
    const pinnedRecent = await seedVersion(id, T0 - 200 * DAY - 3600_000, true);
    const pinnedOld = await seedVersion(id, T0 - 380 * DAY, true);
    await env.BUCKET.put(`n/${id}/v/readme.txt`, "not a version name");
    await env.BUCKET.put(`n/${id}/other`, "outside v/");

    const res = await put(id, token, { now: T0 });
    expect(res.status).toBe(201);
    const { key: newest } = await res.json();

    const kept = new Set(await listKeys(id));
    expect([...kept][0]).toBe(newest);
    for (const k of recent.slice(0, 99)) expect(kept.has(k)).toBe(true);
    for (const k of recent.slice(99)) expect(kept.has(k)).toBe(false);
    for (const [d, k] of dailyNewest) expect(kept.has(k)).toBe(d <= 365);
    for (const k of olderSameDay) expect(kept.has(k)).toBe(false);
    expect(kept.has(pinnedRecent)).toBe(true);
    expect(kept.has(pinnedOld)).toBe(true);
    expect(kept.size).toBe(100 + 365 + 2);

    // auth and anything not named like a version are never touched
    expect(await r2Keys(`n/${id}/`)).toEqual(expect.arrayContaining([`n/${id}/auth`, `n/${id}/v/readme.txt`, `n/${id}/other`]));
    expect((await put(id, token, { now: T0 + 1 })).status).toBe(201); // auth still valid
  });

  it("pins -k versions beyond the newest 100 even when not their day's newest", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    const pinned = await seedVersion(id, T0 - 2 * 3600_000, true);
    const plain = await seedVersion(id, T0 - 2 * 3600_000 - 1);
    for (let i = 1; i <= 120; i++) await seedVersion(id, T0 - i * 1000);
    await put(id, token, { now: T0 });
    const kept = await listKeys(id);
    expect(kept).toContain(pinned);
    expect(kept).not.toContain(plain);
    expect(kept).toHaveLength(101);
  });

  it("never prunes the head or anything newer than it, even when 100 newer pins exist", async () => {
    const id = newId();
    const token = newToken();
    const older = [];
    for (let i = 0; i < 150; i++) older.push(await seedVersion(id, T0 - 600 * DAY - i * 1000));
    await seedAuth(id, token);
    const { key: head } = await (await put(id, token, { now: T0 - 500 * DAY })).json();
    // Unpinned versions newer than the head exist only while their PUT is still
    // moving the pointer; any of them may be about to become the head.
    const newer = [];
    for (let i = 0; i < 150; i++) newer.push(await seedVersion(id, T0 - 400 * DAY - i * 1000));
    for (let i = 0; i < 120; i++) await put(id, token, { keep: "1", now: T0 + i });
    const kept = await listKeys(id);
    expect(kept).toContain(head);
    for (const k of newer) expect(kept).toContain(k);
    for (const k of older) expect(kept).not.toContain(k); // older than the head and past the newest 100
    expect(kept).toHaveLength(150 + 1 + 120);
    const res = await call(`/v1/n/${id}`);
    expect(res.headers.get("Quick-Key")).toBe(head);
  });

  it("deletes nothing while the id has no head pointer", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    for (let i = 1; i <= 150; i++) await seedVersion(id, T0 - i * 1000);
    expect((await put(id, token, { keep: "1", now: T0 })).status).toBe(201); // a pin does not create the pointer
    expect(await listKeys(id)).toHaveLength(151);
  });

  it("a delayed PUT whose version was pruned meanwhile stores it again and points the head at a live copy", async () => {
    const id = newId();
    const token = newToken();
    const { key: base } = await (await put(id, token, { now: T0 - 1000 })).json();

    // PUT A stores its version, then stalls before moving the head pointer.
    let stored, release;
    const storedP = new Promise((r) => (stored = r));
    const gate = new Promise((r) => (release = r));
    let stalled = false;
    const bucket = wrapBucket({
      put: async (k, ...rest) => {
        const r = await env.BUCKET.put(k, ...rest);
        if (k.startsWith(`n/${id}/v/`) && !stalled) {
          stalled = true;
          stored(k.slice(`n/${id}/v/`.length));
          await gate;
        }
        return r;
      },
    });
    const body = envelope(16384, 99);
    const a = put(id, token, { parent: base, body, now: T0, e: testEnv({ BUCKET: bucket }) });
    const first = await storedP;

    // Meanwhile 120 newer writes land; each prunes, and A's version falls out of the newest 100.
    let last;
    for (let i = 1; i <= 120; i++) last = (await (await put(id, token, { now: T0 + i })).json()).key;
    expect(await listKeys(id)).not.toContain(first);

    release();
    const res = await a;
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out).toEqual({ key: out.key, prevHead: last, conflict: true });
    expect(out.key).not.toBe(first);
    expect(out.key < last).toBe(true); // stored again, newer than the head it replaced

    const head = await call(`/v1/n/${id}`);
    expect(head.status).toBe(200);
    expect(head.headers.get("Quick-Key")).toBe(out.key);
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(body);
    expect((await (await call(`/v1/n/${id}/list`)).json()).head).toBe(out.key);
  });

  it("the head pointer never names a missing version, under waves of parallel writes", async () => {
    const id = newId();
    const token = newToken();
    await put(id, token, { now: T0 - 1000 });
    // Writers that pause a random while between storing their version and
    // moving the pointer, so stores, pointer moves and prunes interleave.
    const jittery = testEnv({
      BUCKET: wrapBucket({
        put: async (k, ...rest) => {
          const r = await env.BUCKET.put(k, ...rest);
          if (k.includes("/v/")) await new Promise((ok) => setTimeout(ok, Math.random() * 5));
          return r;
        },
      }),
    });
    for (let wave = 0; wave < 25; wave++) {
      const results = await Promise.all(
        Array.from({ length: 8 }, (_, i) => put(id, token, { now: T0 + wave * 10 + (i % 3), e: i % 2 ? jittery : undefined })),
      );
      expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
      const pointer = await (await env.BUCKET.get(`n/${id}/head`)).text();
      expect(await env.BUCKET.head(`n/${id}/v/${pointer}`)).not.toBeNull();
    }
    expect((await listKeys(id)).length).toBeGreaterThanOrEqual(100);
  });

  it("never prunes the newest, even if all history is older than 365 days", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    for (let i = 0; i < 150; i++) await seedVersion(id, T0 - 500 * DAY - i * 1000);
    const { key } = await (await put(id, token, { now: T0 })).json();
    const kept = await listKeys(id);
    expect(kept[0]).toBe(key);
    expect(kept).toHaveLength(100);
  });

  it("does nothing while any version is dated in the future", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    await seedVersion(id, T0 + DAY);
    for (let i = 1; i <= 150; i++) await seedVersion(id, T0 - i * 1000);
    await put(id, token, { now: T0 });
    expect(await listKeys(id)).toHaveLength(152);
  });

  it("does not run on rejected PUTs", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    for (let i = 1; i <= 150; i++) await seedVersion(id, T0 - i * 1000);
    expect((await put(id, newToken(), { now: T0 })).status).toBe(403);
    expect((await put(id, token, { now: T0, body: new Uint8Array(10) })).status).toBe(400);
    expect(await listKeys(id)).toHaveLength(150);
  });

  it("only touches the id that was written", async () => {
    const [a, b] = [newId(), newId()];
    const token = newToken();
    await seedAuth(a, token);
    for (let i = 1; i <= 150; i++) await seedVersion(b, T0 - i * 1000);
    await put(a, token, { now: T0 });
    expect(await listKeys(b)).toHaveLength(150);
  });
});
