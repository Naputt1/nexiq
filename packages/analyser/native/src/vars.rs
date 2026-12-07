//! M3a/M3b/M4a: entries of the analyser's variable model.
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
//! M3b adds block-scope placement and the blocked-entry report; M4a adds ids,
//! the nested `var` tree and the JSX `render`/`children` maps. React
//! state/memo/ref/call-hook children (which need `getVariableComponentName` +
//! component bookkeeping) remain deferred to M4b/M4c and are only reported.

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
    /// Deterministic analyser id (`getDeterministicId(path, nameKey, ...)`).
    pub id: String,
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
    /// `ComponentFileVarDependency` map (`id -> { id, name }`), JSON.
    pub dependencies_json: String,
    /// `ReactFunctionVariable.states` (insertion order).
    pub states: Option<Vec<String>>,
    pub refs: Option<Vec<String>>,
    pub hooks: Option<Vec<String>>,
    /// `ReactFunctionVariable.effects` object, JSON.
    pub effects_json: Option<String>,
    /// `ReactWithCallbackVariable.reactDeps`, JSON.
    pub react_deps_json: Option<String>,
    /// `CallHookVariable.call`, JSON.
    pub call_json: Option<String>,
    /// `RefVariable.defaultData`, JSON.
    pub default_data_json: Option<String>,
    /// `ContextVariable.context`.
    pub context: Option<String>,
    /// `BaseFunctionVariable.async` when the analyser serializes it.
    pub async_: Option<bool>,
    /// `BaseFunctionVariable.return`, JSON.
    pub return_json: Option<String>,
    /// `BaseFunctionVariable.scope` (start/end).
    pub scope: Option<ScopeSpanFact>,
    /// `ReactFunctionVariable.propName` (first parameter when it is an
    /// identifier).
    pub prop_name: Option<String>,
    /// `ReactFunctionVariable.props`, JSON (M4c owns the contents).
    pub props_json: Option<String>,
    /// `ComponentVariable.componentType`.
    pub component_type: Option<String>,
    /// `ComponentVariable.contexts`.
    pub contexts: Option<Vec<String>>,
    /// `JSXVariable.srcId`.
    pub src_id: Option<String>,
    /// Root render tree owned by this variable (`ComponentFileVarJSX.render`).
    pub render: Option<crate::render::RenderFact>,
    /// Renders attached to this variable's `children` map
    /// (component render roots).
    pub children: Vec<crate::render::RenderFact>,
    /// Nested variables (the variable's own `var` scope), recursively.
    pub var: Vec<VarFact>,
}

#[derive(Clone, Copy)]
pub(crate) struct SpanLoc {
    pub(crate) start: LocFact,
    pub(crate) end: LocFact,
}

struct ImportInfo {
    source: String,
    type_: String,
    imported_name: Option<String>,
}

pub(crate) struct Candidate {
    pub(crate) kind: &'static str,
    pub(crate) name_type: &'static str,
    pub(crate) name: String,
    pub(crate) type_: &'static str,
    pub(crate) declaration_kind: Option<&'static str>,
    pub(crate) loc: LocFact,
    pub(crate) scope: Option<SpanLoc>,
    /// Span of the AST node that produced the candidate; used to skip
    /// self-containment when computing child counts.
    pub(crate) span: Span,
    pub(crate) child_count: u32,
}

/// A react-hook variable (`state`, `ref`, `context`, call hook, `memo`,
/// `callback`) created by `ReactFunctionVariable.add*`, owned by the nearest
/// enclosing React function variable.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SpecialKind {
    State,
    Ref,
    Context,
    CallHook,
    Memo,
    Callback,
}

/// Source of one `reactDeps` entry: an identifier name, or an expression that
/// must be printed with Babel's generator.
#[derive(Clone)]
pub(crate) enum DepSource {
    Name(String),
    Span(Span),
}

pub(crate) struct SpecialInfo {
    pub(crate) kind: SpecialKind,
    /// `useMemo`/`useCallback` dependency array entries.
    pub(crate) react_deps: Vec<DepSource>,
    pub(crate) async_: Option<bool>,
    /// `useRef` default value / `useContext` argument expression.
    pub(crate) argument: Option<Span>,
    /// Hook name for a call hook (`getReactHookInfo(...).name`).
    pub(crate) call_name: Option<String>,
}

/// `ComponentInfoRenderDependency` for a `ReactDependency` (`{id, name}`).
#[derive(Clone)]
pub(crate) struct NameId {
    pub(crate) id: String,
    pub(crate) name: String,
}

pub(crate) struct EffectInfo {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) scope: SpanLoc,
    pub(crate) loc: LocFact,
    pub(crate) react_deps: Vec<NameId>,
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

/// One `fileData.blockScopes` entry. Ids are derived on the JS side from the
/// analyser `fileName` and this span (`getDeterministicId(path, "block-scope",
/// ...)`); the crate deliberately has no hash dependency.
#[napi(object)]
#[derive(Clone, Copy)]
pub struct ScopeSpanFact {
    pub start: LocFact,
    pub end: LocFact,
}

/// Identity of the variable whose scope owns a block, for `parentId`
/// derivation (`scope:block:<varId>`).
#[napi(object)]
pub struct ScopeOwnerFact {
    pub kind: String,
    #[napi(js_name = "type")]
    pub type_: String,
    pub name: String,
    pub line: u32,
    pub column: u32,
}

#[napi(object)]
pub struct ScopeParentFact {
    /// `block` when the parent is another block scope, `variable` when it is
    /// the var scope owned by a function/class variable.
    pub kind: String,
    pub start: Option<LocFact>,
    pub end: Option<LocFact>,
    pub owner: Option<ScopeOwnerFact>,
}

#[napi(object)]
pub struct BlockScopeFact {
    pub start: LocFact,
    pub end: LocFact,
    /// `None` when the block sits directly in the file scope.
    pub parent: Option<ScopeParentFact>,
}

/// A variable attached to a block scope (serialized under
/// `fileData.blockedVars[blockId]`).
#[napi(object)]
pub struct BlockedVarFact {
    pub block_start: LocFact,
    pub block_end: LocFact,
    pub kind: String,
    pub name_type: String,
    pub name: String,
    #[napi(js_name = "type")]
    pub type_: String,
    pub line: u32,
    pub column: u32,
    /// Direct children the model derives (report-only until M4).
    pub child_count: u32,
}

pub(crate) struct VariableModel {
    pub vars: Vec<VarFact>,
    pub block_scopes: Vec<BlockScopeFact>,
    pub blocked_vars: Vec<BlockedVarFact>,
}

/// The parts of the variable model the M4a render pass reads: candidate
/// metadata, the scope arena, deterministic ids and lexical name maps.
pub(crate) struct VarArena {
    pub candidates: Vec<Candidate>,
    pub scopes: Vec<ScopeNode>,
    /// Candidate index -> the scope it was placed in.
    pub placement: Vec<usize>,
    /// Candidate index -> the scope owned by the variable (function/class).
    pub var_scope: Vec<Option<usize>>,
    /// Candidate index -> owning variable candidate (Scope owner chain).
    pub parent: Vec<Option<usize>>,
    /// Candidate index -> deterministic variable id.
    pub ids: Vec<String>,
    /// Per scope: name -> candidate index (pattern identifiers included).
    pub var_maps: Vec<HashMap<String, usize>>,
    /// Per scope: name -> id (pattern identifiers included).
    pub name_maps: Vec<HashMap<String, String>>,
    /// First candidate created at a location (`File.getVariable`).
    pub loc_map: HashMap<(u32, u32), usize>,
    /// Special (react hook) metadata, aligned with `candidates`.
    pub specials: Vec<Option<SpecialInfo>>,
}

/// Per-variable data computed after the scope arena exists (dependencies,
/// returns, react sets) and consumed by the emitter.
pub(crate) struct Extras {
    pub dependencies: Vec<Vec<NameId>>,
    pub dependency_paths: Vec<HashMap<String, Vec<String>>>,
    pub returns: Vec<Option<serde_json::Value>>,
    pub states: Vec<Vec<String>>,
    pub refs: Vec<Vec<String>>,
    pub hooks: Vec<Vec<String>>,
    pub effects: Vec<Vec<EffectInfo>>,
    pub react_deps: Vec<Vec<NameId>>,
    pub default_data: Vec<Option<serde_json::Value>>,
    pub contexts: Vec<Option<String>>,
    pub prop_names: Vec<Vec<String>>,
    pub prop_name: Vec<Option<String>>,
    pub async_: Vec<Option<bool>>,
    pub call_ids: Vec<Option<String>>,
}

/// One node in the scope tree mirroring `db/variable/scope.ts`:
/// `block` scopes are registered by `addBlockScope`, variable scopes are
/// created by `addVariable` for function/class variables.
pub(crate) struct ScopeNode {
    pub(crate) parent: Option<usize>,
    pub(crate) owner: Option<usize>,
    pub(crate) block: Option<SpanLoc>,
    pub(crate) block_children: Vec<usize>,
    pub(crate) vars: Vec<usize>,
}

#[derive(Clone, Copy)]
enum BuildEvent {
    Variable(usize),
    Block(usize),
}

