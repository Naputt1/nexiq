//! M3a: top-level entries of the analyser's variable model.
//!
//! The JS analyser walks the Babel AST with visitors that create variables
//! (`variableDeclaration`, `functionDeclaration`, `arrowFunctionExpression`,
//! `functionExpression`, `classDeclaration`, `JSXElement`, `TSEnumDeclaration`,
//! `TSNamespaceDeclaration`, `TSDeclareFunction`). `File.addVariable` places
//! each one in the *deepest* scope whose span contains its location, so the
//! entries serialized directly under `fileData.var` are the variables whose
//! location is not inside a function/class variable scope or a block scope.
//! This module rebuilds that classification from the oxc AST and semantic node
//! tree, then keeps only module-scope entries.
//!
//! Nested entries (M3b), props/tsTypes (M3c), React state/memo/ref/call-hook
//! children (which need `getVariableComponentName` + component bookkeeping)
//! and ids are intentionally not produced here.

use std::collections::{HashMap, HashSet};

use napi_derive::napi;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_semantic::{AstNodes, NodeId};
use oxc_span::{GetSpan, Span};

use crate::{callee_name, strip_parens, Lines, LocFact};

/// One top-level variable record as the analyser would serialize it.
#[napi(object)]
pub struct VarFact {
    /// `normal` | `component` | `hook` | `class`.
    pub kind: String,
    /// `identifier` | `object` | `array`.
    pub name_type: String,
    /// Display name: identifier name, `anonymous@line:column`, `jsx@line:column`
    /// or the generated pattern source for destructuring patterns.
    pub name: String,
    /// `function` | `data` | `jsx` | `class`.
    #[napi(js_name = "type")]
    pub type_: String,
    pub loc: LocFact,
    /// Direct children the native walk can derive (M3b/M4 may add more).
    pub child_count: u32,
    /// `const` | `let` | `var` | `using` | `await using` when applicable.
    pub declaration_kind: Option<String>,
}

#[derive(Clone, Copy)]
struct SpanLoc {
    start: LocFact,
    end: LocFact,
}

struct ImportInfo {
    source: String,
    type_: String,
    imported_name: Option<String>,
}

struct Candidate {
    kind: &'static str,
    name_type: &'static str,
    name: String,
    type_: &'static str,
    declaration_kind: Option<&'static str>,
    loc: LocFact,
    scope: Option<SpanLoc>,
    /// Span of the AST node that produced the candidate; used to skip
    /// self-containment when computing child counts.
    span: Span,
    child_count: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScopeBlock {
    Program,
    FunctionDeclaration,
    ArrowFunction,
    Other,
}

enum FnNode<'ast, 'node> {
    Arrow(&'node ArrowFunctionExpression<'ast>),
    Function(&'node Function<'ast>),
}

pub(crate) fn extract_vars(
    nodes: &AstNodes<'_>,
    lines: &Lines<'_>,
    imports: &[crate::ImportFact],
    scan_react: bool,
) -> Vec<VarFact> {
    let mut import_map: HashMap<String, ImportInfo> = HashMap::new();
    for import in imports {
        for specifier in &import.specifiers {
            import_map.insert(
                specifier.local_name.clone(),
                ImportInfo {
                    source: import.source.clone(),
                    type_: specifier.type_.clone(),
                    imported_name: specifier.imported_name.clone(),
                },
            );
        }
    }

    let state_setters = state_setters(nodes, &import_map);
    let ctx = Ctx {
        nodes,
        lines,
        imports: &import_map,
        scan_react,
        jsx_attribute_spans: jsx_attribute_spans(nodes),
        state_setters,
    };

    let mut candidates: Vec<Candidate> = Vec::new();
    for (node_id, node) in nodes.iter_enumerated() {
        match node.kind() {
            AstKind::VariableDeclarator(declarator) => {
                if let Some(candidate) = ctx.variable_declarator(node_id, declarator) {
                    candidates.push(candidate);
                }
            }
            AstKind::Function(function) => {
                if let Some(candidate) = ctx.function(node_id, function) {
                    candidates.push(candidate);
                }
            }
            AstKind::ArrowFunctionExpression(arrow) => {
                if let Some(candidate) = ctx.arrow(node_id, arrow) {
                    candidates.push(candidate);
                }
            }
            AstKind::Class(class) => {
                if let Some(candidate) = ctx.class(class) {
                    candidates.push(candidate);
                }
            }
            AstKind::MethodDefinition(method) => {
                if let Some(candidate) = ctx.method(method) {
                    candidates.push(candidate);
                }
            }
            AstKind::PropertyDefinition(property) => {
                if let Some(candidate) = ctx.property(property) {
                    candidates.push(candidate);
                }
            }
            AstKind::JSXElement(element) => {
                if let Some(candidate) = ctx.jsx_element(element) {
                    candidates.push(candidate);
                }
            }
            AstKind::JSXFragment(fragment) => {
                candidates.push(ctx.jsx_fragment(fragment));
            }
            AstKind::TSEnumDeclaration(declaration) => {
                candidates.push(ctx.ts_enum(declaration));
                for member in &declaration.body.members {
                    if let TSEnumMemberName::Identifier(identifier) = &member.id {
                        candidates.push(ctx.ts_enum_member(identifier));
                    }
                }
            }
            AstKind::TSNamespaceDeclaration(declaration) => {
                candidates.push(ctx.ts_namespace(declaration));
            }
            AstKind::TSGlobalDeclaration(declaration) => {
                candidates.push(ctx.ts_global(declaration));
            }
            _ => {}
        }
    }

    // Block scopes registered by `analyzer/blockScope.ts`. Function bodies are
    // `FunctionBody` nodes in oxc (not `BlockStatement`), so every
    // `BlockStatement` here is a real block scope.
    let block_scopes: Vec<SpanLoc> = nodes
        .iter()
        .filter_map(|node| match node.kind() {
            AstKind::BlockStatement(block) => Some(ctx.span_loc(block.span)),
            AstKind::SwitchStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::ForStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::ForInStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::ForOfStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::WhileStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::DoWhileStatement(statement) => Some(ctx.span_loc(statement.span)),
            AstKind::CatchClause(clause) => Some(ctx.span_loc(clause.span)),
            AstKind::StaticBlock(block) => Some(ctx.span_loc(block.span)),
            _ => None,
        })
        .collect();

    compute_child_counts(&mut candidates, &block_scopes);

    let mut top_level = Vec::new();
    for index in 0..candidates.len() {
        let candidate = &candidates[index];
        let in_block = block_scopes
            .iter()
            .any(|scope| scope_contains(scope, candidate.loc));
        let in_variable_scope = candidates.iter().any(|other| {
            other.span != candidate.span
                && other
                    .scope
                    .is_some_and(|scope| scope_contains(&scope, candidate.loc))
        });
        if in_block || in_variable_scope {
            continue;
        }
        top_level.push(VarFact {
            kind: candidate.kind.to_string(),
            name_type: candidate.name_type.to_string(),
            name: candidate.name.clone(),
            type_: candidate.type_.to_string(),
            loc: candidate.loc,
            child_count: candidate.child_count,
            declaration_kind: candidate.declaration_kind.map(str::to_string),
        });
    }
    top_level
}

struct Ctx<'ast, 'borrow, 'src> {
    nodes: &'borrow AstNodes<'ast>,
    lines: &'borrow Lines<'src>,
    imports: &'borrow HashMap<String, ImportInfo>,
    scan_react: bool,
    jsx_attribute_spans: HashSet<(u32, u32)>,
    state_setters: HashMap<String, String>,
}

