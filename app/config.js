// Everything a deploy may need to change lives here.
// BACKUP_URL must also appear in the CSP `connect-src` of index.html and
// history.html (README, «Deploy»); a test checks that they agree.
export const BACKUP_URL = "https://quick-backup.REPLACE.workers.dev";

// Her sketch: the top arrow goes to the end, the bottom one to the start.
// Set to "start" to swap them.
export const TOP_ARROW = "end";

// Public source and change history, linked from check.html.
export const SOURCE_URL = "https://github.com/ihormuliar/quick";
export const CHANGES_URL = "https://github.com/ihormuliar/quick/commits";