pub(crate) fn extract_variable_model(
    path: &str,
    source: &str,
    nodes: &AstNodes<'_>,
    lines: &Lines<'_>,
    imports: &[crate::ImportFact],
    scan_react: bool,
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
) -> VariableModel {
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
        source,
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
            AstKind::CatchClause(clause) => {
                // `analyzer/blockScope.ts` registers one `normal`/`data`/`let`
                // variable per caught binding (per property/element for
                // destructuring patterns) right after adding the catch scope.
                if let Some(parameter) = &clause.param {
                    ctx.catch_params(&parameter.pattern, &mut candidates);
                }
            }
            _ => {}
        }
    }

    let normal_len = candidates.len();

    // `useState`/`useRef`/`useContext`/call hooks and `useMemo`/`useCallback`
    // do not create variables in their lexical scope: the analyser stores them
    // in the nearest React function variable's own scope. `useMemo`/
    // `useCallback` still own scopes (the callback body), which can parent
    // block scopes. Declarators outside a component/hook create nothing.
    let mut specials: Vec<Option<SpecialInfo>> = (0..normal_len).map(|_| None).collect();
    for (node_id, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        if let Some((candidate, info)) = ctx.special_declarator(node_id, declarator) {
            candidates.push(candidate);
            specials.push(Some(info));
        }
    }

    // Block scopes registered by `analyzer/blockScope.ts`. Function bodies are
    // `FunctionBody` nodes in oxc (not `BlockStatement`), so every
    // `BlockStatement` here is a real block scope.
    let block_spans: Vec<SpanLoc> = nodes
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

    compute_child_counts(&mut candidates[..normal_len], &block_spans);

    let (block_scopes, blocked_vars, scopes, var_scopes, placement) =
        build_scopes(&ctx, &candidates, &specials, &block_spans);

    // Pattern ASTs keyed by the location the variable is created at, used to
    // reproduce `getPatternIdentifiers` name maps.
    let mut patterns: HashMap<(u32, u32), &BindingPattern<'_>> = HashMap::new();
    for node in nodes.iter() {
        match node.kind() {
            AstKind::VariableDeclarator(declarator) => {
                let loc = ctx.loc(declarator.id.span().start);
                patterns
                    .entry((loc.line, loc.column))
                    .or_insert(&declarator.id);
            }
            AstKind::CatchClause(clause) => {
                if let Some(param) = &clause.param {
                    register_catch_patterns(&ctx, &param.pattern, &mut patterns);
                }
            }
            _ => {}
        }
    }

    let mut parent: Vec<Option<usize>> = vec![None; candidates.len()];
    for index in 0..candidates.len() {
        // A candidate placed in a block scope still belongs lexically to the
        // nearest enclosing function/class variable; `nearest_component` needs
        // that chain, so walk scope owners instead of only the direct owner.
        let mut scope = Some(placement[index]);
        while let Some(current) = scope {
            if let Some(owner) = scopes[current].owner {
                parent[index] = Some(owner);
                break;
            }
            scope = scopes[current].parent;
        }
    }

    // `addVariable` runs in Babel enter order: source order, outermost first.
    let mut enter_order: Vec<usize> = (0..candidates.len()).collect();
    enter_order.sort_by_key(|&index| {
        let span = ctx.span_loc(candidates[index].span);
        (
            candidates[index].loc.line,
            candidates[index].loc.column,
            std::cmp::Reverse(span.end.line),
            std::cmp::Reverse(span.end.column),
        )
    });

    let mut ids: Vec<String> = vec![String::new(); candidates.len()];
    let mut id_locations: HashMap<String, String> = HashMap::new();
    for &index in &enter_order {
        let candidate = &candidates[index];
        if let Some(info) = &specials[index] {
            if let Some(owner) = react_owner(&parent, &candidates, index) {
                ids[index] = special_id(info, candidate, &ids[owner]);
            }
            continue;
        }
        let loc_key = format!("{}:{}", candidate.loc.line, candidate.loc.column);
        // `ComponentDB.addVariable` seeds normal data with the location; every
        // other kind starts from the name key and falls back to the location
        // only when that id is already taken (`File.addVariable`).
        let base = if candidate.kind == "normal" && candidate.type_ == "data" {
            crate::hash::id(&[path, &candidate.name, &loc_key])
        } else {
            crate::hash::id(&[path, &candidate.name])
        };
        let id = match id_locations.get(&base) {
            Some(previous) if previous != &loc_key => {
                crate::hash::id(&[path, &candidate.name, &loc_key])
            }
            _ => base,
        };
        id_locations
            .entry(id.clone())
            .or_insert_with(|| loc_key.clone());
        ids[index] = id;
    }

    let mut var_maps: Vec<HashMap<String, usize>> = vec![HashMap::new(); scopes.len()];
    let mut name_maps: Vec<HashMap<String, String>> = vec![HashMap::new(); scopes.len()];
    for scope in 0..scopes.len() {
        for &index in &scopes[scope].vars {
            let id = ids[index].clone();
            if id.is_empty() {
                continue;
            }
            let candidate = &candidates[index];
            var_maps[scope].insert(candidate.name.clone(), index);
            name_maps[scope].insert(candidate.name.clone(), id.clone());
            let key = (candidate.loc.line, candidate.loc.column);
            if let Some(pattern) = patterns.get(&key) {
                let mut bindings = Vec::new();
                collect_pattern_bindings(pattern, None, String::new(), true, &mut bindings);
                for (name, suffix) in bindings {
                    var_maps[scope].insert(name.clone(), index);
                    name_maps[scope].insert(name, format!("{id}{suffix}"));
                }
            }
        }
    }

    let mut loc_map: HashMap<(u32, u32), usize> = HashMap::new();
    for &index in &enter_order {
        if specials[index].is_some() {
            continue;
        }
        let loc = candidates[index].loc;
        loc_map.insert((loc.line, loc.column), index);
    }

    let arena = VarArena {
        candidates,
        scopes,
        placement,
        var_scope: var_scopes,
        parent,
        ids,
        var_maps,
        name_maps,
        loc_map,
        specials,
    };
    // Expression nodes reachable as call arguments/array elements, keyed by
    // span: `useRef`/`useContext` arguments and `reactDeps` entries.
    let mut expressions: HashMap<(u32, u32), &Expression<'_>> = HashMap::new();
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::CallExpression(call) = node.kind() else {
            continue;
        };
        for argument in &call.arguments {
            let Some(expression) = argument.as_expression() else {
                continue;
            };
            expressions.insert((expression.span().start, expression.span().end), expression);
            if let Expression::ArrayExpression(array) = strip_parens(expression) {
                for element in &array.elements {
                    if let Some(element) = element.as_expression() {
                        expressions.insert((element.span().start, element.span().end), element);
                    }
                }
            }
        }
    }

    let extras_workspace_imports = workspace_imports.clone();
    let extras_workspace_exports: HashMap<String, String> = workspace_exports_json
        .as_deref()
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    let render = crate::render::extract_render_model(
        path,
        source,
        lines,
        nodes,
        imports,
        workspace_imports,
        workspace_exports_json,
        &arena,
    );
    let extras = compute_extras(
        source,
        nodes,
        lines,
        imports,
        &arena,
        &render,
        &import_map,
        &extras_workspace_imports,
        &extras_workspace_exports,
        &expressions,
    );
    let vars = emit_scope_vars(&arena, &render, &extras, 0);

    VariableModel {
        vars,
        block_scopes,
        blocked_vars,
    }
}

fn react_owner(parent: &[Option<usize>], candidates: &[Candidate], index: usize) -> Option<usize> {
    let mut current = parent[index];
    while let Some(owner) = current {
        let candidate = &candidates[owner];
        if is_react_scope_owner(candidate) {
            return Some(owner);
        }
        current = parent[owner];
    }
    None
}

/// `ReactFunctionVariable.addState/addRef/addContext/addCallHook/addMemo/
/// addCallback`: the child id is the owner id plus a kind-specific suffix.
fn special_id(info: &SpecialInfo, candidate: &Candidate, owner: &str) -> String {
    match info.kind {
        SpecialKind::State => format!("{owner}:state:{}", candidate.name),
        SpecialKind::Ref => format!("{owner}:ref:{}", candidate.name),
        SpecialKind::Context => format!(
            "{owner}:context:{}:{}",
            candidate.loc.line, candidate.loc.column
        ),
        SpecialKind::CallHook => format!(
            "{owner}:callhook:{}:{}:{}",
            info.call_name.as_deref().unwrap_or(""),
            candidate.loc.line,
            candidate.loc.column
        ),
        SpecialKind::Memo => format!("{owner}:memo:{}", candidate.name),
        SpecialKind::Callback => format!("{owner}:callback:{}", candidate.name),
    }
}

fn register_catch_patterns<'a>(
    ctx: &Ctx<'_, '_, '_>,
    pattern: &'a BindingPattern<'a>,
    out: &mut HashMap<(u32, u32), &'a BindingPattern<'a>>,
) {
    let span = pattern.span();
    let loc = ctx.loc(span.start);
    out.entry((loc.line, loc.column)).or_insert(pattern);
    match pattern {
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                register_catch_patterns(ctx, &property.value, out);
            }
            if let Some(rest) = &object.rest {
                register_catch_patterns(ctx, &rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for element in array.elements.iter().flatten() {
                register_catch_patterns(ctx, element, out);
            }
            if let Some(rest) = &array.rest {
                register_catch_patterns(ctx, &rest.argument, out);
            }
        }
        _ => {}
    }
}

/// Reproduce `getPatternIdentifiers` suffixes: every non-root pattern node
/// contributes its `getPattern` id to the analysed name id.
fn collect_pattern_bindings(
    pattern: &BindingPattern<'_>,
    parent_path: Option<String>,
    suffix: String,
    root: bool,
    out: &mut Vec<(String, String)>,
) {
    let pattern_id = |kind: &str| match &parent_path {
        Some(path) => format!("{path}-{kind}"),
        None => kind.to_string(),
    };
    let nested = |own: String| {
        if root {
            String::new()
        } else {
            format!("{suffix}:{own}")
        }
    };
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            let own = crate::hash::id(&[&match &parent_path {
                Some(path) => format!("{path}-{}", identifier.name),
                None => identifier.name.to_string(),
            }]);
            out.push((identifier.name.to_string(), nested(own)));
        }
        BindingPattern::ObjectPattern(object) => {
            let id = pattern_id("obj");
            let current = nested(crate::hash::id(&[&id]));
            for property in &object.properties {
                let key = match &property.key {
                    PropertyKey::StaticIdentifier(identifier) => identifier.name.to_string(),
                    PropertyKey::StringLiteral(literal) => {
                        literal.value.as_str().unwrap_or("").to_string()
                    }
                    _ => continue,
                };
                collect_pattern_bindings(
                    &property.value,
                    Some(format!("{id}-{key}")),
                    current.clone(),
                    false,
                    out,
                );
            }
            if let Some(rest) = &object.rest {
                // Babel's pattern tree inserts the `rest` node id before the
                // rest argument's identifier id.
                let rest_suffix =
                    format!("{current}:{}", crate::hash::id(&[&format!("{id}-rest")]));
                collect_pattern_bindings(
                    &rest.argument,
                    Some(format!("{id}-rest")),
                    rest_suffix,
                    false,
                    out,
                );
            }
        }
        BindingPattern::ArrayPattern(array) => {
            let id = pattern_id("arr");
            let current = nested(crate::hash::id(&[&id]));
            for (index, element) in array.elements.iter().enumerate() {
                if let Some(element) = element {
                    collect_pattern_bindings(
                        element,
                        Some(format!("{id}-{index}")),
                        current.clone(),
                        false,
                        out,
                    );
                }
            }
            if let Some(rest) = &array.rest {
                let index = array.elements.len();
                collect_pattern_bindings(
                    &rest.argument,
                    Some(format!("{id}-{index}")),
                    current,
                    false,
                    out,
                );
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            collect_pattern_bindings(&assignment.left, parent_path, suffix, root, out);
        }
    }
}

/// Kinds owned by M4a. Everything else is deferred to M4b/M4c and reported,
/// never emitted speculatively.
pub(crate) fn is_deferred_kind(kind: &str, type_: &str) -> bool {
    matches!(kind, "method" | "property" | "attribute" | "class")
        || (kind == "component" && type_ == "class")
}

fn emit_scope_vars(
    arena: &VarArena,
    render: &crate::render::RenderData,
    extras: &Extras,
    scope: usize,
) -> Vec<VarFact> {
    let mut out = Vec::new();
    for &index in &arena.scopes[scope].vars {
        let candidate = &arena.candidates[index];
        let var = match arena.var_scope[index] {
            Some(child) => emit_scope_vars(arena, render, extras, child),
            None => Vec::new(),
        };
        let special = arena.specials[index].as_ref();
        let react_fn = matches!(
            special.map(|info| info.kind),
            Some(SpecialKind::Memo) | Some(SpecialKind::Callback)
        ) || (matches!(candidate.kind, "component" | "hook")
            && candidate.type_ == "function");
        let is_component = candidate.kind == "component";
        let effects_json = if react_fn {
            let mut effects = serde_json::Map::new();
            for effect in &extras.effects[index] {
                effects.insert(
                    effect.id.clone(),
                    serde_json::json!({
                        "id": effect.id,
                        "name": effect.name,
                        "scope": {
                            "start": {"line": effect.scope.start.line, "column": effect.scope.start.column},
                            "end": {"line": effect.scope.end.line, "column": effect.scope.end.column},
                        },
                        "loc": {"line": effect.loc.line, "column": effect.loc.column},
                        "reactDeps": effect.react_deps.iter().map(name_id_json).collect::<Vec<_>>(),
                    }),
                );
            }
            Some(serde_json::to_string(&effects).unwrap_or_else(|_| "{}".into()))
        } else {
            None
        };
        out.push(VarFact {
            id: arena.ids[index].clone(),
            kind: candidate.kind.to_string(),
            name_type: candidate.name_type.to_string(),
            name: candidate.name.clone(),
            type_: candidate.type_.to_string(),
            loc: candidate.loc,
            child_count: candidate.child_count,
            declaration_kind: candidate.declaration_kind.map(str::to_string),
            dependencies_json: deps_json(
                &extras.dependencies[index],
                &extras.dependency_paths[index],
            ),
            states: react_fn.then(|| extras.states[index].clone()),
            refs: react_fn.then(|| extras.refs[index].clone()),
            hooks: react_fn.then(|| extras.hooks[index].clone()),
            effects_json,
            react_deps_json: matches!(
                special.map(|info| info.kind),
                Some(SpecialKind::Memo) | Some(SpecialKind::Callback)
            )
            .then(|| {
                serde_json::to_string(
                    &extras.react_deps[index]
                        .iter()
                        .map(name_id_json)
                        .collect::<Vec<_>>(),
                )
                .unwrap_or_else(|_| "[]".into())
            }),
            call_json: (special.map(|info| info.kind) == Some(SpecialKind::CallHook)).then(|| {
                serde_json::json!({
                    "id": extras.call_ids[index].clone().unwrap_or_default(),
                    "name": special.and_then(|info| info.call_name.clone()).unwrap_or_default(),
                })
                .to_string()
            }),
            default_data_json: extras.default_data[index]
                .as_ref()
                .map(|value| value.to_string()),
            context: extras.contexts[index].clone(),
            async_: extras.async_[index],
            return_json: extras.returns[index]
                .as_ref()
                .map(|value| value.to_string()),
            scope: candidate.scope.map(|span| ScopeSpanFact {
                start: span.start,
                end: span.end,
            }),
            prop_name: extras.prop_name[index].clone(),
            props_json: react_fn.then(|| "[]".to_string()),
            component_type: is_component.then(|| {
                if candidate.type_ == "class" {
                    "Class".to_string()
                } else {
                    "Function".to_string()
                }
            }),
            contexts: is_component.then(Vec::new),
            src_id: render.jsx_src(index),
            render: render.root(index),
            // `JSXVariable.getData` and the plain data/state/ref/context
            // shapes do not serialize the attached-render map; only
            // functions (BaseFunctionVariable) and DataVariable expose
            // `children`, and DataVariable does so as a record.
            children: if (candidate.type_ == "function" && candidate.kind != "class")
                || (candidate.kind == "normal" && candidate.type_ == "data")
            {
                render.children(index)
            } else {
                Vec::new()
            },
            var,
        });
    }
    out
}

