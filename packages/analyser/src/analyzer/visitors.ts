import type { ComponentDB } from "../db/componentDB.ts";
import { mergeVisitors } from "../utils/babel.ts";
import ImportDeclaration from "./importDeclaration.ts";
import ExportNamedDeclaration from "./exportNamedDeclaration.ts";
import ExportDefaultDeclaration from "./exportDefaultDeclaration.ts";
import ExportAllDeclaration from "./exportAllDeclaration.ts";
import FunctionDeclaration from "./functionDeclaration.ts";
import VariableDeclarator from "./variableDeclaration.ts";
import ClassDeclaration from "./classDeclaration.ts";
import ClassMethod from "./classMethod.ts";
import ClassProperty from "./classProperty.ts";
import ArrowFunctionExpression from "./arrowFunctionExpression.ts";
import FunctionExpression from "./functionExpression.ts";
import JSXElement from "./JSXElement.ts";
import CallExpression from "./callExpression.ts";
import DynamicImport from "./dynamicImport.ts";
import ReturnStatement from "./returnStatement.ts";
import TSInterfaceDeclaration from "./type/TSInterfaceDeclaration.ts";
import TSTypeAliasDeclaration from "./type/TSTypeAliasDeclaration.ts";
import TSEnumDeclaration from "./TSEnumDeclaration.ts";
import TSModuleDeclaration from "./TSModuleDeclaration.ts";
import TSImportEqualsDeclaration from "./TSImportEqualsDeclaration.ts";
import TSExportAssignment from "./TSExportAssignment.ts";
import TSNamespaceExportDeclaration from "./TSNamespaceExportDeclaration.ts";
import TSDeclareFunction from "./TSDeclareFunction.ts";
import TSDeclareMethod from "./TSDeclareMethod.ts";
import MemberExpression from "./memberExpression.ts";
import AssignmentExpression from "./assignmentExpression.ts";
import BlockScope from "./blockScope.ts";
import { createUsageCollector } from "./usageCollector.ts";
import type { FileKind } from "./fileKind.ts";

type UsageCollector = ReturnType<typeof createUsageCollector>;

/**
 * Build the visitor set used for a single file traversal. Shared by the
 * serial (PackageMaster) and worker-thread paths so both always analyse a
 * file with exactly the same handlers.
 */
export function buildVisitors(
  componentDB: ComponentDB,
  fileName: string,
  kind: FileKind,
  usage: UsageCollector = createUsageCollector(componentDB, fileName),
  tier: "index" | "full" = process.env.NEXIQ_LAZY_INDEX === "1"
    ? "index"
    : "full",
): ReturnType<typeof mergeVisitors> {
  const { mayReact } = kind;
  // returnJSX and the export HOC scans only look for JSX/portal nodes, so
  // they are provably false for every function when neither is present.
  const scanReact = kind.hasJSX || kind.hasJSXLike;

  // Index tier (prototype, NEXIQ_LAZY_INDEX=1, or an explicit tier): imports,
  // exports, top-level declarations and TS types only. No JSX, render, usage
  // or block-scope work, and no usage flush. `deepenFiles` passes "full"
  // explicitly so it can refill a file from an index-tier database even when
  // the process still has the index flag set.
  if (tier === "index") {
    return mergeVisitors({
      ImportDeclaration: ImportDeclaration(componentDB, fileName),
      ExportNamedDeclaration: ExportNamedDeclaration(componentDB, fileName, false),
      ExportAllDeclaration: ExportAllDeclaration(componentDB, fileName),
      ExportDefaultDeclaration: ExportDefaultDeclaration(componentDB, fileName, false),
      FunctionDeclaration: FunctionDeclaration(componentDB, fileName, false),
      ClassDeclaration: ClassDeclaration(componentDB, fileName, false),
      ClassExpression: ClassDeclaration(componentDB, fileName, false),
      VariableDeclarator: VariableDeclarator(componentDB, fileName, false),
      TSTypeAliasDeclaration: TSTypeAliasDeclaration(componentDB, fileName),
      TSInterfaceDeclaration: TSInterfaceDeclaration(componentDB, fileName),
      TSEnumDeclaration: TSEnumDeclaration(componentDB, fileName),
      TSDeclareFunction: TSDeclareFunction(componentDB, fileName),
      TSModuleDeclaration: TSModuleDeclaration(componentDB, fileName),
      TSImportEqualsDeclaration: TSImportEqualsDeclaration(componentDB, fileName),
      TSExportAssignment: TSExportAssignment(componentDB, fileName),
      TSNamespaceExportDeclaration: TSNamespaceExportDeclaration(componentDB, fileName),
      TSDeclareMethod: TSDeclareMethod(componentDB, fileName),
    });
  }

  return mergeVisitors(
    {
      ImportDeclaration: ImportDeclaration(componentDB, fileName),
      ExportNamedDeclaration: ExportNamedDeclaration(componentDB, fileName, scanReact),
      ExportAllDeclaration: ExportAllDeclaration(componentDB, fileName),
      ExportDefaultDeclaration: ExportDefaultDeclaration(componentDB, fileName, scanReact),
      FunctionDeclaration: FunctionDeclaration(componentDB, fileName, scanReact),
      ClassDeclaration: ClassDeclaration(componentDB, fileName, scanReact),
      ClassExpression: ClassDeclaration(componentDB, fileName, scanReact),
      ClassMethod: ClassMethod(componentDB, fileName),
      ClassPrivateMethod: ClassMethod(componentDB, fileName),
      ClassProperty: ClassProperty(componentDB, fileName),
      ClassPrivateProperty: ClassProperty(componentDB, fileName),
      ClassAccessorProperty: ClassProperty(componentDB, fileName),
      VariableDeclarator: VariableDeclarator(componentDB, fileName, scanReact),
      ReturnStatement: ReturnStatement(componentDB, fileName),
      ArrowFunctionExpression: ArrowFunctionExpression(componentDB, fileName),
      FunctionExpression: FunctionExpression(componentDB, fileName),
      ...(mayReact ? JSXElement(componentDB, fileName) : {}),
      TSTypeAliasDeclaration: TSTypeAliasDeclaration(componentDB, fileName),
      TSInterfaceDeclaration: TSInterfaceDeclaration(componentDB, fileName),
      TSEnumDeclaration: TSEnumDeclaration(componentDB, fileName),
      TSDeclareFunction: TSDeclareFunction(componentDB, fileName),
      TSModuleDeclaration: TSModuleDeclaration(componentDB, fileName),
      TSImportEqualsDeclaration: TSImportEqualsDeclaration(componentDB, fileName),
      TSExportAssignment: TSExportAssignment(componentDB, fileName),
      TSNamespaceExportDeclaration: TSNamespaceExportDeclaration(componentDB, fileName),
      TSDeclareMethod: TSDeclareMethod(componentDB, fileName),
      AssignmentExpression: AssignmentExpression(componentDB, fileName),
      Import: DynamicImport(componentDB, fileName),
      ...BlockScope(componentDB, fileName),
    },
    mayReact ? MemberExpression(componentDB, fileName) : {},
    mayReact ? { CallExpression: CallExpression(componentDB, fileName) } : {},
    usage.visitors,
    {
      Program: {
        exit() {
          usage.flush();
        },
      },
    },
  );
}
