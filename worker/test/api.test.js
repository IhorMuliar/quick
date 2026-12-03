import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { call, DAY, envelope, listKeys, newId, newToken, put, seedAuth, seedVersion, T0, testEnv, wrapBucket } from "./helpers.js";

describe("write and read", () => {
  it("round-trips the exact bytes through head, /v/:key, /list and /look", async () => {
    const id = newId();
    const body = envelope(32768, 42);
    const res = await put(id, newToken(), { body, parent: "" });
    expect(res.status).toBe(201);
    const { key, prevHead, conflict } = await res.json();
    expect(prevHead).toBeNull();
    expect(conflict).toBe(false);

    const head = await call(`/v1/n/${id}`);
    expect(head.status).toBe(200);
    expect(head.headers.get("Quick-Key")).toBe(key);
    expect(new Uint8Array(await head.arrayBuffer())).toEqual(body);

    const byKey = await call(`/v1/n/${id}/v/${key}`);
    expect(new Uint8Array(await byKey.arrayBuffer())).toEqual(body);

    const list = await (await call(`/v1/n/${id}/list`)).json();
    expect(list).toEqual({ head: key, versions: [{ key, at: T0, size: body.length, keep: false, pinned: false }] });
    expect(head.headers.get("Quick-Fallback")).toBeNull();

    const look = await call(`/v1/n/${id}/look`, { origin: null });
    expect(look.status).toBe(200);
    expect(look.headers.get("Content-Type")).toMatch(/^text\/plain/);
    const decoded = Uint8Array.from(atob((await look.text()).trim()), (c) => c.charCodeAt(0));
    expect(decoded).toEqual(body);
  });

  it("returns 404 for an unknown id or version, and an empty list", async () => {
    const id = newId();
    expect((await call(`/v1/n/${id}`)).status).toBe(404);
    expect((await call(`/v1/n/${id}/look`)).status).toBe(404);
    expect((await call(`/v1/n/${id}/v/0000000000001-0123456789abcdef`)).status).toBe(404);
    expect(await (await call(`/v1/n/${id}/list`)).json()).toEqual({ head: null, versions: [] });
  });

  it("never overwrites: each PUT is a new version and all stay readable", async () => {
    const id = newId();
    const token = newToken();
    const a = await (await put(id, token, { body: envelope(16384, 1), now: T0 })).json();
    const b = await (await put(id, token, { body: envelope(16384, 2), now: T0 + 1, parent: a.key })).json();
    const c = await (await put(id, token, { body: envelope(16384, 3), now: T0 + 2, parent: a.key })).json();
    expect(new Set([a.key, b.key, c.key]).size).toBe(3);
    expect(b).toMatchObject({ prevHead: a.key, conflict: false });
    expect(c).toMatchObject({ prevHead: b.key, conflict: true }); // stale parent: flagged, still stored
    for (const [v, fill] of [[a, 1], [b, 2], [c, 3]]) {
      const bytes = new Uint8Array(await (await call(`/v1/n/${id}/v/${v.key}`)).arrayBuffer());
      expect(bytes[1]).toBe(fill);
    }
  });

});