fn name_id_json(dependency: &NameId) -> serde_json::Value {
    serde_json::json!({"id": dependency.id, "name": dependency.name})
}

fn deps_json(dependencies: &[NameId], paths: &HashMap<String, Vec<String>>) -> String {
    let mut map = serde_json::Map::new();
    for dependency in dependencies {
        let mut value = name_id_json(dependency);
        if let Some(path) = paths.get(&dependency.id) {
            value["valuePath"] = serde_json::json!(path);
        }
        map.insert(dependency.id.clone(), value);
    }
    serde_json::to_string(&map).unwrap_or_else(|_| "{}".into())
}

/// Replay the analyser's enter order (source order, outermost node first) to
/// rebuild the `Scope` tree, then read the block scopes and their variables.
fn build_scopes(
    ctx: &Ctx<'_, '_, '_>,
    candidates: &[Candidate],
    specials: &[Option<SpecialInfo>],
    block_spans: &[SpanLoc],
) -> (
    Vec<BlockScopeFact>,
    Vec<BlockedVarFact>,
    Vec<ScopeNode>,
    Vec<Option<usize>>,
    Vec<usize>,
) {
    let mut scopes = vec![ScopeNode {
        parent: None,
        owner: None,
        block: None,
        block_children: Vec::new(),
        vars: Vec::new(),
    }];
    let mut var_scopes: Vec<Option<usize>> = vec![None; candidates.len()];
    let mut placement_of: Vec<usize> = vec![0; candidates.len()];

    // Babel's depth-first enter order is source order; for equal starts the
    // outer (longer) node is entered first.
    let mut events: Vec<(LocFact, std::cmp::Reverse<LocFact>, BuildEvent)> =
        Vec::with_capacity(candidates.len() + block_spans.len());
    for (index, candidate) in candidates.iter().enumerate() {
        let span = ctx.span_loc(candidate.span);
        events.push((
            span.start,
            std::cmp::Reverse(span.end),
            BuildEvent::Variable(index),
        ));
    }
    for (index, span) in block_spans.iter().enumerate() {
        events.push((
            span.start,
            std::cmp::Reverse(span.end),
            BuildEvent::Block(index),
        ));
    }
    events.sort_by_key(|(start, end, _)| ((start.line, start.column), (end.0.line, end.0.column)));

    for (_, _, event) in events {
        match event {
            BuildEvent::Variable(index) => {
                let candidate = &candidates[index];
                let placement = if specials[index].is_none() {
                    find_deepest_scope(&scopes, &var_scopes, candidates, 0, candidate.loc)
                } else {
                    // `addMemo`/`addCallback` only attach to a React function
                    // variable found by `getHookInfoFromLoc`.
                    let Some(owner) =
                        find_deepest_variable(&scopes, &var_scopes, candidates, 0, candidate.loc)
                    else {
                        continue;
                    };
                    if !is_react_scope_owner(&candidates[owner]) {
                        continue;
                    }
                    var_scopes[owner].expect("react variable owns a scope")
                };
                scopes[placement].vars.push(index);
                placement_of[index] = placement;
                if candidate.scope.is_some() {
                    let scope_index = scopes.len();
                    scopes.push(ScopeNode {
                        parent: Some(placement),
                        owner: Some(index),
                        block: None,
                        block_children: Vec::new(),
                        vars: Vec::new(),
                    });
                    var_scopes[index] = Some(scope_index);
                }
            }
            BuildEvent::Block(index) => {
                let span = block_spans[index];
                let parent = find_deepest_scope(&scopes, &var_scopes, candidates, 0, span.start);
                // `addChildScope` dedupes by block id (= span).
                if scopes[parent].block_children.iter().any(|child| {
                    scopes[*child]
                        .block
                        .is_some_and(|block| block.start == span.start && block.end == span.end)
                }) {
                    continue;
                }
                let scope_index = scopes.len();
                scopes.push(ScopeNode {
                    parent: Some(parent),
                    owner: None,
                    block: Some(span),
                    block_children: Vec::new(),
                    vars: Vec::new(),
                });
                scopes[parent].block_children.push(scope_index);
            }
        }
    }

    let mut block_scopes = Vec::new();
    let mut blocked_vars = Vec::new();
    for index in 0..scopes.len() {
        let Some(span) = scopes[index].block else {
            continue;
        };
        let parent_index = scopes[index].parent.expect("block scopes have a parent");
        let parent = if let Some(block) = scopes[parent_index].block {
            Some(ScopeParentFact {
                kind: "block".to_string(),
                start: Some(block.start),
                end: Some(block.end),
                owner: None,
            })
        } else if let Some(owner) = scopes[parent_index].owner {
            let candidate = &candidates[owner];
            Some(ScopeParentFact {
                kind: "variable".to_string(),
                start: None,
                end: None,
                owner: Some(ScopeOwnerFact {
                    kind: candidate.kind.to_string(),
                    type_: candidate.type_.to_string(),
                    name: candidate.name.clone(),
                    line: candidate.loc.line,
                    column: candidate.loc.column,
                }),
            })
        } else {
            None
        };

        block_scopes.push(BlockScopeFact {
            start: span.start,
            end: span.end,
            parent,
        });

        for &var in &scopes[index].vars {
            let candidate = &candidates[var];
            let child_count = var_scopes[var].map_or(0, |scope| scopes[scope].vars.len() as u32);
            blocked_vars.push(BlockedVarFact {
                block_start: span.start,
                block_end: span.end,
                kind: candidate.kind.to_string(),
                name_type: candidate.name_type.to_string(),
                name: candidate.name.clone(),
                type_: candidate.type_.to_string(),
                line: candidate.loc.line,
                column: candidate.loc.column,
                child_count,
            });
        }
    }

    (block_scopes, blocked_vars, scopes, var_scopes, placement_of)
}

fn is_react_scope_owner(candidate: &Candidate) -> bool {
    match candidate.kind {
        "component" | "memo" | "callback" => true,
        "hook" => candidate.type_ == "function",
        _ => false,
    }
}

/// `Scope.findDeepestScope`: child block scopes first, then variables whose
/// scope contains the location.
fn block_placed(scopes: &[ScopeNode], var_scopes: &[Option<usize>], var: usize) -> bool {
    var_scopes[var]
        .and_then(|child| scopes[child].parent)
        .is_some_and(|parent| scopes[parent].block.is_some())
}

fn find_deepest_scope(
    scopes: &[ScopeNode],
    var_scopes: &[Option<usize>],
    candidates: &[Candidate],
    scope: usize,
    loc: LocFact,
) -> usize {
    for &child in &scopes[scope].block_children {
        if let Some(block) = scopes[child].block {
            if scope_contains(&block, loc) {
                return find_deepest_scope(scopes, var_scopes, candidates, child, loc);
            }
        }
    }
    for &var in &scopes[scope].vars {
        if let Some(span) = candidates[var].scope {
            if scope_contains(&span, loc) {
                if let Some(child) = var_scopes[var] {
                    return find_deepest_scope(scopes, var_scopes, candidates, child, loc);
                }
            }
        }
    }
    scope
}

