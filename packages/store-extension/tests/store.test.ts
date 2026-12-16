import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { parseSource } from "@nexiq/extension-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { extractZustandAndJotai } from "../src/extract.js";
import { StoreScanner } from "../src/scanner.js";

const tempRoots: string[] = [];
afterEach(() => {
  while (tempRoots.length > 0) {
    fs.rmSync(tempRoots.pop() ?? "", { recursive: true, force: true });
  }
});

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-store-"));
  tempRoots.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

interface StoreTestContract {
  id: string;
  kind: string;
  framework: string;
  name: string | null;
  data_json: string | null;
}

interface StoreTestLink {
  contract_id: string;
  direction: string;
  key: string | null;
  file_path: string | null;
}

function scanProject(root: string): {
  contracts: StoreTestContract[];
  links: StoreTestLink[];
} {
  const db = new Database(":memory:");
  try {
    new StoreScanner().scan({
      db,
      projectRoot: root,
      analysisPaths: [root],
    } as never);
    const contracts = db
      .prepare(
        "SELECT id, kind, framework, name, data_json FROM store_contracts ORDER BY id",
      )
      .all() as StoreTestContract[];
    const links = db
      .prepare(
        "SELECT contract_id, direction, json_extract(data_json, '$.key') AS key, file_path FROM store_links ORDER BY contract_id, direction, key",
      )
      .all() as StoreTestLink[];
    return { contracts, links };
  } finally {
    db.close();
  }
}

describe("StoreScanner", () => {
  it("does not mint zustand defs for non-create calls; resolves dispatch through an actions alias", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { zustand: "^5", "@reduxjs/toolkit": "^2" },
      }),
      "src/stores.ts": `
        import { create } from "zustand";
        import { createSlice, configureStore } from "@reduxjs/toolkit";
        export const useThemeStore = create<{ theme: string; toggle: () => void }>()((set) => ({
          theme: "light",
          toggle: () => set((s) => ({ theme: "dark" })),
        }));
        const counterSlice = createSlice({ name: "counter", initialState: { value: 0 }, reducers: { increment: (s) => { s.value += 1; } } });
        export const counterActions = counterSlice.actions;
        export const store = configureStore({ reducer: { counter: counterSlice.reducer } });
      `,
      "src/Panel.tsx": `
        import { useThemeStore, store, counterActions } from "./stores";
        export function Panel() {
          const theme = useThemeStore((s) => s.theme);
          return <button onClick={() => store.dispatch(counterActions.increment())}>{theme}</button>;
        }
        // Plain arrow consts must not mint zustand "stores".
        export const Widget = () => {
          const theme = useThemeStore((s) => s.theme);
          const options = { theme };
          return <div>{theme}{options.theme}</div>;
        };
      `,
    });
    const { contracts, links } = scanProject(root);
    const zustand = contracts.filter((c) => c.framework === "zustand");
    expect(zustand.map((c) => c.id)).toEqual(["store::zustand::useThemeStore"]);
    expect(contracts.map((c) => c.id)).not.toContain("store::zustand::Widget");
    expect(
      links.filter(
        (l) => l.contract_id === "store::rtk::counter/increment" && l.direction === "write",
      ),
    ).toHaveLength(1);
  });
});

describe("extractZustandAndJotai", () => {
  it("unwraps middleware and curried create calls", () => {
    const ast = parseSource(`
      import { create } from "zustand";
      import { devtools } from "zustand/middleware";
      export const useCounter = create(devtools((set) => ({
        count: 0,
        theme: "light",
        inc: () => set((s) => ({ count: s.count + 1 })),
      })));
    `);
    expect(ast).not.toBeNull();
    if (ast === null) {
      return;
    }
    const { defs } = extractZustandAndJotai(ast);
    expect(defs).toHaveLength(1);
    expect(defs[0]).toMatchObject({
      framework: "zustand",
      kind: "store",
      qualifiedName: "useCounter",
    });
    expect(defs[0]?.stateKeys).toEqual(expect.arrayContaining(["count", "theme"]));
    expect(defs[0]?.actionKeys).toEqual(["inc"]);
  });
});

