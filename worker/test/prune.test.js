import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { call, DAY, listKeys, newId, newToken, put, seedAuth, seedVersion, T0 } from "./helpers.js";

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

  it("never prunes the head, even when 100 newer pins exist", async () => {
    const id = newId();
    const token = newToken();
    const { key: head } = await (await put(id, token, { now: T0 - 500 * DAY })).json();
    for (let i = 0; i < 150; i++) await seedVersion(id, T0 - 400 * DAY - i * 1000);
    for (let i = 0; i < 120; i++) await put(id, token, { keep: "1", now: T0 + i });
    const kept = await listKeys(id);
    expect(kept).toContain(head);
    expect(kept).toHaveLength(1 + 100 + 120); // head is older than the newest 100 unpinned
    expect((await call(`/v1/n/${id}`)).headers.get("Quick-Key")).toBe(head);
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
