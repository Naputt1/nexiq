import { describe, expect, it } from "vitest";
import {
  buildUrlPath,
  dirUrlSegment,
  mergeLazyFiles,
  parseRouteFileName,
} from "../src/paths.js";

describe("parseRouteFileName", () => {
  it("classifies root, index and directory layout files", () => {
    expect(parseRouteFileName("__root.tsx")).toMatchObject({
      kind: "root",
      segments: [],
      isLazy: false,
    });
    expect(parseRouteFileName("index.tsx")).toMatchObject({
      kind: "index",
      segments: [],
      isLazy: false,
    });
    expect(parseRouteFileName("route.tsx")).toMatchObject({
      kind: "dirLayout",
      segments: [],
      isLazy: false,
    });
  });

  it("maps leaf names to URL segments with $ params and dot nesting", () => {
    expect(parseRouteFileName("about.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["about"],
      layoutName: null,
      isLazy: false,
    });
    expect(parseRouteFileName("$postId.tsx")).toMatchObject({
      kind: "leaf",
      segments: [":postId"],
      isLazy: false,
    });
    expect(parseRouteFileName("$postId.edit.tsx")).toMatchObject({
      kind: "leaf",
      segments: [":postId", "edit"],
      isLazy: false,
    });
    expect(parseRouteFileName("blog.$year.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["blog", ":year"],
      isLazy: false,
    });
  });

  it("marks underscore layouts and lazy variants", () => {
    expect(parseRouteFileName("_pathless.tsx")).toMatchObject({
      kind: "pathless",
      layoutName: "pathless",
      isLazy: false,
    });
    expect(parseRouteFileName("_layout.lazy.tsx")).toMatchObject({
      kind: "pathless",
      layoutName: "layout",
      isLazy: true,
    });
    expect(parseRouteFileName("profile.lazy.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["profile"],
      isLazy: true,
    });
    expect(parseRouteFileName("index.lazy.tsx")).toMatchObject({
      kind: "index",
      isLazy: true,
    });
    expect(parseRouteFileName("route.lazy.tsx")).toMatchObject({
      kind: "dirLayout",
      isLazy: true,
    });
  });

  it("collapses trailing dot-notation index and route segments", () => {
    expect(parseRouteFileName("posts.index.tsx")).toMatchObject({
      kind: "index",
      segments: ["posts"],
      isLazy: false,
    });
    expect(parseRouteFileName("posts.$postId.index.tsx")).toMatchObject({
      kind: "index",
      segments: ["posts", ":postId"],
    });
    expect(parseRouteFileName("posts.index.lazy.tsx")).toMatchObject({
      kind: "index",
      segments: ["posts"],
      isLazy: true,
    });
    expect(parseRouteFileName("posts.route.tsx")).toMatchObject({
      kind: "dirLayout",
      segments: ["posts"],
    });
    expect(parseRouteFileName("dashboard.invoices.route.tsx")).toMatchObject(
      {
        kind: "dirLayout",
        segments: ["dashboard", "invoices"],
      },
    );
  });

  it("binds dot-notation leaves to their underscore pathless parent", () => {
    expect(parseRouteFileName("_auth.profile.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["profile"],
      pathlessParentName: "auth",
    });
    expect(parseRouteFileName("_pathlessLayout.route-a.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["route-a"],
      pathlessParentName: "pathlessLayout",
    });
    expect(parseRouteFileName("about.tsx")).toMatchObject({
      pathlessParentName: null,
    });
  });

  it("drops (group) segments and rejects dash-prefixed segments", () => {
    expect(parseRouteFileName("(group).settings.tsx")).toMatchObject({
      kind: "leaf",
      segments: ["settings"],
    });
    expect(parseRouteFileName("-hidden.tsx")).toBeNull();
    expect(parseRouteFileName("posts.-drafts.tsx")).toBeNull();
  });

  it("rejects non-source files and TanStack-nonexistent conventions", () => {
    expect(parseRouteFileName("styles.css")).toBeNull();
    expect(parseRouteFileName("utils.tsx.css")).toBeNull();
    expect(parseRouteFileName("readme.md")).toBeNull();
    expect(parseRouteFileName("noextension")).toBeNull();
    expect(parseRouteFileName("loading.tsx")).toBeNull();
    expect(parseRouteFileName("error.tsx")).toBeNull();
    expect(parseRouteFileName("loading.lazy.tsx")).toBeNull();
  });
});

