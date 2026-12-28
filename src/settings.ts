// Non-sensitive settings only. Secrets (passphrase, JWT secret, custom headers)
// live in Obsidian's SecretStorage (keychain, encrypted at rest, 1.11.5+),
// never in data.json.

export interface PostgrestSyncSettings {
  /** PostgREST base URL, e.g. https://db.example.com */
  baseUrl: string;
  /** Postgres schema exposing the notes table (empty = default schema). */
  schema: string;
  /** Value for the JWT "role" claim (must be a Postgres role granted to authenticator). */
  jwtRole: string;
  /** Name (ID) of the keychain secret holding the JWT secret value. */
  jwtSecretName: string;
  /** Name (ID) of the keychain secret holding the encryption passphrase. */
  passphraseSecretName: string;
  /** Name (ID) of the keychain secret holding the custom-headers JSON blob. */
  headersSecretName: string;
  /** Reconciliation interval in minutes. */
  syncIntervalMinutes: number;
  /** Event-driven + periodic sync on/off (manual-only when false). */
  liveSync: boolean;
  /** Per-vault random salt (base64) for key derivation. Not sensitive. */
  kdfSalt: string;
  /** Encrypted verifier token to validate the passphrase (base64). Ciphertext. */
  kdfVerifier: string;
  /** Stable per-install identifier (generated once). */
  deviceId: string;
  /** Path prefixes to exclude from sync. */
  excludeGlobs: string[];
}

/** SecretStorage IDs (lowercase alphanumeric + dashes, per API rules). */
export const SECRET_IDS = {
  passphrase: "postgrest-sync-passphrase",
  jwtSecret: "postgrest-sync-jwt-secret",
  headers: "postgrest-sync-headers", // JSON-serialized Record<string,string>
} as const;

export const DEFAULT_SETTINGS: PostgrestSyncSettings = {
  baseUrl: "",
  schema: "",
  jwtRole: "",
  jwtSecretName: SECRET_IDS.jwtSecret,
  passphraseSecretName: SECRET_IDS.passphrase,
  headersSecretName: SECRET_IDS.headers,
  syncIntervalMinutes: 5,
  liveSync: true,
  kdfSalt: "",
  kdfVerifier: "",
  deviceId: "",
  // The config folder is not necessarily ".obsidian" (Vault#configDir) —
  // main.ts onload adds the actual `<configDir>/` exclude at load time.
  excludeGlobs: [".trash/"],
};