/// `Scope.findDeepestVariable`: variables only (no child block scopes); the
/// last containing variable wins when no nested match is found.
fn find_deepest_variable(
    scopes: &[ScopeNode],
    var_scopes: &[Option<usize>],
    candidates: &[Candidate],
    scope: usize,
    loc: LocFact,
) -> Option<usize> {
    let mut deepest = None;
    for &var in &scopes[scope].vars {
        if block_placed(scopes, var_scopes, var) {
            continue;
        }
        let Some(span) = candidates[var].scope else {
            continue;
        };
        if !scope_contains(&span, loc) {
            continue;
        }
        if let Some(child) = var_scopes[var] {
            if let Some(inner) = find_deepest_variable(scopes, var_scopes, candidates, child, loc) {
                return Some(inner);
            }
        }
        deepest = Some(var);
    }
    deepest
}
struct Ctx<'ast, 'borrow, 'src> {
    source: &'src str,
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
                    if function.r#type == FunctionType::FunctionDeclaration
                        && function.id.is_some() =>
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

    /// `registerCatchParam` in `analyzer/blockScope.ts`: one variable per
    /// caught binding. Destructuring patterns are registered per property or
    /// element (the whole pattern is not a variable).
    fn catch_params(&self, pattern: &BindingPattern<'_>, out: &mut Vec<Candidate>) {
        // Mirror `registerCatchParam`: an identifier parameter registers as one
        // `let`; object/array parameters register each supported element (and
        // rest argument) once, but a nested pattern is registered whole, and a
        // default (`AssignmentPattern`) is skipped.
        let register_element =
            |pattern: &BindingPattern<'_>, out: &mut Vec<Candidate>| match pattern {
                BindingPattern::BindingIdentifier(_)
                | BindingPattern::ObjectPattern(_)
                | BindingPattern::ArrayPattern(_) => self.catch_param(pattern, out),
                BindingPattern::AssignmentPattern(_) => {}
            };
        match pattern {
            BindingPattern::ObjectPattern(object) => {
                for property in &object.properties {
                    register_element(&property.value, out);
                }
                if let Some(rest) = &object.rest {
                    self.catch_param(&rest.argument, out);
                }
            }
            BindingPattern::ArrayPattern(array) => {
                for element in array.elements.iter().flatten() {
                    register_element(element, out);
                }
                if let Some(rest) = &array.rest {
                    self.catch_param(&rest.argument, out);
                }
            }
            _ => self.catch_param(pattern, out),
        }
    }

    fn catch_param(&self, pattern: &BindingPattern<'_>, out: &mut Vec<Candidate>) {
        let Some((name_type, name)) = binding_display(self.source, pattern) else {
            return;
        };
        let span = pattern.span();
        out.push(Candidate {
            kind: "normal",
            name_type,
            name,
            type_: "data",
            // `registerCatchParam` passes declarationKind "let".
            declaration_kind: Some("let"),
            loc: self.loc(span.start),
            scope: None,
            span,
            child_count: 0,
        });
    }

    /// `getVariableComponentName`: the nearest enclosing function-like ancestor
    /// (function declaration, arrow/function expression, or a declarator whose
    /// initializer is one). Only then does the analyser create a hook variable.
    fn has_variable_component_name(&self, node_id: NodeId) -> bool {
        let mut current = node_id;
        loop {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                return false;
            }
            match self.nodes.kind(parent) {
                AstKind::Program(_) => return false,
                AstKind::Function(function)
                    if function.r#type == FunctionType::FunctionDeclaration
                        && function.id.is_some() =>
                {
                    return true
                }
                AstKind::ArrowFunctionExpression(_) => return true,
                AstKind::Function(function)
                    if function.r#type == FunctionType::FunctionExpression =>
                {
                    // Babel models class/object methods as ClassMethod /
                    // ObjectMethod, so those are not FunctionExpression
                    // ancestors for `findParent`.
                    if !matches!(self.nodes.parent_kind(parent), AstKind::MethodDefinition(_)) {
                        return true;
                    }
                }
                AstKind::VariableDeclarator(declarator) => {
                    if matches!(declarator.id, BindingPattern::BindingIdentifier(_))
                        && declarator
                            .init
                            .as_ref()
                            .map(strip_parens)
                            .and_then(as_function_like)
                            .is_some()
                    {
                        return true;
                    }
                }
                _ => {}
            }
            current = parent;
        }
    }

    /// `useState`/`useReducer`/`useRef`/`useContext`/`useMemo`/`useCallback`
    /// and call-hook declarators. The variable belongs to the nearest React
    /// function variable's scope; `useMemo`/`useCallback` additionally own the
    /// callback body as their scope. Nothing is created outside a component.
    fn special_declarator(
        &self,
        node_id: NodeId,
        declarator: &VariableDeclarator<'_>,
    ) -> Option<(Candidate, SpecialInfo)> {
        let call = declarator.init.as_ref().and_then(as_call)?;
        let (hook, is_react) = react_hook_info_split(self.imports, call)?;
        if !self.has_variable_component_name(node_id) {
            return None;
        }
        let (name_type, name) = binding_display(self.source, &declarator.id)?;
        let loc = self.loc(declarator.id.span().start);
        let argument = call
            .arguments
            .first()
            .and_then(Argument::as_expression)
            .map(|expression| expression.span());

        let (kind, type_, scope, special) = if is_react {
            match hook.as_str() {
                "useState" | "useReducer" => (
                    "state",
                    "data",
                    None,
                    SpecialInfo {
                        kind: SpecialKind::State,
                        react_deps: Vec::new(),
                        async_: None,
                        argument: None,
                        call_name: None,
                    },
                ),
                "useRef" => (
                    "ref",
                    "data",
                    None,
                    SpecialInfo {
                        kind: SpecialKind::Ref,
                        react_deps: Vec::new(),
                        async_: None,
                        argument,
                        call_name: None,
                    },
                ),
                "useContext" => (
                    "context",
                    "data",
                    None,
                    SpecialInfo {
                        kind: SpecialKind::Context,
                        react_deps: Vec::new(),
                        async_: None,
                        argument,
                        call_name: None,
                    },
                ),
                "useMemo" | "useCallback" => {
                    let target = first_argument_function(call).or_else(|| {
                        let Some(Argument::CallExpression(inner)) = call.arguments.first() else {
                            return None;
                        };
                        argument_function_in(inner)
                    });
                    let (scope, async_) = match target {
                        Some(function) => (
                            Some(self.body_span(&function)),
                            Some(function_async(&function)),
                        ),
                        // `useCallback` without a callback gets a zero span;
                        // `useMemo` without one creates no variable.
                        None if hook == "useCallback" => (
                            Some(SpanLoc {
                                start: LocFact { line: 0, column: 0 },
                                end: LocFact { line: 0, column: 0 },
                            }),
                            None,
                        ),
                        None => return None,
                    };
                    let kind = if hook == "useMemo" {
                        "memo"
                    } else {
                        "callback"
                    };
                    (
                        kind,
                        "function",
                        scope,
                        SpecialInfo {
                            kind: if hook == "useMemo" {
                                SpecialKind::Memo
                            } else {
                                SpecialKind::Callback
                            },
                            react_deps: react_dep_sources(call),
                            async_,
                            argument: None,
                            call_name: None,
                        },
                    )
                }
                _ => (
                    "hook",
                    "data",
                    None,
                    SpecialInfo {
                        kind: SpecialKind::CallHook,
                        react_deps: Vec::new(),
                        async_: None,
                        argument: None,
                        call_name: Some(hook.clone()),
                    },
                ),
            }
        } else {
            (
                "hook",
                "data",
                None,
                SpecialInfo {
                    kind: SpecialKind::CallHook,
                    react_deps: Vec::new(),
                    async_: None,
                    argument: None,
                    call_name: Some(hook.clone()),
                },
            )
        };

        Some((
            Candidate {
                kind,
                name_type,
                name,
                type_,
                declaration_kind: None,
                loc,
                scope,
                span: declarator.span,
                child_count: 0,
            },
            special,
        ))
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
            let Some((name_type, name)) = pattern_display(self.source, &declarator.id) else {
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
        // `processPattern` casts the init path to a function path without
        // checking its node type. For a call (or any other expression) the
        // "inner function" is therefore the init node itself: it still has a
        // loc, so a `useX` binding becomes a hook whose scope is the init.
        let inner_span = if forward_ref {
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
                    declaration_kind,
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

        if let Some(span) = inner_span {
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
            if let Some(wrapped) = nested_argument_function(call) {
                let scope = self.wrapped_scope_span(&wrapped);
                if self.scan_react && self.function_like_returns_jsx(&wrapped) {
                    return Some(self.component_candidate(
                        &name,
                        loc,
                        scope,
                        declarator.span,
                        declaration_kind,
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
                            declaration_kind,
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
            // Babel's variable visitor only creates a variable for an arrow
            // initializer inside a function declaration or arrow body.
            return None;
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
            // Babel has no ParenthesizedExpression node, so `((x) => ...)` is
            // a direct argument there. Step through the wrapper transparently.
            if let AstKind::ParenthesizedExpression(_) = self.nodes.kind(parent) {
                current = parent;
                continue;
            }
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
        let name = key_name(&method.key).unwrap_or_else(|| "unknown".to_string());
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
        let name = key_name(&property.key).unwrap_or_else(|| "unknown".to_string());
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
                    self.span_loc(strip_parens(expression).span())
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
    react_hook_info_split(imports, call).map(|(name, _)| name)
}

/// `getReactHookInfo` in `src/utils.ts`: the hook name plus whether it came
/// from `react` (only those create memo/callback/state variables).
fn react_hook_info_split(
    imports: &HashMap<String, ImportInfo>,
    call: &CallExpression<'_>,
) -> Option<(String, bool)> {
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
                        return Some((
                            if imported_name.is_empty() {
                                local_name.to_string()
                            } else {
                                imported_name
                            },
                            true,
                        ));
                    }
                }
            }
            if local_name.starts_with("use") {
                return Some((local_name.to_string(), false));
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
                        return Some((property, true));
                    }
                }
                if object_name == "React" && property.starts_with("use") {
                    return Some((property, true));
                }
            }
            if property.starts_with("use") {
                return Some((property, false));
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
                    return Some((property.to_string(), true));
                }
            }
            if object_name == "React" && property.starts_with("use") {
                return Some((property.to_string(), true));
            }
            if property.starts_with("use") {
                return Some((property.to_string(), false));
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
    argument_function(call.arguments.first()?)
}

/// Babel has no parentheses in its AST, so a callback wrapped in `(...)`
/// must still be seen as the function it prints as.
fn argument_function<'ast, 'node>(argument: &'node Argument<'ast>) -> Option<FnNode<'ast, 'node>> {
    match argument {
        Argument::ArrowFunctionExpression(arrow) => Some(FnNode::Arrow(arrow)),
        Argument::FunctionExpression(function) => Some(FnNode::Function(function)),
        Argument::ParenthesizedExpression(paren) => {
            as_function_like(strip_parens(&paren.expression))
        }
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

fn binding_display(source: &str, pattern: &BindingPattern<'_>) -> Option<(&'static str, String)> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            Some(("identifier", identifier.name.to_string()))
        }
        BindingPattern::ObjectPattern(_) | BindingPattern::ArrayPattern(_) => {
            pattern_display(source, pattern)
        }
        _ => None,
    }
}

fn pattern_display(source: &str, pattern: &BindingPattern<'_>) -> Option<(&'static str, String)> {
    match pattern {
        BindingPattern::ObjectPattern(_) => Some(("object", generate_pattern(source, pattern, 0))),
        BindingPattern::ArrayPattern(_) => Some(("array", generate_pattern(source, pattern, 0))),
        _ => None,
    }
}

fn generate_pattern(source: &str, pattern: &BindingPattern<'_>, indent: usize) -> String {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => identifier.name.to_string(),
        BindingPattern::ObjectPattern(object) => {
            let pad = " ".repeat(indent + 2);
            let mut parts: Vec<String> = Vec::new();
            for property in &object.properties {
                let key = if let PropertyKey::StringLiteral(literal) = &property.key {
                    source_slice(source, literal.span)
                } else {
                    key_name(&property.key).unwrap_or_else(|| "computed".to_string())
                };
                if property.shorthand {
                    if let BindingPattern::AssignmentPattern(assignment) = &property.value {
                        parts.push(format!(
                            "{pad}{key} = {}",
                            generate_expression(source, &assignment.right, indent + 2)
                        ));
                    } else {
                        parts.push(format!("{pad}{key}"));
                    }
                } else {
                    parts.push(format!(
                        "{pad}{key}: {}",
                        generate_pattern(source, &property.value, indent + 2)
                    ));
                }
            }
            if let Some(rest) = &object.rest {
                parts.push(format!(
                    "{pad}...{}",
                    generate_pattern(source, &rest.argument, indent + 2)
                ));
            }
            if parts.is_empty() {
                "{}".to_string()
            } else {
                let mut body = parts.join(",\n");
                let mut last_end = object.span.start as usize;
                if let Some(property) = object.properties.last() {
                    last_end = property.span().end as usize;
                }
                if let Some(rest) = &object.rest {
                    last_end = rest.span.end as usize;
                }
                let region = source
                    .get(last_end..object.span.end as usize)
                    .unwrap_or_default();
                let mut comments = Vec::new();
                let mut blank = false;
                for line in region.lines().skip(1) {
                    let trimmed = line.trim();
                    if trimmed.starts_with('}') {
                        break;
                    }
                    if trimmed.is_empty() {
                        blank = true;
                    } else if trimmed.starts_with("//") || trimmed.starts_with("/*") {
                        comments.push(format!("{pad}{trimmed}"));
                    }
                }
                if !comments.is_empty() {
                    body.push('\n');
                    if blank {
                        body.push('\n');
                    }
                    body.push_str(&comments.join("\n"));
                }
                format!("{{\n{body}\n{}}}", " ".repeat(indent))
            }
        }
        BindingPattern::ArrayPattern(array) => {
            let mut parts: Vec<String> = Vec::new();
            for element in &array.elements {
                parts.push(match element {
                    Some(pattern) => generate_pattern(source, pattern, indent),
                    None => String::new(),
                });
            }
            if let Some(rest) = &array.rest {
                parts.push(format!(
                    "...{}",
                    generate_pattern(source, &rest.argument, indent)
                ));
            }
            format!("[{}]", parts.join(", "))
        }
        BindingPattern::AssignmentPattern(assignment) => format!(
            "{} = {}",
            generate_pattern(source, &assignment.left, indent),
            generate_expression(source, &assignment.right, indent)
        ),
    }
}

fn generate_expression(source: &str, expression: &Expression<'_>, indent: usize) -> String {
    match expression {
        Expression::StringLiteral(literal) => source_slice(source, literal.span),
        Expression::NumericLiteral(literal) => literal.value.to_string(),
        Expression::BooleanLiteral(literal) => literal.value.to_string(),
        Expression::NullLiteral(_) => "null".to_string(),
        Expression::Identifier(identifier) => identifier.name.to_string(),
        Expression::ThisExpression(_) => "this".to_string(),
        Expression::ArrayExpression(array) => {
            let mut parts: Vec<String> = Vec::new();
            for element in &array.elements {
                parts.push(match element {
                    ArrayExpressionElement::SpreadElement(spread) => {
                        format!(
                            "...{}",
                            generate_expression(source, &spread.argument, indent)
                        )
                    }
                    ArrayExpressionElement::Elision(_) => String::new(),
                    _ => element
                        .as_expression()
                        .map_or_else(String::new, |expression| {
                            generate_expression(source, expression, indent)
                        }),
                });
            }
            format!("[{}]", parts.join(", "))
        }
        Expression::ObjectExpression(object) => {
            let pad = " ".repeat(indent + 2);
            let mut parts: Vec<String> = Vec::new();
            for property in &object.properties {
                match property {
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        parts.push(format!(
                            "{pad}...{}",
                            generate_expression(source, &spread.argument, indent + 2)
                        ));
                    }
                    ObjectPropertyKind::ObjectProperty(property) => {
                        let key = if let PropertyKey::StringLiteral(literal) = &property.key {
                            source_slice(source, literal.span)
                        } else {
                            key_name(&property.key).unwrap_or_else(|| "computed".to_string())
                        };
                        if property.shorthand {
                            parts.push(format!("{pad}{key}"));
                        } else {
                            parts.push(format!(
                                "{pad}{key}: {}",
                                generate_expression(source, &property.value, indent + 2)
                            ));
                        }
                    }
                }
            }
            if parts.is_empty() {
                "{}".to_string()
            } else {
                format!("{{\n{}\n{}}}", parts.join(",\n"), " ".repeat(indent))
            }
        }
        Expression::StaticMemberExpression(member) => format!(
            "{}.{}",
            generate_expression(source, &member.object, indent),
            member.property.name
        ),
        Expression::ComputedMemberExpression(member) => format!(
            "{}[{}]",
            generate_expression(source, &member.object, indent),
            generate_expression(source, &member.expression, indent)
        ),
        Expression::ConditionalExpression(conditional) => format!(
            "{} ? {} : {}",
            generate_expression(source, &conditional.test, indent),
            generate_expression(source, &conditional.consequent, indent),
            generate_expression(source, &conditional.alternate, indent)
        ),
        Expression::CallExpression(call) => {
            let mut arguments: Vec<String> = Vec::new();
            for argument in &call.arguments {
                arguments.push(match argument {
                    Argument::SpreadElement(spread) => {
                        format!(
                            "...{}",
                            generate_expression(source, &spread.argument, indent)
                        )
                    }
                    _ => argument
                        .as_expression()
                        .map_or_else(String::new, |expression| {
                            generate_expression(source, expression, indent)
                        }),
                });
            }
            format!(
                "{}({})",
                generate_expression(source, &call.callee, indent),
                arguments.join(", ")
            )
        }
        Expression::UnaryExpression(unary) => format!(
            "{}{}",
            unary.operator.as_str(),
            generate_expression(source, &unary.argument, indent)
        ),
        Expression::TSAsExpression(expression) => {
            generate_expression(source, &expression.expression, indent)
        }
        Expression::TSSatisfiesExpression(expression) => {
            generate_expression(source, &expression.expression, indent)
        }
        Expression::TSNonNullExpression(expression) => {
            generate_expression(source, &expression.expression, indent)
        }
        Expression::ParenthesizedExpression(expression) => {
            generate_expression(source, &expression.expression, indent)
        }
        Expression::JSXElement(element) => generate_jsx_element(source, element),
        Expression::JSXFragment(fragment) => {
            let children = generate_jsx_children(source, &fragment.children);
            format!("<>{children}</>")
        }
        _ => String::new(),
    }
}

