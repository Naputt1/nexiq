/**
 * Matches the test-file conventions used across the server: `__tests__/`,
 * `test/`, `tests/` directories and `*.test.*` / `*.spec.*` file names.
 */
export const isTestFile = (filePath: string): boolean =>
  /(^|\/)(__tests__|test|tests)\//i.test(filePath) ||
  /\.(test|spec)\.[^/]+$/i.test(filePath);
