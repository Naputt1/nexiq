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
    expect(zustand.map((c) => c.id)).toEqual([
      "store::zustand::/src/stores.ts#useThemeStore",
    ]);
    expect(contracts.some((c) => c.id.includes("Widget"))).toBe(false);
    expect(
      links.filter(
        (l) =>
          l.contract_id === "store::rtk::/src/stores.ts#counter/increment" &&
          l.direction === "write",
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
    expect(contracts.map((c) => c.id)).toContain("store::zustand::/src/themeStore.ts#useThemeStore");
    const contract = contracts.find((c) => c.id === "store::zustand::/src/themeStore.ts#useThemeStore");
    expect(contract?.kind).toBe("store");
    const data = JSON.parse(contract?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(expect.arrayContaining(["theme", "count"]));
    const reads = links.filter(
      (l) => l.contract_id === "store::zustand::/src/themeStore.ts#useThemeStore" && l.direction === "read",
    );
    const writes = links.filter(
      (l) => l.contract_id === "store::zustand::/src/themeStore.ts#useThemeStore" && l.direction === "write",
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
    expect(ids).toContain("store::rtk::/src/counterSlice.ts#counter");
    expect(ids).toContain("store::rtk::/src/counterSlice.ts#counter/increment");
    expect(ids).toContain("store::rtk::/src/store.ts#store");
    const write = links.find(
      (l) =>
        l.contract_id === "store::rtk::/src/counterSlice.ts#counter/increment" &&
        l.direction === "write",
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
    expect(ids).toContain("store::jotai::/src/atoms.ts#countAtom");
    expect(ids).toContain("store::jotai::/src/atoms.ts#themeAtom");
    expect(
      links.some(
        (l) => l.contract_id === "store::jotai::/src/atoms.ts#countAtom" && l.direction === "read",
      ),
    ).toBe(true);
    expect(
      links.some(
        (l) => l.contract_id === "store::jotai::/src/atoms.ts#countAtom" && l.direction === "write",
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
    expect(contracts.map((c) => c.id)).toContain("store::redux::/src/reducers.ts#rootReducer");
    expect(
      links.some(
        (l) => l.contract_id === "store::redux::/src/reducers.ts#rootReducer" && l.direction === "read",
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
    expect(contracts.map((c) => c.id)).toContain("store::redux::/src/reducers.ts#rootReducer");
    expect(
      links.some(
        (l) => l.contract_id === "store::redux::/src/reducers.ts#rootReducer" && l.direction === "read",
      ),
    ).toBe(true);
  });
});

describe("StoreScanner review regressions", () => {
  it("keeps same-named stores in different files as distinct contracts (#313)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/aStore.ts": `
        import { create } from "zustand";
        export const useStore = create<{ a: number }>()(() => ({ a: 0 }));
      `,
      "src/bStore.ts": `
        import { create } from "zustand";
        export const useStore = create<{ b: number }>()(() => ({ b: 0 }));
      `,
      "src/PanelB.tsx": `
        import { useStore } from "./bStore";
        export function PanelB() {
          const b = useStore((s) => s.b);
          return b;
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    const zustand = contracts.filter((c) => c.framework === "zustand");
    expect(zustand).toHaveLength(2);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::zustand::/src/bStore.ts#useStore" &&
          l.direction === "read",
      ),
    ).toBe(true);
    expect(
      links.some((l) => l.contract_id === "store::zustand::/src/aStore.ts#useStore"),
    ).toBe(false);
  });

  it("resolves a destructured action invoked before its binding (#316)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ count: number; inc: () => void }>()((set) => ({
          count: 0,
          inc: () => set((s) => ({ count: s.count + 1 })),
        }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Panel() {
          const run = () => inc();
          const { inc } = useThemeStore();
          return run;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::zustand::/src/themeStore.ts#useThemeStore" &&
          l.direction === "write",
      ),
    ).toBe(true);
  });

  it("does not emit a jotai write for useSetAtom without a setter call (#317)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { jotai: "^2.0.0" },
      }),
      "src/atoms.ts": `
        import { atom } from "jotai";
        export const countAtom = atom(0);
      `,
      "src/Panel.tsx": `
        import { useSetAtom } from "jotai";
        import { countAtom } from "./atoms";
        export function Panel() {
          const setCount = useSetAtom(countAtom);
          return setCount;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::jotai::/src/atoms.ts#countAtom" &&
          l.direction === "write",
      ),
    ).toBe(false);
  });

  it("resolves RTK namespace imports and single-reducer stores (#317)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2.0.0" },
      }),
      "src/store.ts": `
        import * as rtk from "@reduxjs/toolkit";
        const counterSlice = rtk.createSlice({
          name: "counter",
          initialState: { value: 0 },
          reducers: { increment: (state) => { state.value += 1; } },
        });
        export const store = rtk.configureStore({ reducer: counterSlice.reducer });
      `,
    });
    const { contracts } = scanProject(root);
    expect(contracts.map((c) => c.id)).toContain("store::rtk::/src/store.ts#counter");
    const store = contracts.find(
      (c) => c.id === "store::rtk::/src/store.ts#store",
    );
    expect(store).toBeDefined();
    const data = JSON.parse(store?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.slices).toEqual(["counter"]);
  });

  it("resolves same-file slice actions aliases (#315)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2.0.0", "react-redux": "^9.0.0" },
      }),
      "src/features.ts": `
        import { createSlice, configureStore } from "@reduxjs/toolkit";
        import { useDispatch } from "react-redux";
        const counterSlice = createSlice({
          name: "counter",
          initialState: { value: 0 },
          reducers: { increment: (state) => { state.value += 1; } },
        });
        const counterActions = counterSlice.actions;
        export const store = configureStore({ reducer: { counter: counterSlice.reducer } });
        export function Panel() {
          const dispatch = useDispatch();
          dispatch(counterActions.increment());
          return null;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::rtk::/src/features.ts#counter/increment" &&
          l.direction === "write",
      ),
    ).toBe(true);
  });

  it("ignores useSelector without a react-redux import (#316)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2.0.0" },
      }),
      "src/store.ts": `
        import { createSlice, configureStore } from "@reduxjs/toolkit";
        const counterSlice = createSlice({
          name: "counter",
          initialState: { value: 0 },
          reducers: { increment: (state) => { state.value += 1; } },
        });
        export const store = configureStore({ reducer: { counter: counterSlice.reducer } });
      `,
      "src/Panel.tsx": `
        const useSelector = (fn) => fn({ counter: { value: 0 } });
        export function Panel() {
          const value = useSelector((s) => s.counter.value);
          return value;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "read")).toHaveLength(0);
  });

  it("attributes connect reads to the unique owning store only (#314)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4.0.0", "react-redux": "^7.0.0" },
      }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        function entitiesReducer(state = {}, action) { return state; }
        function rhsReducer(state = {}, action) { return state; }
        export const mainReducer = combineReducers({ entities: entitiesReducer });
        export const rhsRootReducer = combineReducers({ rhs: rhsReducer });
      `,
      "src/Connected.tsx": `
        import { connect } from "react-redux";
        function Panel({ x }) { return x; }
        function mapStateToProps(state) {
          return { x: state.rhs.x };
        }
        export default connect(mapStateToProps)(Panel);
      `,
    });
    const { contracts, links } = scanProject(root);
    const ids = contracts.map((c) => c.id);
    expect(ids).toContain("store::redux::/src/reducers.ts#mainReducer");
    expect(ids).toContain("store::redux::/src/reducers.ts#rhsRootReducer");
    const reads = links.filter((l) => l.direction === "read");
    expect(reads).toHaveLength(1);
    expect(reads[0]?.contract_id).toBe("store::redux::/src/reducers.ts#rhsRootReducer");
  });

  it("emits connect writes through dispatch(creator()) (#315)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4.0.0", "react-redux": "^7.0.0" },
      }),
      "src/reducers.ts": `
        import { combineReducers, createAction } from "redux";
        export const increment = createAction("counter/increment");
        function counterReducer(state = { value: 0 }, action) { return state; }
        export const rootReducer = combineReducers({ counter: counterReducer });
      `,
      "src/Connected.tsx": `
        import { connect } from "react-redux";
        import { increment } from "./reducers";
        function Panel({ inc }) { return inc; }
        function mapStateToProps(state) {
          return { value: state.counter.value };
        }
        function mapDispatchToProps(dispatch) {
          return { inc: () => dispatch(increment()) };
        }
        export default connect(mapStateToProps, mapDispatchToProps)(Panel);
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::redux::/src/reducers.ts#counter/increment" &&
          l.direction === "write",
      ),
    ).toBe(true);
  });

  it("resolves zustand create(sliceInitializer) with spread keys (#316)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        const base = { theme: "light" };
        const themeSlice = (set) => ({
          ...base,
          toggle: () => set({ theme: "dark" }),
        });
        export const useThemeStore = create(themeSlice);
      `,
    });
    const { contracts } = scanProject(root);
    const contract = contracts.find(
      (c) => c.id === "store::zustand::/src/themeStore.ts#useThemeStore",
    );
    expect(contract).toBeDefined();
    const data = JSON.parse(contract?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(expect.arrayContaining(["theme", "toggle"]));
    expect(data.actionKeys).toEqual(["toggle"]);
  });

  it("attributes writes to the enclosing scope's store (#318)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/storeA.ts": `
        import { create } from "zustand";
        export const useAStore = create<{ count: number; inc: () => void }>()((set) => ({ count: 0, inc: () => set({ count: 1 }) }));
      `,
      "src/storeB.ts": `
        import { create } from "zustand";
        export const useBStore = create<{ count: number; inc: () => void }>()((set) => ({ count: 0, inc: () => set({ count: 1 }) }));
      `,
      "src/Panel.tsx": `
        import { useAStore } from "./storeA";
        import { useBStore } from "./storeB";
        export function PanelA() { const inc = useAStore((s) => s.inc); return () => inc(); }
        export function PanelB() { const inc = useBStore((s) => s.inc); return () => inc(); }
      `,
    });
    const { links } = scanProject(root);
    const writes = links.filter(
      (l) => l.key === "inc" && l.direction === "write",
    );
    expect(writes.map((w) => w.contract_id).sort()).toEqual([
      "store::zustand::/src/storeA.ts#useAStore",
      "store::zustand::/src/storeB.ts#useBStore",
    ]);
  });

  it("does not cross-attribute same-named jotai setters (#318)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { jotai: "^2" } }),
      "src/atoms.ts": `
        import { atom } from "jotai";
        export const countAtom = atom(0);
        export const themeAtom = atom("light");
      `,
      "src/Panel.tsx": `
        import { useSetAtom } from "jotai";
        import { countAtom, themeAtom } from "./atoms";
        export function IncButton() { const set = useSetAtom(countAtom); return () => set(1); }
        export function ThemeButton() { const set = useSetAtom(themeAtom); return () => set("dark"); }
      `,
    });
    const { links } = scanProject(root);
    const writes = links.filter((l) => l.direction === "write");
    expect(writes.map((w) => w.contract_id).sort()).toEqual([
      "store::jotai::/src/atoms.ts#countAtom",
      "store::jotai::/src/atoms.ts#themeAtom",
    ]);
  });

  it("mints hand-written legacy creators and resolves connect writes (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4", "react-redux": "^8" },
      }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        export const increment = () => ({ type: "INC" });
        export function counter(state = 0, action) { return action.type === "INC" ? state + 1 : state; }
        export const rootReducer = combineReducers({ counter });
      `,
      "src/Connected.tsx": `
        import { connect } from "react-redux";
        import { increment } from "./reducers";
        function mapState(state) { return { count: state.counter }; }
        function mapDispatch(dispatch) { return { inc: () => dispatch(increment()) }; }
        export function Widget({ inc }) { return inc; }
        export const Connected = connect(mapState, mapDispatch)(Widget);
      `,
    });
    const { contracts, links } = scanProject(root);
    expect(
      contracts.some((c) => c.id === "store::redux::/src/reducers.ts#INC"),
    ).toBe(true);
    expect(
      links.some(
        (l) =>
          l.direction === "write" &&
          l.contract_id === "store::redux::/src/reducers.ts#INC",
      ),
    ).toBe(true);
  });

  it("resolves dispatch of destructured slice actions (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2", "react-redux": "^9" },
      }),
      "src/counterSlice.ts": `
        import { createSlice } from "@reduxjs/toolkit";
        export const counterSlice = createSlice({ name: "counter", initialState: { value: 0 }, reducers: { increment: (s) => { s.value += 1; } } });
      `,
      "src/Panel.tsx": `
        import { useDispatch } from "react-redux";
        import { counterSlice } from "./counterSlice";
        export function Panel() {
          const { dispatch } = useDispatch();
          const { increment } = counterSlice.actions;
          return () => dispatch(increment());
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id ===
            "store::rtk::/src/counterSlice.ts#counter/increment" &&
          l.direction === "write",
      ),
    ).toBe(true);
  });

  it("resolves zustand create(factory()) initializers (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        const makeSlice = () => (set) => ({ theme: "light", toggle: () => set({ theme: "dark" }) });
        export const useThemeStore = create(makeSlice());
      `,
    });
    const { contracts } = scanProject(root);
    const contract = contracts.find(
      (c) => c.id === "store::zustand::/src/themeStore.ts#useThemeStore",
    );
    expect(contract).toBeDefined();
    const data = JSON.parse(contract?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(expect.arrayContaining(["theme", "toggle"]));
  });

  it("resolves zustand namespace create calls (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import * as Zustand from "zustand";
        export const useThemeStore = Zustand.create<{ theme: string }>()(() => ({ theme: "light" }));
      `,
    });
    const { contracts } = scanProject(root);
    expect(
      contracts.some(
        (c) => c.id === "store::zustand::/src/themeStore.ts#useThemeStore",
      ),
    ).toBe(true);
  });

  it("links useAtomValue over an atomFamily call (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { jotai: "^2" } }),
      "src/atoms.ts": `
        import { atomFamily } from "jotai/utils";
        import { atom } from "jotai";
        export const userAtom = atomFamily((id) => atom({ id }));
      `,
      "src/Panel.tsx": `
        import { useAtomValue } from "jotai";
        import { userAtom } from "./atoms";
        export function Panel() { const u = useAtomValue(userAtom(1)); return u; }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.contract_id === "store::jotai::/src/atoms.ts#userAtom" &&
          l.direction === "read",
      ),
    ).toBe(true);
  });

  it("treats getState().action() as a write, not a read (#319)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ theme: string; toggle: () => void }>()((set) => ({ theme: "light", toggle: () => set({ theme: "dark" }) }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function run() { return useThemeStore.getState().toggle(); }
      `,
    });
    const { links } = scanProject(root);
    const toggleLinks = links.filter((l) => l.key === "toggle");
    expect(toggleLinks.filter((l) => l.direction === "write")).toHaveLength(1);
    expect(toggleLinks.filter((l) => l.direction === "read")).toHaveLength(0);
  });

  it("attributes writes per block scope; block bindings do not leak (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/storeA.ts": `
        import { create } from "zustand";
        export const useAStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/storeB.ts": `
        import { create } from "zustand";
        export const useBStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useAStore } from "./storeA";
        import { useBStore } from "./storeB";
        export function Comp({ flag }) {
          if (flag) { const inc = useAStore((s) => s.inc); inc(); }
          else { const inc = useBStore((s) => s.inc); inc(); }
        }
        export function AfterBlock() {
          { const inc = useAStore((s) => s.inc); }
          inc();
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    const ids = contracts.map((c) => c.id as string);
    expect(ids).toHaveLength(2);
    const writes = links.filter((l) => l.direction === "write");
    expect(writes).toHaveLength(2);
    for (const id of ids) {
      expect(
        writes.filter((w) => w.contract_id === id),
        id,
      ).toHaveLength(1);
    }
  });

  it("does not attribute calls to shadowed parameters/locals (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Comp() {
          const inc = useThemeStore((s) => s.inc);
          function child(inc) { inc(); }
          function local() { let inc = () => {}; inc(); }
          return () => inc();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(1);
  });

  it("collects keys from block-nested conditional returns (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/stores.ts": `
        import { create } from "zustand";
        const base = { count: 0 };
        function makeSlice(flag) {
          if (flag) { return { ...base, inc: () => {} }; }
          return { ...base, reset: () => {} };
        }
        export const useStore = create(makeSlice(true));
      `,
    });
    const { contracts } = scanProject(root);
    const store = contracts.find(
      (c) => c.id === "store::zustand::/src/stores.ts#useStore",
    );
    expect(store).toBeDefined();
    const data = JSON.parse(store?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(
      expect.arrayContaining(["count", "inc", "reset"]),
    );
  });

  it("resolves useSetAtom(family(id)) setters (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { jotai: "^2" } }),
      "src/atoms.ts": `
        import { atom } from "jotai";
        import { atomFamily } from "jotai/utils";
        export const userAtom = atomFamily((id) => atom({ id }));
      `,
      "src/Panel.tsx": `
        import { useSetAtom } from "jotai";
        import { userAtom } from "./atoms";
        export function Panel() {
          const set = useSetAtom(userAtom(2));
          return () => set({ id: 2 });
        }
      `,
    });
    const { links } = scanProject(root);
    const write = links.find((l) => l.direction === "write");
    expect(write?.contract_id).toBe("store::jotai::/src/atoms.ts#userAtom");
  });

  it("does not mint unexported uncorroborated creator helpers (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { redux: "^4" } }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        export const trackClick = () => ({ type: "CLICK" });
        function counter(state = 0, action) {
          switch (action.type) {
            default: return state;
          }
        }
        export const rootReducer = combineReducers({ counter });
      `,
    });
    const { contracts } = scanProject(root);
    const ids = contracts.map((c) => c.id as string);
    expect(ids.some((id) => id.endsWith("#CLICK"))).toBe(false);
    expect(ids).toContain("store::redux::/src/reducers.ts#rootReducer");
  });

  it("emits writes for optional-chained action calls (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ reset: () => void }>()(() => ({ reset: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Panel() {
          const reset = useThemeStore((s) => s.reset);
          return () => reset?.();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(1);
  });

  it("does not attribute dispatch calls to a shadowed dispatch parameter (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2", "react-redux": "^9" },
      }),
      "src/counterSlice.ts": `
        import { createSlice } from "@reduxjs/toolkit";
        export const counterSlice = createSlice({
          name: "counter",
          initialState: { value: 0 },
          reducers: { increment: (s) => { s.value += 1; } },
        });
      `,
      "src/Panel.tsx": `
        import { useDispatch } from "react-redux";
        import { counterSlice } from "./counterSlice";
        export function Panel() {
          const dispatch = useDispatch();
          function helper(dispatch) { dispatch(counterSlice.actions.increment()); }
          return () => dispatch(counterSlice.actions.increment());
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.filter(
        (l) =>
          l.direction === "write" && l.contract_id.includes("increment"),
      ),
    ).toHaveLength(1);
  });

  it("does not attribute catch-parameter calls to an outer store binding (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Comp() {
          const inc = useThemeStore((s) => s.inc);
          try { mayThrow(); } catch (inc) { inc(); }
          return inc;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(0);
  });

  it("treats var bindings as function-scoped shadows (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Comp() {
          const inc = useThemeStore((s) => s.inc);
          function h(flag) { if (flag) { var inc = () => {}; } inc(); }
          return inc;
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(0);
  });

  it("suppresses the read for a called destructured action (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Panel() {
          const { inc } = useThemeStore();
          return () => inc();
        }
      `,
    });
    const { links } = scanProject(root);
    const incLinks = links.filter((l) => l.key === "inc");
    expect(incLinks.filter((l) => l.direction === "write")).toHaveLength(1);
    expect(incLinks.filter((l) => l.direction === "read")).toHaveLength(0);
  });

  it("stops attribution after reassignment to a non-store value (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Comp() {
          let inc = useThemeStore((s) => s.inc);
          function h() { inc = () => {}; }
          h();
          inc();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(0);
  });

  it("stops attribution on factory-call reassignment (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        function makeLocal() { return () => {}; }
        export function Comp() {
          let inc = useThemeStore((s) => s.inc);
          function h() { inc = makeLocal(); }
          h();
          inc();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(0);
  });

  it("stops attribution on destructuring reassignment (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Comp() {
          let inc = useThemeStore((s) => s.inc);
          function h() { [inc] = [() => {}]; }
          h();
          inc();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(0);
  });

  it("attributes selector-reassignment writes to the new store (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/storeA.ts": `
        import { create } from "zustand";
        export const useAStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/storeB.ts": `
        import { create } from "zustand";
        export const useBStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useAStore } from "./storeA";
        import { useBStore } from "./storeB";
        export function Comp() {
          let inc = useAStore((s) => s.inc);
          function h() { inc = useBStore((s) => s.inc); inc(); }
          h();
        }
      `,
    });
    const { links } = scanProject(root);
    const writes = links.filter((l) => l.direction === "write");
    expect(
      writes.filter(
        (l) => l.contract_id === "store::zustand::/src/storeA.ts#useAStore",
      ),
    ).toHaveLength(0);
    expect(
      writes.filter(
        (l) => l.contract_id === "store::zustand::/src/storeB.ts#useBStore",
      ),
    ).toHaveLength(1);
  });

  it("mints split-file legacy creators project-wide (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4", "react-redux": "^8" },
      }),
      "src/actions.js": `
        export const increment = () => ({ type: "INC" });
      `,
      "src/reducers.js": `
        import { combineReducers } from "redux";
        export function counter(state = 0, action) {
          switch (action.type) {
            case "INC": return state + 1;
            default: return state;
          }
        }
        export const rootReducer = combineReducers({ counter });
      `,
      "src/ui.tsx": `
        import { connect } from "react-redux";
        import { increment } from "./actions";
        function mapState(state) { return { count: state.counter }; }
        export function Widget() { return null; }
        export const Connected = connect(mapState, { increment })(Widget);
      `,
    });
    const { contracts, links } = scanProject(root);
    const creator = contracts.find(
      (c) => c.id === "store::redux::/src/actions.js#INC",
    );
    expect(creator).toBeDefined();
    expect(
      links.some(
        (l) =>
          l.direction === "write" &&
          l.contract_id === "store::redux::/src/actions.js#INC",
      ),
    ).toBe(true);
  });

  it("resolves same-file legacy dispatch to the creator contract (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2" },
      }),
      "src/store.ts": `
        import { configureStore } from "@reduxjs/toolkit";
        export const increment = () => ({ type: "INC" });
        export function counter(state = 0, action) { return action.type === "INC" ? state + 1 : state; }
        export const store = configureStore({ reducer: counter });
        store.dispatch(increment());
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.direction === "write" &&
          l.contract_id === "store::redux::/src/store.ts#INC",
      ),
    ).toBe(true);
  });

  it("attributes post-reassignment outer calls to the new store (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/storeA.ts": `
        import { create } from "zustand";
        export const useAStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/storeB.ts": `
        import { create } from "zustand";
        export const useBStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useAStore } from "./storeA";
        import { useBStore } from "./storeB";
        export function C() {
          let inc = useAStore((s) => s.inc);
          function h() { inc = useBStore((s) => s.inc); inc(); }
          h();
          inc();
        }
      `,
    });
    const { links } = scanProject(root);
    const writes = links.filter((l) => l.direction === "write");
    expect(
      writes.filter(
        (l) => l.contract_id === "store::zustand::/src/storeA.ts#useAStore",
      ),
    ).toHaveLength(0);
    expect(
      writes.filter(
        (l) => l.contract_id === "store::zustand::/src/storeB.ts#useBStore",
      ),
    ).toHaveLength(2);
  });

  it("resolves bare thunk dispatch to the thunk contract (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { "@reduxjs/toolkit": "^2", "react-redux": "^9" },
      }),
      "src/things.ts": `
        import { createAsyncThunk, configureStore } from "@reduxjs/toolkit";
        export const fetchThing = createAsyncThunk("thing/fetch", async () => 1);
        export const store = configureStore({ reducer: (s = {}) => s });
      `,
      "src/Panel.tsx": `
        import { useDispatch } from "react-redux";
        import { fetchThing } from "./things";
        export function Panel() {
          const dispatch = useDispatch();
          return () => dispatch(fetchThing());
        }
      `,
    });
    const { contracts, links } = scanProject(root);
    const thunk = contracts.find(
      (c) =>
        String(c.id).includes("fetchThing") ||
        String(c.name).includes("thing/fetch"),
    );
    expect(thunk).toBeDefined();
    expect(
      links.some(
        (l) => l.direction === "write" && l.contract_id === thunk?.id,
      ),
    ).toBe(true);
  });

  it("resolves legacy createStore dispatch receivers (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { redux: "^4" } }),
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        export const increment = () => ({ type: "INC" });
        export function counter(state = 0, action) { return action.type === "INC" ? state + 1 : state; }
        export const rootReducer = combineReducers({ counter });
      `,
      "src/store.ts": `
        import { createStore } from "redux";
        import { rootReducer } from "./reducers";
        import { increment } from "./reducers";
        export const store = createStore(rootReducer);
        store.dispatch(increment());
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.some(
        (l) =>
          l.direction === "write" &&
          l.contract_id === "store::redux::/src/reducers.ts#INC",
      ),
    ).toBe(true);
  });

  it("does not mint competing same-type creator candidates (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { redux: "^4" } }),
      "src/a.ts": `
        export const incA = () => ({ type: "INC" });
      `,
      "src/b.ts": `
        export const incB = () => ({ type: "INC" });
      `,
      "src/reducers.ts": `
        import { combineReducers } from "redux";
        export function counter(state = 0, action) {
          switch (action.type) {
            case "INC": return state + 1;
            default: return state;
          }
        }
        export const rootReducer = combineReducers({ counter });
      `,
    });
    const { contracts } = scanProject(root);
    expect(
      contracts.some((c) => String(c.id).endsWith("#INC")),
    ).toBe(false);
  });

  it("emits no keyless read for getState() assignment destructuring (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({ dependencies: { zustand: "^5" } }),
      "src/themeStore.ts": `
        import { create } from "zustand";
        export const useThemeStore = create<{ inc: () => void }>()(() => ({ inc: () => {} }));
      `,
      "src/Panel.tsx": `
        import { useThemeStore } from "./themeStore";
        export function Panel() {
          let inc;
          ({ inc } = useThemeStore.getState());
          return () => inc();
        }
      `,
    });
    const { links } = scanProject(root);
    expect(
      links.filter((l) => l.direction === "read" && l.key == null),
    ).toHaveLength(0);
    expect(links.filter((l) => l.direction === "write")).toHaveLength(1);
  });

  it("keeps root-key reads on the wrapped combineReducers store (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4", "react-redux": "^8" },
      }),
      "src/reducers.ts": `
        import { combineReducers, createStore } from "redux";
        export function mainReducer(state = { n: 0 }, action) { return state; }
        export const root = combineReducers({ main: mainReducer });
        export const store = createStore(root);
      `,
      "src/ui.tsx": `
        import { connect } from "react-redux";
        function mapState(state) { return { n: state.main.n }; }
        export function Widget() { return null; }
        export const Connected = connect(mapState)(Widget);
      `,
    });
    const { contracts, links } = scanProject(root);
    const ids = contracts.map((c) => c.id as string);
    expect(ids).toContain("store::redux::/src/reducers.ts#root");
    expect(ids).not.toContain("store::redux::/src/reducers.ts#store");
    expect(
      links.some(
        (l) =>
          l.direction === "read" &&
          l.contract_id === "store::redux::/src/reducers.ts#root",
      ),
    ).toBe(true);
  });

  it("mounts inline combineReducers keys on the createStore contract (#320)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^4", "react-redux": "^8" },
      }),
      "src/store.ts": `
        import { combineReducers, createStore } from "redux";
        export function mainReducer(state = { n: 0 }, action) { return state; }
        export const store = createStore(combineReducers({ main: mainReducer }));
      `,
      "src/ui.tsx": `
        import { connect } from "react-redux";
        function mapState(state) { return { n: state.main.n }; }
        export function Widget() { return null; }
        export const Connected = connect(mapState)(Widget);
      `,
    });
    const { contracts, links } = scanProject(root);
    const store = contracts.find(
      (c) => c.id === "store::redux::/src/store.ts#store",
    );
    expect(store).toBeDefined();
    const data = JSON.parse(store?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(["main"]);
    expect(
      links.some(
        (l) =>
          l.direction === "read" &&
          l.contract_id === "store::redux::/src/store.ts#store",
      ),
    ).toBe(true);
  });

  it("mints wrapper-factory stores with keys from the consumed reducer map (#322)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^5", "react-redux": "^9" },
      }),
      "src/reducers/index.ts": [
        'import views from "./views";',
        'import storage from "./storage";',
        "export default { views, storage };",
        "",
      ].join("\n"),
      "src/reducers/views.ts":
        "export default function views(s = {}) { return s; }\n",
      "src/reducers/storage.ts":
        "export default function storage(s = {}) { return s; }\n",
      "src/store/index.ts": [
        'import { createStore } from "redux";',
        'import appReducers from "../reducers";',
        "export default function configureStore() {",
        "  const store = createStore(appReducers);",
        "  return store;",
        "}",
        "",
      ].join("\n"),
      "src/main.ts": [
        'import configureStore from "./store";',
        "const store = configureStore();",
        "export default store;",
        "",
      ].join("\n"),
      "src/Panel.tsx": [
        'import { connect } from "react-redux";',
        "const mapState = (s: any) => ({ n: s.views.count });",
        "export const Panel = connect(mapState)(() => null);",
        "",
      ].join("\n"),
    });
    const { contracts, links } = scanProject(root);
    const factory = contracts.find(
      (c) => c.id === "store::redux::/src/main.ts#store",
    );
    expect(factory).toBeDefined();
    const data = JSON.parse(factory?.data_json ?? "{}") as Record<
      string,
      unknown
    >;
    expect(data.stateKeys).toEqual(["views", "storage"]);
    // The factory store is the unique mounted-key owner: the
    // connect read resolves onto it, not the consumed map.
    expect(
      links.some(
        (l) =>
          l.direction === "read" &&
          l.contract_id === "store::redux::/src/main.ts#store",
      ),
    ).toBe(true);
  });

  it("does not mint a factory store when the wrapper wraps a same-file combineReducers (#322)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^5" },
      }),
      "src/store.ts": [
        'import { combineReducers, createStore } from "redux";',
        "function counter(s = 0) { return s; }",
        "const root = combineReducers({ counter });",
        "function makeStore() { return createStore(root); }",
        "export const store = makeStore();",
        "",
      ].join("\n"),
    });
    const { contracts } = scanProject(root);
    const stores = contracts.filter((c) => c.kind === "store");
    expect(stores.map((c) => c.name)).toEqual(["root"]);
  });

  it("does not mint a store for a default-exported creator collection (#324)", () => {
    const root = makeProject({
      "package.json": JSON.stringify({
        dependencies: { redux: "^5" },
      }),
      "src/actions.ts": [
        "export function getChannel() { return { type: 'GET_CHANNEL' }; }",
        "const fetchUsers = () => ({ type: 'FETCH_USERS' });",
        "export default { getChannel, fetchUsers };",
        "",
      ].join("\n"),
      "src/reducers.ts": [
        'import { viewsReducer } from "./views";',
        'import { pluginsReducer } from "./plugins";',
        "export default { views: viewsReducer, plugins: pluginsReducer };",
        "",
      ].join("\n"),
      "src/views.ts": "export function viewsReducer(s = {}) { return s; }\n",
      "src/plugins.ts": "export function pluginsReducer(s = {}) { return s; }\n",
    });
    const { contracts } = scanProject(root);
    const stores = contracts.filter((c) => c.kind === "store");
    // Only the imported-reducer map mints; the creator collection does not.
    expect(stores.map((c) => c.id)).toEqual([
      expect.stringContaining("/src/reducers.ts#default"),
    ]);
    const map = stores[0] as (typeof stores)[number];
    const data = JSON.parse(map?.data_json ?? "{}") as Record<string, unknown>;
    expect(data.stateKeys).toEqual(["views", "plugins"]);
  });
});
