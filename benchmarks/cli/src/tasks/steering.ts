import type { TaskArm } from "./types.js";

const SHARED_GUIDANCE = `Work within a budget: every tool call re-sends the whole conversation, so converge fast. Secure a candidate fix early, then refine it — if your iterations run out mid-search, nothing is delivered, and a small verified fix beats a broad rewrite.

Before you finish, run the narrowest relevant test or typecheck for what you changed (run_shell_command) and fix any failures your change introduced. When the fix is done, reply with a short summary of what was wrong and what you changed; do not call more tools after that. Finish discipline: once the fix is in place and ONE verification pass has run, stop immediately with your summary — do not spend further iterations re-running tests, re-reading files, or exploring to double-check. Burning the remaining budget after a correct fix is the most common way runs fail. If a verification command fails for a reason unrelated to your change, note it in your summary and finish instead of debugging the whole repo. Note: run_shell_command starts in the server's working directory, NOT the project root — prefix commands with cd <project-root> && or use absolute paths.`;

const GRAPH_GUIDANCE = `Start from the graph, not grep: the report names behavior, not symbols. Use get_task_context with the symptom in your own words, or find_entity with a fuzzy name, to resolve a vague description to the right symbols and files. Batch independent lookups (get_symbol_info with queries[]), prefer render usages in shipped source when judging impact, and exclude non-shipped files (tests, stories, docs, examples) with exclude patterns such as ["*.stories.*", "*/__tests__/*", "*.test.*"] when the question is what production code would need changing. For "what breaks if X changes" questions, prefer one get_change_impact call over chaining several lookups. For external-store (Zustand/RTK/Jotai/Redux) questions — who reads or writes a store, atom, or slice, or which files a store key touches — call store-extension_get_store_flow if that tool is available instead of grepping hook names.

When the graph returns completeness "verified" with a non-empty answer, trust it — verify by running tests, not by re-checking every fact with grep. Fall back to grep_search/read_file on empty, error, or "partial" answers, and note anything unverified. Do not answer empty while candidates exist: uncertainty is not emptiness, imperfect evidence beats an empty answer.`;

const GREP_GUIDANCE = `Search first with distinctive strings from the report (grep_search, or run_shell_command with rg), read the files around the hits before editing, and keep searches targeted: one good pattern at a time, refining on what you find rather than spraying variants. Do not answer empty while candidates exist: uncertainty is not emptiness, imperfect evidence beats an empty answer.`;

export function buildTaskSystemPrompt(
  arm: TaskArm,
  projectRoot: string,
): string {
  const armGuidance = arm === "nexiq" ? GRAPH_GUIDANCE : GREP_GUIDANCE;
  return `You are a software engineer fixing a bug in the project at "${projectRoot}". Explore with the available tools, edit files to fix the bug, and verify your fix before finishing. Every project-scoped tool takes projectPath — it is set to the project root for you.

${armGuidance}

${SHARED_GUIDANCE}`;
}
