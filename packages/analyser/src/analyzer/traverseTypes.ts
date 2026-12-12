import type { NodePath } from "@babel/traverse";
import type * as t from "@babel/types";

/**
 * Babel 8 no longer exports the `VisitNode` type that Babel 7 exposed via
 * the traverse default-export namespace. This alias preserves the old
 * shape: a visitor function, or an object with enter/exit handlers, each
 * receiving a NodePath narrowed to the specific node type.
 */
export type TraverseNodeVisitor<P extends t.Node> =
  | ((path: NodePath<P>) => void)
  | {
      enter?: (path: NodePath<P>) => void;
      exit?: (path: NodePath<P>) => void;
    };
