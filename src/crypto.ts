// Zero-knowledge crypto module. All encryption/decryption lives here.
// WebCrypto only (works in Obsidian's Electron runtime and Node tests).
//
// Scheme:
//   key   = PBKDF2-HMAC-SHA256(passphrase, salt, 310_000 iters) -> AES-GCM 256
//   blob  = AES-256-GCM(plaintext, random 12-byte IV)  [authenticated encryption]

const PBKDF2_ITERATIONS = 310_000; // OWASP 2023 recommendation for PBKDF2-SHA256
const IV_BYTES = 12; // GCM standard nonce length
const VERIFIER_PLAINTEXT = "postgrest-sync-verifier-v1";

export interface EncryptedBlob {
  /** base64 ciphertext (includes GCM auth tag) */
  content: string;
  /** base64 nonce/IV */
  iv: string;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encrypt a vault-relative path (stored server-side as an opaque JSON blob). */
export async function encryptPath(key: CryptoKey, path: string): Promise<string> {
  const blob = await encryptNote(key, path);
  return JSON.stringify(blob);
}

/** Decrypt a path blob produced by encryptPath. Throws on wrong key/tamper. */
export async function decryptPath(key: CryptoKey, pathEnc: string): Promise<string> {
  const blob = JSON.parse(pathEnc) as EncryptedBlob;
  return decryptNote(key, blob);
}

/** SHA-256 hex digest of a string (used for change detection, not security). */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Generate a fresh random salt (base64, 16 bytes). */
export function generateSalt(): string {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  return toBase64(salt);
}

/** Derive an AES-256-GCM key from a passphrase and base64 salt. */
export async function deriveKey(
  passphrase: string,
  saltB64: string,
): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: fromBase64(saltB64),
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Encrypt note content. Returns base64 ciphertext + IV. */
export async function encryptNote(
  key: CryptoKey,
  plaintext: string,
): Promise<EncryptedBlob> {
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return {
    content: toBase64(new Uint8Array(ciphertext)),
    iv: toBase64(iv),
  };
}

/** Decrypt a note blob. Throws if the key is wrong or data was tampered with. */
export async function decryptNote(
  key: CryptoKey,
  blob: EncryptedBlob,
): Promise<string> {
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64(blob.iv) },
    key,
    fromBase64(blob.content),
  );
  return new TextDecoder().decode(plaintext);
}

/** Create a small encrypted verifier token to validate a passphrase later. */
export async function makeVerifier(key: CryptoKey): Promise<string> {
  const blob = await encryptNote(key, VERIFIER_PLAINTEXT);
  return toBase64(
    new TextEncoder().encode(JSON.stringify(blob)),
  );
}

/** Check a passphrase against a stored verifier. Never throws. */
export async function verifyPassphrase(
  passphrase: string,
  saltB64: string,
  verifierB64: string,
): Promise<boolean> {
  try {
    const key = await deriveKey(passphrase, saltB64);
    const parsed: unknown = JSON.parse(
      new TextDecoder().decode(fromBase64(verifierB64)),
    );
    if (!parsed || typeof parsed !== "object") return false;
    return (
      (await decryptNote(key, parsed as EncryptedBlob)) === VERIFIER_PLAINTEXT
    );
  } catch {
    return false;
  }
}