describe("head pointer under concurrency", () => {
  // Every failed head move means another writer moved it, so HEAD_TRIES (8) parallel writers always finish.
  it("8 parallel PUTs from one parent: one wins, the rest are conflicts, all stored and chained", async () => {
    const id = newId();
    const token = newToken();
    const { key: base } = await (await put(id, token, { now: T0 })).json();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => put(id, token, { parent: base, body: envelope(16384, i + 1), now: T0 + 1 })),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    const puts = await Promise.all(results.map((r) => r.json()));
    expect(puts.filter((p) => !p.conflict)).toEqual([expect.objectContaining({ prevHead: base })]);
    // Each write replaced a different head: the prevHeads form one chain from base.
    const head = (await call(`/v1/n/${id}`)).headers.get("Quick-Key");
    const keys = puts.map((p) => p.key);
    expect(new Set(puts.map((p) => p.prevHead))).toEqual(new Set([base, ...keys.filter((k) => k !== head)]));
    expect(keys).toContain(head);
    // Every branch stays retrievable.
    const listed = await listKeys(id);
    for (const k of [base, ...keys]) expect(listed).toContain(k);
  });

  it("a stale parent is stored, flagged, and becomes the head; the other branch stays readable", async () => {
    const id = newId();
    const token = newToken();
    const a = await (await put(id, token, { now: T0 })).json();
    const b = await (await put(id, token, { parent: a.key, now: T0 + 1 })).json();
    const c = await (await put(id, token, { parent: a.key, now: T0 + 2 })).json();
    expect(c).toEqual({ key: c.key, prevHead: b.key, conflict: true });
    expect((await call(`/v1/n/${id}`)).headers.get("Quick-Key")).toBe(c.key);
    expect((await call(`/v1/n/${id}/v/${b.key}`)).status).toBe(200);
  });

  it("falls back to the newest unpinned version for ids written before the pointer existed", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token);
    const old = await seedVersion(id, T0 - 2000);
    await seedVersion(id, T0 - 1000, true);
    expect((await call(`/v1/n/${id}`)).headers.get("Quick-Key")).toBe(old);
    const res = await (await put(id, token, { parent: old })).json();
    expect(res).toMatchObject({ prevHead: old, conflict: false });
    expect(await env.BUCKET.get(`n/${id}/head`)).not.toBeNull();
  });
});