fn source_slice(source: &str, span: Span) -> String {
    source
        .get(span.start as usize..span.end as usize)
        .unwrap_or_default()
        .to_string()
}

fn generate_jsx_element(source: &str, element: &JSXElement<'_>) -> String {
    let name = source_slice(source, element.opening_element.name.span());
    let mut attributes = String::new();
    for attribute in &element.opening_element.attributes {
        match attribute {
            JSXAttributeItem::Attribute(attribute) => {
                let JSXAttributeName::Identifier(identifier) = &attribute.name else {
                    continue;
                };
                attributes.push(' ');
                attributes.push_str(identifier.name.as_str());
                match &attribute.value {
                    Some(JSXAttributeValue::StringLiteral(literal)) => {
                        attributes.push('=');
                        attributes.push_str(&source_slice(source, literal.span));
                    }
                    Some(JSXAttributeValue::ExpressionContainer(container)) => {
                        if let Some(expression) = container.expression.as_expression() {
                            attributes.push_str(&format!(
                                "={{{}}}",
                                generate_expression(source, expression, 0)
                            ));
                        }
                    }
                    _ => {}
                }
            }
            JSXAttributeItem::SpreadAttribute(spread) => {
                attributes.push_str(&format!(
                    " {{...{}}}",
                    generate_expression(source, &spread.argument, 0)
                ));
            }
        }
    }
    if element.closing_element.is_none() {
        if attributes.is_empty() {
            return format!("<{name} />");
        }
        return format!("<{name}{attributes} />");
    }
    let children = generate_jsx_children(source, &element.children);
    format!("<{name}{attributes}>{children}</{name}>")
}

fn generate_jsx_children(source: &str, children: &[JSXChild<'_>]) -> String {
    let mut out = String::new();
    for child in children {
        match child {
            JSXChild::Text(text) => {
                out.push_str(source_slice(source, text.span).trim());
            }
            JSXChild::ExpressionContainer(container) => {
                if let Some(expression) = container.expression.as_expression() {
                    out.push_str(&format!(
                        "{{{}}}",
                        generate_expression(source, expression, 0)
                    ));
                }
            }
            JSXChild::Element(element) => out.push_str(&generate_jsx_element(source, element)),
            JSXChild::Fragment(fragment) => out.push_str(&format!(
                "<>{}</>",
                generate_jsx_children(source, &fragment.children)
            )),
            JSXChild::Spread(spread) => out.push_str(&format!(
                "{{...{}}}",
                generate_expression(source, &spread.expression, 0)
            )),
        }
    }
    out
}

// ---------------------------------------------------------------------------
// M4b: hook/state/ref/context/memo/callback/effect extras.
//
// These are the per-variable fields the analyser fills while visiting
// `VariableDeclarator` and `CallExpression` nodes: `dependencies`, a function's
// `async`/`return`/`scope`, a React function's `states`/`refs`/`hooks`/
// `effects`, `useMemo`/`useCallback` `reactDeps`, a ref's `defaultData`, a
// context's `context`, and a call hook's `call`. Order follows the analyser's
// Babel enter order.
// ---------------------------------------------------------------------------

fn function_async(function: &FnNode<'_, '_>) -> bool {
    match function {
        FnNode::Arrow(arrow) => arrow.r#async,
        FnNode::Function(function) => function.r#async,
    }
}

fn argument_function_in<'ast, 'node>(
    call: &'node CallExpression<'ast>,
) -> Option<FnNode<'ast, 'node>> {
    for argument in &call.arguments {
        match argument {
            Argument::ArrowFunctionExpression(arrow) => return Some(FnNode::Arrow(arrow)),
            Argument::FunctionExpression(function) => return Some(FnNode::Function(function)),
            _ => {}
        }
    }
    None
}

/// `useMemo`/`useCallback` dependency array: identifier names or printed
/// expressions.
fn react_dep_sources(call: &CallExpression<'_>) -> Vec<DepSource> {
    let Some(Argument::ArrayExpression(array)) = call.arguments.get(1) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for element in &array.elements {
        let Some(expression) = element.as_expression() else {
            continue;
        };
        match strip_parens(expression) {
            Expression::Identifier(identifier) => {
                out.push(DepSource::Name(identifier.name.to_string()));
            }
            _ => out.push(DepSource::Span(expression.span())),
        }
    }
    out
}

fn push_name_id(out: &mut Vec<NameId>, dependency: NameId) {
    if !out.iter().any(|existing| existing.id == dependency.id) {
        out.push(dependency);
    }
}

/// `extractDependencies` for a declarator initializer.
fn extract_decl_dependencies(ctx: &Ctx<'_, '_, '_>, init: &Expression<'_>, out: &mut Vec<NameId>) {
    match init {
        Expression::CallExpression(call) => {
            if let Expression::Identifier(callee) = strip_parens(&call.callee) {
                push_name_id(
                    out,
                    NameId {
                        id: crate::hash::id(&[callee.name.as_str()]),
                        name: callee.name.to_string(),
                    },
                );
            }
            walk_expression_deps(init, out);
            return;
        }
        Expression::Identifier(identifier) => {
            push_name_id(
                out,
                NameId {
                    id: crate::hash::id(&[identifier.name.as_str()]),
                    name: identifier.name.to_string(),
                },
            );
            return;
        }
        Expression::NewExpression(call) => {
            if let Expression::Identifier(callee) = strip_parens(&call.callee) {
                push_name_id(
                    out,
                    NameId {
                        id: crate::hash::id(&[callee.name.as_str()]),
                        name: callee.name.to_string(),
                    },
                );
            }
        }
        Expression::ChainExpression(chain) => {
            if let ChainElement::CallExpression(call) = &chain.expression {
                if let Expression::Identifier(callee) = strip_parens(&call.callee) {
                    push_name_id(
                        out,
                        NameId {
                            id: crate::hash::id(&[callee.name.as_str()]),
                            name: callee.name.to_string(),
                        },
                    );
                }
                walk_expression_deps(init, out);
                return;
            }
            walk_expression_deps(init, out);
            return;
        }
        Expression::ArrayExpression(array) => {
            for element in &array.elements {
                if let ArrayExpressionElement::SpreadElement(spread) = element {
                    if let Expression::Identifier(identifier) = strip_parens(&spread.argument) {
                        push_name_id(
                            out,
                            NameId {
                                id: crate::hash::id(&[identifier.name.as_str()]),
                                name: identifier.name.to_string(),
                            },
                        );
                    }
                    continue;
                }
                if let Some(expression) = element.as_expression() {
                    if let Expression::Identifier(identifier) = strip_parens(expression) {
                        push_name_id(
                            out,
                            NameId {
                                id: crate::hash::id(&[identifier.name.as_str()]),
                                name: identifier.name.to_string(),
                            },
                        );
                    }
                }
            }
            return;
        }
        Expression::ObjectExpression(object) => {
            for property in &object.properties {
                match property {
                    ObjectPropertyKind::ObjectProperty(property) => {
                        if let Expression::Identifier(identifier) = strip_parens(&property.value) {
                            push_name_id(
                                out,
                                NameId {
                                    id: crate::hash::id(&[identifier.name.as_str()]),
                                    name: identifier.name.to_string(),
                                },
                            );
                        }
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        if let Expression::Identifier(identifier) = strip_parens(&spread.argument) {
                            push_name_id(
                                out,
                                NameId {
                                    id: crate::hash::id(&[identifier.name.as_str()]),
                                    name: identifier.name.to_string(),
                                },
                            );
                        }
                    }
                }
            }
            return;
        }
        _ => {}
    }
    walk_expression_deps(init, out);
    let _ = ctx;
}

/// `walkExpressionDeps` from `analyzer/type/helper.ts`.
fn walk_expression_deps(expression: &Expression<'_>, out: &mut Vec<NameId>) {
    match expression {
        Expression::ObjectExpression(object) => {
            for property in &object.properties {
                match property {
                    ObjectPropertyKind::ObjectProperty(property) => {
                        walk_expression_deps(&property.value, out);
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        walk_expression_deps(&spread.argument, out);
                    }
                }
            }
        }
        Expression::LogicalExpression(logical) => {
            walk_expression_deps(&logical.left, out);
            walk_expression_deps(&logical.right, out);
        }
        Expression::ConditionalExpression(conditional) => {
            walk_expression_deps(&conditional.test, out);
            walk_expression_deps(&conditional.consequent, out);
            walk_expression_deps(&conditional.alternate, out);
        }
        Expression::TemplateLiteral(template) => {
            for expression in &template.expressions {
                walk_expression_deps(expression, out);
            }
        }
        Expression::BinaryExpression(binary) => {
            walk_expression_deps(&binary.left, out);
            walk_expression_deps(&binary.right, out);
        }
        Expression::CallExpression(call) => {
            for argument in &call.arguments {
                if let Some(expression) = argument.as_expression() {
                    walk_expression_deps(expression, out);
                }
            }
        }
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::CallExpression(call) => {
                for argument in &call.arguments {
                    if let Some(expression) = argument.as_expression() {
                        walk_expression_deps(expression, out);
                    }
                }
            }
            ChainElement::TSNonNullExpression(expression) => {
                walk_expression_deps(&expression.expression, out);
            }
            ChainElement::StaticMemberExpression(member) => {
                walk_expression_deps(&member.object, out);
            }
            ChainElement::ComputedMemberExpression(member) => {
                walk_expression_deps(&member.object, out);
            }
            ChainElement::PrivateFieldExpression(member) => {
                walk_expression_deps(&member.object, out);
            }
        },
        Expression::StaticMemberExpression(member) => {
            walk_expression_deps(&member.object, out);
        }
        Expression::ComputedMemberExpression(member) => {
            walk_expression_deps(&member.object, out);
        }
        Expression::PrivateFieldExpression(member) => {
            walk_expression_deps(&member.object, out);
        }
        Expression::TSNonNullExpression(expression) => {
            walk_expression_deps(&expression.expression, out);
        }
        Expression::TSInstantiationExpression(expression) => {
            walk_expression_deps(&expression.expression, out);
        }
        Expression::TSSatisfiesExpression(expression) => {
            walk_expression_deps(&expression.expression, out);
        }
        Expression::TSAsExpression(expression) => {
            walk_expression_deps(&expression.expression, out);
        }
        Expression::ParenthesizedExpression(expression) => {
            walk_expression_deps(&expression.expression, out);
        }
        Expression::UnaryExpression(unary) => {
            walk_expression_deps(&unary.argument, out);
        }
        Expression::AssignmentExpression(assignment) => {
            walk_expression_deps(&assignment.right, out);
        }
        Expression::SequenceExpression(sequence) => {
            for expression in &sequence.expressions {
                walk_expression_deps(expression, out);
            }
        }
        Expression::AwaitExpression(await_expression) => {
            walk_expression_deps(&await_expression.argument, out);
        }
        Expression::TaggedTemplateExpression(tagged) => {
            for expression in &tagged.quasi.expressions {
                walk_expression_deps(expression, out);
            }
        }
        Expression::YieldExpression(yield_expression) => {
            if let Some(argument) = &yield_expression.argument {
                walk_expression_deps(argument, out);
            }
        }
        Expression::Identifier(identifier) => {
            push_name_id(
                out,
                NameId {
                    id: crate::hash::id(&[identifier.name.as_str()]),
                    name: identifier.name.to_string(),
                },
            );
        }
        _ => {}
    }
}