impl<'ast, 'borrow, 'src> Ctx<'ast, 'borrow, 'src> {
    fn loc(&self, offset: u32) -> LocFact {
        self.lines.loc(offset)
    }

    fn span_loc(&self, span: Span) -> SpanLoc {
        SpanLoc {
            start: self.loc(span.start),
            end: self.loc(span.end),
        }
    }

    fn node_span(&self, node_id: NodeId) -> Span {
        self.nodes.kind(node_id).span()
    }

    /// Mirrors `path.scope.block.type` in Babel: walk up to the nearest
    /// Scopable node.
    fn nearest_scope_block(&self, node_id: NodeId) -> ScopeBlock {
        let mut current = self.nodes.parent_id(node_id);
        loop {
            match self.nodes.kind(current) {
                AstKind::Program(_) => return ScopeBlock::Program,
                AstKind::Function(function)
                    if function.r#type == FunctionType::FunctionDeclaration =>
                {
                    return ScopeBlock::FunctionDeclaration;
                }
                AstKind::ArrowFunctionExpression(_) => return ScopeBlock::ArrowFunction,
                AstKind::Function(_)
                | AstKind::BlockStatement(_)
                | AstKind::CatchClause(_)
                | AstKind::DoWhileStatement(_)
                | AstKind::ForInStatement(_)
                | AstKind::ForStatement(_)
                | AstKind::ForOfStatement(_)
                | AstKind::WhileStatement(_)
                | AstKind::SwitchStatement(_)
                | AstKind::Class(_)
                | AstKind::MethodDefinition(_)
                | AstKind::StaticBlock(_)
                | AstKind::TSModuleBlock(_) => return ScopeBlock::Other,
                _ => {}
            }
            let parent = self.nodes.parent_id(current);
            if parent == current {
                return ScopeBlock::Other;
            }
            current = parent;
        }
    }

