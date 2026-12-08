//! Native (oxc-backed) analyser facts, v0 (M2).
//!
//! `extractFileFacts` reports the *facts* the JS analyser derives from a single
//! file's AST. It deliberately does not compute analyser ids (the JS wrapper
//! derives them) and does not resolve module specifiers: `source` is the raw
//! specifier as written. The gate in `scripts/native/gate.ts` maps a raw
//! specifier through the analyser's own resolver before diffing against a
//! golden dump.

mod hash;
mod render;
mod types;
mod usage;
mod vars;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_parser::{ParseOptions, Parser};
use oxc_semantic::SemanticBuilder;
use oxc_span::{SourceType, Span};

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
pub struct StarExportFact {
    /// Raw module specifier, unresolved.
    pub source: String,
    pub loc: LocFact,
}

#[napi(object)]
pub struct DeclarationFact {
    pub name: String,
    /// `const` | `let` | `var` | `function` | `class`.
    pub kind: String,
    pub loc: LocFact,
}

#[napi(object)]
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
pub struct DiagnosticFact {
    pub message: String,
    pub loc: LocFact,
}

#[napi(object)]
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
pub struct DynamicImportFact {
    pub source: String,
    pub owner: String,
    pub loc: LocFact,
}

#[napi(object)]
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

/// Extract analyser facts for one file.
///
/// Babel enables both the `typescript` and `jsx` plugins for every file, so a
/// `.ts` file may contain JSX (`packages/sample-project/gaps/src/types.ts`
/// does) while an angle-bracket type assertion is still valid TS. Oxc has a
/// single source variant, so prefer plain TypeScript and retry as TSX when
/// that parse fails: a genuine `.ts` JSX file errors without JSX, while a
/// `.ts` file with `<T>value` assertions parses cleanly and never retries.
#[napi]
pub fn extract_file_facts(
    source: String,
    path: String,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> Result<FileFacts> {
    let base = match SourceType::from_path(&path) {
        Ok(source_type) => source_type,
        Err(_) => SourceType::tsx(),
    };
    let base = if base.is_typescript() {
        base
    } else {
        base.with_jsx(true)
    };
    let first = extract_with(
        &source,
        &path,
        base,
        workspace_imports.clone(),
        workspace_exports_json.clone(),
    )?;
    if base.is_typescript() && !base.is_jsx() && !first.diagnostics.is_empty() {
        let retry = extract_with(
            &source,
            &path,
            base.with_jsx(true),
            workspace_imports,
            workspace_exports_json,
        )?;
        if retry.diagnostics.len() < first.diagnostics.len() {
            return Ok(retry);
        }
    }
    Ok(first)
}

fn extract_with(
    source: &str,
    path: &str,
    source_type: SourceType,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> Result<FileFacts> {
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, source, source_type)
        .with_options(ParseOptions {
            // Babel's AST has no ParenthesizedExpression node, but it does keep
            // `TSParenthesizedType`; oxc ties both to this flag.
            preserve_parens: true,
            ..ParseOptions::default()
        })
        .parse();
    let lines = Lines::new(&source);
    let flags = classify(&source);

    let diagnostics = ret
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

    let mut extractor = Extractor {
        lines: &lines,
        jsx_spans,
        imports: Vec::new(),
        exports: Vec::new(),
        star_exports: Vec::new(),
        declarations: Vec::new(),
    };
    for statement in &ret.program.body {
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
    let ts_types_json = serde_json::to_string(&types.declarations)
        .map_err(|error| Error::from_reason(error.to_string()))?;
    let entry_point_json = types
        .entry_point
        .map(|entry_point| serde_json::to_string(&entry_point))
        .transpose()
        .map_err(|error| Error::from_reason(error.to_string()))?;

    Ok(FileFacts {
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
    })
}
