import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_NEGATIVE_VERIFICATION_CALLS,
  buildSystemPrompt,
  resolveDeclaredSubProjects,
  sanitizeSubProject,
  sanitizeToolArgs,
} from "./steering.js";
import type { QueryClass } from "./types.js";

const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexiq-steering-"));
  tempDirs.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const fullPath = path.join(root, relative);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }
  return root;
}

function packageJson(name: string, workspaces?: unknown): string {
  return JSON.stringify({ name, ...(workspaces ? { workspaces } : {}) });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildSystemPrompt", () => {
  const projectRoot = "/corpus/large";
  const queryClasses: QueryClass[] = [
    "renderer-discovery",
    "prop-origin",
    "impact",
    "dead-code",
  ];

  it("states the negative-answer bail-out rule for every query class and arm", () => {
    for (const queryClass of queryClasses) {
      for (const steer of [false, true]) {
        const prompt = buildSystemPrompt({
          projectRoot,
          extractor:
            queryClass === "dead-code"
              ? "unusedExportFiles"
              : queryClass === "impact"
                ? "impactFiles"
                : "definitionFiles",
          steer,
          declaredSubProjects: [],
        });
        expect(prompt).toContain("NEGATIVE ANSWERS");
        expect(prompt).toContain('answer {"answer": []} immediately');
        expect(prompt).toContain(
          `at most ${MAX_NEGATIVE_VERIFICATION_CALLS} more verification tool calls`,
        );
        expect(prompt).toContain('searched and found nothing');
        expect(prompt).toContain("does not cover a tool that failed");
      }
    }
  });

  it("lists the declared package roots and forbids undeclared ones", () => {
    const prompt = buildSystemPrompt({
      projectRoot,
      extractor: "definitionFiles",
      steer: true,
      declaredSubProjects: ["packages/client", "packages/components"],
    });
    expect(prompt).toContain(
      "Declared workspace package roots: packages/client, packages/components.",
    );
    expect(prompt).toContain("Never pass a value outside that list.");
    expect(prompt).toContain("Path");
  });

  it("forbids subProject entirely when the corpus declares none", () => {
    const prompt = buildSystemPrompt({
      projectRoot,
      extractor: "definitionFiles",
      steer: false,
      declaredSubProjects: [],
    });
    expect(prompt).toContain(
      "This project declares no workspace sub-projects, so never pass 'subProject'.",
    );
    expect(prompt).not.toContain("Declared workspace package roots");
  });

  it("adds the symmetric grep strategy only when grepSteer is set", () => {
    const base = {
      projectRoot,
      extractor: "definitionFiles" as const,
      steer: false,
      declaredSubProjects: [],
    };
    const plain = buildSystemPrompt(base);
    expect(plain).not.toContain("TARGETED SEARCH FIRST");
    const steered = buildSystemPrompt({ ...base, grepSteer: true });
    expect(steered).toContain("TARGETED SEARCH FIRST");
    expect(steered).not.toContain("GRAPH FIRST");
  });

  it("carries the skill call-budget rule in both steered arms, and only there", () => {
    const base = {
      projectRoot,
      extractor: "definitionFiles" as const,
      declaredSubProjects: [],
    };
    const plain = buildSystemPrompt({ ...base, steer: false });
    expect(plain).not.toContain("BUDGET YOUR CALLS");

    const graph = buildSystemPrompt({ ...base, steer: true });
    expect(graph).toContain("BUDGET YOUR CALLS");
    expect(graph).toContain("~6 calls");
    expect(graph).toContain("queries[]");
    expect(graph).toContain("get_task_context");
    expect(graph).toContain("do not chain into get_task_context/get_relations");
    // Impact precision: exclude non-shipped-source usages, prefer renders.
    expect(graph).toContain("pass exclude patterns to get_symbol_info");
    expect(graph).toContain("*.stories.*");
    expect(graph).toContain('kind "render"');

    const grep = buildSystemPrompt({ ...base, steer: false, grepSteer: true });
    expect(grep).toContain("BUDGET YOUR CALLS");
    expect(grep).toContain("~6 calls");
    expect(grep).not.toContain("get_task_context");
    expect(grep).not.toContain("queries[]");
    expect(grep).not.toContain("get_change_impact");
    expect(grep).not.toContain("*.stories.*");

    // Never-empty is arm-neutral (negative-answer rule ships always).
    for (const prompt of [plain, graph, grep]) {
      expect(prompt).toContain("uncertainty is not emptiness");
    }
    expect(plain).not.toContain("*.stories.*");

    // Commit-early guidance ships in both steered budget paragraphs.
    expect(graph).toContain("Commit early");
    expect(grep).toContain("Commit early");
    expect(plain).not.toContain("Commit early");
  });

  it("tells the agent not to guess barrel paths", () => {
    const prompt = buildSystemPrompt({
      projectRoot,
      extractor: "definitionFiles",
      steer: false,
      declaredSubProjects: [],
    });
    expect(prompt).toContain("do not guess a barrel path");
    expect(prompt).toContain("exactly as grep_search and list_directory return them");
  });
});