    fn variable_declarator(
        &self,
        node_id: NodeId,
        declarator: &VariableDeclarator<'_>,
    ) -> Option<Candidate> {
        let declaration_kind = match self.nodes.parent_kind(node_id) {
            AstKind::VariableDeclaration(declaration) => Some(declaration_kind(declaration.kind)),
            _ => None,
        };
        let loc = self.loc(declarator.id.span().start);
        let init = declarator.init.as_ref().map(strip_parens);

        // `useState`/`useMemo`/... declarators create state/memo/... variables
        // only inside a component or hook (`getVariableComponentName`); at the
        // file's top level they create nothing. Nested ones are M4.
        if let Some(Expression::CallExpression(call)) = init {
            if react_hook_info(self.imports, call).is_some() {
                return None;
            }
        }

        let BindingPattern::BindingIdentifier(identifier) = &declarator.id else {
            let Some((name_type, name)) = pattern_display(&declarator.id) else {
                return None;
            };
            return Some(Candidate {
                kind: "normal",
                name_type,
                name,
                type_: "data",
                // `processPattern` does not forward declarationKind for
                // destructuring patterns; `addVariable` defaults to const.
                declaration_kind: Some("const"),
                loc,
                scope: None,
                span: declarator.span,
                child_count: 0,
            });
        };

        let name = identifier.name.to_string();
        let forward_ref = init
            .and_then(as_call)
            .filter(|call| is_forward_ref_call(self.imports, call))
            .is_some();
        let inner_fn_span = if forward_ref {
            init.and_then(as_call)
                .and_then(|call| call.arguments.first())
                .map(|argument| argument.span())
        } else {
            init.map(|expression| expression.span())
        };
        let inner_fn = if forward_ref {
            init.and_then(as_call).and_then(first_argument_function)
        } else {
            init.and_then(as_function_like)
        };

        if let Some(inner_fn) = &inner_fn {
            if self.scan_react && self.function_like_returns_jsx(inner_fn) {
                return Some(self.component_candidate(
                    &name,
                    loc,
                    self.span_loc(self.function_like_span(inner_fn)),
                    declarator.span,
                    None,
                ));
            }
        }

        if matches!(init, Some(Expression::JSXElement(_))) {
            return Some(Candidate {
                kind: "normal",
                name_type: "identifier",
                name,
                type_: "jsx",
                declaration_kind,
                loc,
                scope: None,
                span: declarator.span,
                child_count: 0,
            });
        }

        if let Some(span) = inner_fn_span {
            if is_hook(&name) {
                return Some(Candidate {
                    kind: "hook",
                    name_type: "identifier",
                    name,
                    type_: "function",
                    declaration_kind,
                    loc,
                    scope: Some(self.span_loc(span)),
                    span: declarator.span,
                    child_count: 0,
                });
            }
        }

        if let Some(Expression::CallExpression(call)) = init {
            if let Some(wrapped) = self.nested_function_argument(call) {
                let scope = self.wrapped_scope_span(&wrapped);
                if self.scan_react && self.function_like_returns_jsx(&wrapped) {
                    return Some(self.component_candidate(
                        &name,
                        loc,
                        scope,
                        declarator.span,
                        None,
                    ));
                }
                if is_hook(&name) {
                    return Some(Candidate {
                        kind: "hook",
                        name_type: "identifier",
                        name,
                        type_: "function",
                        declaration_kind,
                        loc,
                        scope: Some(scope),
                        span: declarator.span,
                        child_count: 0,
                    });
                }
                return Some(Candidate {
                    kind: "normal",
                    name_type: "identifier",
                    name,
                    type_: "function",
                    declaration_kind,
                    loc,
                    scope: Some(scope),
                    span: declarator.span,
                    child_count: 0,
                });
            }
            return Some(self.data_candidate(name, loc, declaration_kind, declarator.span));
        }

        let scope_block = self.nearest_scope_block(node_id);
        if scope_block == ScopeBlock::Program {
            if let Some(expression) = init {
                if let Some(function) = as_function_like(expression) {
                    let scope = self.body_span(&function);
                    if self.scan_react && self.function_like_returns_jsx(&function) {
                        return Some(self.component_candidate(
                            &name,
                            loc,
                            scope,
                            declarator.span,
                            None,
                        ));
                    }
                    if is_hook(&name) {
                        return Some(Candidate {
                            kind: "hook",
                            name_type: "identifier",
                            name,
                            type_: "function",
                            declaration_kind,
                            loc,
                            scope: Some(scope),
                            span: declarator.span,
                            child_count: 0,
                        });
                    }
                    return Some(Candidate {
                        kind: "normal",
                        name_type: "identifier",
                        name,
                        type_: "function",
                        declaration_kind,
                        loc,
                        scope: Some(scope),
                        span: declarator.span,
                        child_count: 0,
                    });
                }
            }
            return Some(self.data_candidate(name, loc, declaration_kind, declarator.span));
        }

        if let Some(Expression::ArrowFunctionExpression(arrow)) = init {
            if matches!(
                scope_block,
                ScopeBlock::FunctionDeclaration | ScopeBlock::ArrowFunction
            ) {
                return Some(Candidate {
                    kind: "normal",
                    name_type: "identifier",
                    name,
                    type_: "function",
                    declaration_kind,
                    loc,
                    scope: Some(self.span_loc(arrow.span)),
                    span: declarator.span,
                    child_count: 0,
                });
            }
        }

        Some(self.data_candidate(name, loc, declaration_kind, declarator.span))
    }

