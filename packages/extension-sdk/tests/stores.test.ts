import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { StoreContract, StoreLink } from "@nexiq/shared";
import {
  buildStoreContractId,
  createGetStoreFlowTool,
  initStoreTables,
  refreshStoreTables,
} from "../src/stores.js";

const themeId = buildStoreContractId(
  "zustand",
  "useThemeStore",
  "/src/themeStore.ts",
);

const contract = (
  overrides: Partial<StoreContract> = {},
): StoreContract => ({
  id: themeId,
  kind: "store",
  framework: "zustand",
  source: "code",
  confidence: 0.9,
  name: "useThemeStore",
  filePath: "/src/themeStore.ts",
  ...overrides,
});

const link = (overrides: Partial<StoreLink> = {}): StoreLink => ({
  contractId: themeId,
  direction: "read",
  confidence: 0.85,
  filePath: "/src/Panel.tsx",
  line: 3,
  column: 20,
  data: { key: "theme", via: "useThemeStore" },
  ...overrides,
});

describe("buildStoreContractId", () => {
  it("qualifies with the definition file when given", () => {
    expect(buildStoreContractId("zustand", "useStore", "/src/a.ts")).toBe(
      "store::zustand::/src/a.ts#useStore",
    );
    expect(buildStoreContractId("zustand", "useStore")).toBe(
      "store::zustand::useStore",
    );
  });
});

describe("refreshStoreTables", () => {
  it("scoped refresh deletes only its scope and drops orphan links (#312, #317)", () => {
    const db = new Database(":memory:");
    initStoreTables(db);
    const a = contract();
    const b = contract({
      id: buildStoreContractId("rtk", "counter", "/src/counterSlice.ts"),
      framework: "rtk",
      kind: "slice",
      name: "counter",
      filePath: "/src/counterSlice.ts",
    });
    refreshStoreTables(db, [a, b], [
      link(),
      link({ contractId: b.id, direction: "write" }),
      link({ contractId: "store::zustand::/src/missing.ts#ghost" }),
    ]);
    const countLinks = (): number =>
      (
        db.prepare("SELECT COUNT(*) AS n FROM store_links").get() as {
          n: number;
        }
      ).n;
    let ids = (
      db.prepare("SELECT id FROM store_contracts ORDER BY id").all() as {
        id: string;
      }[]
    ).map((r) => r.id);
    expect(ids).toEqual([a.id, b.id].sort());
    expect(countLinks()).toBe(2); // orphan link dropped

    const otherId = buildStoreContractId(
      "zustand",
      "useOtherStore",
      "/src/other.ts",
    );
    refreshStoreTables(
      db,
      [
        contract({
          id: otherId,
          name: "useOtherStore",
          filePath: "/src/other.ts",
        }),
      ],
      [],
      { framework: "zustand" },
    );
    ids = (
      db.prepare("SELECT id FROM store_contracts ORDER BY id").all() as {
        id: string;
      }[]
    ).map((r) => r.id);
    expect(ids).toEqual([b.id, otherId].sort());
    // Zustand links went with the scoped delete; the rtk write remains.
    expect(countLinks()).toBe(1);
    db.close();
  });

  it("occurrence ids distinguish links differing only in via/subName (#317)", () => {
    const db = new Database(":memory:");
    initStoreTables(db);
    refreshStoreTables(db, [contract()], [
      link({ line: 5, data: { via: "useThemeStore", subName: "increment" } }),
      link({ line: 5, data: { via: "otherHook", subName: "increment" } }),
      link({ line: 5, data: { via: "useThemeStore", subName: "decrement" } }),
    ]);
    const n = (
      db.prepare("SELECT COUNT(*) AS n FROM store_links").get() as {
        n: number;
      }
    ).n;
    expect(n).toBe(3);
    db.close();
  });
});

describe("createGetStoreFlowTool", () => {
  it("pages direction-filtered contracts over matching links only (#317)", async () => {
    const a = buildStoreContractId("zustand", "useA", "/src/a.ts");
    const b = buildStoreContractId("zustand", "useB", "/src/b.ts");
    const c = buildStoreContractId("zustand", "useC", "/src/c.ts");
    const row = (id: string, name: string) => ({
      id,
      kind: "store",
      framework: "zustand",
      source: "code",
      name,
      symbol_id: null,
      file_path: "/src/x.ts",
      line: 1,
      column: 0,
      confidence: 0.9,
      data_json: null,
    });
    const linkRow = (contract_id: string, direction: string, id: string) => ({
      id,
      contract_id,
      from_entity_id: null,
      direction,
      file_path: "/src/Panel.tsx",
      line: 2,
      column: 0,
      confidence: 0.85,
      data_json: null,
    });
    const data = {
      store_contracts: [row(a, "useA"), row(b, "useB"), row(c, "useC")],
      store_links: [
        linkRow(a, "read", "l1"),
        linkRow(b, "write", "l2"),
        linkRow(c, "write", "l3"),
      ],
    };
    const tool = createGetStoreFlowTool("desc");
    const result = await tool.handler({
      projectPath: "/proj",
      direction: "write",
      limit: 1,
      projectManager: { getDatabaseData: async () => data },
    } as never);
    const parsed = result as {
      contracts: { id: string }[];
      total: number;
      truncated: boolean;
      link_total: number;
    };
    expect(parsed.total).toBe(2);
    expect(parsed.truncated).toBe(true);
    expect(parsed.contracts.map((row) => row.id)).toEqual([b]);
    expect(parsed.link_total).toBe(1);
  });
});
