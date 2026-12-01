// End-to-end encryption format shared by the server checks and the tests (the browser copy lives in src/lib/e2ee.ts).
export const ENC_CHUNK = 1024 * 1024; // plaintext bytes per AES-GCM chunk
export const ENC_TAG = 16;
/** Stored size of an encrypted file: plaintext + one 16-byte tag per chunk (an empty file is one empty chunk). */
export const cipherSize = (plain: number) => plain + ENC_TAG * Math.max(1, Math.ceil(plain / ENC_CHUNK));