describe("resolveDeclaredSubProjects", () => {
  it("returns only package.json directories matched by the workflow globs", () => {
    const root = makeProject({
      "package.json": packageJson("corpus", ["packages/*"]),
      "packages/client/package.json": packageJson("@corpus/client"),
      "packages/types/package.json": packageJson("@corpus/types"),
      "packages/no-manifest/src/index.ts": "",
      "node_modules/ignored/package.json": packageJson("ignored"),
      ".hidden/ignored/package.json": packageJson("hidden"),
    });

    expect(resolveDeclaredSubProjects(root)).toEqual([
      "packages/client",
      "packages/types",
    ]);
  });

  it("supports the object form of the workspaces field", () => {
    const root = makeProject({
      "package.json": packageJson("corpus", { packages: ["apps/*"] }),
      "apps/web/package.json": packageJson("@corpus/web"),
    });

    expect(resolveDeclaredSubProjects(root)).toEqual(["apps/web"]);
  });

  it("prefers pnpm-workspace.yaml when present", () => {
    const root = makeProject({
      "package.json": packageJson("corpus", ["legacy/*"]),
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n  - apps/*\n",
      "packages/client/package.json": packageJson("@corpus/client"),
      "apps/web/package.json": packageJson("@corpus/web"),
      "legacy/old/package.json": packageJson("@corpus/old"),
    });

    expect(resolveDeclaredSubProjects(root)).toEqual([
      "apps/web",
      "packages/client",
    ]);
  });

  it("returns an empty list when the corpus declares no workspaces", () => {
    const root = makeProject({
      "package.json": packageJson("corpus"),
      "packages/client/package.json": packageJson("@corpus/client"),
    });

    expect(resolveDeclaredSubProjects(root)).toEqual([]);
  });

  it("returns an empty list for a missing package.json", () => {
    const root = makeProject({ "src/index.ts": "" });
    expect(resolveDeclaredSubProjects(root)).toEqual([]);
  });
});

describe("sanitizeSubProject", () => {
  const declared = ["packages/client"];

  it("drops invented values such as the measured webapp guess", () => {
    expect(sanitizeSubProject("webapp", declared)).toBeUndefined();
    expect(sanitizeSubProject("mattermost-webapp", declared)).toBeUndefined();
  });

  it("canonicalizes declared values from relative, absolute and slash forms", () => {
    expect(sanitizeSubProject("packages/client", declared)).toBe("packages/client");
    expect(sanitizeSubProject("/packages/client/", declared)).toBe(
      "packages/client",
    );
    expect(sanitizeSubProject("/corpus/large/packages/client", declared)).toBe(
      "packages/client",
    );
    expect(sanitizeSubProject("packages\\client", declared)).toBe(
      "packages/client",
    );
  });

  it("drops non-string and empty values", () => {
    expect(sanitizeSubProject(undefined, declared)).toBeUndefined();
    expect(sanitizeSubProject(42, declared)).toBeUndefined();
    expect(sanitizeSubProject("   ", declared)).toBeUndefined();
  });
});

describe("sanitizeToolArgs", () => {
  it("removes an undeclared subProject and keeps the other arguments", () => {
    expect(
      sanitizeToolArgs(
        { subProject: "webapp", filePath: "packages/client/src/index.ts" },
        ["packages/client"],
      ),
    ).toEqual({ filePath: "packages/client/src/index.ts" });
  });

  it("canonicalizes a declared subProject", () => {
    expect(
      sanitizeToolArgs({ subProject: "/packages/client/" }, ["packages/client"]),
    ).toEqual({ subProject: "packages/client" });
  });

  it("leaves calls without subProject untouched", () => {
    const args = { projectPath: "/corpus/large", pattern: "WebSocketMessage" };
    expect(sanitizeToolArgs(args, ["packages/client"])).toEqual(args);
  });
});
