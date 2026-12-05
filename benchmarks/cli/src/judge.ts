/**
 * Success scoring for the legacy benchmark runner.
 *
 * The trusted path is the exact-match harness in src/correctness/. This module
 * exists so the old runner can decide, per scenario, whether a deterministic
 * substring check is enough or the legacy LLM judge fallback applies.
 */

export type Judge = "llm" | "exact";

export interface HasExpectedAnswer {
  expected_answer_contains?: string[] | undefined;
}

/** A scenario is exact-scorable when it lists at least one expected substring. */
export function hasExpectedAnswer(
  scenario: HasExpectedAnswer,
): scenario is { expected_answer_contains: string[] } {
  return (
    scenario.expected_answer_contains !== undefined &&
    scenario.expected_answer_contains.length > 0
  );
}

export function judgeFor(scenario: HasExpectedAnswer): Judge {
  return hasExpectedAnswer(scenario) ? "exact" : "llm";
}

/**
 * Case-insensitive substring check: every expected term must appear in the
 * response. An empty expectation list is vacuously true.
 */
export function scoreExactSubstring(
  response: string,
  expected: string[],
): boolean {
  const answer = response.toLowerCase();
  return expected.every((term) => answer.includes(term.toLowerCase()));
}
