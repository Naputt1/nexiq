import { describe, expect, it } from "vitest";
import {
  extractHttpConsumers,
  findWrappedHttpCall,
} from "../src/httpConsumers.js";
import { parseSource } from "../src/scannerUtils.js";

function parse(source: string) {
  const ast = parseSource(source);
  if (ast === null) {
    throw new Error("parse failed");
  }
  return ast;
}

describe("extractHttpConsumers", () => {
  it("finds fetch calls with literal and template urls", () => {
    const hits = extractHttpConsumers(
      parse(`
        fetch("/health");
        fetch(\`/users/\${id}\`, { method: "post" });
        fetch(someDynamicUrl);
      `),
    );
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ method: "GET", url: "/health", clientKind: "fetch" });
    expect(hits[1]).toMatchObject({ method: "POST", url: "/users/${id}" });
    expect(hits[2]?.url).toBeNull();
  });

  it("resolves string-concatenated urls with placeholders", () => {
    const hits = extractHttpConsumers(
      parse(`
        const BASE = "/api";
        fetch("/api/v1/users/" + id);
        fetch(BASE + "/health");
        fetch("/a/" + props.id + "/b");
      `),
    );
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ url: "/api/v1/users/${id}" });
    expect(hits[1]).toMatchObject({ url: "/api/health" });
    expect(hits[2]).toMatchObject({ url: "/a/${param}/b" });
  });

  it("resolves const-bound urls and fetch aliases", () => {
    const hits = extractHttpConsumers(
      parse(`
        const myFetch = fetch;
        const USERS_URL = "/users";
        myFetch(USERS_URL);
      `),
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ url: "/users", clientName: "myFetch" });
  });

  it("finds axios verbs, config objects, and instances with baseURL", () => {
    const hits = extractHttpConsumers(
      parse(`
        import axios from "axios";
        const api = axios.create({ baseURL: "https://api.example.com/v1" });
        axios.get("/plain");
        axios({ url: "/direct", method: "put" });
        api.post("/users", payload);
        api.request({ url: "/thing", method: "delete" });
      `),
    );
    expect(hits).toHaveLength(4);
    expect(hits[0]).toMatchObject({ method: "GET", url: "/plain", clientKind: "axios" });
    expect(hits[1]).toMatchObject({ method: "PUT", url: "/direct", clientKind: "axios" });
    expect(hits[2]).toMatchObject({
      method: "POST",
      url: "/users",
      clientKind: "axios-instance",
      baseURL: "https://api.example.com/v1",
    });
    expect(hits[3]).toMatchObject({ method: "DELETE", url: "/thing", clientKind: "axios-instance" });
  });

  it("finds openapi-fetch clients and imported custom clients", () => {
    const hits = extractHttpConsumers(
      parse(`
        import { createClient } from "openapi-fetch";
        import { api } from "./api";
        const client = createClient();
        client.GET("/pets");
        api.get("/custom");
      `),
    );
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({ method: "GET", url: "/pets", clientKind: "openapi-fetch" });
    expect(hits[1]).toMatchObject({ method: "GET", url: "/custom", clientKind: "custom" });
  });

  it("ignores member verbs on non-imported locals", () => {
    const hits = extractHttpConsumers(
      parse(`
        const cache = new Map();
        cache.get("/users");
        store.delete("/users");
      `),
    );
    expect(hits).toHaveLength(0);
  });
});

describe("findWrappedHttpCall", () => {
  it("inlines one wrapper hop and reports depth", () => {
    const found = findWrappedHttpCall(
      parse(`
        import { api } from "./api";
        export function getUser(id) { return api.get("/users/" + id); }
        export function loadUser(id) { return getUser(id); }
      `),
      "loadUser",
    );
    // Concat urls resolve with the unknown operand as a ${name} placeholder.
    expect(found).not.toBeNull();
    expect(found?.depth).toBe(1);
    expect(found?.hit.method).toBe("GET");
    expect(found?.hit.url).toBe("/users/${id}");
    expect(found?.hit.clientKind).toBe("custom");
  });

  it("resolves the innermost hit through two hops", () => {
    const found = findWrappedHttpCall(
      parse(`
        async function inner() { return fetch("/deep"); }
        function middle() { return inner(); }
        export function outer() { return middle(); }
      `),
      "outer",
    );
    expect(found?.depth).toBe(2);
    expect(found?.hit.url).toBe("/deep");
  });

  it("returns null past the depth cap and for unknown functions", () => {
    const ast = parse(`
      async function a() { return fetch("/x"); }
      function b() { return a(); }
      function c() { return b(); }
      function d() { return c(); }
    `);
    expect(findWrappedHttpCall(ast, "d", 2)).toBeNull();
    expect(findWrappedHttpCall(ast, "nope")).toBeNull();
  });
});

describe("consumer url fidelity (review fixes)", () => {
  it("splices known string vars in templates verbatim instead of ${literal}", () => {
    const hits = extractHttpConsumers(
      parse(`
        const BASE = "/api";
        fetch(\`\${BASE}/users\`);
      `),
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.url).toBe("/api/users");
  });

  it("resolves an axios instance baseURL bound via a string variable", () => {
    const hits = extractHttpConsumers(
      parse(`
        import axios from "axios";
        const API_BASE = "/api/v1";
        const api = axios.create({ baseURL: API_BASE });
        api.get("/users");
      `),
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ url: "/users", baseURL: "/api/v1" });
  });
});