fn is_react_variable(candidate: &Candidate) -> bool {
    matches!(candidate.kind, "component" | "memo" | "callback")
        || (candidate.kind == "hook" && candidate.type_ == "function")
}

fn parent_depth(arena: &VarArena, index: usize) -> usize {
    let mut depth = 0;
    let mut current = arena.parent[index];
    while let Some(parent) = current {
        depth += 1;
        current = arena.parent[parent];
    }
    depth
}

/// `Scope.findDeepestVariable`: the most deeply nested function/class variable
/// whose `scope` contains `loc`.
/// A variable placed in a block scope (or below one) is not part of the
/// function variable tree that `Scope.findDeepestVariable` walks.
fn hidden_from_variable_tree(arena: &VarArena, index: usize) -> bool {
    let mut scope = Some(arena.placement[index]);
    while let Some(current) = scope {
        if arena.scopes[current].block.is_some() {
            return true;
        }
        scope = arena.scopes[current].parent;
    }
    false
}

fn deepest_variable_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for index in 0..arena.candidates.len() {
        if arena.var_scope[index].is_none() {
            continue;
        }
        if hidden_from_variable_tree(arena, index) {
            continue;
        }
        let Some(span) = arena.candidates[index].scope else {
            continue;
        };
        if !scope_contains(&span, loc) {
            continue;
        }
        let depth = parent_depth(arena, index);
        if best.map_or(true, |(best_depth, best_index)| {
            depth > best_depth || (depth == best_depth && index > best_index)
        }) {
            best = Some((depth, index));
        }
    }
    best.map(|(_, index)| index)
}

/// `Scope.findDeepestVariable`: the deepest function/class variable whose
/// scope contains `loc`.
fn base_function_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for index in 0..arena.candidates.len() {
        let candidate = &arena.candidates[index];
        if candidate.type_ != "function" && candidate.kind != "class" {
            continue;
        }
        if hidden_from_variable_tree(arena, index) {
            continue;
        }
        let Some(span) = candidate.scope else {
            continue;
        };
        if !scope_contains(&span, loc) {
            continue;
        }
        let depth = parent_depth(arena, index);
        if best.map_or(true, |(best_depth, best_index)| {
            depth > best_depth || (depth == best_depth && index > best_index)
        }) {
            best = Some((depth, index));
        }
    }
    best.map(|(_, index)| index)
}

/// `File.getReactFunctionFromLoc`: exact loc variable when it is function-like,
/// else the deepest variable, then the nearest React function ancestor.
fn react_function_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    let exact = arena
        .loc_map
        .get(&(loc.line, loc.column))
        .copied()
        .filter(|&index| matches!(arena.candidates[index].type_, "function" | "class"));
    let mut current = exact.or_else(|| deepest_variable_at(arena, loc));
    while let Some(index) = current {
        if is_react_variable(&arena.candidates[index]) {
            return Some(index);
        }
        current = arena.parent[index];
    }
    None
}

/// `ComponentDB.getVariableID` (name based, dotted names descend var scopes).
fn get_variable_id(arena: &VarArena, name: &str) -> Option<String> {
    let parts: Vec<&str> = name.split('.').collect();
    let mut scope = 0usize;
    let mut id: Option<String> = None;
    for (index, part) in parts.iter().enumerate() {
        let candidate = arena.var_maps[scope].get(*part).copied()?;
        let candidate_id = arena.name_maps[scope].get(*part).cloned()?;
        id = Some(candidate_id);
        if index + 1 == parts.len() {
            break;
        }
        let candidate = &arena.candidates[candidate];
        if !matches!(
            candidate.kind,
            "component" | "hook" | "class" | "normal" | "memo" | "callback"
        ) || candidate.type_ != "function"
        {
            return id;
        }
        scope = arena.var_scope[arena
            .candidates
            .iter()
            .position(|item| std::ptr::eq(item, candidate))?]?;
    }
    id
}

fn owner_name_id(arena: &VarArena, owner: usize, name: &str) -> Option<String> {
    let scope = arena.var_scope[owner]?;
    arena.name_maps[scope].get(name).cloned()
}

fn name_key_matches(key: &str, name: &str, base: &str) -> bool {
    key == name || key == base
}

fn special_name_key<'a>(id: &'a str, prefix: &str) -> Option<&'a str> {
    id.rsplit_once(prefix).map(|(_, key)| key)
}

/// `ReactFunctionVariable.resolveReactDependencies`: states, memos,
/// callbacks, refs, props, then the owner's variable table.
fn resolve_react_dep(arena: &VarArena, extras: &Extras, owner: usize, name: &str) -> String {
    let base = name.split(['.', '[', '?']).next().unwrap_or(name);
    for id in &extras.states[owner] {
        if let Some(key) = special_name_key(id, ":state:") {
            if name_key_matches(key, name, base) {
                return id.clone();
            }
        }
    }
    let owner_prefix = format!("{}:", arena.ids[owner]);
    for (index, candidate) in arena.candidates.iter().enumerate() {
        if candidate.kind != "memo" && candidate.kind != "callback" {
            continue;
        }
        let id = &arena.ids[index];
        if !id.starts_with(&owner_prefix) {
            continue;
        }
        if name_key_matches(&candidate.name, name, base) {
            return id.clone();
        }
    }
    for id in &extras.refs[owner] {
        if let Some(key) = special_name_key(id, ":ref:") {
            if name_key_matches(key, name, base) {
                return id.clone();
            }
        }
    }
    let mut prop_candidates: Vec<&str> = vec![name, base];
    if let Some(props_name) = extras.prop_name[owner].as_deref() {
        if let Some(rest) = name.strip_prefix(&format!("{props_name}.")) {
            prop_candidates.push(rest);
        }
    }
    for prop in &prop_candidates {
        if extras.prop_names[owner].iter().any(|item| item == prop) {
            return format!("{}:prop:{}", arena.ids[owner], prop);
        }
    }
    owner_name_id(arena, owner, name)
        .or_else(|| owner_name_id(arena, owner, base))
        .or_else(|| get_variable_id(arena, name))
        .or_else(|| get_variable_id(arena, base))
        .unwrap_or_default()
}

/// `ReactFunctionVariable.resolveReactDefaultData`: replace named references in
/// a ref's default value with the ids of the sibling variables they name.
fn resolve_default_data(
    arena: &VarArena,
    extras: &Extras,
    owner: usize,
    value: &mut serde_json::Value,
) {
    match value {
        serde_json::Value::Object(map) => {
            if map.get("type").and_then(|entry| entry.as_str()) == Some("ref") {
                let named = map.get("refType").and_then(|entry| entry.as_str()) == Some("named");
                let resolve = |name: &str| -> Option<String> {
                    if extras.prop_names[owner].iter().any(|item| item == name) {
                        return Some(format!("{}:prop:{}", arena.ids[owner], name));
                    }
                    for id in &extras.states[owner] {
                        if let Some(key) = special_name_key(id, ":state:") {
                            if key == name {
                                return Some(id.clone());
                            }
                        }
                    }
                    let owner_prefix = format!("{}:", arena.ids[owner]);
                    for (index, candidate) in arena.candidates.iter().enumerate() {
                        if candidate.kind == "memo"
                            && arena.ids[index].starts_with(&owner_prefix)
                            && candidate.name == name
                        {
                            return Some(arena.ids[index].clone());
                        }
                    }
                    owner_name_id(arena, owner, name).or_else(|| get_variable_id(arena, name))
                };
                if named {
                    if let Some(serde_json::Value::String(name)) = map.get("name") {
                        if let Some(id) = resolve(name) {
                            map.insert("name".to_string(), serde_json::Value::String(id));
                        }
                    }
                } else if let Some(serde_json::Value::Array(names)) = map.get_mut("names") {
                    if let Some(serde_json::Value::String(first)) = names.first() {
                        if let Some(id) = resolve(first) {
                            names[0] = serde_json::Value::String(id);
                        }
                    }
                }
                return;
            }
            if map.get("type").and_then(|entry| entry.as_str()) == Some("literal-array") {
                if let Some(serde_json::Value::Array(elements)) = map.get_mut("elements") {
                    for element in elements {
                        resolve_default_data(arena, extras, owner, element);
                    }
                }
                return;
            }
            if map.get("type").and_then(|entry| entry.as_str()) == Some("literal-object") {
                if let Some(serde_json::Value::Object(properties)) = map.get_mut("properties") {
                    for property in properties.values_mut() {
                        resolve_default_data(arena, extras, owner, property);
                    }
                }
            }
        }
        serde_json::Value::Array(elements) => {
            for element in elements {
                resolve_default_data(arena, extras, owner, element);
            }
        }
        _ => {}
    }
}

fn nested_argument_function<'ast, 'node>(
    call: &'node CallExpression<'ast>,
) -> Option<FnNode<'ast, 'node>> {
    for argument in &call.arguments {
        if let Some(function) = argument_function(argument) {
            return Some(function);
        }
        if let Argument::CallExpression(inner) = argument {
            if let Some(function) = argument_function_in(inner) {
                return Some(function);
            }
            if let Some(function) = nested_argument_function(inner) {
                return Some(function);
            }
        }
    }
    None
}

fn pattern_prop_names(pattern: &BindingPattern<'_>, out: &mut Vec<String>) {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            out.push(identifier.name.to_string());
        }
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                if property.computed {
                    continue;
                }
                if let Some(name) = key_name(&property.key) {
                    out.push(name);
                }
            }
            if let Some(rest) = &object.rest {
                if let BindingPattern::BindingIdentifier(identifier) = &rest.argument {
                    out.push(identifier.name.to_string());
                }
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            pattern_prop_names(&assignment.left, out);
        }
        _ => {}
    }
}

