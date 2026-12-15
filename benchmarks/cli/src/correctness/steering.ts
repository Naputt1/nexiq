import fs from "node:fs";
import path from "node:path";
import type { ExtractorKind } from "./types.js";

/**
 * Prompt construction and sub-project validation for the agent layer.
 *
 * The agent can hallucinate `subProject` values ("webapp") that the opened
 * corpus never declares. The server then logs "Ignoring unknown subProject"
 * and has to re-resolve the workspace root, which costs a full analysis in the
 * worst case. The declared package roots come from the corpus manifests
 * (`pnpm-workspace.yaml` / `package.json` workspaces), the same declarations
 * the analyser uses — never a hardcoded list.
 */

/** Cap on extra tool calls once an answer already looks empty. */
export const MAX_NEGATIVE_VERIFICATION_CALLS = 5;

const MAX_WORKSPACE_SCAN_DEPTH = 4;

function answerShape(extractor: ExtractorKind): string {
  return extractor === "traceChain"
    ? 'an ordered JSON array of "Component@relative/path" strings, starting at the queried component and walking up the render tree'
    : "a JSON array of corpus-relative file paths";
}

// Graph-first steering (nexiq arm only): mirrors the shipped skill rules
// (docs/skills/nexiq-mcp.md) — graph before grep, plus the call-budget rule
// (batch lookups, one get_task_context, converge-or-fallback at ~6 calls).
// The correctness harness does not load the skill file itself, so the budget
// rule lives here too; keep both in sync. Gate it behind --steer so the
// effect can be A/B tested (legacy --no-steer maps to steer=off).
const GRAPH_STEERING = `

TOOL STRATEGY — GRAPH FIRST:
You have structured query tools over a pre-built React semantic graph. For questions about where a component is rendered, what renders it, where a prop comes from, what uses a symbol, or change impact: FIRST call the graph tools — get_component_hierarchy {componentName, depth} for renderer questions; trace_data_flow {componentName, fieldPath, maxDepth:5} for prop-origin questions; get_symbol_info {query, usages:true} for usage/impact questions; get_field_accesses {query, fieldPath} for prop access sites. For change-impact questions, call get_change_impact {projectPath, symbol or symbolId, maxDepth?} and read affected symbols with their distance/via; its completeness is always "partial", so treat the result as a starting set and grep for consumers it may have missed. For dead-export questions, call find_unused_exports {projectPath, includeTypes?, limit?, exclude?}. Each candidate carries an evidence object. When confidence is "high" and the evidence shows a declarationSite with zero incoming usages and no similarNames hit, the graph searched every analysed package — answer directly from those candidates without grep_search verification; that is negative evidence, not a deletion verdict. Verify only medium (barrel re-export) and low (default export, aliased imports) candidates with grep_search before reporting or deleting them. Do NOT pass packageName to scope this tool: it restricts the search to one package and silently hides candidates exported by other packages or the root — a file-prefix question (e.g. "exports under components/tours/") is answered by filtering the returned candidates' file paths, not by narrowing the search. If a scoped call returns an implausibly small candidate list for the question, re-run it without packageName/exclude once instead of falling back to manual grep. These return compact, precise answers; prefer them over grep_search/read_file.

Fall back to grep_search/read_file/run_shell_command when a graph tool returns an error or an answer that looks incomplete for the question — then combine both. A complete empty result is evidence that nothing matches, not a reason to fall back (see NEGATIVE ANSWERS). Do not re-verify a graph answer that already fully answers the question.

BUDGET YOUR CALLS: Every call re-sends the whole conversation, so iterate sparingly. Batch independent symbol lookups into ONE get_symbol_info call via queries[] instead of one call per symbol; for a discovery-plus-impact question prefer a single get_task_context over several single-symbol calls. If ~6 calls in the answer still is not converging, fall back to grep once, then answer with the best evidence instead of hunting further. For impact questions (get_change_impact), answer from that one bounded call — do not chain into get_task_context/get_relations per affected symbol. For usage/impact file lists, pass exclude patterns to get_symbol_info (e.g. ["*.stories.*", "**/__tests__/**", "**/fixtures/**", "**/docs/**", "**/examples/**", "**/codemods/**"]) and prefer usages with kind "render" in shipped source — stories, docs and examples reference components but usually are not files that would need changing. Commit early: secure a candidate answer within your first few calls, then refine it — if iterations run out mid-search you return nothing, and an imperfect list beats an empty one.`;

