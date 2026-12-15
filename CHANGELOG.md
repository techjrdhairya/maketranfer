# Changelog

All 13 features below are additive. Send, receive, inbox, server fallback and the share flow keep working
when every optional service is unconfigured. "Two-device test" = open the site on device A and device B
(two browsers or a phone and a laptop), each gets its own ID on first visit.

Firestore: new mirror collections `mtRooms` and `mtHistory` (rules updated, see end). No new indexes.
No new npm dependencies.

## A1. End-to-end encryption for the server inbox
- Each browser makes an ECDH P-256 key pair (private key non-extractable, kept in IndexedDB). Only the public key is registered.
- Files sent via the server are encrypted in the browser (AES-GCM, chunked, filename authenticated) before upload; the server stores ciphertext only and the receiver decrypts on download. Lock badge shows on encrypted items.
- Rotating the device ID replaces the key pair and discards pending encrypted items.
- Env vars: none.
- Test: A sends a file to B's ID while B is offline (close B's tab). Reopen B: inbox row shows the lock; download opens normally. Check the Firestore `mtTransfers` blob is unreadable.
- Limits: if the receiver has no key (older client) the file is sent unencrypted and the sender sees a warning. Encryption protects content, not file name/size metadata declared at send time.

## A2. Verified display names and anti-impersonation
- Names are validated (max 40, no control characters), renamed at most once per hour, and compared with a homoglyph-folding "skeleton". A sender whose name looks like one of your known/blocked devices but has a different ID gets a warning badge in the request prompt and inbox.
- Env vars: none.
- Test: A renames to "Raj". B trusts A. Create device C named "Rаj" (Cyrillic а): B sees the look-alike warning on C's request.
- Limits: heuristic, not proof of identity.

## A3. Per-device receiving rules
- Privacy > "What I accept": images, documents, archives, other, programs/installers (off by default), optional daily cap per sender. Enforced before sending (precheck), at direct requests, and at R2 upload init.
- Env vars: none.
- Test: on B turn off Archives, A tries to send a .zip: A is refused before upload with a plain message.
- Limits: rules apply to the sender-declared filename/type; daily caps are kept in memory and reset on server restart.

## A4. Optional VirusTotal hook
- Off unless `VIRUSTOTAL_API_KEY` is set. Hash lookups only (no file upload). Plain files are hashed on the server; encrypted files are hashed in the receiver's browser (files up to 64 MB) and looked up via `/api/devices/scan`.
- Env vars: `VIRUSTOTAL_API_KEY`, `VIRUSTOTAL_BLOCK_AT` (default 3 engines).
- Test: with a key set, send the EICAR test file: the receiver sees the "scanner flagged this file" warning.
- Limits: free key is rate limited; unknown hashes are not flagged; encrypted files over 64 MB are not scanned.

## B5. Resumable direct transfers
- A dropped WebRTC connection now reconnects for up to 120 s with exponential backoff and continues from the last acknowledged offset instead of restarting. UI shows "reconnecting".
- Env vars: none.
- Test: start a large direct transfer, toggle Wi-Fi off/on on one device for ~10 s: transfer resumes.
- Limits: a drop before the first resume handshake fails immediately; if the final ack is lost the sender fails after the window even though the file arrived.

## B6. Storage adapter + optional Cloudflare R2
- Default stays Firestore (50 MB per file). With all R2 vars set, the browser uploads straight to R2 via presigned PUT and downloads via presigned GET; the server only issues URLs and checks size (`HEAD`).
- Env vars: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, optional `R2_ENDPOINT`, `R2_REGION` (any S3-compatible store, e.g. Backblaze B2: endpoint `https://s3.us-east-005.backblazeb2.com`, region `us-east-005`, `R2_ACCOUNT_ID` not needed), `R2_MAX_FILE_MB` (default 1024). Needs a free Cloudflare account; keep it unconfigured to stay on Firestore.
- Bucket setup: CORS allowing your site origin with methods GET, PUT, HEAD and header `Content-Type`; a lifecycle rule deleting objects after 1 day (backstop for orphaned uploads).
- Test: with R2 configured, send a 200 MB file to an offline device and download it there.
- Limits: R2 path not exercised against a real bucket in this build (signing is unit-tested only through the server integration test with a fake endpoint).

## C7. Pairing codes
- Devices > Pair a device: A shows a one-time 6-digit code (valid 5 min, stored hashed), B enters it. Both become trusted for each other.
- Test: create a code on A, enter on B: both lists show each other as trusted; a code locks after 5 wrong tries and attempts are rate limited.
- Limits: pairing codes live in server memory (lost on restart, 5 min lifetime anyway).

## C8. Nearby devices
- Opt-in toggle. Devices behind the same public IP (HMAC-hashed, never stored plain) who also opted in appear in a list; tap Send. Heartbeat every 4 min while on, list updates by SSE (no polling).
- Test: two devices on the same Wi-Fi turn it on: each lists the other.
- Limits: VPNs/CGNAT can group strangers or split a household; that's why it is opt-in. Check `TRUST_PROXY_HOPS` on Render.

## C9. Rooms
- Create a 4-character room, share the code or link `/room/CODE`; members add/download files for 24 h (up to 20 members and 50 files). Owner can close it and files are deleted. Programs/installers are blocked.
- Test: A creates a room, B joins by code, B adds a file, A downloads it, A closes the room: B's view shows it closed.

## D10. My devices (Google account)
- Signed-in users link devices to their account (server verifies the Google ID token), see names/online state, rename or revoke (revoke invalidates ID and key).
- Env vars: `FIREBASE_API_KEY`.
- Test: sign in on A and B, link both: each appears on the other's list; revoke B from A: B must re-register.

