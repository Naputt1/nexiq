import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  ANALYSIS_SCHEMA_VERSION,
  assertAnalysisSourceSchema,
  createAnalysisSourceTables,
  readAnalysisSchemaVersion,
} from "./analysis.js";

function createDatabase(): Database.Database {
  const db = new Database(":memory:");
  createAnalysisSourceTables(db);
  return db;
}

describe("analysis source schema contract", () => {
  it("creates every contract table and marks the schema version", () => {
    const db = createDatabase();
    expect(readAnalysisSchemaVersion(db)).toBe(ANALYSIS_SCHEMA_VERSION);
    expect(() => assertAnalysisSourceSchema(db)).not.toThrow();
    db.close();
  });

  it("rejects a cache from an older schema version", () => {
    const db = createDatabase();
    db.pragma(`user_version = ${ANALYSIS_SCHEMA_VERSION - 1}`);
    expect(() => assertAnalysisSourceSchema(db)).toThrow(/older than required/);
    db.close();
  });

  it("rejects a cache from a newer schema version", () => {
    const db = createDatabase();
    db.pragma(`user_version = ${ANALYSIS_SCHEMA_VERSION + 1}`);
    expect(() => assertAnalysisSourceSchema(db)).toThrow(/newer than supported/);
    db.close();
  });

  it("rejects a missing contract table", () => {
    const db = createDatabase();
    db.exec("DROP TABLE exports");
    expect(() => assertAnalysisSourceSchema(db)).toThrow(
      /missing table "exports"/,
    );
    db.close();
  });

  it("rejects a contract table missing a required column", () => {
    const db = createDatabase();
    db.exec("ALTER TABLE scopes DROP COLUMN parent_ref");
    expect(() => assertAnalysisSourceSchema(db)).toThrow(
      /scopes is missing column "parent_ref"/,
    );
    db.close();
  });

  it("rejects an invalid schema identifier", () => {
    const db = createDatabase();
    expect(() => assertAnalysisSourceSchema(db, "source; DROP TABLE files")).toThrow(
      /Invalid SQLite identifier/,
    );
    db.close();
  });
});
