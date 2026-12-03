# storage

* [Accepted storage and security limits](accepted-limits.md) - Where Quick's limits are listed - README.md "Accepted limits" and docs/storage-design.md section 8 - and why they stand; do not fix one without weighing its stated reason.
* [How iOS treats a home-screen web app's storage](ios-home-screen-storage.md) - A home-screen web app's storage is separate from Safari's, exempt from Safari's 7-day deletion of idle site data, deleted with the icon, and has no background sync; this is why Quick keeps an encrypted backup and uploads on app switch and lock.
* [Two copies - plaintext on the phone, end-to-end encrypted backup](two-copies-and-encryption.md) - Copy 1 is IndexedDB on the phone (not encrypted); copy 2 is a backup sealed with keys derived from her password (PBKDF2 then HKDF) in R2 bucket quick-backup behind the Worker quick-backup; no export button, no passkeys, no password change.
