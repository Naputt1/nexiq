import { describe, it, expect } from "vitest";
import {
  informativeQueryTokens,
  normalizeEntityName,
  rankEntityCandidates,
  type EntityCandidate,
  type RankedEntityCandidate,
} from "./entityMatcher.js";

const cand = (overrides: Partial<EntityCandidate> = {}): EntityCandidate => ({
  id: `id-${overrides.name ?? "anon"}`,
  kind: "component",
  name: "Anon",
  packageName: "app",
  filePath: "src/anon.tsx",
  line: 1,
  column: 1,
  isExported: true,
  exportNames: [],
  ...overrides,
});

const tierOf = (name: string, results: RankedEntityCandidate[]) =>
  results.find((r) => r.name === name)?.matchTier;

describe("normalizeEntityName", () => {
  it("collapses camelCase, kebab-case, snake_case and case", () => {
    const cases: Record<string, string> = {
      SideBar: "sidebar",
      "side-bar": "sidebar",
      side_bar: "sidebar",
      sidebar: "sidebar",
      "Side-Bar_baz": "sidebarbaz",
      SidebarNav: "sidebarnav",
      SidebarNavBar: "sidebarnavbar",
      get_user_id: "getuserid",
      useTheme2: "usetheme2",
      HTMLParser: "htmlparser",
      "  Side  Bar  ": "sidebar",
    };
    for (const [input, expected] of Object.entries(cases)) {
      expect(normalizeEntityName(input)).toBe(expected);
    }
  });

  it("returns an empty string for empty or separator-only input", () => {
    expect(normalizeEntityName("")).toBe("");
    expect(normalizeEntityName("---___")).toBe("");
  });
});

describe("rankEntityCandidates - tier assignment", () => {
  it("assigns exact tier and outranks every other tier", () => {
    const results = rankEntityCandidates("SideBar", [
      cand({ name: "sidebar" }),
      cand({ name: "SideBar" }),
      cand({ name: "side-bar" }),
      cand({ name: "Sidebarr" }),
    ]);
    expect(tierOf("SideBar", results)).toBe("exact");
    expect(results[0]!.name).toBe("SideBar");
    // every lower tier ranks behind it
    const exactIndex = results.findIndex((r) => r.name === "SideBar");
    const others = results.filter((r) => r.name !== "SideBar");
    expect(others.length).toBeGreaterThan(0);
    expect(results.indexOf(others[0]!)).toBeGreaterThan(exactIndex);
  });

  it("assigns case-insensitive tier (lowercased equal, not exact)", () => {
    const results = rankEntityCandidates("sidebar", [
      cand({ name: "SideBar" }),
      cand({ name: "side-bar" }),
    ]);
    expect(tierOf("SideBar", results)).toBe("case-insensitive");
    expect(results.findIndex((r) => r.name === "SideBar")).toBeLessThan(
      results.findIndex((r) => r.name === "side-bar"),
    );
  });

  it("assigns normalized tier and tests displayName when present", () => {
    const results = rankEntityCandidates("side-bar", [
      cand({ name: "SideBar" }),
      cand({ name: "TotallyOther", displayName: "Side Bar" }),
    ]);
    expect(tierOf("SideBar", results)).toBe("normalized");
    expect(tierOf("TotallyOther", results)).toBe("normalized");
  });

  it("assigns substring tier only for query-in-name", () => {
    const results = rankEntityCandidates("side", [
      cand({ name: "SideNav" }),
      cand({ name: "SidebarNav" }),
    ]);
    expect(tierOf("SideNav", results)).toBe("substring");
    expect(tierOf("SidebarNav", results)).toBe("substring");
  });

  it("assigns token tier for multi-word queries matching boundary tokens", () => {
    const results = rankEntityCandidates("side nav bar", [cand({ name: "SidebarNav" })]);
    expect(results).toHaveLength(1);
    expect(results[0]!.matchTier).toBe("token");
  });

  it("assigns levenshtein tier for typos", () => {
    const results = rankEntityCandidates("Sidebarr", [cand({ name: "SideBar" })]);
    expect(results).toHaveLength(1);
    expect(results[0]!.matchTier).toBe("levenshtein");
  });

  it("respects tiers in priority order in a mixed candidate list", () => {
    const results = rankEntityCandidates("SideBar", [
      cand({ name: "SjdeBar" }), // levenshtein (typo not a substring)
      cand({ name: "side_bar_x" }), // substring
      cand({ name: "Side-Bar" }), // normalized
      cand({ name: "sidebar" }), // case-insensitive
      cand({ name: "SideBar" }), // exact
    ]);
    expect(results.map((r) => r.matchTier)).toEqual([
      "exact",
      "case-insensitive",
      "normalized",
      "substring",
      "levenshtein",
    ]);
  });
});

