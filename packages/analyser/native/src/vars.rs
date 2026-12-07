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

    // `useMemo`/`useCallback` declarators do not create a variable in their
    // lexical scope: `ReactFunctionVariable.addMemo/addCallback` stores one in
    // the nearest React function variable's own scope. They still own scopes,
    // which can parent blocks in their callback body.
    for (node_id, node) in nodes.iter_enumerated() {
        if let AstKind::VariableDeclarator(declarator) = node.kind() {
            if let Some(candidate) = ctx.memo_callback(node_id, declarator) {
                candidates.push(candidate);
            }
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
        build_scopes(&ctx, &candidates, normal_len, &block_spans);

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
        if candidate.kind == "memo" || candidate.kind == "callback" {
            if let Some(owner) = react_owner(&parent, &candidates, index) {
                ids[index] = format!("{}:{}:{}", ids[owner], candidate.kind, candidate.name);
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
        if candidates[index].kind == "memo" || candidates[index].kind == "callback" {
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
    };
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
    let vars = emit_scope_vars(&arena, &render, 0);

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
                collect_pattern_bindings(
                    &rest.argument,
                    Some(format!("{id}-rest")),
                    current,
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
                collect_pattern_bindings(
                    &rest.argument,
                    Some(format!("{id}-rest")),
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
    matches!(
        kind,
        "state"
            | "ref"
            | "context"
            | "hook"
            | "memo"
            | "callback"
            | "method"
            | "property"
            | "attribute"
            | "class"
    ) || (kind == "component" && type_ == "class")
}

fn emit_scope_vars(
    arena: &VarArena,
    render: &crate::render::RenderData,
    scope: usize,
) -> Vec<VarFact> {
    let mut out = Vec::new();
    for &index in &arena.scopes[scope].vars {
        let candidate = &arena.candidates[index];
        let var = match arena.var_scope[index] {
            Some(child) => emit_scope_vars(arena, render, child),
            None => Vec::new(),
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
            render: render.root(index),
            children: render.children(index),
            var,
        });
    }
    out
}

/// Replay the analyser's enter order (source order, outermost node first) to
/// rebuild the `Scope` tree, then read the block scopes and their variables.
fn build_scopes(
    ctx: &Ctx<'_, '_, '_>,
    candidates: &[Candidate],
    normal_len: usize,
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
                let placement = if index < normal_len {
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

    /// `useMemo`/`useCallback` declarators. The variable belongs to the
    /// nearest React function variable's scope, but its own scope (the
    /// callback body) can parent block scopes. `None` also covers the cases
    /// where the analyser creates nothing (non-React hook, `useMemo` without a
    /// callback); the caller filters non-React owners when attaching.
    fn memo_callback(
        &self,
        node_id: NodeId,
        declarator: &VariableDeclarator<'_>,
    ) -> Option<Candidate> {
        let call = declarator.init.as_ref().and_then(as_call)?;
        let (hook, is_react) = react_hook_info_split(self.imports, call)?;
        if !is_react || (hook != "useMemo" && hook != "useCallback") {
            return None;
        }
        let (name_type, name) = binding_display(self.source, &declarator.id)?;
        let kind = if hook == "useMemo" {
            "memo"
        } else {
            "callback"
        };

        let mut target = first_argument_function(call);
        if target.is_none() {
            if let Some(Argument::CallExpression(inner)) = call.arguments.first() {
                for argument in &inner.arguments {
                    match argument {
                        Argument::ArrowFunctionExpression(arrow) => {
                            target = Some(FnNode::Arrow(arrow));
                            break;
                        }
                        Argument::FunctionExpression(function) => {
                            target = Some(FnNode::Function(function));
                            break;
                        }
                        _ => {}
                    }
                }
            }
        }

        let scope = match target {
            Some(function) => Some(self.body_span(&function)),
            // `useCallback` without a callback argument gets a zero span;
            // `useMemo` without one creates no variable at all.
            None if kind == "callback" => Some(SpanLoc {
                start: LocFact { line: 0, column: 0 },
                end: LocFact { line: 0, column: 0 },
            }),
            None => return None,
        };

        let declaration_kind = match self.nodes.parent_kind(node_id) {
            AstKind::VariableDeclaration(declaration) => Some(declaration_kind(declaration.kind)),
            _ => None,
        };

        Some(Candidate {
            kind,
            name_type,
            name,
            type_: "function",
            declaration_kind,
            loc: self.loc(declarator.id.span().start),
            scope,
            span: declarator.span,
            child_count: 0,
        })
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
            // `processPattern` has no data fallback for arrow initializers
            // outside a function declaration/arrow scope: the analyser creates
            // no variable (the `else` belongs to the function-expression
            // chain, not to the arrow branch).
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

    fn nested_function_argument<'node>(
        &self,
        call: &'node CallExpression<'ast>,
    ) -> Option<FnNode<'ast, 'node>> {
        for argument in &call.arguments {
            if let Some(function) = argument_function(argument) {
                return Some(function);
            }
            if let Argument::CallExpression(inner) = argument {
                if let Some(found) = self.nested_function_argument(inner) {
                    return Some(found);
                }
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