    fn data_candidate(
        &self,
        name: String,
        loc: LocFact,
        declaration_kind: Option<&'static str>,
        span: Span,
    ) -> Candidate {
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name,
            type_: "data",
            declaration_kind,
            loc,
            scope: None,
            span,
            child_count: 0,
        }
    }

    fn component_candidate(
        &self,
        name: &str,
        loc: LocFact,
        scope: SpanLoc,
        span: Span,
        declaration_kind: Option<&'static str>,
    ) -> Candidate {
        Candidate {
            kind: "component",
            name_type: "identifier",
            name: name.to_string(),
            type_: "function",
            declaration_kind,
            loc,
            scope: Some(scope),
            span,
            child_count: 0,
        }
    }

    fn function(&self, node_id: NodeId, function: &Function<'_>) -> Option<Candidate> {
        match function.r#type {
            FunctionType::FunctionDeclaration => self.function_declaration(node_id, function),
            FunctionType::FunctionExpression => {
                if self.is_non_function_node(node_id) {
                    return None;
                }
                self.function_expression(node_id, function)
            }
            FunctionType::TSDeclareFunction => self.ts_declare_function(function),
            FunctionType::TSEmptyBodyFunctionExpression => None,
        }
    }

    /// Babel has separate `ClassMethod`/`ObjectMethod` nodes, so its
    /// `FunctionExpression` visitor never sees those values. oxc stores them as
    /// `Function` nodes.
    fn is_non_function_node(&self, node_id: NodeId) -> bool {
        match self.nodes.parent_kind(node_id) {
            AstKind::MethodDefinition(_) => true,
            AstKind::ObjectProperty(property) => {
                property.method || property.kind != PropertyKind::Init
            }
            _ => false,
        }
    }

    fn function_declaration(&self, node_id: NodeId, function: &Function<'_>) -> Option<Candidate> {
        let identifier = function.id.as_ref()?;
        let name = identifier.name.to_string();
        let loc = self.loc(identifier.span.start);
        let scope = self.span_loc(function.span);
        let span = function.span;
        let scope_block = self.nearest_scope_block(node_id);

        if scope_block == ScopeBlock::Program
            && self.scan_react
            && self.return_jsx_function(function)
        {
            return Some(self.component_candidate(&name, loc, scope, span, None));
        }
        if scope_block == ScopeBlock::Program && is_hook(&name) {
            return Some(Candidate {
                kind: "hook",
                name_type: "identifier",
                name,
                type_: "function",
                declaration_kind: None,
                loc,
                scope: Some(scope),
                span,
                child_count: 0,
            });
        }
        Some(Candidate {
            kind: "normal",
            name_type: "identifier",
            name,
            type_: "function",
            declaration_kind: Some("const"),
            loc,
            scope: Some(scope),
            span,
            child_count: 0,
        })
    }

    fn function_expression(&self, node_id: NodeId, function: &Function<'_>) -> Option<Candidate> {
        if matches!(
            self.nodes.parent_kind(node_id),
            AstKind::VariableDeclarator(_)
        ) {
            return None;
        }
        if self.assigned_call_wrapper(node_id, function.id.is_some()) {
            return None;
        }
        if self.parent_call_is_wrapper(node_id, true) {
            return None;
        }
        self.anonymous_function(node_id, function.span)
    }

    fn arrow(&self, node_id: NodeId, arrow: &ArrowFunctionExpression<'_>) -> Option<Candidate> {
        if matches!(
            self.nodes.parent_kind(node_id),
            AstKind::VariableDeclarator(_)
        ) {
            return None;
        }
        if self.assigned_call_wrapper(node_id, false) {
            return None;
        }
        if self.parent_call_is_wrapper(node_id, true) {
            return None;
        }
        if self
            .jsx_attribute_spans
            .contains(&(arrow.span.start, arrow.span.end))
        {
            return None;
        }
        self.anonymous_function(node_id, arrow.span)
    }

    /// Shared tail of the arrow/function-expression visitors: anonymous name or
    /// state-updater name, normal function kind, whole-node scope.
    fn anonymous_function(&self, node_id: NodeId, span: Span) -> Option<Candidate> {
        let loc = self.loc(span.start);
        let name = self
            .state_updater_name(node_id, span)
            .unwrap_or_else(|| format!("anonymous@{}:{}", loc.line, loc.column));
        Some(Candidate {
            kind: "normal",
            name_type: "identifier",
            name,
            type_: "function",
            declaration_kind: Some("const"),
            loc,
            scope: Some(self.span_loc(span)),
            span,
            child_count: 0,
        })
    }

    fn state_updater_name(&self, node_id: NodeId, span: Span) -> Option<String> {
        let AstKind::CallExpression(call) = self.nodes.parent_kind(node_id) else {
            return None;
        };
        let first = call.arguments.first()?;
        if first.span() != span {
            return None;
        }
        let Expression::Identifier(callee) = strip_parens(&call.callee) else {
            return None;
        };
        self.state_setters
            .get(callee.name.as_str())
            .map(|setter| format!("{setter}Updater"))
    }

    /// `getAssignedCallWrapperInfo`: walk through call arguments; when the
    /// enclosing call is assigned to a declarator and called `debounce` or a
    /// `use*` hook, the function is handled by the outer declarator.
    fn assigned_call_wrapper(&self, node_id: NodeId, has_id: bool) -> bool {
        if has_id {
            return false;
        }
        let mut current = node_id;
        let mut moved = false;
        let mut call = None;
        loop {
            let parent = self.nodes.parent_id(current);
            let AstKind::CallExpression(parent_call) = self.nodes.kind(parent) else {
                break;
            };
            let current_span = self.node_span(current);
            if !parent_call
                .arguments
                .iter()
                .any(|argument| argument.span() == current_span)
            {
                break;
            }
            current = parent;
            call = Some(parent_call);
            moved = true;
            if self.nodes.parent_id(current) == current {
                break;
            }
        }
        if !moved {
            return false;
        }
        let Some(call) = call else {
            return false;
        };
        if !matches!(
            self.nodes.parent_kind(current),
            AstKind::VariableDeclarator(_)
        ) {
            return false;
        }
        let Some(callee_name) = callee_name(&call.callee) else {
            return false;
        };
        callee_name == "debounce" || callee_name.starts_with("use")
    }

    /// Direct parent call is useCallback/useMemo/useEffect/forwardRef/memo
    /// (identifier or member property), or the grandparent is a useCallback
    /// call.
    fn parent_call_is_wrapper(&self, node_id: NodeId, allow_grandparent: bool) -> bool {
        let parent = self.nodes.parent_id(node_id);
        let AstKind::CallExpression(call) = self.nodes.kind(parent) else {
            return false;
        };
        match strip_parens(&call.callee) {
            Expression::Identifier(identifier) => {
                if matches!(
                    identifier.name.as_str(),
                    "useCallback" | "useMemo" | "useEffect" | "forwardRef" | "memo"
                ) {
                    return true;
                }
            }
            Expression::StaticMemberExpression(member) => {
                if matches!(member.property.name.as_str(), "forwardRef" | "memo") {
                    return true;
                }
            }
            _ => {}
        }
        if allow_grandparent {
            if let AstKind::CallExpression(grandparent) = self.nodes.parent_kind(parent) {
                if let Expression::Identifier(identifier) = strip_parens(&grandparent.callee) {
                    return identifier.name == "useCallback";
                }
            }
        }
        false
    }

    fn nested_function_argument<'node>(
        &self,
        call: &'node CallExpression<'ast>,
    ) -> Option<FnNode<'ast, 'node>> {
        for argument in &call.arguments {
            match argument {
                Argument::ArrowFunctionExpression(arrow) => {
                    return Some(FnNode::Arrow(arrow));
                }
                Argument::FunctionExpression(function) => {
                    return Some(FnNode::Function(function));
                }
                Argument::CallExpression(inner) => {
                    if let Some(found) = self.nested_function_argument(inner) {
                        return Some(found);
                    }
                }
                _ => {}
            }
        }
        None
    }

    fn class(&self, class: &Class<'_>) -> Option<Candidate> {
        if class.id.is_none() && class.r#type == ClassType::ClassDeclaration {
            return None;
        }
        let name = class
            .id
            .as_ref()
            .map_or_else(|| "anonymous".to_string(), |id| id.name.to_string());
        let loc = class
            .id
            .as_ref()
            .map_or_else(|| self.loc(class.span.start), |id| self.loc(id.span.start));
        let scope = self.span_loc(class.span);
        let is_component = self.scan_react
            && class.body.body.iter().any(|element| match element {
                ClassElement::MethodDefinition(method) => {
                    key_name(&method.key).as_deref() == Some("render")
                        && self.return_jsx_function(&method.value)
                }
                ClassElement::PropertyDefinition(property) => {
                    key_name(&property.key).as_deref() == Some("render")
                        && property
                            .value
                            .as_ref()
                            .and_then(as_function_like)
                            .is_some_and(|function| self.function_like_returns_jsx(&function))
                }
                _ => false,
            });
        Some(Candidate {
            kind: if is_component { "component" } else { "class" },
            name_type: "identifier",
            name,
            type_: if is_component { "class" } else { "data" },
            declaration_kind: if is_component { None } else { Some("const") },
            loc,
            scope: Some(scope),
            span: class.span,
            child_count: 0,
        })
    }

    fn method(&self, method: &MethodDefinition<'_>) -> Option<Candidate> {
        let name = key_name(&method.key)?;
        let loc = self.loc(method.key.span().start);
        let scope = method.value.body.as_ref().map_or_else(
            || self.span_loc(method.value.span),
            |body| self.span_loc(body.span),
        );
        Some(Candidate {
            kind: "method",
            name_type: "identifier",
            name,
            type_: "function",
            declaration_kind: Some("const"),
            loc,
            scope: Some(scope),
            span: method.span,
            child_count: 0,
        })
    }

    fn property(&self, property: &PropertyDefinition<'_>) -> Option<Candidate> {
        let name = key_name(&property.key)?;
        let loc = self.loc(property.key.span().start);
        let is_state = name == "state";
        Some(Candidate {
            kind: if is_state { "state" } else { "property" },
            name_type: "identifier",
            name,
            type_: "data",
            declaration_kind: Some("const"),
            loc,
            scope: None,
            span: property.span,
            child_count: 0,
        })
    }

    fn jsx_element(&self, element: &JSXElement<'_>) -> Option<Candidate> {
        if matches!(
            element.opening_element.name,
            JSXElementName::NamespacedName(_)
        ) {
            return None;
        }
        // Every JSX element becomes its own `jsx@line:column` variable. Babel's
        // declarator reuse check (`existingVar && isJSXVariable`) never fires
        // here: the declarator branch for a JSXElement init falls through to the
        // independent data branch, which merges a DataVariable into the JSX
        // variable at the same loc and overwrites its runtime `type` with
        // "data" (only getData() still reports "jsx"). So the JSX visitor sees
        // a non-JSX variable and creates a second entry.
        let loc = self.loc(element.span.start);
        Some(self.jsx_candidate(loc, element.span))
    }

    fn jsx_fragment(&self, fragment: &JSXFragment<'_>) -> Candidate {
        self.jsx_candidate(self.loc(fragment.span.start), fragment.span)
    }

    fn jsx_candidate(&self, loc: LocFact, span: Span) -> Candidate {
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name: format!("jsx@{}:{}", loc.line, loc.column),
            type_: "jsx",
            declaration_kind: None,
            loc,
            scope: None,
            span,
            child_count: 0,
        }
    }

    fn ts_enum(&self, declaration: &TSEnumDeclaration<'_>) -> Candidate {
        let loc = self.loc(declaration.id.span.start);
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name: declaration.id.name.to_string(),
            type_: "data",
            declaration_kind: Some("const"),
            loc,
            scope: None,
            span: declaration.span,
            child_count: 0,
        }
    }

    fn ts_enum_member(&self, identifier: &IdentifierName<'_>) -> Candidate {
        let loc = self.loc(identifier.span.start);
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name: identifier.name.to_string(),
            type_: "data",
            declaration_kind: Some("const"),
            loc,
            scope: None,
            span: identifier.span,
            child_count: 0,
        }
    }

    fn ts_namespace(&self, declaration: &TSNamespaceDeclaration<'_>) -> Candidate {
        let loc = self.loc(declaration.id.span.start);
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name: declaration.id.name.to_string(),
            type_: "data",
            declaration_kind: Some("const"),
            loc,
            scope: None,
            span: declaration.span,
            child_count: 0,
        }
    }

    fn ts_global(&self, declaration: &TSGlobalDeclaration<'_>) -> Candidate {
        let loc = self.loc(declaration.global_span.start);
        Candidate {
            kind: "normal",
            name_type: "identifier",
            name: "global".to_string(),
            type_: "data",
            declaration_kind: Some("const"),
            loc,
            scope: None,
            span: declaration.span,
            child_count: 0,
        }
    }

    fn ts_declare_function(&self, function: &Function<'_>) -> Option<Candidate> {
        let identifier = function.id.as_ref()?;
        let loc = self.loc(identifier.span.start);
        Some(Candidate {
            kind: "normal",
            name_type: "identifier",
            name: identifier.name.to_string(),
            type_: "function",
            declaration_kind: Some("const"),
            loc,
            scope: Some(SpanLoc {
                start: loc,
                end: loc,
            }),
            span: function.span,
            child_count: 0,
        })
    }

    /// `processPattern`'s `Program` branch: `init.body.loc.start .. end`.
    fn body_span(&self, function: &FnNode<'_, '_>) -> SpanLoc {
        match function {
            FnNode::Arrow(arrow) => {
                if let Some(expression) = arrow.body.as_expression() {
                    self.span_loc(expression.span())
                } else {
                    match &arrow.body {
                        ArrowFunctionBody::FunctionBody(body) => self.span_loc(body.span),
                        _ => unreachable!(),
                    }
                }
            }
            FnNode::Function(function) => function.body.as_ref().map_or_else(
                || self.span_loc(function.span),
                |body| self.span_loc(body.span),
            ),
        }
    }

    /// `scopeTarget = wrappedFn.body if BlockStatement else wrappedFn`.
    fn wrapped_scope_span(&self, function: &FnNode<'_, '_>) -> SpanLoc {
        match function {
            FnNode::Arrow(arrow) => {
                if arrow.body.as_expression().is_some() {
                    self.span_loc(arrow.span)
                } else {
                    match &arrow.body {
                        ArrowFunctionBody::FunctionBody(body) => self.span_loc(body.span),
                        _ => unreachable!(),
                    }
                }
            }
            FnNode::Function(function) => function.body.as_ref().map_or_else(
                || self.span_loc(function.span),
                |body| self.span_loc(body.span),
            ),
        }
    }

    fn function_like_span(&self, function: &FnNode<'_, '_>) -> Span {
        match function {
            FnNode::Arrow(arrow) => arrow.span,
            FnNode::Function(function) => function.span,
        }
    }

    fn function_like_returns_jsx(&self, function: &FnNode<'_, '_>) -> bool {
        match function {
            FnNode::Arrow(arrow) => {
                if let Some(expression) = arrow.body.as_expression() {
                    is_jsx_expression(expression)
                } else {
                    match &arrow.body {
                        ArrowFunctionBody::FunctionBody(body) => {
                            self.statements_have_return_jsx(&body.statements)
                        }
                        _ => unreachable!(),
                    }
                }
            }
            FnNode::Function(function) => self.return_jsx_function(function),
        }
    }

    /// `returnJSX` from `utils.ts`. Its `check` walks only `body`,
    /// `consequent`, `cases` and `alternate` fields, so try statements and
    /// variable initializers are *not* inspected (mirrored here).
    fn return_jsx_function(&self, function: &Function<'_>) -> bool {
        function.body.as_ref().is_some_and(|body| {
            body.statements
                .iter()
                .any(|statement| self.statement_has_return_jsx(statement))
        })
    }

    fn statement_has_return_jsx(&self, statement: &Statement<'_>) -> bool {
        match statement {
            Statement::ReturnStatement(statement) => {
                statement.argument.as_ref().is_some_and(is_jsx_expression)
            }
            Statement::BlockStatement(block) => self.statements_have_return_jsx(&block.body),
            Statement::IfStatement(statement) => {
                self.statement_has_return_jsx(&statement.consequent)
                    || statement
                        .alternate
                        .as_ref()
                        .is_some_and(|alternate| self.statement_has_return_jsx(alternate))
            }
            Statement::SwitchStatement(statement) => statement.cases.iter().any(|case| {
                case.consequent
                    .iter()
                    .any(|statement| self.statement_has_return_jsx(statement))
            }),
            Statement::ForStatement(statement) => self.statement_has_return_jsx(&statement.body),
            Statement::ForInStatement(statement) => self.statement_has_return_jsx(&statement.body),
            Statement::ForOfStatement(statement) => self.statement_has_return_jsx(&statement.body),
            Statement::WhileStatement(statement) => self.statement_has_return_jsx(&statement.body),
            Statement::DoWhileStatement(statement) => {
                self.statement_has_return_jsx(&statement.body)
            }
            Statement::LabeledStatement(statement) => {
                self.statement_has_return_jsx(&statement.body)
            }
            Statement::WithStatement(statement) => self.statement_has_return_jsx(&statement.body),
            Statement::FunctionDeclaration(function) => self.return_jsx_function(function),
            Statement::ClassDeclaration(class) => self.class_has_return_jsx(class),
            Statement::TSNamespaceDeclaration(declaration) => {
                self.namespace_has_return_jsx(declaration)
            }
            Statement::TSExternalModuleDeclaration(declaration) => declaration
                .body
                .as_ref()
                .is_some_and(|body| self.statements_have_return_jsx(&body.body)),
            Statement::TSGlobalDeclaration(declaration) => {
                self.statements_have_return_jsx(&declaration.body.body)
            }
            _ => false,
        }
    }

    fn statements_have_return_jsx(&self, statements: &[Statement<'_>]) -> bool {
        statements
            .iter()
            .any(|statement| self.statement_has_return_jsx(statement))
    }

    fn class_has_return_jsx(&self, class: &Class<'_>) -> bool {
        class.body.body.iter().any(|element| match element {
            ClassElement::MethodDefinition(method) => self.return_jsx_function(&method.value),
            ClassElement::StaticBlock(block) => self.statements_have_return_jsx(&block.body),
            _ => false,
        })
    }

    fn namespace_has_return_jsx(&self, declaration: &TSNamespaceDeclaration<'_>) -> bool {
        match &declaration.body {
            TSNamespaceDeclarationBody::TSModuleBlock(block) => {
                self.statements_have_return_jsx(&block.body)
            }
            TSNamespaceDeclarationBody::TSNamespaceDeclaration(inner) => {
                self.namespace_has_return_jsx(inner)
            }
        }
    }
}