// Symmetric counterpart for the grep arm (--steer=both ablation): efficient
// text-search strategy, the grep-shaped equivalent of GRAPH_STEERING.
const GREP_STEERING = `

TOOL STRATEGY — TARGETED SEARCH FIRST:
For structural questions, search precisely instead of browsing: start with ONE grep_search for the exact symbol/component name (scoped to the plausible directory when known); from the hits, follow the import/export chain with read_file on only the files that define or re-export the symbol. For renderer questions, first find the component definition, then grep for its JSX usage (<Name) and for imports of it. For prop-origin questions, find where the component is rendered, then read that call site's props. Prefer a bounded grep_search over reading whole large files; when you must read_file, read only the line range that matters. Stop searching as soon as the evidence fully answers the question — do not re-verify with additional searches.

BUDGET YOUR CALLS: Every call re-sends the whole conversation, so iterate sparingly — if ~6 calls in the evidence still is not converging, answer with the best evidence you have instead of hunting with more search variants. Commit early: secure a candidate answer within your first few calls, then refine it — running out of iterations mid-search returns nothing; an imperfect list beats an empty one.`;

const PATH_RULE = `PATH STYLE:
'filePath'/'path' arguments are relative to the project root, exactly as grep_search and list_directory return them (a leading '/' is accepted). Do not prepend the project root, do not use '..', and do not guess a barrel path such as 'packages/<name>/src/index.ts': confirm the file with list_directory or grep_search before reading it.`;

function subProjectRule(declaredSubProjects: readonly string[]): string {
  const header = `SUB-PROJECTS:
Omit the optional 'subProject' argument unless the question is scoped to one declared workspace package root; omit it (the normal case) to query the whole workspace.`;
  if (declaredSubProjects.length === 0) {
    return `${header}
This project declares no workspace sub-projects, so never pass 'subProject'.`;
  }
  return `${header}
Declared workspace package roots: ${declaredSubProjects.join(", ")}. Never pass a value outside that list.`;
}

const NEGATIVE_ANSWER_RULE = `NEGATIVE ANSWERS — SEARCHED AND FOUND NOTHING:
When the evidence says there are no matches, answer {"answer": []} immediately and stop. Evidence includes a graph tool returning a complete empty result (for example find_unused_exports with an empty candidate list and total: 0), get_symbol_info/search_workspace_symbol reporting the symbol not found, or a bounded grep_search with no hits for the plausible names.
Do not hunt for counter-examples or re-read guessed files to "make sure". Once an answer looks negative, spend at most ${MAX_NEGATIVE_VERIFICATION_CALLS} more verification tool calls in total; if they still show nothing, return {"answer": []}.
This rule covers "searched and found nothing". It does not cover a tool that failed (error, timeout, or unavailable): for a failed tool, fall back to another tool once, and if that fallback also fails, return {"answer": []} instead of retrying path or spelling variants. Conversely, if your searches found candidate files but you are unsure the set is complete, list them anyway — uncertainty is not emptiness; return {"answer": []} only when searches genuinely found nothing.`;

export interface SystemPromptOptions {
  projectRoot: string;
  extractor: ExtractorKind;
  /** Graph-first strategy (nexiq arm). */
  steer: boolean;
  /** Symmetric grep-first strategy (grep arm, --steer=both ablation). */
  grepSteer?: boolean;
  declaredSubProjects: readonly string[];
}

export function buildSystemPrompt(options: SystemPromptOptions): string {
  return `You are a codebase-comprehension agent answering a structural question about a React project.

The project is open at: ${options.projectRoot}
Pass this exact path as the 'projectPath' argument to every tool call.

${PATH_RULE}

${subProjectRule(options.declaredSubProjects)}${options.steer ? GRAPH_STEERING : ""}${options.grepSteer ? GREP_STEERING : ""}

${NEGATIVE_ANSWER_RULE}

When you have the answer, reply with ONLY a JSON object of the form {"answer": [...]} where "answer" is ${answerShape(options.extractor)}.
Return paths relative to the project root, without a leading "./". Do not add prose after the JSON.`;
}