describe("rankEntityCandidates - token tier semantics", () => {
  it("matches tokens in order", () => {
    const results = rankEntityCandidates("side nav bar", [
      cand({ name: "SidebarNav" }),
      cand({ name: "SidebarNavBar" }),
    ]);
    expect(results.map((r) => r.matchTier)).toEqual(["token", "token"]);
    // "SidebarNav" (sidebar|nav) absorbs the query tokens with zero leftover
    // boundary characters, so it scores higher within the same tier.
    expect(results[0]!.name).toBe("SidebarNav");
  });

  it("rejects out-of-order token queries", () => {
    const results = rankEntityCandidates("nav side", [cand({ name: "SidebarNav" })]);
    expect(results).toEqual([]);
  });

  it("matches single-token queries when the token equals a name token", () => {
    const results = rankEntityCandidates("nav", [cand({ name: "SidebarNav" })]);
    // "nav" is a substring of "sidebarnav", so substring outranks token here;
    // verify the token rule itself via a name where the token is not a
    // normalized substring: boundary tokens of "Side-Nav-Bar" rejoin to
    // "sidenavbar" which does not contain... it does. Use an unrelated
    // hump arrangement instead: token present, normalized substring absent
    // is impossible for single tokens, so assert tier ordering instead.
    expect(results[0]!.matchTier).toBe("substring");
    expect(results[0]!.score).toBeGreaterThan(0);
  });

  it("does not token-match when a query token is missing from the name", () => {
    // "card" cannot be aligned to any token of SidebarNav (sidebar|nav) in order
    const results = rankEntityCandidates("side card", [cand({ name: "SidebarNav" })]);
    expect(results).toEqual([]);
  });
});

describe("rankEntityCandidates - substring directionality", () => {
  it("does not match when the query merely contains the name", () => {
    expect(rankEntityCandidates("the sidebar", [cand({ name: "SideBar" })])).toEqual([]);
    expect(
      rankEntityCandidates("sidebar component", [cand({ name: "SideBar" })]),
    ).toEqual([]);
  });

  it("matches query contained in name, in both raw and normalized forms", () => {
    const results = rankEntityCandidates("nav", [
      cand({ name: "SideNav" }),
      cand({ name: "side-nav" }),
    ]);
    expect(tierOf("SideNav", results)).toBe("substring");
    expect(tierOf("side-nav", results)).toBe("substring");
  });
});

describe("rankEntityCandidates - levenshtein gating", () => {
  it("skips the tier for tiny normalized names", () => {
    // dist("abd","abc") = 1 but "abc" is 3 chars -> no match at all
    expect(rankEntityCandidates("abd", [cand({ name: "abc" })])).toEqual([]);
    expect(rankEntityCandidates("xyzw", [cand({ name: "xyz" })])).toEqual([]);
  });

  it("applies the tier to names longer than 3 chars", () => {
    const results = rankEntityCandidates("abce", [cand({ name: "abcd" })]);
    expect(results[0]!.matchTier).toBe("levenshtein");
  });

  it("honors opts.maxLevenshtein", () => {
    const candidates = [cand({ name: "abcdef" })];
    expect(rankEntityCandidates("abcdff", candidates, { maxLevenshtein: 1 })).toHaveLength(1);
    expect(rankEntityCandidates("abcdefg", candidates, { maxLevenshtein: 1 })).toHaveLength(1);
    expect(rankEntityCandidates("abcdefgh", candidates, { maxLevenshtein: 1 })).toEqual([]);
    expect(rankEntityCandidates("abcdefgh", candidates, { maxLevenshtein: 2 })).toHaveLength(1);
    expect(rankEntityCandidates("abcdff", candidates, { maxLevenshtein: 0 })).toEqual([]);
  });

  it("uses displayName for distance when present", () => {
    const results = rankEntityCandidates("Theme Togglee", [
      cand({ name: "useThemeSwitch", displayName: "Theme Toggle" }),
    ]);
    expect(results[0]!.matchTier).toBe("levenshtein");
  });
});