fn react_hook_info(
    imports: &HashMap<String, ImportInfo>,
    call: &CallExpression<'_>,
) -> Option<String> {
    match strip_parens(&call.callee) {
        Expression::Identifier(identifier) => {
            let local_name = identifier.name.as_str();
            if let Some(import) = imports.get(local_name) {
                if import.source == "react" {
                    let imported_name = if import.type_ == "named" {
                        import.imported_name.clone().unwrap_or_default()
                    } else {
                        local_name.to_string()
                    };
                    if imported_name.starts_with("use") || local_name.starts_with("use") {
                        return Some(if imported_name.is_empty() {
                            local_name.to_string()
                        } else {
                            imported_name
                        });
                    }
                }
            }
            if local_name.starts_with("use") {
                return Some(local_name.to_string());
            }
            None
        }
        Expression::StaticMemberExpression(member) => {
            let property = member.property.name.to_string();
            if let Expression::Identifier(object) = &member.object {
                let object_name = object.name.as_str();
                if let Some(import) = imports.get(object_name) {
                    if import.source == "react"
                        && (import.type_ == "default" || import.type_ == "namespace")
                        && property.starts_with("use")
                    {
                        return Some(property);
                    }
                }
                if object_name == "React" && property.starts_with("use") {
                    return Some(property);
                }
            }
            if property.starts_with("use") {
                return Some(property);
            }
            None
        }
        Expression::ComputedMemberExpression(member) => {
            let Expression::Identifier(object) = &member.object else {
                return None;
            };
            let object_name = object.name.as_str();
            let Expression::Identifier(property) = &member.expression else {
                return None;
            };
            let property = property.name.as_str();
            if let Some(import) = imports.get(object_name) {
                if import.source == "react"
                    && (import.type_ == "default" || import.type_ == "namespace")
                    && property.starts_with("use")
                {
                    return Some(property.to_string());
                }
            }
            if object_name == "React" && property.starts_with("use") {
                return Some(property.to_string());
            }
            if property.starts_with("use") {
                return Some(property.to_string());
            }
            None
        }
        _ => None,
    }
}