/** Minimal reader for the top-level `packages:` list of pnpm-workspace.yaml. */
function readPnpmWorkspacePatterns(filePath: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  let sawPackagesKey = false;
  for (const raw of fs.readFileSync(filePath, "utf-8").split("\n")) {
    const line = raw.replace(/#.*$/, "").trimEnd();
    if (!line.trim()) continue;
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      sawPackagesKey = true;
      continue;
    }
    if (!inPackages) continue;
    const match = line.match(/^\s*-\s*["']?([^"']+?)["']?\s*$/);
    if (match?.[1]) {
      patterns.push(match[1].trim());
      continue;
    }
    // A non-list line ends the packages block (top-level key or comment).
    if (/^\S/.test(line)) {
      inPackages = false;
    }
  }
  return sawPackagesKey ? patterns : [];
}

interface WorkspacePackageJson {
  workspaces?: string[] | { packages?: string[] };
}

/**
 * The declarations the analyser reads, in the same order: pnpm-workspace.yaml
 * first, then the root package.json `workspaces` field.
 */
function readWorkspacePatterns(rootDir: string): string[] {
  const pnpmFile = path.join(rootDir, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmFile)) {
    try {
      return readPnpmWorkspacePatterns(pnpmFile);
    } catch {
      // Fall through to package.json.
    }
  }

  const pkgPath = path.join(rootDir, "package.json");
  if (!fs.existsSync(pkgPath)) return [];
  try {
    const pkg = JSON.parse(
      fs.readFileSync(pkgPath, "utf-8"),
    ) as WorkspacePackageJson;
    if (Array.isArray(pkg.workspaces)) return pkg.workspaces;
    if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) {
      return pkg.workspaces.packages;
    }
  } catch {
    // Invalid root package.json: no declared sub-projects.
  }
  return [];
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

function collectPackageJsonFiles(rootDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_WORKSPACE_SCAN_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name === "package.json") {
        files.push(fullPath);
      }
    }
  };
  walk(rootDir, 0);
  return files;
}

function workspacePatternToRegExp(pattern: string): RegExp {
  const target =
    pattern === "."
      ? "package.json"
      : `${pattern.endsWith("/") ? pattern : `${pattern}/`}package.json`;
  const regexStr = target
    .replace(/\./g, "\\.")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]+");
  return new RegExp(`^${regexStr}$`);
}

/**
 * Declared workspace package roots, relative to the project root in POSIX
 * form (e.g. ["packages/client"]). Empty when the corpus declares none.
 */
export function resolveDeclaredSubProjects(
  projectRoot: string,
): readonly string[] {
  const patterns = readWorkspacePatterns(projectRoot);
  if (patterns.length === 0) return [];

  const matchers = patterns.map(workspacePatternToRegExp);
  const declared = new Set<string>();

  for (const file of collectPackageJsonFiles(projectRoot)) {
    const rel = toPosix(path.relative(projectRoot, file));
    const packageJsonDir = rel.slice(0, -"/package.json".length);
    if (packageJsonDir.length === 0) continue; // the root package is not a sub-project
    if (!matchers.some((matcher) => matcher.test(rel))) continue;
    declared.add(packageJsonDir);
  }

  return [...declared].sort();
}

/**
 * Accept only a declared package root. Returns the canonical relative value,
 * or undefined when the caller should drop the argument.
 */
export function sanitizeSubProject(
  value: unknown,
  declaredSubProjects: readonly string[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = toPosix(value.trim())
    .replace(/^\.?\//, "")
    .replace(/\/+$/, "");
  if (normalized.length === 0) return undefined;
  for (const declared of declaredSubProjects) {
    if (normalized === declared || normalized.endsWith(`/${declared}`)) {
      return declared;
    }
  }
  return undefined;
}

/** Drop `subProject` unless it names a package root the corpus declares. */
export function sanitizeToolArgs(
  args: Record<string, unknown>,
  declaredSubProjects: readonly string[],
): Record<string, unknown> {
  const clean = { ...args };
  if ("subProject" in clean) {
    const subProject = sanitizeSubProject(
      clean.subProject,
      declaredSubProjects,
    );
    if (subProject === undefined) {
      delete clean.subProject;
    } else {
      clean.subProject = subProject;
    }
  }
  return clean;
}
