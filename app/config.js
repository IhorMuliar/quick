// Everything a deploy may need to change lives here.
//
// BACKUP_URL is the one source of truth for the backup Worker. Every request
// is built from it; the CSP `connect-src` of index.html and history.html must
// name exactly its origin (a meta CSP cannot be computed at run time, and the
// served files must stay byte-identical to git). `npm test`, which the Pages
// workflow runs before every deploy, fails if they differ or if this is still
// a placeholder.
export const BACKUP_URL = "https://quick-backup.svintok.workers.dev";

// Her sketch: the top arrow goes to the end, the bottom one to the start.
// Set to "start" to swap them.
export const TOP_ARROW = "end";

// Public source and change history, linked from check.html.
export const SOURCE_URL = "https://github.com/IhorMuliar/quick";
export const CHANGES_URL = "https://github.com/IhorMuliar/quick/commits";
