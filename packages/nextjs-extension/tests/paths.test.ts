import { describe, expect, it } from "vitest";
import {
  buildRouteData,
  buildUrlPath,
  classifyRouteFile,
  classifyRouteKind,
  findDefaultExportName,
  parseSegment,
  pickRouteFiles,
} from "../src/paths.js";

describe("parseSegment", () => {
  it("treats plain folder names as static URL segments", () => {
    expect(parseSegment("users")).toEqual({
      name: "users",
      kind: "static",
      urlSegment: "users",
      paramName: null,
      isGroup: false,
      isSlot: false,
    });
  });

  it("classifies dynamic, catch-all and optional catch-all folders", () => {
    const dynamic = parseSegment("[slug]");
    expect(dynamic.kind).toBe("dynamic");
    expect(dynamic.urlSegment).toBe("[slug]");
    expect(dynamic.paramName).toBe("slug");

    const catchAll = parseSegment("[...path]");
    expect(catchAll.kind).toBe("catch-all");
    expect(catchAll.paramName).toBe("path");

    const optional = parseSegment("[[...slug]]");
    expect(optional.kind).toBe("optional-catch-all");
    expect(optional.paramName).toBe("slug");
  });

  it("marks group and slot folders as URL-invisible", () => {
    const group = parseSegment("(marketing)");
    expect(group.kind).toBe("invisible");
    expect(group.isGroup).toBe(true);
    expect(group.isSlot).toBe(false);
    expect(group.urlSegment).toBeNull();

    const slot = parseSegment("@cta");
    expect(slot.kind).toBe("invisible");
    expect(slot.isSlot).toBe(true);
    expect(slot.isGroup).toBe(false);
    expect(slot.urlSegment).toBeNull();
  });

  it("falls back to static for degenerate names", () => {
    expect(parseSegment("(").kind).toBe("static");
    expect(parseSegment("()").kind).toBe("static");
    expect(parseSegment("@").kind).toBe("static");
    expect(parseSegment("[[...]]").kind).toBe("static");
  });
});

describe("classifyRouteKind", () => {
  it("starts static and upgrades through the dynamic kinds", () => {
    expect(classifyRouteKind([])).toBe("static");
    expect(classifyRouteKind([parseSegment("blog")])).toBe("static");
    expect(
      classifyRouteKind([parseSegment("blog"), parseSegment("[slug]")]),
    ).toBe("dynamic");
    expect(
      classifyRouteKind([parseSegment("docs"), parseSegment("[...path]")]),
    ).toBe("catch-all");
    expect(classifyRouteKind([parseSegment("[[...slug]]")])).toBe(
      "optional-catch-all",
    );
    expect(
      classifyRouteKind([parseSegment("a"), parseSegment("[x]"), parseSegment("b")]),
    ).toBe("dynamic");
  });
});

describe("buildUrlPath", () => {
  it("joins URL-visible segments and skips groups and slots", () => {
    expect(buildUrlPath([])).toBe("/");
    expect(buildUrlPath([parseSegment("blog")])).toBe("/blog");
    expect(
      buildUrlPath([
        parseSegment("(marketing)"),
        parseSegment("about"),
        parseSegment("@cta"),
        parseSegment("[slug]"),
      ]),
    ).toBe("/about/[slug]");
  });
});

describe("buildRouteData", () => {
  it("collects static names, dynamic params, groups and slots", () => {
    const segments = [
      parseSegment("(marketing)"),
      parseSegment("shop"),
      parseSegment("[[...slug]]"),
    ];
    const data = buildRouteData(segments, ["marketing"], [], ["route-flag"]);
    expect(data).toEqual({
      fullPath: "/shop/[[...slug]]",
      segmentNames: ["shop"],
      dynamicParams: ["slug"],
      hasParams: true,
      groupNames: ["marketing"],
      flags: ["route-flag"],
    });
  });

  it("omits optional fields when empty", () => {
    const data = buildRouteData([parseSegment("about")], [], []);
    expect(data).toEqual({
      fullPath: "/about",
      segmentNames: ["about"],
      dynamicParams: [],
      hasParams: false,
    });
    expect("groupNames" in data).toBe(false);
    expect("parallelSlots" in data).toBe(false);
    expect("flags" in data).toBe(false);
  });
});

describe("classifyRouteFile", () => {
  it("maps special file names to route types", () => {
    expect(classifyRouteFile("page.tsx")).toBe("page");
    expect(classifyRouteFile("layout.tsx")).toBe("layout");
    expect(classifyRouteFile("loading.tsx")).toBe("loading");
    expect(classifyRouteFile("error.tsx")).toBe("error");
    expect(classifyRouteFile("not-found.tsx")).toBe("not-found");
    expect(classifyRouteFile("template.tsx")).toBe("template");
    expect(classifyRouteFile("route.ts")).toBe("route");
    expect(classifyRouteFile("default.tsx")).toBe("default");
    expect(classifyRouteFile("page.jsx")).toBe("page");
    expect(classifyRouteFile("route.js")).toBe("route");
    expect(classifyRouteFile("page.ts")).toBe("page");
  });

  it("rejects non-special and non-source files", () => {
    expect(classifyRouteFile("utils.ts")).toBeNull();
    expect(classifyRouteFile("page.css")).toBeNull();
    expect(classifyRouteFile("page")).toBeNull();
    expect(classifyRouteFile(".page")).toBeNull();
    expect(classifyRouteFile("page.md")).toBeNull();
  });
});

describe("pickRouteFiles", () => {
  it("keeps one file per type with extension precedence", () => {
    expect(
      pickRouteFiles([
        "page.js",
        "page.tsx",
        "layout.jsx",
        "layout.ts",
        "route.ts",
        "utils.tsx",
        "loading.tsx",
      ]),
    ).toEqual([
      { fileName: "page.tsx", routeType: "page" },
      { fileName: "layout.ts", routeType: "layout" },
      { fileName: "route.ts", routeType: "route" },
      { fileName: "loading.tsx", routeType: "loading" },
    ]);
  });

  it("is deterministic regardless of input order", () => {
    const a = pickRouteFiles(["page.tsx", "page.js"]);
    const b = pickRouteFiles(["page.js", "page.tsx"]);
    expect(a).toEqual(b);
    expect(a[0]?.fileName).toBe("page.tsx");
  });
});

describe("findDefaultExportName", () => {
  it("resolves named default declarations", () => {
    expect(
      findDefaultExportName("export default function Page() {}"),
    ).toBe("Page");
    expect(
      findDefaultExportName("export default async function Page() {}"),
    ).toBe("Page");
    expect(
      findDefaultExportName("export default class Page {}"),
    ).toBe("Page");
    expect(
      findDefaultExportName("const Page = () => null;\nexport default Page;"),
    ).toBe("Page");
    expect(findDefaultExportName("const Page = () => null;\nexport default Page\n")).toBe(
      "Page",
    );
  });

  it("returns null for anonymous or absent default exports", () => {
    expect(findDefaultExportName("export default function () {}")).toBeNull();
    expect(findDefaultExportName("export default () => null")).toBeNull();
    expect(findDefaultExportName('export default "page"')).toBeNull();
    expect(findDefaultExportName("export default HomePage()")).toBeNull();
    expect(findDefaultExportName("export default { a: 1 }")).toBeNull();
    expect(findDefaultExportName("export const Page = 1")).toBeNull();
    expect(findDefaultExportName("")).toBeNull();
  });
});
