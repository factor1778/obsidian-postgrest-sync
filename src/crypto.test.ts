import { describe, it, expect } from "vitest";
import {
  generateSalt,
  deriveKey,
  encryptNote,
  decryptNote,
  makeVerifier,
  verifyPassphrase,
} from "./crypto";

describe("crypto", () => {
  it("generateSalt returns distinct base64 salts", () => {
    const a = generateSalt();
    const b = generateSalt();
    expect(a).not.toBe(b);
    expect(Buffer.from(a, "base64").length).toBe(16);
  });

  it("derives equivalent keys deterministically from passphrase + salt", async () => {
    const salt = generateSalt();
    const k1 = await deriveKey("hunter2", salt);
    const k2 = await deriveKey("hunter2", salt);
    const k3 = await deriveKey("hunter3", salt);
    // Keys are non-extractable (by design), so compare behaviorally:
    // content encrypted with k1 must decrypt with k2, but not with k3.
    const blob = await encryptNote(k1, "determinism check");
    expect(await decryptNote(k2, blob)).toBe("determinism check");
    await expect(decryptNote(k3, blob)).rejects.toThrow();
  });

  it("round-trips note content", async () => {
    const key = await deriveKey("correct horse", generateSalt());
    const plaintext = "# Title\n\nSome **markdown** with émojis 🎉 and unicode: 日本語";
    const blob = await encryptNote(key, plaintext);
    expect(blob.content).not.toContain(plaintext);
    expect(blob.iv).toBeTruthy();
    const decrypted = await decryptNote(key, blob);
    expect(decrypted).toBe(plaintext);
  });

  it("produces a different ciphertext (IV) for the same plaintext", async () => {
    const key = await deriveKey("pw", generateSalt());
    const a = await encryptNote(key, "same text");
    const b = await encryptNote(key, "same text");
    expect(a.content).not.toBe(b.content);
    expect(a.iv).not.toBe(b.iv);
  });

  it("rejects tampered ciphertext", async () => {
    const key = await deriveKey("pw", generateSalt());
    const blob = await encryptNote(key, "secret");
    const raw = Buffer.from(blob.content, "base64");
    raw[0] ^= 0xff; // flip bits
    const tampered = { ...blob, content: raw.toString("base64") };
    await expect(decryptNote(key, tampered)).rejects.toThrow();
  });

  it("rejects decryption with the wrong key", async () => {
    const salt = generateSalt();
    const good = await deriveKey("right", salt);
    const bad = await deriveKey("wrong", salt);
    const blob = await encryptNote(good, "secret");
    await expect(decryptNote(bad, blob)).rejects.toThrow();
  });

  it("verifier accepts the right passphrase and rejects the wrong one", async () => {
    const salt = generateSalt();
    const key = await deriveKey("my passphrase", salt);
    const verifier = await makeVerifier(key);
    expect(await verifyPassphrase("my passphrase", salt, verifier)).toBe(true);
    expect(await verifyPassphrase("typo", salt, verifier)).toBe(false);
  });
});