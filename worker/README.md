# quick-backup Worker

The backup service for Quick. It stores encrypted envelopes that the phone made
with a key derived from her password, and hands them back. It never receives
the password or the key, never decrypts, and logs nothing. The whole service is
[`src/index.js`](src/index.js), about 240 lines with no dependencies.
Design: [`../docs/storage-design.md`](../docs/storage-design.md), section 3.

## Endpoints

`:id` is the 128-bit id as 32 lowercase hex characters. `:key` is a version
name (see below).

| Request | Answer |
|---|---|
| `PUT /v1/n/:id` | Stores the body as a new version. `201 {key, prevHead, conflict}` |
| `GET /v1/n/:id` | Newest envelope (`application/octet-stream`, header `Quick-Key`), or 404 |
| `GET /v1/n/:id/v/:key` | That version, or 404 |
| `GET /v1/n/:id/list` | `{versions: [{key, at, size, keep}]}`, newest first; `at` is server ms |
| `GET /v1/n/:id/look` | Plain text: the newest envelope in base64. The evidence page: open it in Safari and see gibberish |

PUT headers:

- `Authorization: Bearer <writeToken>`: 64 lowercase hex characters (256 bits).
  The first PUT for an id stores `SHA-256(token bytes)` as `n/<id>/auth`; later
  PUTs must match. Missing or malformed: 401. Wrong: 403.
- `Quick-Parent: <key>`: the head the phone last saw; empty or absent for the
  first upload. `conflict` is true when it differs from the actual previous
  head. The write is stored either way; nothing is rejected for a conflict.
- `Quick-Keep: 1` (optional): the phone is re-uploading the previous text
  before a blank or halving save. Stored as a pinned `-k` version.

Body: `0x01 | IV(12) | AES-GCM ciphertext (incl. 16-byte tag)`, where the
plaintext was padded to 16 KiB or a larger power of two. So the body length
must be `29 + 2^n` with `2^n >= 16384`. Anything else (empty, truncated,
unpadded, other version byte) gets 400 and is not stored. Over 8 MiB: 413 (the
largest accepted plaintext bucket is therefore 4 MiB).

Reads need only the id. Errors are short plain text.

## Limits, CORS, logs

- 120 requests per minute per IP (all requests) and 30 PUTs per minute per id,
  via Cloudflare's Rate Limiting binding. Over: 429.
- CORS: only `https://ihormuliar.github.io`. A request carrying any other
  `Origin` gets 403 and no CORS headers. Requests with no `Origin` (opening
  `/look` in a tab, curl) are served without CORS headers. With `DEV = "1"`
  (only in `[env.dev]`) `http://localhost` and `http://localhost:<port>` are
  also allowed.
- Logs: `observability` is off in `wrangler.toml` and the code has no
  `console` calls (a test checks this).

## Storage layout in R2 (bucket `quick-backup`)

```
n/<id>/auth                                   SHA-256 of the write token, hex
n/<id>/v/<9999999999999 - serverMs>-<16 hex random>[-k]
```

Version names are 13 digits, so they sort newest first; the random part makes
them unique (`put` is also conditional on the name not existing). Every PUT
creates a new object. Nothing is ever overwritten.

## Pruning (the only delete)

Runs right after a successful PUT, for that id only:

- keep the newest 100 versions (so always the newest, and the one just written);
- keep the newest version of each UTC day, for days within the last 365 days;
- keep every `-k` version from the last 365 days;
- delete the rest of the versions.

It is skipped entirely while any version is dated later than the server's now.
It never touches `n/<id>/auth` or any name that does not match the version
pattern exactly. A failed prune does not fail the PUT.

## Choices where the design doc is open

- Encodings: id and write token are lowercase hex; the auth hash is over the
  token's 32 raw bytes.
- The head's key is returned in a `Quick-Key` header (exposed to CORS).
- `/list` and `/look` are sub-paths of `/v1/n/:id`.
- Days for daily copies are UTC days, and "for 365 days" is measured from the
  write's server time.
- A PUT for an id that has versions but no `auth` object gets 409 and is not
  claimed (mirrors the client's wipe guard).
- The token is checked before the body is read; the id is claimed only after
  the body has passed the envelope checks.
- Two writes in the same millisecond order randomly; the phone has only one
  request in flight, so this does not arise in practice.

## Test

```
npm install   # npm 10.9 crashes resolving vitest 4 here; `npx npm@11 install` works
npm test
```

Runs in workerd via `@cloudflare/vitest-pool-workers` with a local R2 and real
Rate Limiting bindings. The clock is injected (`handle(request, env, now)`).

## Deploy

Requires `npx wrangler login` once.

```
npx wrangler r2 bucket create quick-backup
npx wrangler deploy
```

Local run: `npx wrangler dev --env dev` (local simulated R2, localhost origins allowed).
After deploying, put the `https://quick-backup.<account>.workers.dev` URL in the
app's CSP `connect-src`.

## What the server and Cloudflare can see

- Per id: when versions were written, their size bucket (16 KiB, 32 KiB, …),
  and which are `-k`, which reveals "a big deletion happened here".
- Per request: IP address and user agent (Cloudflare sees these for any site;
  this Worker does not store them, it only uses the IP as a rate-limit key).
- The hash of the write token, and the id. Anyone holding the id can download
  the ciphertext, and can try passwords offline against it; the backup is as
  strong as the password.
- Never: the password, the encryption key, the write token at rest, or any text.