fn type_signature_names(members: &[TSSignature<'_>], out: &mut Vec<String>) {
    for member in members {
        match member {
            TSSignature::TSPropertySignature(property) => {
                if let Some(name) = key_name(&property.key) {
                    out.push(name);
                }
            }
            TSSignature::TSMethodSignature(method) => {
                if let Some(name) = key_name(&method.key) {
                    out.push(name);
                }
            }
            _ => {}
        }
    }
}

/// Prop names reachable from a type annotation, enough for
/// `resolveReactDependencies` to recognise `props.foo`.
fn collect_type_prop_names(ctx: &Ctx<'_, '_, '_>, type_: &TSType<'_>, out: &mut Vec<String>) {
    match type_ {
        TSType::TSTypeLiteral(literal) => type_signature_names(&literal.members, out),
        TSType::TSParenthesizedType(inner) => {
            collect_type_prop_names(ctx, &inner.type_annotation, out);
        }
        TSType::TSIntersectionType(intersection) => {
            for item in &intersection.types {
                collect_type_prop_names(ctx, item, out);
            }
        }
        TSType::TSTypeReference(reference) => {
            let TSTypeName::IdentifierReference(identifier) = &reference.type_name else {
                return;
            };
            let name = identifier.name.as_str();
            if name == "FC" || name == "FunctionComponent" {
                if let Some(parameters) = &reference.type_arguments {
                    if let Some(first) = parameters.params.first() {
                        collect_type_prop_names(ctx, first, out);
                    }
                }
                return;
            }
            for node in ctx.nodes.iter() {
                match node.kind() {
                    AstKind::TSInterfaceDeclaration(interface) => {
                        if interface.id.name.as_str() == name {
                            type_signature_names(&interface.body.body, out);
                            return;
                        }
                    }
                    AstKind::TSTypeAliasDeclaration(alias) => {
                        if alias.id.name.as_str() == name {
                            collect_type_prop_names(ctx, &alias.type_annotation, out);
                            return;
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn annotation_prop_names(ctx: &Ctx<'_, '_, '_>, annotation: &TSTypeAnnotation<'_>) -> Vec<String> {
    let mut names = Vec::new();
    collect_type_prop_names(ctx, &annotation.type_annotation, &mut names);
    names
}

/// `CallExpression` only records a hook when `getFunctionParent` yields a name
/// and a loc: a function declaration id, or a declarator id for a function or
/// arrow init. A function passed straight to a call has no such loc.
fn hook_owner(arena: &VarArena, ctx: &Ctx<'_, '_, '_>, call: &CallExpression<'_>) -> Option<usize> {
    let call_loc = ctx.loc(call.span.start);
    let mut current = call.node_id.get();
    loop {
        let parent = ctx.nodes.parent_id(current);
        let node = ctx.nodes.get_node(parent);
        match node.kind() {
            AstKind::Program(_) => return None,
            AstKind::Function(function) => {
                if function.r#type == FunctionType::FunctionDeclaration {
                    function.id.as_ref()?;
                } else if !declarator_named(ctx, parent) {
                    return None;
                }
                return owner_at(arena, call_loc);
            }
            AstKind::ArrowFunctionExpression(_) => {
                if !declarator_named(ctx, parent) {
                    return None;
                }
                return owner_at(arena, call_loc);
            }
            _ => current = parent,
        }
    }
}

/// `getFunctionParent` needs a declarator with an identifier id to expose a
/// name and loc.
fn declarator_named(ctx: &Ctx<'_, '_, '_>, function: NodeId) -> bool {
    let parent = ctx.nodes.parent_id(function);
    let AstKind::VariableDeclarator(declarator) = ctx.nodes.get_node(parent).kind() else {
        return false;
    };
    matches!(declarator.id, BindingPattern::BindingIdentifier(_))
}

fn owner_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    let index = arena
        .loc_map
        .get(&(loc.line, loc.column))
        .copied()
        .or_else(|| deepest_variable_at(arena, loc))?;
    let mut current = Some(index);
    while let Some(candidate) = current {
        if is_react_variable(&arena.candidates[candidate]) {
            return Some(candidate);
        }
        current = arena.parent[candidate];
    }
    None
}

fn compute_extras<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &VarArena,
    render: &crate::render::RenderData,
    import_map: &'a HashMap<String, ImportInfo>,
    workspace_imports: &'a Option<Vec<String>>,
    workspace_exports: &'a HashMap<String, String>,
    expressions: &'a HashMap<(u32, u32), &'a Expression<'a>>,
) -> Extras {
    let count = arena.candidates.len();
    let mut extras = Extras {
        dependencies: vec![Vec::new(); count],
        dependency_paths: (0..count).map(|_| HashMap::new()).collect(),
        returns: vec![None; count],
        states: vec![Vec::new(); count],
        refs: vec![Vec::new(); count],
        hooks: vec![Vec::new(); count],
        effects: (0..count)
            .map(|_| Vec::new())
            .collect::<Vec<Vec<EffectInfo>>>(),
        react_deps: vec![Vec::new(); count],
        default_data: vec![None; count],
        contexts: vec![None; count],
        prop_names: vec![Vec::new(); count],
        prop_name: vec![None; count],
        async_: vec![None; count],
        call_ids: vec![None; count],
    };
    let ctx = Ctx {
        source,
        nodes,
        lines,
        imports: import_map,
        scan_react: false,
        jsx_attribute_spans: HashSet::new(),
        state_setters: HashMap::new(),
    };

    let mut enter_order: Vec<usize> = (0..count).collect();
    enter_order.sort_by_key(|&index| {
        let span = ctx.span_loc(arena.candidates[index].span);
        (
            arena.candidates[index].loc.line,
            arena.candidates[index].loc.column,
            std::cmp::Reverse(span.end.line),
            std::cmp::Reverse(span.end.column),
        )
    });

    let mut special_at: HashMap<(u32, u32), usize> = HashMap::new();
    for (index, special) in arena.specials.iter().enumerate() {
        if special.is_some() {
            special_at.insert(
                (
                    arena.candidates[index].loc.line,
                    arena.candidates[index].loc.column,
                ),
                index,
            );
        }
    }

    // Declarator dependencies (and the call-hook/memo extras that only need the
    // initiating call).
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let loc = ctx.loc(declarator.id.span().start);
        let key = (loc.line, loc.column);
        let target = arena
            .loc_map
            .get(&key)
            .copied()
            .or_else(|| special_at.get(&key).copied());
        let Some(index) = target else {
            continue;
        };
        match arena.specials[index].as_ref().map(|info| info.kind) {
            None => {
                // Components/hooks and `Program` functions start from `{}`;
                // only a wrapped call copies the init's dependencies.
                let candidate = &arena.candidates[index];
                let init_call = declarator.init.as_ref().and_then(as_call);
                let wrapped = init_call.is_some_and(|call| {
                    nested_argument_function(call).is_some()
                        && !is_forward_ref_call(&ctx.imports, call)
                });
                let owned = match &*candidate.type_ {
                    "jsx" => false,
                    "function" => wrapped,
                    _ => true,
                };
                if owned {
                    if let Some(init) = declarator.init.as_ref() {
                        extract_decl_dependencies(
                            &ctx,
                            strip_parens(init),
                            &mut extras.dependencies[index],
                        );
                    }
                }
            }
            Some(SpecialKind::Memo) | Some(SpecialKind::Callback) => {
                if let Some(init) = declarator.init.as_ref().and_then(as_call) {
                    if let Some(Argument::CallExpression(inner)) = init.arguments.first() {
                        if argument_function_in(inner).is_some() {
                            if let Expression::Identifier(callee) = strip_parens(&inner.callee) {
                                push_name_id(
                                    &mut extras.dependencies[index],
                                    NameId {
                                        id: crate::hash::id(&[callee.name.as_str()]),
                                        name: callee.name.to_string(),
                                    },
                                );
                            }
                            walk_expression_deps_in_call(inner, &mut extras.dependencies[index]);
                        }
                    }
                }
            }
            Some(_) => {}
        }
    }

    // JSX variables depend on the nested JSX variables/expressions collected
    // by the render pass.
    for index in 0..count {
        if arena.candidates[index].type_ != "jsx" {
            continue;
        }
        for (id, name, path) in render.jsx_deps(index) {
            if let Some(path) = path {
                extras.dependency_paths[index].insert(id.clone(), path.clone());
            }
            push_name_id(
                &mut extras.dependencies[index],
                NameId {
                    id: id.clone(),
                    name: name.clone(),
                },
            );
        }
    }

    // `addJSXVariable` also records the declarator-backed JSX variable on the
    // JSX element enclosing it (the `<i/>` initializer case).
    for index in 0..count {
        let candidate = &arena.candidates[index];
        if candidate.type_ != "jsx" || candidate.name.starts_with("jsx@") {
            continue;
        }
        let mut parent: Option<usize> = None;
        for other in 0..count {
            if other == index || arena.candidates[other].type_ != "jsx" {
                continue;
            }
            let span = arena.candidates[other].span;
            if span.start <= candidate.span.start && span.end >= candidate.span.end {
                if parent.map_or(true, |current| {
                    span.start > arena.candidates[current].span.start
                }) {
                    parent = Some(other);
                }
            }
        }
        if let Some(parent) = parent {
            push_name_id(
                &mut extras.dependencies[parent],
                NameId {
                    id: arena.ids[index].clone(),
                    name: candidate.name.clone(),
                },
            );
        }
    }

    // `async`: function declarations carry their own; declarator-created
    // functions carry the inner function's flag; anonymous arrows/functions
    // have none.
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let key = (
            ctx.loc(declarator.id.span().start).line,
            ctx.loc(declarator.id.span().start).column,
        );
        let target = arena
            .loc_map
            .get(&key)
            .copied()
            .or_else(|| special_at.get(&key).copied());
        let Some(index) = target else {
            continue;
        };
        if arena.specials[index].is_some() {
            extras.async_[index] = arena.specials[index].as_ref().and_then(|info| info.async_);
        } else if arena.candidates[index].type_ == "function" {
            let init = declarator.init.as_ref().map(strip_parens);
            let kind = &*arena.candidates[index].kind;
            let direct = |init: Option<&Expression<'_>>| {
                init.and_then(as_function_like)
                    .map(|function| function_async(&function))
            };
            extras.async_[index] = match kind {
                // The `useX` branch takes the init node itself as the "inner
                // function", so only a real function init carries `async`.
                "hook" => {
                    let forward = init
                        .and_then(as_call)
                        .filter(|call| is_forward_ref_call(ctx.imports, call))
                        .and_then(first_argument_function);
                    forward
                        .map(|function| function_async(&function))
                        .or_else(|| direct(init))
                }
                "component" => direct(init).or_else(|| {
                    init.and_then(as_call)
                        .and_then(nested_argument_function)
                        .map(|function| function_async(&function))
                }),
                "normal" => init
                    .and_then(as_call)
                    .and_then(nested_argument_function)
                    .map(|function| function_async(&function))
                    .or_else(|| direct(init)),
                _ => None,
            };
        }
    }
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::Function(function) = node.kind() else {
            continue;
        };
        if function.r#type != FunctionType::FunctionDeclaration {
            continue;
        }
        for index in 0..count {
            if arena.candidates[index].type_ == "function"
                && arena.candidates[index].span.start == function.span.start
            {
                extras.async_[index] = Some(function.r#async);
            }
        }
    }

    // Props: names only (the prop entities themselves are M4c).
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let key = (
            ctx.loc(declarator.id.span().start).line,
            ctx.loc(declarator.id.span().start).column,
        );
        let target = arena
            .loc_map
            .get(&key)
            .copied()
            .or_else(|| special_at.get(&key).copied());
        let Some(index) = target else {
            continue;
        };
        if !matches!(
            (arena.candidates[index].kind, arena.candidates[index].type_),
            ("component", _) | ("hook", "function")
        ) {
            continue;
        }
        let init = declarator.init.as_ref().map(strip_parens);
        let forward = init
            .and_then(as_call)
            .filter(|call| is_forward_ref_call(ctx.imports, call))
            .and_then(first_argument_function);
        let function = forward.or_else(|| match init {
            Some(expression) if as_function_like(expression).is_some() => {
                as_function_like(expression)
            }
            Some(Expression::CallExpression(_)) => {
                // A component/normal function wrapped in a call takes the
                // wrapped callback's params; the `useX` quirk keeps the call
                // node itself and therefore has none.
                if arena.candidates[index].kind == "hook" {
                    None
                } else {
                    init.and_then(as_call).and_then(nested_argument_function)
                }
            }
            _ => None,
        });
        let Some(function) = function else {
            continue;
        };
        let params = match &function {
            FnNode::Arrow(arrow) => &arrow.params,
            FnNode::Function(function) => &function.params,
        };
        for (position, parameter) in params.items.iter().enumerate() {
            pattern_prop_names(&parameter.pattern, &mut extras.prop_names[index]);
            if arena.candidates[index].kind == "component" {
                if arena.candidates[index].kind == "component" {
                    if let Some(annotation) = &parameter.type_annotation {
                        for name in annotation_prop_names(&ctx, annotation) {
                            extras.prop_names[index].push(name);
                        }
                    }
                }
            }
            if position == 0 && parameter.initializer.is_none() {
                if let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern {
                    extras.prop_name[index] = Some(identifier.name.to_string());
                }
            }
        }
        if arena.candidates[index].kind == "component" {
            if let Some(annotation) = &declarator.type_annotation {
                for name in annotation_prop_names(&ctx, annotation) {
                    extras.prop_names[index].push(name);
                }
            }
        }
    }
    for (_, node) in nodes.iter_enumerated() {
        let (params, span_start) = match node.kind() {
            AstKind::Function(function) if function.r#type == FunctionType::FunctionDeclaration => {
                (&function.params, function.span.start)
            }
            AstKind::ArrowFunctionExpression(arrow) => (&arrow.params, arrow.span.start),
            _ => continue,
        };
        for index in 0..count {
            if arena.candidates[index].span.start != span_start
                || !is_react_variable(&arena.candidates[index])
                || arena.candidates[index].scope.is_none()
            {
                continue;
            }
            for (position, parameter) in params.items.iter().enumerate() {
                pattern_prop_names(&parameter.pattern, &mut extras.prop_names[index]);
                if arena.candidates[index].kind == "component" {
                    if let Some(annotation) = &parameter.type_annotation {
                        for name in annotation_prop_names(&ctx, annotation) {
                            extras.prop_names[index].push(name);
                        }
                    }
                }
                if position == 0 && parameter.initializer.is_none() {
                    if let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern {
                        extras.prop_name[index] = Some(identifier.name.to_string());
                    }
                }
            }
        }
    }
    // Destructured props aliases: `const { a } = props`.
    for index in 0..count {
        let Some(props_name) = extras.prop_name[index].clone() else {
            continue;
        };
        let Some(span) = arena.candidates[index].scope else {
            continue;
        };
        for (_, node) in nodes.iter_enumerated() {
            let AstKind::VariableDeclarator(declarator) = node.kind() else {
                continue;
            };
            let loc = ctx.loc(declarator.id.span().start);
            if !scope_contains(&span, loc) {
                continue;
            }
            if let Some(Expression::Identifier(identifier)) = declarator.init.as_ref() {
                if identifier.name.as_str() == props_name {
                    pattern_prop_names(&declarator.id, &mut extras.prop_names[index]);
                }
            }
        }
    }

    // `states`/`refs` follow the analyser's enter order of their declarators.
    for &index in &enter_order {
        let Some(info) = arena.specials[index].as_ref() else {
            continue;
        };
        if !matches!(info.kind, SpecialKind::State | SpecialKind::Ref) {
            continue;
        }
        let Some(owner) = react_owner(&arena.parent, &arena.candidates, index) else {
            continue;
        };
        let id = arena.ids[index].clone();
        if id.is_empty() {
            continue;
        }
        match info.kind {
            SpecialKind::State => extras.states[owner].push(id),
            SpecialKind::Ref => extras.refs[owner].push(id),
            _ => {}
        }
    }

    // `reactDeps` for memo/callback, resolved against the owner's variables.
    for index in 0..count {
        let Some(info) = arena.specials[index].as_ref() else {
            continue;
        };
        if !matches!(info.kind, SpecialKind::Memo | SpecialKind::Callback) {
            continue;
        }
        let Some(owner) = react_owner(&arena.parent, &arena.candidates, index) else {
            continue;
        };
        let mut dependencies = Vec::new();
        for dep in &info.react_deps {
            let name = match dep {
                DepSource::Name(name) => name.clone(),
                DepSource::Span(span) => match expressions.get(&(span.start, span.end)) {
                    Some(expression) => crate::render::print_expression_for(
                        source, lines, nodes, imports, arena, expression,
                    ),
                    None => source_slice(source, *span),
                },
            };
            let id = resolve_react_dep(arena, &extras, owner, &name);
            dependencies.push(NameId { id, name });
        }
        extras.react_deps[index] = dependencies;
    }

    // Context names and ref default values.
    for index in 0..count {
        let Some(info) = arena.specials[index].as_ref() else {
            continue;
        };
        match info.kind {
            SpecialKind::Context => {
                let Some(span) = info.argument else {
                    continue;
                };
                let Some(expression) = expressions.get(&(span.start, span.end)) else {
                    continue;
                };
                extras.contexts[index] = Some(match strip_parens(expression) {
                    Expression::Identifier(identifier) => identifier.name.to_string(),
                    _ => crate::render::print_expression_for(
                        source, lines, nodes, imports, arena, expression,
                    ),
                });
            }
            SpecialKind::Ref => {
                let value = info
                    .argument
                    .and_then(|span| expressions.get(&(span.start, span.end)).copied())
                    .and_then(|expression| {
                        crate::render::expression_data_for(
                            source, lines, nodes, imports, arena, expression,
                        )
                    })
                    .unwrap_or_else(|| serde_json::json!({"type": "null"}));
                let mut value = value;
                if let Some(owner) = react_owner(&arena.parent, &arena.candidates, index) {
                    resolve_default_data(arena, &extras, owner, &mut value);
                }
                extras.default_data[index] = Some(value);
            }
            SpecialKind::CallHook => {
                let Some(name) = info.call_name.clone() else {
                    continue;
                };
                extras.call_ids[index] = resolve_call_hook_id(
                    arena,
                    import_map,
                    workspace_imports,
                    workspace_exports,
                    &name,
                );
            }
            _ => {}
        }
    }

    // Call hooks attached to React functions (`comAddHook`): only imported
    // hooks, non-react, never an unresolved workspace dependency. Local hooks
    // are never recorded (the analyser's export lookup only handles imports).
    let mut calls: Vec<&CallExpression<'_>> = nodes
        .iter()
        .filter_map(|node| match node.kind() {
            AstKind::CallExpression(call) => Some(call),
            _ => None,
        })
        .collect();
    calls.sort_by(|a, b| {
        a.span
            .start
            .cmp(&b.span.start)
            .then(b.span.end.cmp(&a.span.end))
    });
    let workspace_set: Option<HashSet<&str>> = workspace_imports
        .as_ref()
        .map(|names| names.iter().map(String::as_str).collect());
    // Immediate hooks: dependency imports resolve in the enter pass, so they
    // keep call order. Workspace and same-file hooks go through resolve tasks
    // and are appended afterwards.
    for call in calls.iter().copied() {
        let Some((name, is_react)) = react_hook_info_split(import_map, call) else {
            continue;
        };
        if is_react {
            continue;
        }
        let Some(import) = import_map.get(&name) else {
            continue;
        };
        if import.source == "react" {
            continue;
        }
        if workspace_set
            .as_ref()
            .is_some_and(|set| set.contains(name.as_str()))
        {
            continue;
        }
        let owner = hook_owner(arena, &ctx, call);
        let Some(owner) = owner else {
            continue;
        };
        if !extras.hooks[owner].contains(&name) {
            extras.hooks[owner].push(name);
        }
    }
    for call in calls.iter().copied() {
        let Some((name, is_react)) = react_hook_info_split(import_map, call) else {
            continue;
        };
        if is_react {
            continue;
        }
        let Some(import) = import_map.get(&name) else {
            // Without an import the resolve pass finds no export and adds
            // nothing.
            continue;
        };
        if import.source == "react" {
            continue;
        }
        if !workspace_set
            .as_ref()
            .is_some_and(|set| set.contains(name.as_str()))
        {
            continue;
        }
        let Some(id) = workspace_exports
            .get(&name)
            .filter(|id| !id.is_empty())
            .cloned()
        else {
            continue;
        };
        let Some(owner) = hook_owner(arena, &ctx, call) else {
            continue;
        };
        if !extras.hooks[owner].contains(&id) {
            extras.hooks[owner].push(id);
        }
    }

    // Effects: `useEffect`/`useLayoutEffect`/`useInsertionEffect` with a block
    // callback, owned by a component or hook function.
    for call in calls.iter().copied() {
        let Some((name, is_react)) = react_hook_info_split(import_map, call) else {
            continue;
        };
        if !is_react
            || !matches!(
                name.as_str(),
                "useEffect" | "useLayoutEffect" | "useInsertionEffect"
            )
        {
            continue;
        }
        let Some(Argument::ArrowFunctionExpression(callback)) = call.arguments.first() else {
            continue;
        };
        let ArrowFunctionBody::FunctionBody(body) = &callback.body else {
            continue;
        };
        let loc = ctx.loc(call.span.start);
        let Some(owner) = react_function_at(arena, loc) else {
            continue;
        };
        let owner_candidate = &arena.candidates[owner];
        if !(owner_candidate.kind == "component"
            || (owner_candidate.kind == "hook" && owner_candidate.type_ == "function"))
        {
            continue;
        }
        let mut react_deps = Vec::new();
        if let Some(Argument::ArrayExpression(array)) = call.arguments.get(1) {
            for element in &array.elements {
                let Some(expression) = element.as_expression() else {
                    continue;
                };
                let dep_name = match strip_parens(expression) {
                    Expression::Identifier(identifier) => identifier.name.to_string(),
                    _ => crate::render::print_expression_for(
                        source, lines, nodes, imports, arena, expression,
                    ),
                };
                let id = resolve_react_dep(arena, &extras, owner, &dep_name);
                react_deps.push(NameId { id, name: dep_name });
            }
        }
        let id = format!("{}:effect:{}:{}", arena.ids[owner], loc.line, loc.column);
        extras.effects[owner].push(EffectInfo {
            id,
            name: name.clone(),
            scope: ctx.span_loc(body.span),
            loc,
            react_deps,
        });
    }

    // Returns and arrow expression bodies are applied in Babel exit order:
    // inner nodes finish first, so an enclosing assignment (for example an
    // arrow body that is itself an arrow) overwrites the inner one.
    let mut writes: Vec<((u32, u32), (u32, u32), usize, Option<serde_json::Value>)> = Vec::new();
    for (_, node) in nodes.iter_enumerated() {
        match node.kind() {
            AstKind::ReturnStatement(statement) => {
                let Some(argument) = statement.argument.as_ref() else {
                    continue;
                };
                let loc = ctx.loc(statement.span.start);
                let Some(owner) = base_function_at(arena, loc) else {
                    continue;
                };
                let value = return_value(source, lines, nodes, imports, arena, &ctx, argument);
                writes.push((
                    (statement.span.end, 0),
                    (statement.span.start, 0),
                    owner,
                    value,
                ));
            }
            AstKind::ArrowFunctionExpression(arrow) => {
                let Some(body) = arrow.body.as_expression() else {
                    continue;
                };
                let body = strip_parens(body);
                let body_loc = ctx.loc(body.span().start);
                let Some(owner) = base_function_at(arena, body_loc) else {
                    continue;
                };
                let value = return_value(source, lines, nodes, imports, arena, &ctx, body);
                let value = with_arrow_body_comments(source, arrow, body, value);
                writes.push(((arrow.span.end, 0), (arrow.span.start, 0), owner, value));
            }
            _ => {}
        }
    }
    writes.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(&a.1)));
    for (_, _, owner, value) in writes {
        // Both visitors skip a `getExpressionData` result of `null`.
        if value.is_some() {
            extras.returns[owner] = value;
        }
    }

    extras
}