## D11. Server-side opt-in history
- Off by default. When on: file name, size, direction, time kept 30 days for that device; never contents. Turning it off erases it.
- Test: switch on, send a file, open Activity on a signed-in other device, switch off, confirm it is empty.
- Limits: `mtHistory` is readable by anyone with the Firestore API key until the server moves to the Admin SDK (see rules note).

## E12. Hindi and Gujarati
- Language selector in header and mobile nav (stored in `maketransfer_lang`), English fallback per string. Devices page, header, nav, upload screen and transfer prompts are translated.
- Limits: the sign-in screen, footer, My Documents, viewers and server error messages are still English-only. Translations are machine-quality and should be reviewed by a native speaker.

## E13. Dark mode
- System / light / dark switch (stored in `maketransfer_theme`, applied before first paint). The neutral scale is inverted through CSS variables in `src/index.css`, with targeted overrides for tinted surfaces; code/media/image viewers stay dark in both themes.
- Checked with screenshots of the Devices page at 360 px and 1280 px. Other pages (My Documents, document viewer, share/publish panels) were not individually inspected.

## Fix: download limit now covers the viewers
- `/api/files/<slug>/raw` (used by every viewer) now returns 410 once the download limit is reached, and limited documents are sent with `Cache-Control: private, no-store`. Before, the PDF toolbar, image right-click save and the media player could still save the file after the limit.
- A document that has reached its limit opens the "Download limit reached" notice instead of the viewer.
- All download buttons (`src/components/viewers/DownloadLink.tsx`) check the limit first: on the last allowed download the file still downloads, and the button changes to a disabled "Download limit reached" on the same page, with no redirect to a plain error page.
- Env vars: none. Test: publish with "max downloads = 1", download once (button flips), reload the link (notice), try `/raw` directly (410).
- Limits: nothing can stop someone saving a file they were allowed to view, so viewing ends with the limit. The "N downloads" counter on the open page refreshes on reload.

## Fix: paired devices, offline sends and error display
- **Trusted / paired devices are accepted automatically.** Pairing (or "Always accept") already made two devices trusted, but a direct send still asked the receiver to accept. Now a request from a trusted device starts at once. It still asks when the sender's name looks like another known device, or for one very large file (browsers only allow "save as" after a tap).
- **Sending to an offline device no longer fails when big-file storage (R2/B2) is misconfigured.** If the upload to storage fails for a technical reason (blocked by CORS, bad signature, storage down), files up to 50 MB are sent through the normal server upload instead, still encrypted, with a note "Sent through the server: big-file storage is unavailable." Receiver rule refusals, size limits and cancels still stop the send. Larger files still fail with a clear message until the storage is fixed.
- **Clearer failed-send card** (icon, title, file, reason) and a plain message for network errors; translated to Hindi and Gujarati.
- B2 reminder: the bucket needs an **S3 CORS rule** (not only the web page's "share with origin" option), see the B2 setup steps.
- **Offline sends always reach the inbox.** Files sent to an offline device wait there for 24 hours. A sender the receiver does not trust arrives as "Waiting" and the receiver chooses Accept or Decline when they come online. A paired / trusted sender arrives already accepted, with a Download button.
- Env vars: none. Test: pair A and B, send A to B while both are online (no accept prompt), close B, send again (arrives in B's inbox).

## Firestore rules
`firestore.rules`: added `mtRooms` and `mtHistory` (open like `mtDevices`/`mtTransfers` because the server uses the client SDK without auth). Only hashes are stored: device keys, pairing codes, room membership ids. Deploy with `npm run deploy:rules`.

## Mobile layout and real notifications

**Mobile layout**
- Fixed the page growing wider than the phone when a file name was very long (grids now `grid-cols-1` with `min-w-0`).
- On phones the Devices page is split into four tabs (Send, Inbox, Connect, Settings) with a sticky tab bar and an inbox badge. Page height at 360 px went from ~3800 px to 800-1500 px. Desktop is unchanged.
- The device card is smaller on phones and the QR code sits behind a "QR code" button.

**Notifications (Web Push)**
- New: a notice reaches a receiver even when MakeTransfer is closed ("<name> sent you a file", tap opens the Inbox). No file names are put in the notice.
- Off until you set `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` on Render (make keys with `npx web-push generate-vapid-keys`). The toggle "Notify me when the app is closed" shows in Privacy and safety only when configured.
- Files: `server/push.ts`, `server/deviceExtras.ts` (`POST /api/devices/push/subscribe`, `/unsubscribe`, rate-limited and validated), `server/devices.ts` (sends only when the receiver has no open connection; max 20/hour per receiver), `public/sw.js` (`push` handler, click opens `/devices?tab=inbox`), `src/lib/alerts.ts`, `DevicesPage.tsx`, i18n en/hi/gu.
- Subscriptions are stored encrypted (AES-256-GCM from `SESSION_SECRET`), max 5 per device, never logged or returned. Dead ones (404/410) are removed. Set a fixed `SESSION_SECRET`, or saved subscriptions become unreadable after a restart and the app re-subscribes on next open.
- New dependency: `web-push` (correct VAPID signing and aes128gcm encryption; not worth hand-rolling).
- Firestore: no rule or index change.
- Two-device test: device B turns the toggle on, then closes the app. Device A sends B a file. B's phone shows the notice; tapping it opens the Inbox.
- Limits: iPhone needs the app added to the Home Screen (iOS 16.4+). Browsers that block notifications cannot receive them. Test `tests/push.test.ts`.
