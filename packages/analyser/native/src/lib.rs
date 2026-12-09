//! Native (oxc-backed) analyser facts, v0 (M2).
//!
//! `extractFileFacts` reports the *facts* the JS analyser derives from a single
//! file's AST. It deliberately does not compute analyser ids (the JS wrapper
//! derives them) and does not resolve module specifiers: `source` is the raw
//! specifier as written. The gate in `scripts/native/gate.ts` maps a raw
//! specifier through the analyser's own resolver before diffing against a
//! golden dump.

mod hash;
mod payload;
mod render;
mod types;
mod usage;
mod vars;

use std::collections::HashMap;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_parser::{ParseOptions, Parser};
use oxc_semantic::SemanticBuilder;
use oxc_span::{SourceType, Span};
use rayon::prelude::*;

pub use vars::{
    BlockScopeFact, BlockedVarFact, ScopeOwnerFact, ScopeParentFact, ScopeSpanFact, VarFact,
};

#[napi(object)]
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct LocFact {
    /// 1-based line.
    pub line: u32,
    /// 0-based UTF-16 column, matching Babel's `loc.start.column`.
    pub column: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct ImportSpecifierFact {
    pub local_name: String,
    pub imported_name: Option<String>,
    /// `default` | `named` | `namespace` (persisted `ComponentFileImport.type`).
    #[napi(js_name = "type")]
    pub type_: String,
    /// `value` | `type`.
    pub import_kind: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct ImportFact {
    /// Raw module specifier, unresolved.
    pub source: String,
    /// `value` | `type` at declaration level.
    pub import_kind: String,
    /// True when this statement is `export ... from` rather than `import`.
    pub re_export: bool,
    pub specifiers: Vec<ImportSpecifierFact>,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct ExportFact {
    pub name: String,
    /// `named` | `default` | `type` (persisted `ComponentFileExport.type`).
    #[napi(js_name = "type")]
    pub type_: String,
    /// `value` | `type` | `component` | `function` | `class`.
    pub export_kind: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct StarExportFact {
    /// Raw module specifier, unresolved.
    pub source: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct DeclarationFact {
    pub name: String,
    /// `const` | `let` | `var` | `function` | `class`.
    pub kind: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone, Copy)]
pub struct FlagsFact {
    #[napi(js_name = "hasJSX")]
    pub has_jsx: bool,
    #[napi(js_name = "hasJSXLike")]
    pub has_jsx_like: bool,
    pub has_use_like: bool,
    pub has_class: bool,
    pub is_entry_like: bool,
    pub may_react: bool,
}

#[napi(object)]
#[derive(Clone)]
pub struct DiagnosticFact {
    pub message: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct RelationFact {
    pub from_id: String,
    pub to_id: String,
    pub kind: String,
    pub line: u32,
    pub column: u32,
    /// `ComponentRelation.data_json` serialized as JSON.
    pub data_json: String,
}

#[napi(object)]
#[derive(Clone)]
pub struct DynamicImportFact {
    pub source: String,
    pub owner: String,
    pub loc: LocFact,
}

#[napi(object)]
#[derive(Clone)]
pub struct FileFacts {
    pub path: String,
    pub imports: Vec<ImportFact>,
    pub exports: Vec<ExportFact>,
    pub star_exports: Vec<StarExportFact>,
    pub declarations: Vec<DeclarationFact>,
    pub flags: FlagsFact,
    pub diagnostics: Vec<DiagnosticFact>,
    pub vars: Vec<VarFact>,
    pub block_scopes: Vec<BlockScopeFact>,
    pub blocked_vars: Vec<BlockedVarFact>,
    pub relations: Vec<RelationFact>,
    /// Literal `import("...")` calls: raw source, owning variable and loc.
    pub dynamic_imports: Vec<DynamicImportFact>,
    /// `TypeDataDeclare` records without the analyser-derived `id`/`name.id`,
    /// serialized as JSON.
    pub ts_types_json: String,
    /// `EntryPoint` as JSON when the file calls `createRoot(...).render` or
    /// `hydrateRoot(...)`.
    pub entry_point_json: Option<String>,
}

/// One file handed to the parallel batch extraction entry.
#[napi(object)]
pub struct FileBatchInput {
    pub path: String,
    pub source: String,
    /// Local import names whose source is another file in this workspace.
    pub workspace_imports: Option<Vec<String>>,
    /// Local import name -> resolved export id in the workspace, JSON.
    pub workspace_exports_json: Option<String>,
}

/// One file handed to the parallel signature batch entry.
#[napi(object)]
pub struct FileSourceBatchInput {
    pub path: String,
    pub source: String,
}

/// Result of extracting one file in a batch. `index` is the input position, so
/// callers accumulate results in input order regardless of completion order.
#[napi(object)]
pub struct FileFactsBatchResult {
    pub index: u32,
    pub facts: Option<FileFacts>,
    /// Panic or serialization error isolated to this file (`None` on success).
    pub error: Option<String>,
}

/// An export as the workspace merge needs it: the id of the local declaration
/// (when the export names one) and the deterministic placeholder used when it
/// does not. Mirrors `collectExportTable` in `src/native/workspace.ts`.
#[napi(object)]
pub struct SignatureExportFact {
    pub name: String,
    pub local_id: Option<String>,
    pub fallback_id: String,
}

#[napi(object)]
pub struct SignatureImportFact {
    pub local_name: String,
    pub source: String,
    pub imported_name: Option<String>,
    /// `default` | `named` | `namespace`.
    #[napi(js_name = "type")]
    pub type_: String,
}

/// The export/import signature of one file, produced by the same pass that
/// extracts facts so the workspace merge never parses a file a second time.
#[napi(object)]
pub struct FileSignatureFacts {
    pub path: String,
    pub exports: Vec<SignatureExportFact>,
    pub default_name: Option<String>,
    pub imports: Vec<SignatureImportFact>,
    /// Raw `export * from` specifiers, source order, duplicates preserved.
    pub stars: Vec<String>,
    /// Every raw import/re-export/star specifier, deduplicated in first-seen
    /// order. JS resolves these to project paths before the payload pass.
    pub import_sources: Vec<String>,
    /// Every raw `import("...")` specifier, source order.
    pub dynamic_sources: Vec<String>,
}

#[napi(object)]
pub struct FileSignatureBatchResult {
    pub index: u32,
    pub signature: Option<FileSignatureFacts>,
    pub error: Option<String>,
}

/// One file handed to the payload batch: extraction inputs plus the
/// JS-owned path resolutions the payload needs.
#[napi(object)]
pub struct FilePayloadInput {
    pub path: String,
    pub source: String,
    pub hash: String,
    pub finger_print: String,
    pub package_id: Option<String>,
    pub workspace_imports: Option<Vec<String>>,
    pub workspace_exports_json: Option<String>,
    /// Raw specifier -> resolved path, JSON object.
    pub import_resolutions_json: Option<String>,
    /// Raw dynamic specifier -> resolved project path, JSON object.
    pub dynamic_resolutions_json: Option<String>,
}

/// The complete persisted payload for one file plus its workspace signature.
#[napi(object)]
pub struct FilePayloadResult {
    pub index: u32,
    pub signature: Option<FileSignatureFacts>,
    /// Slim `getData()` JSON (row-backed fields omitted).
    pub blob_json: Option<String>,
    /// Row-backed fields (`import`, `export`, `starExports`, `defaultExport`,
    /// `tsTypes`, `relations`) as one JSON object.
    pub rows_json: Option<String>,
    /// `getBlockedVars()` JSON.
    pub blocked_vars_json: Option<String>,
    /// JS must replay Babel's generator for `literal-type` values first.
    pub has_literal_source: bool,
    pub error: Option<String>,
}

/// Map byte offsets to Babel-style locations (1-based line, 0-based UTF-16
/// column). Columns count UTF-16 code units, not bytes or code points.
pub(crate) struct Lines<'a> {
    source: &'a str,
    starts: Vec<u32>,
}

impl<'a> Lines<'a> {
    pub(crate) fn new(source: &'a str) -> Self {
        let mut starts = vec![0u32];
        for (i, b) in source.bytes().enumerate() {
            if b == b'\n' {
                starts.push((i + 1) as u32);
            }
        }
        Self { source, starts }
    }

    pub(crate) fn loc(&self, offset: u32) -> LocFact {
        let line_index = self.starts.partition_point(|s| *s <= offset) - 1;
        let start = self.starts[line_index] as usize;
        let end = (offset as usize).min(self.source.len());
        let column = self.source[start..end]
            .chars()
            .map(|c| c.len_utf16())
            .sum::<usize>();
        LocFact {
            line: line_index as u32 + 1,
            column: column as u32,
        }
    }
}

// ---------------------------------------------------------------------------
// Flags: byte-level mirrors of `src/analyzer/fileKind.ts`.
//
// The JS classifier runs regexes over the source string. JS `\w` and the
// character classes used there are ASCII-only, so a byte scan is exact.
// ---------------------------------------------------------------------------

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn find(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() {
        return true;
    }
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

fn word_boundary(haystack: &[u8], index: usize, len: usize) -> bool {
    let before_ok = index == 0 || !is_word_byte(haystack[index - 1]);
    let after = index + len;
    let after_ok = after >= haystack.len() || !is_word_byte(haystack[after]);
    before_ok && after_ok
}

fn classify(source: &str) -> FlagsFact {
    let bytes = source.as_bytes();
    // /<[A-Za-z/>]/
    let has_jsx = bytes
        .windows(2)
        .any(|w| w[0] == b'<' && (w[1].is_ascii_alphabetic() || w[1] == b'/' || w[1] == b'>'));
    let has_jsx_like = find(bytes, b"createPortal");
    // /\buse/
    let has_use_like = (0..bytes.len().saturating_sub(2))
        .any(|i| &bytes[i..i + 3] == b"use" && (i == 0 || !is_word_byte(bytes[i - 1])));
    // /\bclass\b/
    let has_class = (0..bytes.len().saturating_sub(4))
        .any(|i| &bytes[i..i + 5] == b"class" && word_boundary(bytes, i, 5));
    let is_entry_like = find(bytes, b"createRoot") || find(bytes, b"hydrateRoot");

    FlagsFact {
        has_jsx,
        has_jsx_like,
        has_use_like,
        has_class,
        is_entry_like,
        may_react: has_jsx || has_jsx_like || is_entry_like || has_use_like,
    }
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

fn module_export_name(name: &ModuleExportName<'_>) -> String {
    match name {
        ModuleExportName::IdentifierName(identifier) => identifier.name.to_string(),
        ModuleExportName::StringLiteral(literal) => literal.value.display().to_string(),
        ModuleExportName::IdentifierReference(identifier) => identifier.name.to_string(),
    }
}

fn import_kind_str(kind: ImportOrExportKind) -> &'static str {
    match kind {
        ImportOrExportKind::Type => "type",
        ImportOrExportKind::Value => "value",
    }
}

pub(crate) fn strip_parens<'a, 'b>(expression: &'b Expression<'a>) -> &'b Expression<'a> {
    let mut current = expression;
    while let Expression::ParenthesizedExpression(paren) = current {
        current = &paren.expression;
    }
    current
}

pub(crate) fn callee_name(callee: &Expression<'_>) -> Option<String> {
    match strip_parens(callee) {
        Expression::Identifier(identifier) => Some(identifier.name.to_string()),
        Expression::StaticMemberExpression(member) => Some(member.property.name.to_string()),
        _ => None,
    }
}

fn is_hoc_wrapper(name: &str) -> bool {
    matches!(name, "connect" | "memo" | "forwardRef")
}

fn is_hoc_call(call: &CallExpression<'_>) -> bool {
    if let Some(name) = callee_name(&call.callee) {
        return is_hoc_wrapper(&name);
    }
    if let Expression::CallExpression(inner) = strip_parens(&call.callee) {
        if let Some(name) = callee_name(&inner.callee) {
            return is_hoc_wrapper(&name);
        }
    }
    false
}

/// Mirrors `getHocWrappedComponentName` in `exportDefaultDeclaration.ts`:
/// the first identifier argument of a known HOC call, recursing into nested
/// HOC calls.
fn hoc_wrapped_name(call: &CallExpression<'_>) -> Option<String> {
    if !is_hoc_call(call) {
        return None;
    }
    for argument in &call.arguments {
        match argument {
            Argument::Identifier(identifier) => return Some(identifier.name.to_string()),
            Argument::CallExpression(inner) => {
                if let Some(name) = hoc_wrapped_name(inner) {
                    return Some(name);
                }
            }
            _ => {}
        }
    }
    None
}

fn binding_identifiers<'a>(pattern: &'a BindingPattern<'a>, out: &mut Vec<&'a str>) {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => out.push(identifier.name.as_str()),
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                binding_identifiers(&property.value, out);
            }
            if let Some(rest) = &object.rest {
                binding_identifiers(&rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for element in array.elements.iter().flatten() {
                binding_identifiers(element, out);
            }
            if let Some(rest) = &array.rest {
                binding_identifiers(&rest.argument, out);
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            binding_identifiers(&assignment.left, out);
        }
    }
}

struct Extractor<'a> {
    lines: &'a Lines<'a>,
    jsx_spans: Vec<Span>,
    imports: Vec<ImportFact>,
    exports: Vec<ExportFact>,
    star_exports: Vec<StarExportFact>,
    declarations: Vec<DeclarationFact>,
}

impl<'a> Extractor<'a> {
    fn contains_jsx(&self, span: Span) -> bool {
        self.jsx_spans
            .iter()
            .any(|jsx| jsx.start >= span.start && jsx.end <= span.end)
    }

    fn add_export(&mut self, name: String, type_: &str, export_kind: &str, offset: u32) {
        self.exports.push(ExportFact {
            name,
            type_: type_.to_string(),
            export_kind: export_kind.to_string(),
            loc: self.lines.loc(offset),
        });
    }

    fn add_declaration(&mut self, name: &str, kind: &str, offset: u32) {
        self.declarations.push(DeclarationFact {
            name: name.to_string(),
            kind: kind.to_string(),
            loc: self.lines.loc(offset),
        });
    }

    fn visit_variable_declaration(&mut self, declaration: &VariableDeclaration<'_>) {
        let kind = match declaration.kind {
            VariableDeclarationKind::Var => "var",
            VariableDeclarationKind::Let => "let",
            VariableDeclarationKind::Const => "const",
            VariableDeclarationKind::Using => "using",
            VariableDeclarationKind::AwaitUsing => "await using",
        };
        for declarator in &declaration.declarations {
            let mut names = Vec::new();
            binding_identifiers(&declarator.id, &mut names);
            for name in names {
                self.add_declaration(name, kind, declarator.span.start);
            }
        }
    }

    fn visit_declaration(&mut self, declaration: &Declaration<'_>) {
        match declaration {
            Declaration::VariableDeclaration(declaration) => {
                self.visit_variable_declaration(declaration);
            }
            Declaration::FunctionDeclaration(function) => {
                if let Some(id) = &function.id {
                    self.add_declaration(id.name.as_str(), "function", function.span.start);
                }
            }
            Declaration::ClassDeclaration(class) => {
                if let Some(id) = &class.id {
                    self.add_declaration(id.name.as_str(), "class", class.span.start);
                }
            }
            _ => {}
        }
    }

    fn visit_export_declaration(&mut self, declaration: &Declaration<'_>, offset: u32) {
        match declaration {
            Declaration::VariableDeclaration(declaration) => {
                for declarator in &declaration.declarations {
                    let mut names = Vec::new();
                    binding_identifiers(&declarator.id, &mut names);
                    for name in names {
                        self.add_export(name.to_string(), "named", "value", declarator.span.start);
                    }
                }
            }
            Declaration::FunctionDeclaration(function) => {
                let name = function
                    .id
                    .as_ref()
                    .map(|id| id.name.to_string())
                    .unwrap_or_else(|| "anonymous".to_string());
                let kind = if self.contains_jsx(function.span) {
                    "component"
                } else {
                    "function"
                };
                self.add_export(name, "named", kind, offset);
            }
            Declaration::ClassDeclaration(class) => {
                let name = class
                    .id
                    .as_ref()
                    .map(|id| id.name.to_string())
                    .unwrap_or_else(|| "anonymous".to_string());
                self.add_export(name, "named", "class", offset);
            }
            Declaration::TSTypeAliasDeclaration(declaration) => {
                self.add_export(declaration.id.name.to_string(), "type", "type", offset);
            }
            Declaration::TSInterfaceDeclaration(declaration) => {
                self.add_export(declaration.id.name.to_string(), "type", "type", offset);
            }
            Declaration::TSEnumDeclaration(declaration) => {
                self.add_export(declaration.id.name.to_string(), "named", "value", offset);
            }
            Declaration::TSExternalModuleDeclaration(declaration) => {
                self.add_export(
                    declaration.id.value.display().to_string(),
                    "named",
                    "value",
                    offset,
                );
            }
            Declaration::TSNamespaceDeclaration(declaration) => {
                self.add_export(declaration.id.name.to_string(), "named", "value", offset);
            }
            Declaration::TSGlobalDeclaration(_) => {
                self.add_export("global".to_string(), "named", "value", offset);
            }
            // Babel's `ExportNamedDeclaration` has no branch for
            // `TSImportEqualsDeclaration`, so it falls through to "anonymous".
            Declaration::TSImportEqualsDeclaration(_) => {
                self.add_export("anonymous".to_string(), "named", "value", offset);
            }
        }
    }

    fn classify_default_expression(&self, expression: &Expression<'_>) -> (String, &'static str) {
        match strip_parens(expression) {
            Expression::Identifier(identifier) => (identifier.name.to_string(), "value"),
            Expression::CallExpression(call) => (
                hoc_wrapped_name(call).unwrap_or_else(|| "anonymous".to_string()),
                "value",
            ),
            Expression::ArrowFunctionExpression(function) => (
                "anonymous".to_string(),
                if self.contains_jsx(function.span) {
                    "component"
                } else {
                    "function"
                },
            ),
            Expression::FunctionExpression(function) => (
                "anonymous".to_string(),
                if self.contains_jsx(function.span) {
                    "component"
                } else {
                    "function"
                },
            ),
            Expression::ClassExpression(_) => ("anonymous".to_string(), "class"),
            _ => ("anonymous".to_string(), "value"),
        }
    }

    fn visit_export_default(
        &mut self,
        declaration: &ExportDefaultDeclarationKind<'_>,
        offset: u32,
    ) {
        let (name, kind) = match declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(function) => {
                let name = function
                    .id
                    .as_ref()
                    .map(|id| id.name.to_string())
                    .unwrap_or_else(|| "anonymous".to_string());
                let kind = if self.contains_jsx(function.span) {
                    "component"
                } else {
                    "function"
                };
                (name, kind)
            }
            ExportDefaultDeclarationKind::ClassDeclaration(class) => {
                let name = class
                    .id
                    .as_ref()
                    .map(|id| id.name.to_string())
                    .unwrap_or_else(|| "anonymous".to_string());
                (name, "class")
            }
            // Babel's ExportDefaultDeclaration has no branch for
            // `export default interface I {}`; it becomes "anonymous"/value.
            ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => {
                ("anonymous".to_string(), "value")
            }
            other => match other.as_expression() {
                Some(expression) => self.classify_default_expression(expression),
                None => ("anonymous".to_string(), "value"),
            },
        };
        self.add_export(name, "default", kind, offset);
    }

    fn visit_statement(&mut self, statement: &Statement<'_>) {
        match statement {
            Statement::ImportDeclaration(declaration) => {
                let import_kind = import_kind_str(declaration.import_kind);
                let mut specifiers = Vec::new();
                if let Some(list) = &declaration.specifiers {
                    for specifier in list {
                        let (local_name, imported_name, type_, offset) = match specifier {
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(specifier) => (
                                specifier.local.name.to_string(),
                                None,
                                "default",
                                specifier.span.start,
                            ),
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(specifier) => (
                                specifier.local.name.to_string(),
                                Some("*".to_string()),
                                "namespace",
                                specifier.span.start,
                            ),
                            ImportDeclarationSpecifier::ImportSpecifier(specifier) => (
                                specifier.local.name.to_string(),
                                Some(module_export_name(&specifier.imported)),
                                "named",
                                specifier.span.start,
                            ),
                        };
                        // The JS analyser reads the declaration-level
                        // `importKind` only; `import { type X }` stays `value`.
                        specifiers.push(ImportSpecifierFact {
                            local_name,
                            imported_name,
                            type_: type_.to_string(),
                            import_kind: import_kind.to_string(),
                            loc: self.lines.loc(offset),
                        });
                    }
                }
                self.imports.push(ImportFact {
                    source: declaration.source.value.display().to_string(),
                    import_kind: import_kind.to_string(),
                    re_export: false,
                    specifiers,
                    loc: self.lines.loc(declaration.span.start),
                });
            }
            Statement::ExportDeclaration(declaration) => {
                self.visit_declaration(&declaration.declaration);
                self.visit_export_declaration(&declaration.declaration, declaration.span.start);
            }
            Statement::ExportNamedDeclaration(declaration) => {
                for specifier in &declaration.specifiers {
                    let name = module_export_name(&specifier.exported);
                    let type_ = if name == "default" {
                        "default"
                    } else {
                        "named"
                    };
                    self.add_export(name, type_, "value", specifier.span.start);
                }
            }
            Statement::ExportFromDeclaration(declaration) => {
                let source = declaration.source.value.display().to_string();
                let mut specifiers = Vec::new();
                for specifier in &declaration.specifiers {
                    let exported = module_export_name(&specifier.exported);
                    let imported_name = match &specifier.local {
                        ModuleExportName::IdentifierName(identifier) => identifier.name.to_string(),
                        ModuleExportName::StringLiteral(_) => exported.clone(),
                        ModuleExportName::IdentifierReference(identifier) => {
                            identifier.name.to_string()
                        }
                    };
                    let type_ = if imported_name == "default" {
                        "default"
                    } else {
                        "named"
                    };
                    specifiers.push(ImportSpecifierFact {
                        local_name: exported.clone(),
                        imported_name: Some(imported_name),
                        type_: type_.to_string(),
                        // The JS analyser ignores `exportKind` on re-exports.
                        import_kind: "value".to_string(),
                        loc: self.lines.loc(specifier.span.start),
                    });
                    let export_type = if exported == "default" {
                        "default"
                    } else {
                        "named"
                    };
                    self.add_export(exported, export_type, "value", specifier.span.start);
                }
                if !specifiers.is_empty() {
                    self.imports.push(ImportFact {
                        source,
                        import_kind: "value".to_string(),
                        re_export: true,
                        specifiers,
                        loc: self.lines.loc(declaration.span.start),
                    });
                }
            }
            Statement::ExportDefaultDeclaration(declaration) => {
                self.visit_export_default(&declaration.declaration, declaration.span.start);
            }
            Statement::ExportAllDeclaration(declaration) => {
                match &declaration.exported {
                    // Babel represents `export * as ns from 'x'` as an
                    // ExportNamedDeclaration with a namespace specifier, so the
                    // JS analyser records it as a named re-export import.
                    Some(exported) => {
                        let name = module_export_name(exported);
                        let type_ = if name == "default" {
                            "default"
                        } else {
                            "named"
                        };
                        self.imports.push(ImportFact {
                            source: declaration.source.value.display().to_string(),
                            import_kind: "value".to_string(),
                            re_export: true,
                            specifiers: vec![ImportSpecifierFact {
                                local_name: name.clone(),
                                imported_name: Some(name.clone()),
                                type_: type_.to_string(),
                                import_kind: "value".to_string(),
                                loc: self.lines.loc(declaration.span.start),
                            }],
                            loc: self.lines.loc(declaration.span.start),
                        });
                        self.add_export(name, type_, "value", declaration.span.start);
                    }
                    None => {
                        self.star_exports.push(StarExportFact {
                            source: declaration.source.value.display().to_string(),
                            loc: self.lines.loc(declaration.span.start),
                        });
                    }
                }
            }
            Statement::TSExportAssignment(declaration) => {
                let name = match &declaration.expression {
                    Expression::Identifier(identifier) => identifier.name.to_string(),
                    _ => "anonymous".to_string(),
                };
                self.add_export(name, "default", "value", declaration.span.start);
            }
            Statement::VariableDeclaration(declaration) => {
                self.visit_variable_declaration(declaration);
            }
            Statement::FunctionDeclaration(function) => {
                if let Some(id) = &function.id {
                    self.add_declaration(id.name.as_str(), "function", function.span.start);
                }
            }
            Statement::ClassDeclaration(class) => {
                if let Some(id) = &class.id {
                    self.add_declaration(id.name.as_str(), "class", class.span.start);
                }
            }
            _ => {}
        }
    }
}

/// Extract analyser facts for one file (synchronous single-file entry used by
/// the gate scripts and tests). The analyser pipeline itself uses the batch
/// entries below so extraction runs in parallel.
#[napi]
pub fn extract_file_facts(
    source: String,
    path: String,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> Result<FileFacts> {
    Ok(extract_file(
        &source,
        &path,
        workspace_imports,
        workspace_exports_json,
    )?
    .facts)
}

/// Extract facts for a batch of files in parallel.
///
/// Each file is parsed and traversed in its own thread with no shared mutable
/// state; results are returned in input order. A panic inside one file is
/// contained and reported through that file's `error` so the rest of the batch
/// still completes.
#[napi]
pub fn extract_file_facts_batch(
    files: Vec<FileBatchInput>,
    threads: Option<u32>,
) -> Vec<FileFactsBatchResult> {
    run_batch(&files, threads, |file, index| {
        let extracted = guarded(|| {
            extract_file(
                &file.source,
                &file.path,
                file.workspace_imports.clone(),
                file.workspace_exports_json.clone(),
            )
        });
        match extracted {
            Ok(extracted) => FileFactsBatchResult {
                index: index as u32,
                facts: Some(extracted.facts),
                error: None,
            },
            Err(error) => FileFactsBatchResult {
                index: index as u32,
                facts: None,
                error: Some(error),
            },
        }
    })
}

/// Produce the per-file export/import signatures the workspace merge needs.
///
/// This is a full extraction internally (variable ids depend on the same
/// candidate walk the facts use), but it crosses the addon boundary as a small
/// signature object, and it runs in parallel like the facts batch.
#[napi]
pub fn extract_file_signatures_batch(
    files: Vec<FileSourceBatchInput>,
    threads: Option<u32>,
) -> Vec<FileSignatureBatchResult> {
    run_batch(&files, threads, |file, index| {
        let extracted = guarded(|| extract_file(&file.source, &file.path, None, None));
        match extracted {
            Ok(extracted) => FileSignatureBatchResult {
                index: index as u32,
                signature: Some(extracted.signature),
                error: None,
            },
            Err(error) => FileSignatureBatchResult {
                index: index as u32,
                signature: None,
                error: Some(error),
            },
        }
    })
}

#[napi]
pub fn prepare_file_signatures_batch(
    files: Vec<FileSourceBatchInput>,
    threads: Option<u32>,
) -> Vec<FileSignatureBatchResult> {
    if let Ok(mut cache) = parsed_cache().lock() {
        cache.clear();
    }
    run_batch(&files, threads, |file, index| {
        let prepared = guarded(|| -> Result<FileSignatureFacts> {
            let unit = parse_unit(&file.source, &file.path)?;
            let extracted = extract_from_unit(&unit, &file.path, None, None)?;
            let signature = extracted.signature;
            if let Ok(mut cache) = parsed_cache().lock() {
                cache.insert(cache_key(&file.path, &file.source), unit);
            }
            Ok(signature)
        });
        match prepared {
            Ok(signature) => FileSignatureBatchResult {
                index: index as u32,
                signature: Some(signature),
                error: None,
            },
            Err(error) => FileSignatureBatchResult {
                index: index as u32,
                signature: None,
                error: Some(error),
            },
        }
    })
}

/// Extract each file exactly once and return the final persisted payloads.
///
/// This is the M6c entry: the same pass that produces facts and the workspace
/// signature also renders the blob, row-backed fields and blocked vars, so the
/// JS side never rebuilds `ComponentFile` objects.
#[napi]
pub fn extract_file_payloads_batch(
    files: Vec<FilePayloadInput>,
    threads: Option<u32>,
) -> Vec<FilePayloadResult> {
    run_batch(&files, threads, |file, index| {
        let built = guarded(|| -> Result<(FileSignatureFacts, payload::PayloadOutput)> {
            let key = cache_key(&file.path, &file.source);
            let cached = parsed_cache()
                .lock()
                .ok()
                .and_then(|mut cache| cache.remove(&key));
            let extracted = match cached {
                Some(unit) => extract_from_unit(
                    &unit,
                    &file.path,
                    file.workspace_imports.clone(),
                    file.workspace_exports_json.clone(),
                )?,
                None => extract_file(
                    &file.source,
                    &file.path,
                    file.workspace_imports.clone(),
                    file.workspace_exports_json.clone(),
                )?,
            };
            let import_resolutions = parse_resolution_map(file.import_resolutions_json.as_deref());
            let dynamic_resolutions =
                parse_resolution_map(file.dynamic_resolutions_json.as_deref());
            let Extracted {
                mut facts,
                signature,
            } = extracted;
            payload::strip_non_candidate_sources(&mut facts);
            let output = payload::build_payload(
                &facts,
                &payload::PayloadInput {
                    path: &file.path,
                    hash: &file.hash,
                    finger_print: &file.finger_print,
                    package_id: file.package_id.as_deref(),
                    import_resolutions: &import_resolutions,
                    dynamic_resolutions: &dynamic_resolutions,
                },
            );
            Ok((signature, output))
        });
        match built {
            Ok((signature, output)) => FilePayloadResult {
                index: index as u32,
                signature: Some(signature),
                blob_json: Some(output.blob_json),
                rows_json: Some(output.rows_json),
                blocked_vars_json: Some(output.blocked_vars_json),
                has_literal_source: output.has_literal_source,
                error: None,
            },
            Err(error) => FilePayloadResult {
                index: index as u32,
                signature: None,
                blob_json: None,
                rows_json: None,
                blocked_vars_json: None,
                has_literal_source: false,
                error: Some(error),
            },
        }
    })
}

fn parse_resolution_map(raw: Option<&str>) -> HashMap<String, String> {
    raw.and_then(|raw| serde_json::from_str(raw).ok())
        .unwrap_or_default()
}

/// Number of parser invocations since the last reset. Used by the M6c gate to
/// prove the signature and payload passes share one parse per file.
#[napi]
pub fn native_parse_count() -> u32 {
    PARSE_COUNT.load(Ordering::Relaxed) as u32
}

#[napi]
pub fn reset_native_parse_count() {
    PARSE_COUNT.store(0, Ordering::Relaxed);
}

struct Extracted {
    facts: FileFacts,
    signature: FileSignatureFacts,
}

/// A parsed file retained between the signature pass and the payload pass.
///
/// The program borrows the allocator, so the allocator is boxed; boxing keeps
/// its address stable while the unit moves through the cache. Parsing happened
/// before the program was created, so no mutation of the arena can invalidate
/// the references. The cache is only read after the signature pass has
/// finished, and a unit is removed before it is used.
struct ParsedUnit {
    _allocator: Box<Allocator>,
    program: Program<'static>,
    source: String,
    diagnostics: Vec<DiagnosticFact>,
    flags: FlagsFact,
    jsx_spans: Vec<Span>,
}

// The arena itself is not `Sync`, but extraction only reads the AST and each
// unit is owned by one Rayon job at a time.
unsafe impl Send for ParsedUnit {}

static PARSE_COUNT: AtomicUsize = AtomicUsize::new(0);

fn parsed_cache() -> &'static Mutex<HashMap<String, ParsedUnit>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ParsedUnit>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_key(path: &str, source: &str) -> String {
    format!("{path}\u{1f}{}", hash::id(&[source]))
}

fn source_type_for(path: &str) -> SourceType {
    let base = match SourceType::from_path(path) {
        Ok(source_type) => source_type,
        Err(_) => SourceType::tsx(),
    };
    if base.is_typescript() {
        base
    } else {
        base.with_jsx(true)
    }
}

fn parse_single_unit(source: &str, _path: &str, source_type: SourceType) -> Result<ParsedUnit> {
    PARSE_COUNT.fetch_add(1, Ordering::Relaxed);
    // Keep the exact buffer the parser sees inside the unit: some AST nodes
    // borrow source slices, and the caller's batch input is dropped after the
    // signature pass.
    let source = source.to_string();
    let allocator = Box::new(Allocator::default());
    let ret = Parser::new(&allocator, &source, source_type)
        .with_options(ParseOptions {
            // Babel's AST has no ParenthesizedExpression node, but it does keep
            // `TSParenthesizedType`; oxc ties both to this flag.
            preserve_parens: true,
            ..ParseOptions::default()
        })
        .parse();
    let lines = Lines::new(&source);
    let diagnostics: Vec<DiagnosticFact> = ret
        .diagnostics
        .iter()
        .map(|diagnostic| {
            let offset = diagnostic
                .labels
                .first()
                .map_or(0, |label| label.span().start);
            DiagnosticFact {
                message: diagnostic.message.to_string(),
                loc: lines.loc(offset),
            }
        })
        .collect();
    let flags = classify(&source);
    let semantic = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&ret.program)
        .semantic;
    let mut jsx_spans: Vec<Span> = semantic
        .nodes()
        .iter()
        .filter_map(|node| match node.kind() {
            AstKind::JSXElement(element) => Some(element.span),
            _ => None,
        })
        .collect();
    jsx_spans.sort_unstable_by_key(|span| span.start);
    drop(semantic);

    // SAFETY: `allocator` is boxed and stays at the same address for the life
    // of the unit; the program only borrows that arena. `source` is moved
    // alongside it and the AST owns copied strings, not slices into `source`.
    let program: Program<'static> = unsafe { std::mem::transmute(ret.program) };
    Ok(ParsedUnit {
        _allocator: allocator,
        program,
        source,
        diagnostics,
        flags,
        jsx_spans,
    })
}

fn parse_unit(source: &str, path: &str) -> Result<ParsedUnit> {
    let base = source_type_for(path);
    let first = parse_single_unit(source, path, base)?;
    if base.is_typescript() && !base.is_jsx() && !first.diagnostics.is_empty() {
        let retry = parse_single_unit(source, path, base.with_jsx(true))?;
        if retry.diagnostics.len() < first.diagnostics.len() {
            return Ok(retry);
        }
    }
    Ok(first)
}

fn extract_from_unit(
    unit: &ParsedUnit,
    path: &str,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> Result<Extracted> {
    let source = unit.source.as_str();
    let lines = Lines::new(source);
    let flags = unit.flags;
    let diagnostics = unit.diagnostics.clone();
    let semantic = SemanticBuilder::new()
        .with_build_nodes(true)
        .build(&unit.program)
        .semantic;
    let mut extractor = Extractor {
        lines: &lines,
        jsx_spans: unit.jsx_spans.clone(),
        imports: Vec::new(),
        exports: Vec::new(),
        star_exports: Vec::new(),
        declarations: Vec::new(),
    };
    for statement in &unit.program.body {
        extractor.visit_statement(statement);
    }
    let variables = vars::extract_variable_model(
        path,
        source,
        semantic.nodes(),
        semantic.scoping(),
        &lines,
        &extractor.imports,
        flags.has_jsx || flags.has_jsx_like,
        workspace_imports,
        workspace_exports_json,
    );
    let types = types::extract_type_model(semantic.nodes(), &lines, &extractor.imports);
    let signature = build_signature(
        path,
        &extractor.exports,
        &extractor.imports,
        &extractor.star_exports,
        &variables.dynamic_imports,
        &variables.vars,
        &types.declarations,
    );
    let ts_types_json = serde_json::to_string(&types.declarations)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let entry_point_json = types
        .entry_point
        .map(|entry_point| serde_json::to_string(&entry_point))
        .transpose()
        .map_err(|error| Error::from_reason(error.to_string()))?;
    Ok(Extracted {
        facts: FileFacts {
            path: path.to_string(),
            imports: extractor.imports,
            exports: extractor.exports,
            star_exports: extractor.star_exports,
            declarations: extractor.declarations,
            flags,
            diagnostics,
            vars: variables.vars,
            block_scopes: variables.block_scopes,
            blocked_vars: variables.blocked_vars,
            relations: variables.relations,
            dynamic_imports: variables.dynamic_imports,
            ts_types_json,
            entry_point_json,
        },
        signature,
    })
}


/// Babel enables both the `typescript` and `jsx` plugins for every file, so a
/// `.ts` file may contain JSX (`packages/sample-project/gaps/src/types.ts`
/// does) while an angle-bracket type assertion is still valid TS. Oxc has a
/// single source variant, so prefer plain TypeScript and retry as TSX when
/// that parse fails: a genuine `.ts` JSX file errors without JSX, while a
/// `.ts` file with `<T>value` assertions parses cleanly and never retries.
fn extract_file(
    source: &str,
    path: &str,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> Result<Extracted> {
    let unit = parse_unit(source, path)?;
    extract_from_unit(&unit, path, workspace_imports, workspace_exports_json)
}

/// Run one job per input on a dedicated Rayon pool. `num_threads` comes from
/// the caller (`NEXIQ_NATIVE_THREADS` / the package's worker budget); 0 or
/// absent uses every available core. `collect` from an indexed parallel
/// iterator preserves input order, so output is independent of thread count.
fn run_batch<T, R>(
    inputs: &[T],
    threads: Option<u32>,
    job: impl Fn(&T, usize) -> R + Sync + Send,
) -> Vec<R>
where
    T: Sync,
    R: Send,
{
    let count = threads
        .filter(|value| *value > 0)
        .map(|value| value as usize)
        .unwrap_or_else(|| {
            std::thread::available_parallelism()
                .map(|value| value.get())
                .unwrap_or(1)
        });
    let pool = rayon::ThreadPoolBuilder::new().num_threads(count).build();
    match pool {
        Ok(pool) => pool.install(|| {
            inputs
                .par_iter()
                .enumerate()
                .map(|(index, input)| job(input, index))
                .collect()
        }),
        Err(_) => inputs
            .iter()
            .enumerate()
            .map(|(index, input)| job(input, index))
            .collect(),
    }
}

/// Contain a panic (or napi error) inside one file's job.
fn guarded<T>(job: impl FnOnce() -> Result<T>) -> std::result::Result<T, String> {
    match catch_unwind(AssertUnwindSafe(job)) {
        Ok(Ok(value)) => Ok(value),
        Ok(Err(error)) => Err(error.to_string()),
        Err(payload) => {
            let message = payload
                .downcast_ref::<&str>()
                .map(|message| (*message).to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            Err(format!("native extraction panicked: {message}"))
        }
    }
}

/// Export/import signature matching `collectExportTable` in
/// `src/native/workspace.ts`: local ids come from variables (including nested
/// ones) and type declarations; every export also gets its deterministic
/// placeholder id.
fn build_signature(
    path: &str,
    exports: &[ExportFact],
    imports: &[ImportFact],
    star_exports: &[StarExportFact],
    dynamic_imports: &[DynamicImportFact],
    vars: &[VarFact],
    type_declarations: &[serde_json::Value],
) -> FileSignatureFacts {
    fn collect_variable_ids(vars: &[VarFact], map: &mut HashMap<String, String>) {
        // `Scope.add` registers every pattern identifier against the declaring
        // variable, so `getVariableID("useUser")` resolves to the root
        // variable of `const { useUser } = ...`.
        fn collect_pattern(value: &serde_json::Value, id: &str, map: &mut HashMap<String, String>) {
            match value.get("type").and_then(|type_| type_.as_str()) {
                Some("identifier") => {
                    if let Some(name) = value.get("name").and_then(|name| name.as_str()) {
                        map.insert(name.to_string(), id.to_string());
                    }
                }
                Some("object") => {
                    let properties = value
                        .get("properties")
                        .and_then(|properties| properties.as_array());
                    for property in properties.into_iter().flatten() {
                        if let Some(child) = property.get("value") {
                            collect_pattern(child, id, map);
                        }
                    }
                }
                Some("array") => {
                    let elements = value
                        .get("elements")
                        .and_then(|elements| elements.as_array());
                    for element in elements.into_iter().flatten() {
                        if element.is_null() {
                            continue;
                        }
                        if let Some(child) = element.get("value") {
                            collect_pattern(child, id, map);
                        }
                    }
                }
                Some("rest") => {
                    if let Some(child) = value.get("argument") {
                        collect_pattern(child, id, map);
                    }
                }
                _ => {}
            }
        }

        for variable in vars {
            map.insert(variable.name.clone(), variable.id.clone());
            if let Ok(pattern) = serde_json::from_str::<serde_json::Value>(&variable.name_json) {
                collect_pattern(&pattern, &variable.id, map);
            }
            collect_variable_ids(&variable.var, map);
        }
    }
    let mut variable_ids: HashMap<String, String> = HashMap::new();
    collect_variable_ids(vars, &mut variable_ids);

    let mut type_ids: HashMap<&str, String> = HashMap::new();
    for declaration in type_declarations {
        if let Some(name) = declaration
            .get("name")
            .and_then(|name| name.get("name"))
            .and_then(|name| name.as_str())
        {
            type_ids.insert(name, crate::hash::id(&[path, name]));
        }
    }

    let mut default_name = None;
    let mut signature_exports = Vec::with_capacity(exports.len());
    for exported in exports {
        if exported.type_ == "default" {
            default_name = Some(exported.name.clone());
        }
        let local_id = variable_ids
            .get(exported.name.as_str())
            .cloned()
            .or_else(|| type_ids.get(exported.name.as_str()).cloned());
        signature_exports.push(SignatureExportFact {
            name: exported.name.clone(),
            local_id,
            fallback_id: crate::hash::id(&[path, &exported.name]),
        });
    }

    let mut signature_imports = Vec::new();
    for import in imports {
        for specifier in &import.specifiers {
            signature_imports.push(SignatureImportFact {
                local_name: specifier.local_name.clone(),
                source: import.source.clone(),
                imported_name: specifier.imported_name.clone(),
                type_: specifier.type_.clone(),
            });
        }
    }

    let mut import_sources: Vec<String> = Vec::new();
    for import in imports {
        if !import_sources.contains(&import.source) {
            import_sources.push(import.source.clone());
        }
    }
    for star in star_exports {
        if !import_sources.contains(&star.source) {
            import_sources.push(star.source.clone());
        }
    }

    FileSignatureFacts {
        path: path.to_string(),
        exports: signature_exports,
        default_name,
        imports: signature_imports,
        stars: star_exports
            .iter()
            .map(|star| star.source.clone())
            .collect(),
        import_sources,
        dynamic_sources: dynamic_imports
            .iter()
            .map(|dynamic| dynamic.source.clone())
            .collect(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_batch_preserves_input_order() {
        let inputs: Vec<u32> = (0..64).collect();
        let doubled = run_batch(&inputs, Some(4), |&value, _index| value * 2);
        assert_eq!(doubled, (0..64).map(|value| value * 2).collect::<Vec<_>>());
        let serial = run_batch(&inputs, Some(1), |&value, _index| value * 2);
        assert_eq!(serial, doubled);
        let automatic = run_batch(&inputs, None, |&value, _index| value * 2);
        assert_eq!(automatic, doubled);
    }

    #[test]
    fn guarded_reports_a_per_file_failure() {
        let error = guarded(|| -> Result<()> {
            let values: Vec<u8> = Vec::new();
            let _ = values[3];
            Ok(())
        })
        .unwrap_err();
        assert!(error.contains("panicked"));
    }
}