describe("mergeLazyFiles", () => {
  it("prefers the non-lazy twin and flags the merged slot lazy", () => {
    const merged = mergeLazyFiles([
      parseRouteFileName("users.lazy.tsx")!,
      parseRouteFileName("users.tsx")!,
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({
      kind: "leaf",
      segments: ["users"],
      isLazy: false,
      lazy: true,
    });
  });

  it("keeps lazy-only slots flagged lazy", () => {
    const merged = mergeLazyFiles([parseRouteFileName("profile.lazy.tsx")!]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ segments: ["profile"], lazy: true });
  });

  it("keeps dot-notation layout and index slots distinct", () => {
    const merged = mergeLazyFiles([
      parseRouteFileName("posts.route.tsx")!,
      parseRouteFileName("posts.route.lazy.tsx")!,
      parseRouteFileName("posts.index.tsx")!,
      parseRouteFileName("dashboard.invoices.route.tsx")!,
    ]);
    expect(merged).toHaveLength(3);
    expect(
      merged.find(
        (file) =>
          file.kind === "dirLayout" && file.segments.join("/") === "posts",
      ),
    ).toMatchObject({ isLazy: false, lazy: true });
    expect(
      merged.find((file) => file.kind === "index"),
    ).toMatchObject({ segments: ["posts"], lazy: false });
  });

  it("merges independent slots separately and is order independent", () => {
    const forward = mergeLazyFiles([
      parseRouteFileName("index.tsx")!,
      parseRouteFileName("index.lazy.tsx")!,
      parseRouteFileName("_side.tsx")!,
      parseRouteFileName("_side.lazy.tsx")!,
      parseRouteFileName("posts.tsx")!,
    ]);
    const backward = mergeLazyFiles([
      parseRouteFileName("posts.tsx")!,
      parseRouteFileName("_side.lazy.tsx")!,
      parseRouteFileName("_side.tsx")!,
      parseRouteFileName("index.lazy.tsx")!,
      parseRouteFileName("index.tsx")!,
    ]);
    const shape = (files: ReturnType<typeof mergeLazyFiles>) =>
      files.map((file) => ({
        kind: file.kind,
        layoutName: file.layoutName,
        segments: file.segments,
        lazy: file.lazy,
      }));
    expect(shape(forward)).toEqual(shape(backward));
    expect(shape(forward)).toEqual([
      { kind: "pathless", layoutName: "side", segments: [], lazy: true },
      { kind: "index", layoutName: null, segments: [], lazy: true },
      { kind: "leaf", layoutName: null, segments: ["posts"], lazy: false },
    ]);
  });
});

describe("dirUrlSegment", () => {
  it("passes static names through, converts $ params and hides _ groups", () => {
    expect(dirUrlSegment("dashboard")).toBe("dashboard");
    expect(dirUrlSegment("$postId")).toBe(":postId");
    expect(dirUrlSegment("_pathless")).toBeNull();
    expect(dirUrlSegment("_layout")).toBeNull();
    expect(dirUrlSegment("(group)")).toBeNull();
    expect(dirUrlSegment("(this-folder-is-not-in-the-url)")).toBeNull();
  });
});

describe("buildUrlPath", () => {
  it("normalizes joined segments", () => {
    expect(buildUrlPath([])).toBe("/");
    expect(buildUrlPath(["dashboard", "settings"])).toBe("/dashboard/settings");
    expect(buildUrlPath(["posts", ":postId"])).toBe("/posts/:postId");
  });
});

describe("bare $ splat (#299)", () => {
  it("maps a bare $ file segment to the catch-all", () => {
    expect(parseRouteFileName("$.tsx")?.segments).toEqual(["*"]);
    expect(parseRouteFileName("posts.$.tsx")?.segments).toEqual(["posts", "*"]);
  });

  it("maps a bare $ directory to the catch-all segment", () => {
    expect(dirUrlSegment("$")).toBe("*");
  });
});