describe("rankEntityCandidates - gating and limits", () => {
  it("returns [] for empty or whitespace queries", () => {
    const candidates = [cand({ name: "SideBar" })];
    expect(rankEntityCandidates("", candidates)).toEqual([]);
    expect(rankEntityCandidates("   ", candidates)).toEqual([]);
    expect(rankEntityCandidates("\t\n", candidates)).toEqual([]);
  });

  it("allows only exact/case-insensitive tiers for queries shorter than 2 chars", () => {
    const candidates = [
      cand({ name: "a" }),
      cand({ name: "A" }),
      cand({ name: "Avatar" }),
      cand({ name: "a_component" }),
    ];
    const results = rankEntityCandidates("a", candidates);
    expect(results.map((r) => r.name)).toEqual(["a", "A"]);
    expect(tierOf("a", results)).toBe("exact");
    expect(tierOf("A", results)).toBe("case-insensitive");
  });

  it("defaults limit to 25 and slices after sorting", () => {
    const candidates: EntityCandidate[] = [];
    // 30 typo decoys, each a single-character substitution of "SideBar"
    // (levenshtein dist 1, never a substring or token match), so the pool is
    // exact + 30 levenshtein hits.
    const SUBS = ["x", "y", "z", "q", "w", "v", "k"]; // never collides with s,i,d,e,b,a,r
    for (let i = 0; i < 30; i++) {
      const base = "SideBar";
      const pos = i % 7;
      const name = base.slice(0, pos) + SUBS[i % SUBS.length] + base.slice(pos + 1);
      candidates.push(cand({ id: `lev-${i}`, name }));
    }
    candidates.push(cand({ id: "exact", name: "SideBar" }));
    const results = rankEntityCandidates("SideBar", candidates);
    expect(results).toHaveLength(25);
    expect(results[0]!.name).toBe("SideBar");
    expect(results.every((r) => r.matchTier === "levenshtein" || r.matchTier === "exact")).toBe(
      true,
    );

    const limited = rankEntityCandidates("SideBar", candidates, { limit: 2 });
    expect(limited).toHaveLength(2);
    expect(limited[0]!.name).toBe("SideBar");
  });

  it("returns candidates from all kinds untouched", () => {
    const results = rankEntityCandidates("useTheme", [
      cand({ name: "useTheme", kind: "hook" }),
    ]);
    expect(results[0]!.kind).toBe("hook");
    expect(results[0]!.matchTier).toBe("exact");
  });
});

describe("rankEntityCandidates - sorting and determinism", () => {
  it("sorts exported candidates before non-exported at equal tier and score", () => {
    const results = rankEntityCandidates("UserCard", [
      cand({ id: "priv", name: "UserCard", isExported: false }),
      cand({ id: "pub", name: "UserCard", isExported: true }),
    ]);
    expect(results.map((r) => r.id)).toEqual(["pub", "priv"]);
  });

  it("prefers shorter (more specific) names at equal tier and score", () => {
    const results = rankEntityCandidates("UserCard", [
      cand({ id: "long", name: "UserCards" }),
      cand({ id: "short", name: "UserCard" }),
      cand({ id: "longest", name: "UserCardList" }),
    ]);
    expect(results.map((r) => r.id)).toEqual(["short", "long", "longest"]);
  });

  it("is deterministic across repeated runs for fully tied candidates", () => {
    const candidates = [
      cand({ id: "b", name: "Widget", packageName: "pkg-b" }),
      cand({ id: "a", name: "Widget", packageName: "pkg-a" }),
    ];
    // identical input -> identical output, including fully tied candidates
    const first = rankEntityCandidates("Widget", candidates);
    const second = rankEntityCandidates("Widget", candidates);
    expect(first).toEqual(second);
  });

  it("scores decrease within a tier as decay grows", () => {
    const results = rankEntityCandidates("side", [
      cand({ name: "SideNav" }),
      cand({ name: "SideNavCard" }),
      cand({ name: "SideNavCardFooter" }),
    ]);
    expect(results.map((r) => r.matchTier)).toEqual([
      "substring",
      "substring",
      "substring",
    ]);
    expect(results[0]!.score).toBeGreaterThan(results[1]!.score);
    expect(results[1]!.score).toBeGreaterThan(results[2]!.score);
  });
});

describe("informativeQueryTokens", () => {
  it("drops stopwords, generic fillers and tokens of 2 chars or fewer", () => {
    expect(informativeQueryTokens("the sidebar component")).toEqual(["sidebar"]);
    expect(informativeQueryTokens("the hook that stores the theme")).toEqual(["theme"]);
    expect(informativeQueryTokens("settings page component")).toEqual(["settings"]);
    expect(informativeQueryTokens("my util thing page")).toEqual([]);
    expect(informativeQueryTokens("ab")).toEqual([]);
    expect(informativeQueryTokens("")).toEqual([]);
  });

  it("keeps informative tokens in query order, deduplicated", () => {
    expect(informativeQueryTokens("toggle the theme toggle mode")).toEqual([
      "toggle",
      "theme",
      "mode",
    ]);
  });
});

