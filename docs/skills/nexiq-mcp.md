---
name: nexiq-mcp
description: Use nexiq for codebase comprehension — understand scope, trace data, and assess impact before making changes.
---

# Nexiq MCP Skill

Use nexiq for planning and comprehension. Use generic tools for editing. These are separate phases.

## Graph First

For component, renderer, prop-origin, and usage questions, try the graph tools before grep.

| Question | Try first |
|---|---|
| What renders `ComponentName`? | `get_component_hierarchy` or `get_symbol_info(usages: true)` |
| Where does `propName` come from? | `trace_data_flow` |
| Which files use `SymbolName`? | `get_symbol_info(usages: true)` |
| Which exports look unused? | `find_unused_exports` (candidates only; verify each with `grep_search` before deleting) |
| Who reads `field` through `HookName`? | `get_field_accesses` |
| What does `ComponentName` render? | `get_relations(direction: "outgoing")` |
| What breaks if I change `SymbolName`? | `get_change_impact` |

Two rules keep the win:

1. **Fall back to grep on empty, error, or `completeness: "partial"`.** Do not retry the same
   graph call or reword it.
2. **Do not re-verify a verified answer with grep.** If the graph returned a non-empty answer with
   `completeness: "verified"` (or no `completeness` field), it is the answer; grep costs the tokens
   the graph just saved.
3. **Budget your calls.** Every tool call re-sends the whole conversation, so iterate sparingly:
   batch symbol lookups (`queries[]`), prefer one `get_task_context` over several single-symbol
   calls, and if ~6 calls in the answer still isn't converging, fall back to grep once — then answer
   with the best evidence instead of hunting further. For impact questions, pass `exclude` patterns
   to `get_symbol_info` (`*.stories.*`, `**/__tests__/**`, `**/fixtures/**`, `**/docs/**`,
   `**/examples/**`) and prefer `kind: "render"` usages in shipped source — stories and docs
   reference components but usually aren't files that would need changing. And never answer empty
   after finding candidates: imperfect evidence beats an empty answer. Commit early — secure a
   candidate answer in the first few calls, then refine it; exhausting your iteration budget
   mid-search returns nothing. Finish discipline: once the answer (or fix) is in place and one
   verification pass has run, stop — extra re-checking calls are the most common way runs burn
   their whole budget after the work is already done. For "what breaks if I change X" questions,
   answer from ONE `get_change_impact` call (≤3 calls total): don't chain impact → task-context →
   per-symbol relations, and don't re-run impact per affected symbol — the impact list is the answer.

Measured with graph-first steering on renderer queries: 3 tool calls instead of 6, ~50% fewer
tokens than an unsteered agent (local token estimates, earlier harness). Under provider-reported
usage the agent-loop cost advantage currently does **not** hold (see
`benchmarks/cli/src/correctness/VERDICT.md`, phase 11) — the rules above are the mitigation being
measured, not a settled win.

### What to expect

Graph answers are equal-or-better *structured*: exact symbol usage sets, resolved render trees,
prop chains, and raw tool output ~87% smaller than reading files. They are **not** guaranteed more
correct than grep, and current measurements do not show a token win in the agent loop (VERDICT.md
phase 11) — the win, when it holds, comes from the agent stopping early: structured answers plus
the budget rule above, not from re-checking everything with grep. On a query the graph cannot
answer, trying it first costs a penalty, so a quick fallback matters more than persistence.

### Completeness signal

When present, graph answers carry `completeness: "verified" | "partial"` and, on partial,
`partialReason` containing "may be incomplete". Older servers do not send these fields; absence is
not a warning. When present:

- `verified` — trust it; skip grep verification.
- `partial` — the answer is a subset. Verify with `grep_search` before answering or acting.

The fields may appear once the server version shipping them is in use. Treat a missing field as
the old behavior: answer stands, no verification pass.

### Uses vs references

