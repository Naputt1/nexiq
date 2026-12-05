import { describe, expect, it } from "vitest";
import { judgeFor, scoreExactSubstring } from "./judge.js";

describe("judgeFor", () => {
  it("uses exact scoring when expected answers exist", () => {
    expect(judgeFor({ expected_answer_contains: ["useUser"] })).toBe("exact");
  });

  it("falls back to the LLM judge without expected answers", () => {
    expect(judgeFor({})).toBe("llm");
    expect(judgeFor({ expected_answer_contains: [] })).toBe("llm");
  });
});

describe("scoreExactSubstring", () => {
  it("matches case-insensitively", () => {
    expect(
      scoreExactSubstring("The hook is in useUser.ts", ["USEUSER.TS"]),
    ).toBe(true);
  });

  it("requires every expected term", () => {
    expect(scoreExactSubstring("useUser.ts", ["useUser.ts", "src/hooks"])).toBe(
      false,
    );
    expect(
      scoreExactSubstring("src/hooks/useUser.ts", ["useUser.ts", "src/hooks"]),
    ).toBe(true);
  });

  it("treats an empty expectation list as satisfied", () => {
    expect(scoreExactSubstring("anything", [])).toBe(true);
  });
});