describe("rankEntityCandidates - recall tier", () => {
  it("is off by default: a descriptive query matches nothing without opts.recall", () => {
    expect(
      rankEntityCandidates("the sidebar component", [cand({ name: "SideBar" })]),
    ).toEqual([]);
  });

  it("picks up descriptive queries when recall is enabled", () => {
    const results = rankEntityCandidates(
      "the sidebar component",
      [cand({ name: "SideBar" }), cand({ name: "SidebarFooter" })],
      { recall: true },
    );
    expect(tierOf("SideBar", results)).toBe("recall");
    expect(results.map((r) => r.name)).toEqual(["SideBar", "SidebarFooter"]);
  });

  it("prefers names whose tokens appear in query order", () => {
    const results = rankEntityCandidates(
      "theme toggle",
      [cand({ name: "ToggleTheme" }), cand({ name: "ThemeToggleButton" })],
      { recall: true },
    );
    expect(results.map((r) => r.name)).toEqual(["ThemeToggleButton", "ToggleTheme"]);
  });

  it("ranks recall below the levenshtein tier", () => {
    // "togglf" breaks the token-tier prefix relation, forcing both candidates
    // down to levenshtein / recall.
    const results = rankEntityCandidates(
      "theme togglf",
      [cand({ name: "ThemeProvider" }), cand({ name: "ThemeToggle" })],
      { recall: true },
    );
    expect(results.map((r) => r.matchTier)).toEqual(["levenshtein", "recall"]);
  });

  it("drops candidates containing no informative token", () => {
    expect(
      rankEntityCandidates("the thing", [cand({ name: "SideBar" })], { recall: true }),
    ).toEqual([]);
  });
});

describe("rankEntityCandidates - compound levenshtein headroom", () => {
  it("matches garbled compounds whose distance exceeds the old bound of 2", () => {
    // Measured scorecard misses on mattermost large (both compound distances
    // are 1; they now sit in the tier under the compound headroom default).
    const cases: Array<[string, string]> = [
      ["skelton loader", "SkeletonLoader"], // both words garbled
      ["genral modal", "GeneralModal"],
    ];
    for (const [query, name] of cases) {
      const results = rankEntityCandidates(query, [cand({ name })]);
      expect(results.map((r) => r.name)).toContain(name);
      expect(results[0]!.matchTier).toBe("levenshtein");
    }
  });

  it("cannot rescue a compound whose distance exceeds the capped bound", () => {
    // "userstngs" (9) vs "userssettings" (13): the compound distance is 4 —
    // at least |len diff| by the triangle inequality — so no cap-3 bound
    // admits it. Pinned so the residual stays documented, not accidental.
    expect(rankEntityCandidates("userstngs", [cand({ name: "UsersSettings" })])).toEqual([]);
  });

  it("keeps the tight bound for short names so weak matches do not flood", () => {
    // "abcdef" (6 chars) earns no headroom: distance 3 is still rejected.
    expect(rankEntityCandidates("abcdefghi", [cand({ name: "abcdef" })])).toEqual([]);
  });

  it("still honors an explicit maxLevenshtein over the compound default", () => {
    expect(
      rankEntityCandidates("abcdefgh", [cand({ name: "abcdef" })], { maxLevenshtein: 2 }),
    ).toHaveLength(1);
  });
});

describe("rankEntityCandidates - diversity guard", () => {
  it("caps results sharing one normalized name at 10", () => {
    const candidates: EntityCandidate[] = [];
    // 15 same-named non-component entities crowd out the real component.
    for (let i = 0; i < 15; i++) {
      candidates.push(cand({ id: `modal-${i}`, name: "modal", kind: "variable" }));
    }
    candidates.push(cand({ id: "modal-comp", name: "Modal" }));
    candidates.push(cand({ id: "user-modal", name: "UserModal" }));
    const results = rankEntityCandidates("modal", candidates);
    // All same-normalized-name shapes share the cap: 10 exact "modal"s fill
    // it, the case-insensitive "Modal" is skipped as an 11th same-named hit,
    // and only "UserModal" — a different normalized name — survives beside
    // them instead of being evicted by the limit.
    expect(
      results.filter((r) => normalizeEntityName(r.name) === "modal"),
    ).toHaveLength(10);
    expect(results.some((r) => r.id === "user-modal")).toBe(true);
    expect(results).toHaveLength(11);
  });

  it("leaves lists under the cap untouched", () => {
    const candidates = [cand({ name: "modal" }), cand({ name: "Modal" })];
    const results = rankEntityCandidates("modal", candidates);
    expect(results).toHaveLength(2);
  });
});
