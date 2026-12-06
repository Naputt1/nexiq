/**
 * Cheap, source-level feature classifier for a parsed file.
 *
 * The traversal in `analyzer/visitors.ts` only needs to know which visitors
 * can possibly produce output for a file. Babel's per-node dispatch is free,
 * but every additional handler on a hot node type (CallExpression,
 * MemberExpression, VariableDeclarator, ...) costs work even when the handler
 * immediately bails out. This classifier lets us drop React-only handlers for
 * files that cannot contain React constructs.
 *
 * Soundness rule: every flag may only OVER-APPROXIMATE. A regex matching more
 * than the construct it names is fine (it just keeps a visitor that turns out
 * to be inert); missing a construct is a bug because output would change.
 *
 * The regexes run on the ORIGINAL source, not on normalised identifiers:
 * aliases such as `const myAlias = useFoo` still contain `useFoo`.
 */

export type FileKind = {
  /** JSX/TSX syntax is present (`<div>`, `</div>`, `<>`, but also generics). */
  hasJSX: boolean;
  /** React node production without JSX syntax, e.g. `createPortal(...)`. */
  hasJSXLike: boolean;
  /** Some identifier or property starts with `use` (hooks and use-like names). */
  hasUseLike: boolean;
  /** The `class` keyword appears. */
  hasClass: boolean;
  /** A React root render call appears (`createRoot`/`hydrateRoot`). */
  isEntryLike: boolean;
  /** A React visitor could produce output for this file. */
  mayReact: boolean;
};

export function classifyFile(source: string): FileKind {
  // `<` followed by a name, a closing slash, or the fragment `>`.
  // This intentionally also matches generic type arguments (`<T>`,
  // `Array<string>`) and JSX-looking text inside strings/comments: a source
  // scan cannot tell them apart from JSX, and over-approximating is safe.
  const hasJSX = /<[A-Za-z/>]/.test(source);

  // `returnJSX` treats createPortal(...) as a React-node return even when the
  // file has no JSX syntax.
  const hasJSXLike = /createPortal/.test(source);

  // Hook detection in the analyser is `name.startsWith("use")`, not
  // `use[A-Z]`. A plain `useful()` call currently produces a `comAddHook`
  // resolve task, so the classifier must not narrow this to capitalised hooks.
  const hasUseLike = /\buse/.test(source);

  const hasClass = /\bclass\b/.test(source);

  const isEntryLike = /createRoot|hydrateRoot/.test(source);

  return {
    hasJSX,
    hasJSXLike,
    hasUseLike,
    hasClass,
    isEntryLike,
    mayReact: hasJSX || hasJSXLike || isEntryLike || hasUseLike,
  };
}