fn is_forward_ref_call(imports: &HashMap<String, ImportInfo>, call: &CallExpression<'_>) -> bool {
    match strip_parens(&call.callee) {
        Expression::Identifier(identifier) => {
            let local_name = identifier.name.as_str();
            if let Some(import) = imports.get(local_name) {
                if import.source == "react" {
                    if import.type_ == "named"
                        && import.imported_name.as_deref() == Some("forwardRef")
                    {
                        return true;
                    }
                    if import.type_ == "default" {
                        return true;
                    }
                }
            }
            false
        }
        Expression::StaticMemberExpression(member) => {
            if member.property.name != "forwardRef" {
                return false;
            }
            let Expression::Identifier(object) = &member.object else {
                return false;
            };
            let object_name = object.name.as_str();
            if let Some(import) = imports.get(object_name) {
                if import.source == "react"
                    && (import.type_ == "default" || import.type_ == "namespace")
                {
                    return true;
                }
            }
            object_name == "React"
        }
        _ => false,
    }
}

fn is_hook(name: &str) -> bool {
    name.starts_with("use")
}

fn declaration_kind(kind: VariableDeclarationKind) -> &'static str {
    match kind {
        VariableDeclarationKind::Var => "var",
        VariableDeclarationKind::Let => "let",
        VariableDeclarationKind::Const => "const",
        VariableDeclarationKind::Using => "using",
        VariableDeclarationKind::AwaitUsing => "await using",
    }
}