fn with_arrow_body_comments(
    source: &str,
    arrow: &ArrowFunctionExpression<'_>,
    body: &Expression<'_>,
    value: Option<serde_json::Value>,
) -> Option<serde_json::Value> {
    let mut value = value?;
    let body_start = body.span().start;
    let Some(prefix) = source.get(arrow.span.start as usize..body_start as usize) else {
        return Some(value);
    };
    let Some(arrow_index) = prefix.rfind("=>") else {
        return Some(value);
    };
    let from = arrow.span.start + arrow_index as u32 + 2;
    let comments = crate::render::comments_in(source, from, body_start);
    if comments.is_empty() {
        return Some(value);
    }
    let comments = comments
        .into_iter()
        .map(|(_, text)| text)
        .collect::<Vec<_>>()
        .join(" ");
    let Some(literal) = value
        .get_mut("literal")
        .and_then(|literal| literal.get_mut("value"))
        .and_then(|value| value.as_str().map(str::to_string))
    else {
        return Some(value);
    };
    value["literal"]["value"] = serde_json::Value::String(format!("{comments} {literal}"));
    Some(value)
}

fn expression_loc_id(arena: &VarArena, ctx: &Ctx<'_, '_, '_>, span: Span) -> Option<String> {
    let loc = ctx.loc(span.start);
    let index = *arena.loc_map.get(&(loc.line, loc.column))?;
    let id = arena.ids[index].clone();
    (!id.is_empty()).then_some(id)
}

fn return_value(
    source: &str,
    lines: &Lines,
    nodes: &AstNodes<'_>,
    imports: &[crate::ImportFact],
    arena: &VarArena,
    ctx: &Ctx<'_, '_, '_>,
    expression: &Expression<'_>,
) -> Option<serde_json::Value> {
    let expression = strip_parens(expression);
    match expression {
        Expression::JSXElement(_)
        | Expression::JSXFragment(_)
        | Expression::ArrowFunctionExpression(_)
        | Expression::FunctionExpression(_) => {
            expression_loc_id(arena, ctx, expression.span()).map(serde_json::Value::String)
        }
        expression => {
            crate::render::expression_data_for(source, lines, nodes, imports, arena, expression)
        }
    }
}

fn walk_expression_deps_in_call(call: &CallExpression<'_>, out: &mut Vec<NameId>) {
    for argument in &call.arguments {
        if let Some(expression) = argument.as_expression() {
            walk_expression_deps(expression, out);
        }
    }
}

/// `ComponentDB._getExportId` / `getVariableID` for a call hook name: only
/// imports resolve; a dependency import keeps its local name, a workspace
/// import uses the export id the gate resolved, an unresolved workspace import
/// records nothing.
fn resolve_call_hook_id(
    arena: &VarArena,
    imports: &HashMap<String, ImportInfo>,
    workspace_imports: &Option<Vec<String>>,
    workspace_exports: &HashMap<String, String>,
    name: &str,
) -> Option<String> {
    // `call.id` starts as `getDeterministicId(hookName)` and is overwritten
    // only when the import resolves to a dependency export.
    let Some(import) = imports.get(name) else {
        return Some(get_variable_id(arena, name).unwrap_or_else(|| crate::hash::id(&[name])));
    };
    if import.source == "react" {
        return Some(crate::hash::id(&[name]));
    }
    let is_workspace = workspace_imports
        .as_ref()
        .is_some_and(|names| names.iter().any(|local| local == name));
    if is_workspace {
        return Some(
            workspace_exports
                .get(name)
                .filter(|id| !id.is_empty())
                .cloned()
                .unwrap_or_else(|| crate::hash::id(&[name])),
        );
    }
    Some(name.to_string())
}