describe("StoreScanner zustand", () => {
  it("persists the store contract and cross-file read/write links", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { zustand: "^5.0.0" },
      }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        interface ThemeState {
          theme: string;
          count: number;
          inc: () => void;
        }
        export const useThemeStore = create<ThemeState>()((set) => ({
          theme: "light",
          count: 0,
          inc: () => set((s) => ({ count: s.count + 1 })),
        }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Panel() {
          const theme = useThemeStore((s) => s.theme);
          const { inc } = useThemeStore();
          inc();
          return theme;
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    expect(contracts.map((c) => c.id)).toContain("store::zustand::useThemeStore");
    const contract = contracts.find((c) => c.id === "store::zustand::useThemeStore");
    expect(contract?.kind).toBe("store");
    const data = JSON.parse(contract?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(expect.arrayContaining(["theme", "count"]));
    const reads = links.filter(
      (l) => l.contract_id === "store::zustand::useThemeStore" && l.direction === "read",
    );
    const writes = links.filter(
      (l) => l.contract_id === "store::zustand::useThemeStore" && l.direction === "write",
    );
    expect(reads.length).toBeGreaterThanOrEqual(1);
    expect(writes.length).toBeGreaterThanOrEqual(1);
  });
});

describe("StoreScanner rtk", () => {
  it("persists slice/action/store contracts and dispatch/selector links", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: {
          "@reduxjs/toolkit": "^2.0.0",
          "react-redux": "^9.0.0",
        },
      }),
      "src/counterSlice.ts": `
        import { createSlice } from "@reduxjs/toolkit";
        export const counterSlice = createSlice({
          name: "counter",
          initialState: { value: 0 },
          reducers: {
            increment: (state) => { state.value += 1; },
            setTo: (state, action) => { state.value = action.payload; },
          },
        });
      `,
      "src/store.ts": `
        import { configureStore } from "@reduxjs/toolkit";
        import { counterSlice } from "./counterSlice";
        export const store = configureStore({
          reducer: { counter: counterSlice.reducer },
        });
      `,
      "src/Panel.tsx": `
        import { useSelector, useDispatch } from "react-redux";
        import { counterSlice } from "./counterSlice";
        export function Panel() {
          const value = useSelector((s) => s.counter.value);
          const dispatch = useDispatch();
          dispatch(counterSlice.actions.increment());
          return value;
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    const ids = contracts.map((c) => c.id);
    expect(ids).toContain("store::rtk::counter");
    expect(ids).toContain("store::rtk::counter/increment");
    expect(ids).toContain("store::rtk::store");
    const write = links.find(
      (l) => l.contract_id === "store::rtk::counter/increment" && l.direction === "write",
    );
    expect(write).toBeDefined();
    const read = links.find(
      (l) => l.direction === "read" && l.key === "value",
    );
    expect(read).toBeDefined();
  });
});

describe("StoreScanner jotai", () => {
  it("persists atom contracts and hook read/write links", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { jotai: "^2.0.0" },
      }),
      "src/atoms.ts": `
        import { atom } from "jotai";
        export const countAtom = atom(0);
        export const themeAtom = atom("light");
      `,
      "src/Panel.tsx": `
        import { useAtomValue, useSetAtom } from "jotai";
        import { countAtom } from "./atoms";
        export function Panel() {
          const count = useAtomValue(countAtom);
          const setCount = useSetAtom(countAtom);
          setCount((c) => c + 1);
          return count;
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    const ids = contracts.map((c) => c.id);
    expect(ids).toContain("store::jotai::countAtom");
    expect(ids).toContain("store::jotai::themeAtom");
    expect(
      links.some(
        (l) => l.contract_id === "store::jotai::countAtom" && l.direction === "read",
      ),
    ).toBe(true);
    expect(
      links.some(
        (l) => l.contract_id === "store::jotai::countAtom" && l.direction === "write",
      ),
    ).toBe(true);
  });
});

describe("StoreScanner legacy redux", () => {
  it("persists the combined store and connect() read links", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4.0.0", "react-redux": "^7.0.0" },
      }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        function counterReducer(state = { value: 0 }, action) {
          return state;
        }
        export const rootReducer = combineReducers({ counter: counterReducer });
      `,
      "src/Connected.tsx": `
        import { connect } from "react-redux";
        function Panel({ value }) {
          return value;
        }
        export const ConnectedPanel = connect((state) => ({
          value: state.counter.value,
        }))(Panel);
      `,
    });
    const { contracts, links } = scanProject(root);
    expect(contracts.map((c) => c.id)).toContain("store::redux::rootReducer");
    expect(
      links.some(
        (l) => l.contract_id === "store::redux::rootReducer" && l.direction === "read",
      ),
    ).toBe(true);
  });

  it("resolves named mapStateToProps/mapDispatchToProps functions", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4.0.0", "react-redux": "^7.0.0" },
      }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        function counterReducer(state = { value: 0 }, action) {
          return state;
        }
        export const rootReducer = combineReducers({ counter: counterReducer });
      `,
      "src/Connected.tsx": `
        import { connect } from "react-redux";
        import { bindActionCreators } from "redux";
        function Panel({ value }) {
          return value;
        }
        function mapStateToProps(state) {
          return { value: state.counter.value };
        }
        function increment() {
          return { type: "INC" };
        }
        function mapDispatchToProps(dispatch) {
          return { actions: bindActionCreators({ increment }, dispatch) };
        }
        export default connect(mapStateToProps, mapDispatchToProps)(Panel);
      `,
    });
    const { contracts, links } = scanProject(root);
    expect(contracts.map((c) => c.id)).toContain("store::redux::rootReducer");
    expect(
      links.some(
        (l) => l.contract_id === "store::redux::rootReducer" && l.direction === "read",
      ),
    ).toBe(true);
  });
});
