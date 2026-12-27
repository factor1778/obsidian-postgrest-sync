// Adapters connecting the sync engine to Obsidian APIs.

import { TFile, Vault, type DataAdapter } from "obsidian";
import type { VaultLike } from "./sync";
import type { StateStorage } from "./state";

export class ObsidianVaultAdapter implements VaultLike {
  constructor(private vault: Vault) {}

  async listFiles(): Promise<string[]> {
    return this.vault.getFiles().map((f) => f.path);
  }

  async read(file: string): Promise<string> {
    const abstract = this.vault.getAbstractFileByPath(file);
    if (!(abstract instanceof TFile)) throw new Error(`not a file: ${file}`);
    return this.vault.read(abstract);
  }

  async write(file: string, content: string): Promise<void> {
    const existing = this.vault.getAbstractFileByPath(file);
    if (existing instanceof TFile) {
      await this.vault.modify(existing, content);
      return;
    }
    // Ensure parent folders exist (vault.create does not create directories).
    const parts = file.split("/");
    parts.pop();
    let dir = "";
    for (const part of parts) {
      dir = dir ? `${dir}/${part}` : part;
      if (!this.vault.getAbstractFileByPath(dir)) {
        await this.vault.createFolder(dir);
      }
    }
    await this.vault.create(file, content);
  }

  async delete(file: string): Promise<void> {
    const abstract = this.vault.getAbstractFileByPath(file);
    if (abstract instanceof TFile) {
      // Move to trash by default is safer, but sync deletes should be real deletes
      // to avoid .trash churn; Obsidian deletes are reversible via the OS anyway.
      await this.vault.delete(abstract);
    }
  }

  async exists(file: string): Promise<boolean> {
    return this.vault.getAbstractFileByPath(file) !== null;
  }

  async statMtime(file: string): Promise<number | null> {
    try {
      const st = await this.vault.adapter.stat(file);
      return st?.mtime ?? null;
    } catch {
      return null;
    }
  }
}

export class PluginFileStorage implements StateStorage {
  constructor(
    private adapter: DataAdapter,
    private path: string,
  ) {}

  async read(): Promise<string | null> {
    try {
      return await this.adapter.read(this.path);
    } catch {
      return null;
    }
  }

  async write(data: string): Promise<void> {
    await this.adapter.write(this.path, data);
  }

  async readBackup(): Promise<string | null> {
    try {
      return await this.adapter.read(this.path + ".bak");
    } catch {
      return null;
    }
  }

  async writeBackup(data: string): Promise<void> {
    await this.adapter.write(this.path + ".bak", data);
  }
}