describe("pinned versions (Quick-Keep: 1)", () => {
  it("are stored as -k, reported as pinned, and never move the head", async () => {
    const id = newId();
    const token = newToken();
    const a = await (await put(id, token, { now: T0 })).json();
    const pin = await put(id, token, { keep: "1", parent: a.key, now: T0 + 1 });
    expect(pin.status).toBe(201);
    const p = await pin.json();
    expect(p).toEqual({ key: p.key, pinned: true });
    expect(p.key).toMatch(/-k$/);

    expect((await call(`/v1/n/${id}`)).headers.get("Quick-Key")).toBe(a.key);
    const list = await (await call(`/v1/n/${id}/list`)).json();
    expect(list.head).toBe(a.key);
    expect(list.versions[0]).toMatchObject({ key: p.key, keep: true });

    // The next normal save still descends from a, not from the pin.
    const b = await (await put(id, token, { parent: a.key, now: T0 + 2 })).json();
    expect(b).toMatchObject({ prevHead: a.key, conflict: false });
  });

  it("a chain of only pins is found: GET serves the newest pin marked Quick-Fallback, /list shows them", async () => {
    const id = newId();
    const token = newToken();
    const older = await (await put(id, token, { keep: "1", body: envelope(16384, 1), now: T0 })).json();
    const newest = await (await put(id, token, { keep: "1", body: envelope(16384, 2), now: T0 + 1 })).json();

    const res = await call(`/v1/n/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("Quick-Key")).toBe(newest.key);
    expect(res.headers.get("Quick-Fallback")).toBe("1");
    expect(new Uint8Array(await res.arrayBuffer())[1]).toBe(2);
    const look = await call(`/v1/n/${id}/look`);
    expect([look.status, look.headers.get("Quick-Key"), look.headers.get("Quick-Fallback")]).toEqual([200, newest.key, "1"]);

    const list = await (await call(`/v1/n/${id}/list`)).json();
    expect(list.head).toBeNull();
    expect(list.versions.map((v) => [v.key, v.keep, v.pinned])).toEqual([[newest.key, true, true], [older.key, true, true]]);

    // Writing on top of the pin it was shown is not a conflict: no head was replaced.
    const b = await (await put(id, token, { parent: newest.key, now: T0 + 2 })).json();
    expect(b).toEqual({ key: b.key, prevHead: null, conflict: false });
    const after = await call(`/v1/n/${id}`);
    expect([after.headers.get("Quick-Key"), after.headers.get("Quick-Fallback")]).toEqual([b.key, null]);
  });

  it("a head pointer naming a missing version falls back to the newest unpinned version, then pins", async () => {
    const id = newId();
    const plain = await seedVersion(id, T0 - 3000);
    const pin = await seedVersion(id, T0 - 1000, true);
    await env.BUCKET.put(`n/${id}/head`, "8000000000000-0123456789abcdef"); // never produced by put/prune
    let res = await call(`/v1/n/${id}`);
    expect([res.status, res.headers.get("Quick-Key"), res.headers.get("Quick-Fallback")]).toEqual([200, plain, "1"]);
    await env.BUCKET.delete(`n/${id}/v/${plain}`);
    res = await call(`/v1/n/${id}`);
    expect([res.status, res.headers.get("Quick-Key"), res.headers.get("Quick-Fallback")]).toEqual([200, pin, "1"]);
    await env.BUCKET.delete(`n/${id}/v/${pin}`);
    expect((await call(`/v1/n/${id}`)).status).toBe(404);
  });

  it("a pin from another device does not hide that device's conflict", async () => {
    const id = newId();
    const token = newToken();
    const a = await (await put(id, token, { now: T0 })).json();
    const b = await (await put(id, token, { parent: a.key, now: T0 + 1 })).json(); // device B
    await put(id, token, { keep: "1", parent: a.key, now: T0 + 2 }); // device A pins, unaware of b
    const c = await (await put(id, token, { parent: a.key, now: T0 + 3 })).json();
    expect(c).toMatchObject({ prevHead: b.key, conflict: true });
  });
});

describe("auth", () => {
  it("stores only SHA-256 of the write token", async () => {
    const id = newId();
    const token = newToken();
    await put(id, token);
    const stored = await (await env.BUCKET.get(`n/${id}/auth`)).text();
    expect(stored).toBe(await seedAuth(newId(), token)); // same hash function
    expect(stored).not.toContain(token);
  });

  it("rejects a wrong token with 403 and a missing one with 401, writing nothing", async () => {
    const id = newId();
    await put(id, newToken());
    expect((await put(id, newToken())).status).toBe(403);
    expect((await put(id, undefined)).status).toBe(401);
    expect((await call(`/v1/n/${id}`, { method: "PUT", body: envelope(), headers: { Authorization: "Basic x" } })).status).toBe(401);
    expect((await (await call(`/v1/n/${id}/list`)).json()).versions).toHaveLength(1);
  });

  it("compares 32-byte digests with crypto.subtle.timingSafeEqual", async () => {
    const id = newId();
    const token = newToken();
    await put(id, token);
    const spy = vi.spyOn(crypto.subtle, "timingSafeEqual");
    try {
      expect((await put(id, newToken())).status).toBe(403);
      expect((await put(id, token)).status).toBe(201);
      expect(spy).toHaveBeenCalledTimes(2);
      for (const [a, b] of spy.mock.calls) expect([a.byteLength, b.byteLength]).toEqual([32, 32]);
    } finally {
      spy.mockRestore();
    }
  });

  it("treats a malformed stored hash as a mismatch, not an error", async () => {
    const id = newId();
    await env.BUCKET.put(`n/${id}/auth`, "not a hash");
    expect((await put(id, newToken())).status).toBe(403);
  });

  it("refuses to claim an id that has versions but no auth object", async () => {
    const id = newId();
    await seedVersion(id, T0 - 1000);
    expect((await put(id, newToken())).status).toBe(409);
    expect(await env.BUCKET.get(`n/${id}/auth`)).toBeNull();
  });
});

describe("body checks (blank, truncated, size)", () => {
  const token = newToken();
  it.each([
    ["empty body", new Uint8Array(0)],
    ["version byte not 0x01", (() => { const b = envelope(); b[0] = 2; return b; })()],
    ["unpadded size", envelope(16384).slice(0, 16384 + 28)],
    ["below 16 KiB padding", envelope(8192)],
    ["not a power-of-two padding", envelope(20000)],
  ])("rejects %s with 400 and stores nothing", async (_, body) => {
    const id = newId();
    expect((await put(id, token, { body })).status).toBe(400);
    expect((await (await call(`/v1/n/${id}/list`)).json()).versions).toEqual([]);
    expect(await env.BUCKET.get(`n/${id}/auth`)).toBeNull();
  });

  it("accepts the largest padded size under 8 MiB and rejects bodies over 8 MiB with 413", async () => {
    const id = newId();
    expect((await put(id, token, { body: envelope(4 * 1024 * 1024) })).status).toBe(201);
    expect((await put(id, token, { body: envelope(8 * 1024 * 1024) })).status).toBe(413);
    const huge = await put(id, token, { body: envelope(), headers: { "Content-Length": String(9 * 1024 * 1024) } });
    expect(huge.status).toBe(413);
  });
});

describe("malformed requests", () => {
  it.each([
    ["/v1/n/ABCDEF0123456789abcdef0123456789", 400],
    ["/v1/n/short", 400],
    ["/v1/n/..%2F..%2Fauth", 400],
    [`/v1/n/${"a".repeat(32)}/v/not-a-key`, 400],
    [`/v1/n/${"a".repeat(32)}/v/0000000000001-0123456789abcdef-x`, 400],
    [`/v1/n/${"a".repeat(32)}/auth`, 404],
    ["/v1/n/", 404],
    ["/", 404],
  ])("GET %s -> %i", async (path, status) => {
    expect((await call(path)).status).toBe(status);
  });

  it("rejects bad Quick-Parent / Quick-Keep headers and wrong methods", async () => {
    const id = newId();
    expect((await put(id, newToken(), { parent: "head" })).status).toBe(400);
    expect((await put(id, newToken(), { keep: "yes" })).status).toBe(400);
    expect((await call(`/v1/n/${id}`, { method: "POST" })).status).toBe(405);
    expect((await call(`/v1/n/${id}`, { method: "DELETE" })).status).toBe(405);
    expect((await call(`/v1/n/${id}/list`, { method: "PUT" })).status).toBe(405);
    expect((await (await call(`/v1/n/${id}/list`)).json()).versions).toEqual([]);
  });
});

describe("CORS", () => {
  it("answers the app origin, including preflight", async () => {
    const id = newId();
    const pre = await call(`/v1/n/${id}`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Origin")).toBe("https://quick.oakline.me");
    expect(pre.headers.get("Access-Control-Allow-Methods")).toBe("GET, PUT");
    expect(pre.headers.get("Access-Control-Allow-Headers")).toContain("Quick-Parent");
    const res = await put(id, newToken());
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("https://quick.oakline.me");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Quick-Key, Quick-Fallback");
  });

  it("refuses other origins with 403 and no CORS headers, and they cannot write", async () => {
    const id = newId();
    const others = [
      "https://ihormuliar.github.io", // the old shared Pages origin
      "https://evil.github.io",
      "https://quick.oakline.me.evil.example",
      "https://evil.quick.oakline.me",
      "http://quick.oakline.me",
      "https://quick.oakline.me:8443",
      "https://evil.example",
      "null",
      "http://localhost:5173",
    ];
    for (const origin of others) {
      const res = await put(id, newToken(), { origin });
      expect(res.status).toBe(403);
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect((await call(`/v1/n/${id}`, { origin, method: "OPTIONS" })).status).toBe(403);
    }
    expect((await (await call(`/v1/n/${id}/list`)).json()).versions).toEqual([]);
  });

  it("allows http://localhost:* only when DEV=1", async () => {
    const dev = testEnv({ DEV: "1" });
    const ok = await call(`/v1/n/${newId()}/list`, { origin: "http://localhost:5173", e: dev });
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe("http://localhost:5173");
    expect((await call(`/v1/n/${newId()}/list`, { origin: "http://localhost", e: dev })).status).toBe(200);
    expect((await call(`/v1/n/${newId()}/list`, { origin: "http://localhost.evil.example", e: dev })).status).toBe(403);
    expect((await call(`/v1/n/${newId()}/list`, { origin: "https://localhost:5173", e: dev })).status).toBe(403);
  });

  it("serves /look to a plain browser navigation (no Origin header)", async () => {
    const id = newId();
    await put(id, newToken());
    const look = await call(`/v1/n/${id}/look`, { origin: null });
    expect(look.status).toBe(200);
    expect(look.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});

describe("rate limits (real Rate Limiting bindings from wrangler.toml)", () => {
  const real = () => testEnv({ PUT_LIMIT: env.PUT_LIMIT, AUTH_FAIL_LIMIT: env.AUTH_FAIL_LIMIT });
  const from = (ip) => ({ "CF-Connecting-IP": ip });

  it("allows 40 authenticated PUTs per minute per id, then 429 without storing", async () => {
    const e = real();
    const id = newId();
    const token = newToken();
    for (let i = 0; i < 40; i++) expect((await put(id, token, { e })).status).toBe(201);
    expect((await put(id, token, { e })).status).toBe(429);
    expect(await listKeys(id)).toHaveLength(40);
    expect((await put(newId(), token, { e })).status).toBe(201); // other ids unaffected
  });

  it("counts failed auth per IP, so wrong-token junk never uses up the id's write allowance", async () => {
    const e = real();
    const id = newId();
    const token = newToken();
    expect((await put(id, token, { e, headers: from("198.51.100.1") })).status).toBe(201);
    const junk = [];
    for (let i = 0; i < 60; i++) junk.push((await put(id, newToken(), { e, headers: from("198.51.100.66") })).status);
    expect(junk.slice(0, 10)).toEqual(Array(10).fill(403));
    expect(junk.slice(10)).toEqual(Array(50).fill(429));
    expect((await put(id, undefined, { e, headers: from("198.51.100.66") })).status).toBe(429); // 401s count too
    // Her saves still have the full allowance (39 left after the first).
    for (let i = 0; i < 39; i++) expect((await put(id, token, { e, headers: from("198.51.100.1") })).status).toBe(201);
    expect(await listKeys(id)).toHaveLength(40);
  });

  it("charges the id only after a claim succeeded, so writers losing the claim race cost nothing", async () => {
    const id = newId();
    const token = newToken();
    await seedAuth(id, token); // her first PUT has claimed the id; its version is not stored yet
    // Each of these saw no auth object (they read before her claim landed), so they
    // try to claim the id themselves, lose, and get 403.
    const racing = () => {
      let hidden = false;
      const bucket = wrapBucket({
        get: (k, ...rest) => {
          if (k === `n/${id}/auth` && !hidden) return (hidden = true), Promise.resolve(null);
          return env.BUCKET.get(k, ...rest);
        },
      });
      return testEnv({ PUT_LIMIT: env.PUT_LIMIT, BUCKET: bucket });
    };
    for (let i = 0; i < 50; i++) expect((await put(id, newToken(), { e: racing() })).status).toBe(403);
    const e = testEnv({ PUT_LIMIT: env.PUT_LIMIT });
    for (let i = 0; i < 40; i++) expect((await put(id, token, { e })).status).toBe(201);
    expect((await put(id, token, { e })).status).toBe(429);
    expect(await listKeys(id)).toHaveLength(40);
  });

  it("allows 120 requests per minute per IP, then 429", async () => {
    const e = testEnv({ IP_LIMIT: env.IP_LIMIT });
    const headers = from("203.0.113.9");
    const id = newId();
    for (let i = 0; i < 120; i++) expect((await call(`/v1/n/${id}`, { e, headers })).status).toBe(404);
    expect((await call(`/v1/n/${id}`, { e, headers })).status).toBe(429);
    expect((await call(`/v1/n/${id}`, { e, headers: from("203.0.113.10") })).status).toBe(404);
  });
});

describe("a flood from a valid token", () => {
  it("cannot remove pins or earlier days' copies", async () => {
    const id = newId();
    const token = newToken();
    const days = [];
    for (let d = 3; d >= 1; d--) days.push((await (await put(id, token, { now: T0 - d * DAY })).json()).key);
    const { key: pin } = await (await put(id, token, { keep: "1", now: T0 - 1000 })).json();
    for (let i = 0; i < 150; i++) await put(id, token, { now: T0 + i });
    const kept = await listKeys(id);
    for (const k of [...days, pin]) expect(kept).toContain(k);
    expect(kept).toHaveLength(100 + 3 + 1);
  });
});

it("logs nothing", async () => {
  const spies = ["log", "info", "warn", "error", "debug"].map((m) => vi.spyOn(console, m));
  const id = newId();
  const token = newToken();
  await put(id, token);
  await put(id, newToken());
  await put(id, token, { body: new Uint8Array(3) });
  await call(`/v1/n/${id}/look`);
  await call(`/v1/n/${id}/list`, { e: { ...testEnv(), BUCKET: null } }); // forced 500
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});
