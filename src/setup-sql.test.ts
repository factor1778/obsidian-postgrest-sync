import { describe, it, expect } from "vitest";
import { buildSetupSql } from "./setup-sql";

describe("buildSetupSql", () => {
  it("quotes schema and role identifiers (dashes are legal but need quoting)", () => {
    const sql = buildSetupSql("my-schema", "obsidian-mbazaraa");
    expect(sql).toContain('create table if not exists "my-schema".notes');
    expect(sql).toContain('grant usage on schema "my-schema" to "obsidian-mbazaraa";');
    expect(sql).toContain(
      'grant select, insert, update, delete on "my-schema".notes to "obsidian-mbazaraa";',
    );
    expect(sql).toContain('-- grant "obsidian-mbazaraa" to authenticator;');
    expect(sql).not.toContain("sync_user"); // no hardcoded role anymore
  });

  it("defaults the schema to public and quotes it", () => {
    const sql = buildSetupSql("", "sync_user");
    expect(sql).toContain('create table if not exists "public".notes');
    expect(sql).toContain('to "sync_user";');
  });

  it("falls back to commented grants when no role is set", () => {
    const sql = buildSetupSql("myschema", "");
    expect(sql).toContain("-- TODO: set your JWT role");
    expect(sql).toContain("-- grant usage on schema \"myschema\" to your_role;");
    expect(sql).not.toMatch(/^grant /m); // no active grant statements
  });

  it("includes version lineage columns (migration 004 parity)", () => {
    const sql = buildSetupSql("myschema", "myrole");
    expect(sql).toContain("version_id  text");
    expect(sql).toContain("parent_version_id text");
  });

  it("escapes double quotes embedded in identifiers", () => {
    const sql = buildSetupSql('we"ird', 'ro"le');
    expect(sql).toContain('"we""ird".notes');
    expect(sql).toContain('to "ro""le";');
  });
});