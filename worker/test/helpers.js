import { env } from "cloudflare:test";
import { handle } from "../src/index.js";

export const ORIGIN = "https://quick.oakline.me";
export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 11, 1, 12); // noon UTC, the injected "now"
const MAX_MS = 9_999_999_999_999;

export const hex = (bytes) =>
  [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
export const newId = () => hex(16);
export const newToken = () => hex(32);

// Rate limits are tested on their own; elsewhere they are lifted.
const unlimited = { limit: async () => ({ success: true }) };
export const testEnv = (extra = {}) =>
  ({ ...env, IP_LIMIT: unlimited, PUT_LIMIT: unlimited, AUTH_FAIL_LIMIT: unlimited, ...extra });

// A well-formed envelope: 0x01, then IV + padded ciphertext + tag of `padded` bytes total body 29 + padded.
export function envelope(padded = 16384, fill = 7) {
  const bytes = new Uint8Array(29 + padded).fill(fill);
  bytes[0] = 1;
  return bytes;
}

export function call(path, opts = {}) {
  const { method = "GET", token, parent, keep, body, origin = ORIGIN, headers = {}, now = T0, e = testEnv() } = opts;
  const h = new Headers(headers);
  if (origin) h.set("Origin", origin);
  if (token) h.set("Authorization", `Bearer ${token}`);
  if (parent !== undefined) h.set("Quick-Parent", parent);
  if (keep !== undefined) h.set("Quick-Keep", keep);
  return handle(new Request(`https://quick-backup.test${path}`, { method, headers: h, body }), e, now);
}

export const put = (id, token, opts = {}) => call(`/v1/n/${id}`, { method: "PUT", token, body: envelope(), ...opts });

export async function listKeys(id) {
  const res = await call(`/v1/n/${id}/list`);
  return (await res.json()).versions.map((v) => v.key);
}

// Writes straight into R2 with the documented naming, to build long histories fast.
export async function seedVersion(id, at, keep = false) {
  const key = `${String(MAX_MS - at).padStart(13, "0")}-${hex(8)}${keep ? "-k" : ""}`;
  await env.BUCKET.put(`n/${id}/v/${key}`, envelope(16384, 1));
  return key;
}

export async function seedAuth(id, token) {
  const bytes = Uint8Array.from(token.match(/../g), (p) => parseInt(p, 16));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hash = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
  await env.BUCKET.put(`n/${id}/auth`, hash);
  return hash;
}

// The real R2 bucket with some methods replaced, to stage races deterministically.
export function wrapBucket(overrides) {
  const b = env.BUCKET;
  return {
    get: (...a) => b.get(...a),
    head: (...a) => b.head(...a),
    put: (...a) => b.put(...a),
    list: (...a) => b.list(...a),
    delete: (...a) => b.delete(...a),
    ...overrides,
  };
}