fn as_call<'ast, 'e>(expression: &'e Expression<'ast>) -> Option<&'e CallExpression<'ast>> {
    match strip_parens(expression) {
        Expression::CallExpression(call) => Some(call),
        _ => None,
    }
}

fn first_argument_function<'ast, 'node>(
    call: &'node CallExpression<'ast>,
) -> Option<FnNode<'ast, 'node>> {
    match call.arguments.first()? {
        Argument::ArrowFunctionExpression(arrow) => Some(FnNode::Arrow(arrow)),
        Argument::FunctionExpression(function) => Some(FnNode::Function(function)),
        _ => None,
    }
}

fn as_function_like<'ast, 'node>(
    expression: &'node Expression<'ast>,
) -> Option<FnNode<'ast, 'node>> {
    match expression {
        Expression::ArrowFunctionExpression(arrow) => Some(FnNode::Arrow(arrow)),
        Expression::FunctionExpression(function) => Some(FnNode::Function(function)),
        _ => None,
    }
}

fn is_jsx_expression(expression: &Expression<'_>) -> bool {
    match strip_parens(expression) {
        Expression::JSXElement(_) | Expression::JSXFragment(_) => true,
        Expression::ConditionalExpression(conditional) => {
            is_jsx_expression(&conditional.consequent) || is_jsx_expression(&conditional.alternate)
        }
        Expression::LogicalExpression(logical) => is_jsx_expression(&logical.right),
        Expression::CallExpression(call) => match strip_parens(&call.callee) {
            Expression::Identifier(identifier) => identifier.name == "createPortal",
            Expression::StaticMemberExpression(member) => member.property.name == "createPortal",
            _ => false,
        },
        _ => false,
    }
}

fn scope_contains(scope: &SpanLoc, loc: LocFact) -> bool {
    if loc.line < scope.start.line || loc.line > scope.end.line {
        return false;
    }
    if loc.line == scope.start.line && loc.column < scope.start.column {
        return false;
    }
    if loc.line == scope.end.line && loc.column > scope.end.column {
        return false;
    }
    true
}