`get_symbol_info` separates the two. `externalUsages` (with `usages: true`) are consumers: render
sites, call sites, and expression-position reads. `references` are files that expose the symbol
through a direct re-export (a barrel): they do not consume it, but renaming or removing the export breaks
them. `references` is always present, empty when the symbol is not re-exported. For "what would
need changing", include both sets.

## Choosing Your Phase

| If the task is... | Your phases | Example |
|---|---|---|
| **Pure planning** ("find all files that X") | Phase 1 only | "List every file that imports Button" |
| **Pure coding** ("refactor X in file.tsx") | Phase 2 only | "Extract ButtonProps to types.ts" |
| **Hybrid** ("change X's API and update callers") | Phase 1 → Phase 2 | "Remove onClick from Button, update all callers" |

If the task names a specific file, it's pure coding — no planning needed.

## Phase 1: Plan with Nexiq

Use before opening any file. Each call replaces multiple manual steps.

### Find files affected by a change

```
get_symbol_info("ComponentName", usages: true)
  → every file that calls or renders it
```

### Trace where a value originates

```
trace_data_flow("ComponentName", "propName")
  → walks up the render tree automatically
  → returns chain: [{component, renderLoc, expression}]
  → real iteration: multi-hop chains, depth-capped
```

### Find all files accessing a field

```
get_field_accesses("HookName", "field.path")
  → every file that reads that field through the hook
```

### Understand a component's dependencies

```
get_symbol_info("ComponentName", usages: true)      → get symbol IDs
get_relations(symbolId, direction: "outgoing")       → what it imports/renders
get_relations(symbolId, direction: "incoming")       → what renders it
```

### Explore a monorepo

```
get_workspace_info()                                 → list packages
search_workspace_symbol("SymbolName")                → find which package
get_symbol_info("SymbolName", usages: true)          → deep dive
```

### Skim a component without reading the file

```
get_symbol_content("ComponentName")                  → symbol body only
get_prop_definitions("ComponentName")                → typed props, incl. destructured/optional
get_component_hierarchy("ComponentName", depth: 1)   → render tree, class render() included
```

## Phase 2: Code with Generic Tools

Once you know the scope, switch to generic tools. Return to nexiq only if the task turns up a new
component, prop, or usage question.

```
read_file(path)                         → full file context
replace_file_content(path, old, new)    → targeted edit
write_file(path, content)               → new file
run_shell_command("npm run check")       → verify
```

Only these four tools during this phase.

## Field Filtering

| Tool | Useful fields | Effect |
|------|--------------|--------|
| `get_symbol_info` | `["definitions"]` | Excludes usages, ~60-80% smaller |
| `trace_data_flow` | `["chain"]` | Excludes notes |
| `get_prop_definitions` | `["name","type"]` | Excludes defaults |
| `get_field_accesses` | `["results"]` | Excludes summary |
| `search_workspace_symbol` | `["matches"]` | Excludes package totals |
| `get_package_imports` | `["imports"]` | Excludes metadata |
| `get_component_hierarchy` | `["hierarchies"]` | Excludes metadata |

## Scope

Nexiq tools work on analyzed project source code. They do not work for `node_modules/`, external packages, or code outside the analysis scope.

**Detection**: `"Symbol not found"`, `{definitions: []}`, `{props: []}`, empty `results`,
`completeness: "partial"`.

**Fallback**: If a nexiq tool returns empty, an error, or `partial`, the graph could not answer.
Use `grep_search` or `read_file` instead. Do not chase external code.

## Tips

- Pass `projectPath` on every call — a directory, not a file path.
- `get_symbol_info` without `usages` is ~80% smaller
- `grep_search` costs ~20 tokens — the right fallback, not a verification step for verified answers
- Default excludes (node_modules, test, build) are applied to all tools
- Raw tool output is ~87% smaller than reading the same files; in an agent loop that becomes
  −32% tokens / −38% calls, not −87%, because the agent still greps some questions
