import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TaskDef } from "./types.js";

const CHROME_APP =
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

/** bun may live outside the PATH of non-login shells (heavy-claim spawns). */
const BUN_CANDIDATE = path.join(os.homedir(), ".bun", "bin", "bun");
const BUN = existsSync(BUN_CANDIDATE) ? BUN_CANDIDATE : "bun";

function chromeEnv(): Record<string, string> | undefined {
  return existsSync(CHROME_APP)
    ? { OPENCHAMBER_TEST_CHROME: CHROME_APP }
    : undefined;
}

export const TASKS: TaskDef[] = [
  {
    id: "chat-table-edge-fade",
    title: "Chat table edge fade floats inset from the frame edge",
    sourceDir: "/Users/naputt/code/openchamber-table-fade",
    // Parent of fix(ui) 17b12db8c3 — the release the bug was reported against.
    seedCommit: "c7e4188ede936d9cdee877dff73fd837e25161e0",
    analysisEntry: "packages/ui/src",
    prompt:
      "In chat, wide markdown tables scroll horizontally and show a fade at the clipped edge. But the fade doesn't sit flush with the edge of the panel — there's a visible gap, like the shadow is floating a few pixels inside the frame instead of hugging the border. It looks like a detached strip, especially when you first open a wide table.",
    overlays: [
      {
        path: "scripts/perf/markdown-table.browser.test.mjs",
        fromCommit: "4ae8b47e48d2de1f6e738472f4658e3464cb53bd",
      },
    ],
    verifyCommand: [
      "node",
      "--test",
      "scripts/perf/markdown-table.browser.test.mjs",
    ],
    verifyEnv: chromeEnv(),
    verifyTimeoutMs: 600_000,
    maxIterations: 30,
  },
  {
    id: "btw-mobile-keyboard",
    title: "/btw panel height oscillates under the mobile keyboard",
    sourceDir: "/Users/naputt/code/openchamber-btw-mobile",
    // Parent of fix(chat) 3bba72f89e (openchamber/openchamber#8661).
    seedCommit: "aa45f5e7b1a1c4f6caa1c581e027b3f7250bf087",
    analysisEntry: "packages/ui/src",
    prompt:
      "On mobile, when I open the /btw side panel and start typing, the panel keeps jumping up and down in height — it oscillates every time the on-screen keyboard appears or disappears, and the input area grows and shrinks erratically while typing. It's basically unusable on a phone. Desktop looks fine.",
    overlays: [
      {
        path: "packages/ui/src/components/chat/useMobileAutocompleteMaxHeight.test.tsx",
        fromCommit: "3bba72f89e6b6db18017f95d5cc632a3ec6456f2",
      },
    ],
    verifyCommand: [
      BUN,
      "test",
      "src/components/chat/useMobileAutocompleteMaxHeight.test.tsx",
    ],
    verifyCwd: "packages/ui",
    verifyTimeoutMs: 300_000,
    maxIterations: 30,
  },
  {
    id: "lead-digest-popup-opaque",
    title: "Lead digest popover shows the transcript through it on mobile",
    sourceDir: "/Users/naputt/code/openchamber-leaddigest",
    // Parent of fix(chat) 5128f8041d (openchamber/openchamber#7713, issue #7712).
    seedCommit: "f613498effa1744c940e7096813eeba92d97a6b3",
    analysisEntry: "packages/ui/src",
    prompt:
      "On the Android app (OpenChamber 2.8.0), open a lead session that has a digest, scroll some transcript above the panel, then tap the \"1 needs you\" row. The digest panel that opens is see-through — the transcript text behind it shows through and overlaps the panel's own sections, so both texts are unreadable and it looks like duplicated content. Desktop looks fine.",
    overlays: [
      {
        path: "packages/ui/src/styles/designSystem.surfaces.test.ts",
        fromCommit: "5128f8041dc4ee26e1efac70c83903913b844018",
      },
    ],
    verifyCommand: [BUN, "test", "src/styles/designSystem.surfaces.test.ts"],
    verifyCwd: "packages/ui",
    verifyTimeoutMs: 300_000,
    maxIterations: 30,
  },
];

export function getTask(id: string): TaskDef {
  const task = TASKS.find((t) => t.id === id);
  if (!task) {
    throw new Error(
      `Unknown task "${id}". Known: ${TASKS.map((t) => t.id).join(", ")}`,
    );
  }
  return task;
}

/** File content at a specific commit in the source repo (verify overlay). */
export function resolveOverlayContent(
  sourceDir: string,
  commit: string,
  path: string,
): string {
  return execFileSync("git", ["-C", sourceDir, "show", `${commit}:${path}`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}