fn scope_depth_key(scope: &SpanLoc) -> (u32, u32, std::cmp::Reverse<u32>, std::cmp::Reverse<u32>) {
    (
        scope.start.line,
        scope.start.column,
        std::cmp::Reverse(scope.end.line),
        std::cmp::Reverse(scope.end.column),
    )
}

fn compute_child_counts(candidates: &mut [Candidate], block_scopes: &[SpanLoc]) {
    let mut scopes: Vec<(usize, SpanLoc)> = candidates
        .iter()
        .enumerate()
        .filter_map(|(index, candidate)| candidate.scope.map(|scope| (index, scope)))
        .collect();
    scopes.extend(
        block_scopes
            .iter()
            .enumerate()
            .map(|(index, scope)| (candidates.len() + index, *scope)),
    );

    for index in 0..candidates.len() {
        let loc = candidates[index].loc;
        let mut deepest: Option<&(usize, SpanLoc)> = None;
        for entry in &scopes {
            if !scope_contains(&entry.1, loc) {
                continue;
            }
            match deepest {
                None => deepest = Some(entry),
                Some(current) => {
                    if scope_depth_key(&entry.1) > scope_depth_key(&current.1) {
                        deepest = Some(entry);
                    }
                }
            }
        }
        if let Some((owner, _)) = deepest {
            if *owner != index && *owner < candidates.len() {
                candidates[*owner].child_count += 1;
            }
        }
    }
}

fn jsx_attribute_spans(nodes: &AstNodes<'_>) -> HashSet<(u32, u32)> {
    let mut spans = HashSet::new();
    for (node_id, node) in nodes.iter_enumerated() {
        let AstKind::ArrowFunctionExpression(arrow) = node.kind() else {
            continue;
        };
        let AstKind::JSXExpressionContainer(_) = nodes.parent_kind(node_id) else {
            continue;
        };
        let container = nodes.parent_id(node_id);
        if matches!(nodes.parent_kind(container), AstKind::JSXAttribute(_)) {
            spans.insert((arrow.span.start, arrow.span.end));
        }
    }
    spans
}

/// `getStateUpdaterName` without Babel's scope binding: map setters bound by
/// `const [x, setX] = useState/useReducer(...)` to `setX`.
fn state_setters(
    nodes: &AstNodes<'_>,
    imports: &HashMap<String, ImportInfo>,
) -> HashMap<String, String> {
    let mut setters = HashMap::new();
    for node in nodes.iter() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let BindingPattern::ArrayPattern(pattern) = &declarator.id else {
            continue;
        };
        let Some(Expression::CallExpression(call)) = declarator.init.as_ref().map(strip_parens)
        else {
            continue;
        };
        let Some(hook) = react_hook_info(imports, call) else {
            continue;
        };
        if hook != "useState" && hook != "useReducer" {
            continue;
        }
        let Some(Some(BindingPattern::BindingIdentifier(setter))) = pattern.elements.get(1) else {
            continue;
        };
        setters.insert(setter.name.to_string(), setter.name.to_string());
    }
    setters
}

fn key_name(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(identifier) => Some(identifier.name.to_string()),
        PropertyKey::PrivateIdentifier(identifier) => Some(identifier.name.to_string()),
        PropertyKey::StringLiteral(literal) => Some(literal.value.display().to_string()),
        _ => None,
    }
}

fn pattern_display(pattern: &BindingPattern<'_>) -> Option<(&'static str, String)> {
    match pattern {
        BindingPattern::ObjectPattern(_) => Some(("object", generate_pattern(pattern, 0))),
        BindingPattern::ArrayPattern(_) => Some(("array", generate_pattern(pattern, 0))),
        _ => None,
    }
}

fn generate_pattern(pattern: &BindingPattern<'_>, indent: usize) -> String {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => identifier.name.to_string(),
        BindingPattern::ObjectPattern(object) => {
            let pad = " ".repeat(indent + 2);
            let mut parts: Vec<String> = Vec::new();
            for property in &object.properties {
                let key = key_name(&property.key).unwrap_or_else(|| "computed".to_string());
                if property.shorthand {
                    parts.push(format!("{pad}{key}"));
                } else {
                    parts.push(format!(
                        "{pad}{key}: {}",
                        generate_pattern(&property.value, indent + 2)
                    ));
                }
            }
            if let Some(rest) = &object.rest {
                parts.push(format!(
                    "{pad}...{}",
                    generate_pattern(&rest.argument, indent + 2)
                ));
            }
            if parts.is_empty() {
                "{}".to_string()
            } else {
                format!("{{\n{}\n{}}}", parts.join(",\n"), " ".repeat(indent))
            }
        }
        BindingPattern::ArrayPattern(array) => {
            let mut parts: Vec<String> = Vec::new();
            for element in &array.elements {
                parts.push(match element {
                    Some(pattern) => generate_pattern(pattern, indent),
                    None => String::new(),
                });
            }
            if let Some(rest) = &array.rest {
                parts.push(format!("...{}", generate_pattern(&rest.argument, indent)));
            }
            format!("[{}]", parts.join(", "))
        }
        BindingPattern::AssignmentPattern(assignment) => format!(
            "{} = {}",
            generate_pattern(&assignment.left, indent),
            generate_expression(&assignment.right)
        ),
    }
}

fn generate_expression(expression: &Expression<'_>) -> String {
    match expression {
        Expression::StringLiteral(literal) => format!("\"{}\"", literal.value.display()),
        Expression::NumericLiteral(literal) => literal.value.to_string(),
        Expression::BooleanLiteral(literal) => literal.value.to_string(),
        Expression::NullLiteral(_) => "null".to_string(),
        Expression::Identifier(identifier) => identifier.name.to_string(),
        _ => String::new(),
    }
}
