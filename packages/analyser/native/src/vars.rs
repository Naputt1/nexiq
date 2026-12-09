//! M3a/M3b/M4a/M4c: entries of the analyser's variable model.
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
//! the nested `var` tree and the JSX `render`/`children` maps; M4b adds
//! hook/state/ref/memo/callback/context metadata; M4c adds class components and
//! class/data declarations, methods and properties, class state variables,
//! `superClass`/`propType`/`stateType` and extracted `props` (destructured
//! parameters, `props.x` reads, TS type members and their resolved ids).

use std::collections::{HashMap, HashSet};

use napi_derive::napi;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_semantic::{AstNodes, NodeId, Scoping};
use oxc_span::{GetSpan, Span};

use crate::{callee_name, strip_parens, Lines, LocFact};

/// One top-level variable record as the analyser would serialize it.
#[napi(object)]
#[derive(Clone)]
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
    /// Parent variable id, when this declaration is nested in another one.
    pub parent_id: Option<String>,
    /// `function` | `data` | `jsx` | `class`.
    #[napi(js_name = "type")]
    pub type_: String,
    pub loc: LocFact,
    /// Direct children the native walk can derive (M3b/M4 may add more).
    pub child_count: u32,
    /// Full `VariableName` pattern, JSON (`getPattern` shape with ids).
    pub name_json: String,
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
    /// `ReactFunctionVariable.props`, JSON.
    pub props_json: Option<String>,
    /// `ComponentVariable.propType`, JSON.
    pub prop_type_json: Option<String>,
    /// `ClassComponentVariable.stateType`, JSON.
    pub state_type_json: Option<String>,
    /// `StateVariable.setter` (`this.setState` for class states).
    pub setter: Option<String>,
    /// `BaseFunctionVariable.superClass`, JSON.
    pub super_class_json: Option<String>,
    /// `Variable.isStatic` for class members.
    pub is_static: Option<bool>,
    /// `Variable.memberKind` for class members.
    pub member_kind: Option<String>,
    /// `ComponentVariable.componentType`.
    pub component_type: Option<String>,
    /// `ComponentVariable.contexts`.
    pub contexts: Option<Vec<String>>,
    /// `ComponentVariable.forwardRef`.
    pub forward_ref: Option<bool>,
    /// `ComponentVariable.memo`.
    pub memo: Option<bool>,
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

pub(crate) struct ImportInfo {
    pub(crate) source: String,
    pub(crate) type_: String,
    pub(crate) imported_name: Option<String>,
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
    /// Class lifecycle effects are serialized with `loc`/`reactDeps` before
    /// `scope`, unlike hook effects (`scope` before `loc`).
    pub(crate) class_lifecycle: bool,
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
#[derive(Clone)]
pub struct ScopeOwnerFact {
    pub kind: String,
    #[napi(js_name = "type")]
    pub type_: String,
    pub name: String,
    pub line: u32,
    pub column: u32,
}

#[napi(object)]
#[derive(Clone)]
pub struct ScopeParentFact {
    /// `block` when the parent is another block scope, `variable` when it is
    /// the var scope owned by a function/class variable.
    pub kind: String,
    pub start: Option<LocFact>,
    pub end: Option<LocFact>,
    pub owner: Option<ScopeOwnerFact>,
}

#[napi(object)]
#[derive(Clone)]
pub struct BlockScopeFact {
    pub start: LocFact,
    pub end: LocFact,
    /// `None` when the block sits directly in the file scope.
    pub parent: Option<ScopeParentFact>,
}

/// A variable attached to a block scope (serialized under
/// `fileData.blockedVars[blockId]`).
#[napi(object)]
#[derive(Clone)]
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
    /// The blocked variable serialized exactly as `File.getBlockedVars`
    /// would (`getData()` of the variable, nested `var` included).
    pub variable: Option<VarFact>,
}

pub(crate) struct VariableModel {
    pub vars: Vec<VarFact>,
    pub block_scopes: Vec<BlockScopeFact>,
    pub blocked_vars: Vec<BlockedVarFact>,
    pub relations: Vec<crate::RelationFact>,
    pub dynamic_imports: Vec<crate::DynamicImportFact>,
}

/// An arena with no candidates, for expression printing that needs no variable
/// resolution.
pub(crate) fn empty_arena() -> VarArena {
    VarArena {
        candidates: Vec::new(),
        scopes: Vec::new(),
        placement: Vec::new(),
        var_scope: Vec::new(),
        parent: Vec::new(),
        ids: Vec::new(),
        var_maps: Vec::new(),
        name_maps: Vec::new(),
        loc_map: HashMap::new(),
        specials: Vec::new(),
        name_json: Vec::new(),
        component_flags: Vec::new(),
        enter_rank: Vec::new(),
        block_order: Vec::new(),
        enum_parents: Vec::new(),
    }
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
    /// `VariableName` JSON aligned with `candidates`.
    pub name_json: Vec<String>,
    /// `(forwardRef, memo)` component wrapper flags aligned with `candidates`.
    pub component_flags: Vec<(bool, bool)>,
    /// Candidate index -> `addVariable` (Babel enter) order.
    pub enter_rank: Vec<usize>,
    /// Block scopes in `Scope.getBlockScopes` order.
    pub block_order: Vec<usize>,
    /// Enum member candidate -> owning enum id.
    pub enum_parents: Vec<Option<String>>,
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
    pub props: Vec<Vec<serde_json::Value>>,
    pub prop_type: Vec<Option<serde_json::Value>>,
    pub state_type: Vec<Option<serde_json::Value>>,
    pub super_class: Vec<Option<serde_json::Value>>,
    pub is_static: Vec<Option<bool>>,
    pub member_kind: Vec<Option<String>>,
    /// State variables a class creates outside the candidate model
    /// (`this.state = {...}` keys and `stateType` members).
    pub state_vars: Vec<Vec<VarFact>>,
    /// Number of entries in `state_vars[owner]` created during traversal;
    /// state-type members appended afterwards keep the JS resolution order.
    pub state_traversal_counts: Vec<usize>,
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
    scoping: &oxc_semantic::Scoping,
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
                // `analyzer/classMethod.ts` registers each TypeScript parameter
                // property of a non-private constructor as a sibling property
                // variable when the class method is visited.
                if method.kind == MethodDefinitionKind::Constructor
                    && !matches!(method.key, PropertyKey::PrivateIdentifier(_))
                {
                    for parameter in &method.value.params.items {
                        if parameter.accessibility.is_none()
                            && !parameter.readonly
                            && !parameter.r#override
                        {
                            continue;
                        }
                        let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern
                        else {
                            continue;
                        };
                        candidates.push(Candidate {
                            kind: "property",
                            name_type: "identifier",
                            name: identifier.name.to_string(),
                            type_: "data",
                            declaration_kind: Some("const"),
                            loc: ctx.loc(identifier.span.start),
                            scope: None,
                            span: parameter.span,
                            child_count: 0,
                        });
                    }
                }
            }
            AstKind::PropertyDefinition(property) => {
                if let Some(candidate) = ctx.property(property) {
                    candidates.push(candidate);
                }
            }
            AstKind::AccessorProperty(property) => {
                if let Some(candidate) = ctx.accessor_property(property) {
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

    let (block_scopes, blocked_vars, scopes, var_scopes, placement, block_order) =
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

    let name_json: Vec<String> = candidates
        .iter()
        .map(|candidate| match patterns.get(&(candidate.loc.line, candidate.loc.column)) {
            Some(pattern) => variable_name_json(&ctx, pattern, None).to_string(),
            None => {
                let id = if candidate.kind == "normal"
                    && candidate.type_ == "function"
                    && candidate.name.ends_with("Updater")
                {
                    // State updater callbacks use
                    // `getDeterministicId(fileName, `${name}@line:column`)`.
                    crate::hash::id(&[
                        path,
                        &format!(
                            "{}@{}:{}",
                            candidate.name, candidate.loc.line, candidate.loc.column
                        ),
                    ])
                } else {
                    crate::hash::id(&[&candidate.name])
                };
                serde_json::json!({
                    "type": "identifier",
                    "name": candidate.name,
                    "loc": {"line": candidate.loc.line, "column": candidate.loc.column},
                    "id": id,
                })
                .to_string()
            }
        })
        .collect();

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

    let mut enter_rank: Vec<usize> = vec![0; candidates.len()];
    for (rank, &index) in enter_order.iter().enumerate() {
        enter_rank[index] = rank;
    }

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

    // `ComponentVariable.forwardRef` mirrors `isRefUsed` / `isForwardRefRefUsed`
    // in the JS analyser: a `forwardRef(...)` component sets it when its second
    // (ref) parameter is referenced; any other component sets it when its first
    // parameter exposes a used `ref` (a destructured `ref` or `props.ref`).
    // `memo` only tracks a `memo(...)` wrapper.
    let mut component_by_span: HashMap<(u32, u32), usize> = HashMap::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if candidate.kind == "component" {
            component_by_span.insert((candidate.span.start, candidate.span.end), index);
        }
    }
    let import_map: HashMap<String, ImportInfo> = imports
        .iter()
        .flat_map(|fact| {
            fact.specifiers.iter().map(move |specifier| {
                (
                    specifier.local_name.clone(),
                    ImportInfo {
                        source: fact.source.clone(),
                        type_: specifier.type_.clone(),
                        imported_name: specifier.imported_name.clone(),
                    },
                )
            })
        })
        .collect();
    let mut component_flags = vec![(false, false); candidates.len()];
    for node in nodes.iter() {
        match node.kind() {
            AstKind::VariableDeclarator(declarator) => {
                let Some(&index) =
                    component_by_span.get(&(declarator.span.start, declarator.span.end))
                else {
                    continue;
                };
                let Some(init) = declarator.init.as_ref().map(strip_parens) else {
                    continue;
                };
                if let Expression::CallExpression(call) = init {
                    let used = if is_forward_ref_call(&import_map, call) {
                        first_argument_function(call)
                            .is_some_and(|function| forward_ref_ref_used(scoping, &function))
                    } else {
                        nested_argument_function(call)
                            .is_some_and(|function| is_ref_used(scoping, nodes, &function))
                    };
                    component_flags[index] = (used, is_react_memo_call(&import_map, call));
                } else if let Some(function) = as_function_like(init) {
                    component_flags[index].0 = is_ref_used(scoping, nodes, &function);
                }
            }
            AstKind::Function(function)
                if function.r#type == FunctionType::FunctionDeclaration =>
            {
                let Some(&index) =
                    component_by_span.get(&(function.span.start, function.span.end))
                else {
                    continue;
                };
                component_flags[index].0 =
                    is_ref_used(scoping, nodes, &FnNode::Function(function));
            }
            _ => {}
        }
    }

    let mut enum_parents: Vec<Option<String>> = vec![None; candidates.len()];
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::TSEnumDeclaration(declaration) = node.kind() else {
            continue;
        };
        let loc = lines.loc(declaration.id.span.start);
        let Some(parent) = candidates
            .iter()
            .position(|candidate| candidate.loc == loc && candidate.span == declaration.span)
        else {
            continue;
        };
        let parent_id = ids[parent].clone();
        for (index, candidate) in candidates.iter().enumerate() {
            if index != parent
                && candidate.span.start >= declaration.span.start
                && candidate.span.end <= declaration.span.end
            {
                enum_parents[index] = Some(parent_id.clone());
            }
        }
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
        name_json,
        component_flags,
        enter_rank,
        block_order,
        enum_parents,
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
    let mut render = crate::render::extract_render_model(
        path,
        source,
        lines,
        nodes,
        imports,
        workspace_imports,
        workspace_exports_json,
        &arena,
    );
    let mut extras = compute_extras(
        path,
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
    render.resolve_missing_value_ids(|name, loc| state_dependency_id(&arena, &extras, name, loc));
    // `File.addRender` resolves render dependency valueIds from usage
    // relations, and usage needs the emitted JSX sources, so emit twice: a
    // first pass feeds usage, the final pass carries the filled valueIds.
    let pre_vars = emit_scope_vars(&arena, &render, &extras, 0);
    let mut jsx_src = std::collections::HashMap::new();
    for (index, candidate) in arena.candidates.iter().enumerate() {
        if candidate.type_ != "jsx" {
            continue;
        }
        let id = arena.ids[index].clone();
        if let Some(src) = render.jsx_src_usage(index) {
            jsx_src.insert(id.clone(), src);
        }
        if let Some(tag) = render.root(index).map(|root| root.tag) {
            if tag.contains('.') {
                jsx_src.insert(id.clone(), crate::hash::id(&[&tag]));
            }
        }
        if let Some(src) = render.jsx_src(index) {
            let root = render.root(index);
            let dependency = root
                .as_ref()
                .map(|root| root.is_dependency)
                .unwrap_or(false);
            let _ = dependency;
            let prefix = format!("{path}:");
            let rest = src.strip_prefix(&prefix).unwrap_or("");
            let lowercase_path = rest
                .chars()
                .next()
                .map(|first| first.is_lowercase())
                .unwrap_or(false);
            if lowercase_path {
                jsx_src.insert(id, src);
            }
        }
    }
    collect_emitted_jsx_src(&pre_vars, path, &mut jsx_src);
    let relations = crate::usage::collect_usage(
        path,
        lines,
        nodes,
        scoping,
        &arena,
        &jsx_src,
        &mut extras,
        &import_map,
    );
    render.fill_usage_value_ids(&arena, &relations);
    let vars = emit_scope_vars(&arena, &render, &extras, 0);
    // Blocked variables are excluded from `fileData.var`; serialize each one
    // exactly as the analyser's `getBlockedVars` would (nested `var`/renders
    // included), in the same scope/var order `build_scopes` used.
    let mut blocked_vars = blocked_vars;
    let mut blocked_cursor = 0;
    for scope_index in &arena.block_order {
        for &var_index in &arena.scopes[*scope_index].vars {
            if let Some(entry) = blocked_vars.get_mut(blocked_cursor) {
                entry.variable = Some(emit_var(&arena, &render, &extras, var_index));
            }
            blocked_cursor += 1;
        }
    }
    // `File.addRender` materializes a `jsx@line:column` variable when a root
    // render has no surrounding candidate. Those variables live in the
    // deepest block scope and are serialized only through `getBlockedVars`.
    for (loc, src_id, render_fact) in render.anonymous_roots() {
        if arena.loc_map.contains_key(&(loc.line, loc.column)) {
            continue;
        }
        let mut block: Option<SpanLoc> = None;
        for scope in &arena.scopes {
            let Some(span) = scope.block else {
                continue;
            };
            let inside = (span.start.line < loc.line
                || (span.start.line == loc.line && span.start.column <= loc.column))
                && (loc.line < span.end.line
                    || (loc.line == span.end.line && loc.column < span.end.column));
            if !inside {
                continue;
            }
            let smaller = block.is_none_or(|current| {
                let current_size = (current.end.line - current.start.line) * 10_000
                    + current.end.column
                    - current.start.column;
                let next_size = (span.end.line - span.start.line) * 10_000
                    + span.end.column
                    - span.start.column;
                next_size < current_size
            });
            if smaller {
                block = Some(span);
            }
        }
        let Some(block) = block else {
            continue;
        };
        let name = format!("jsx@{}:{}", loc.line, loc.column);
        let id = crate::hash::id(&[path, &name]);
        let name_id = crate::hash::id(&[&name]);
        blocked_vars.push(BlockedVarFact {
            block_start: block.start,
            block_end: block.end,
            kind: "normal".to_string(),
            name_type: "identifier".to_string(),
            name: name.clone(),
            type_: "jsx".to_string(),
            line: loc.line,
            column: loc.column,
            child_count: 0,
            variable: Some(VarFact {
                setter: None,
                id,
                kind: "normal".to_string(),
                name_type: "identifier".to_string(),
                name: name.clone(),
                type_: "jsx".to_string(),
                loc,
                child_count: 0,
                parent_id: None,
                name_json: serde_json::json!({
                    "type": "identifier",
                    "name": name,
                    "loc": {"line": loc.line, "column": loc.column},
                    "id": name_id,
                })
                .to_string(),
                declaration_kind: None,
                dependencies_json: "{}".to_string(),
                states: None,
                refs: None,
                hooks: None,
                effects_json: None,
                react_deps_json: None,
                call_json: None,
                default_data_json: None,
                context: None,
                async_: None,
                return_json: None,
                scope: None,
                prop_name: None,
                props_json: None,
                prop_type_json: None,
                state_type_json: None,
                super_class_json: None,
                is_static: None,
                member_kind: None,
                component_type: None,
                contexts: None,
                forward_ref: None,
                memo: None,
                src_id: Some(src_id),
                render: Some(render_fact),
                children: Vec::new(),
                var: Vec::new(),
            }),
        });
    }

    let dynamic_imports = nodes
        .iter()
        .filter_map(|node| {
            let AstKind::ImportExpression(import) = node.kind() else {
                return None;
            };
            let source = match &import.source {
                Expression::StringLiteral(literal) => literal.value.as_str(),
                Expression::TemplateLiteral(template) if template.expressions.is_empty() => {
                    Some(template.quasis.first()?.value.raw.as_str())
                }
                _ => return None,
            }?;
            let loc = lines.loc(import.span.start);
            Some(crate::DynamicImportFact {
                source: source.to_string(),
                owner: deepest_variable_at(&arena, loc)
                    .map(|index| arena.ids[index].clone())
                    .unwrap_or_else(|| format!("scope:module:{path}")),
                loc,
            })
        })
        .collect();

    VariableModel {
        vars,
        block_scopes,
        blocked_vars,
        relations,
        dynamic_imports,
    }
}

fn collect_emitted_jsx_src(vars: &[VarFact], path: &str, out: &mut HashMap<String, String>) {
    for var in vars {
        if var.type_ == "jsx" {
            if let Some(src) = var.src_id.as_deref() {
                let hex = !src.is_empty() && src.chars().all(|c| c.is_ascii_hexdigit());
                let path_src = src.starts_with(&format!("{path}:"));
                if !hex && !src.starts_with("unresolved:") {
                    out.entry(var.id.clone()).or_insert_with(|| {
                        if path_src || !src.contains(':') {
                            src.to_string()
                        } else {
                            var.id.clone()
                        }
                    });
                }
            }
        }
        collect_emitted_jsx_src(&var.var, path, out);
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

/// `Scope.getByName` walks parent scopes. Synthetic state variables are not in
/// the arena name maps, so a render dependency on a state name resolves here
/// once the class state pass has run.
fn state_dependency_id(
    arena: &VarArena,
    extras: &Extras,
    name: &str,
    loc: LocFact,
) -> Option<String> {
    let mut scope = deepest_variable_at(arena, loc)
        .and_then(|candidate| arena.var_scope[candidate])
        .unwrap_or(0);
    // A binding with this name exists closer than the class state (for
    // example inside a block scope) but the analyser's parent walk cannot
    // reach it. It leaves the value unresolved rather than jumping to state.
    if arena.candidates.iter().enumerate().any(|(index, candidate)| {
        candidate.name == name && hidden_from_variable_tree(arena, index)
    }) {
        return None;
    }
    let mut guard = Some(scope);
    while let Some(current) = guard {
        if arena.name_maps[current].contains_key(name) {
            return None;
        }
        guard = arena.scopes[current].parent;
    }
    loop {
        if let Some(owner) = arena.scopes[scope].owner {
            if let Some(state) = extras.state_vars[owner]
                .iter()
                .find(|state| state.name == name)
            {
                return Some(state.id.clone());
            }
        }
        scope = arena.scopes[scope].parent?;
    }
}

/// `ComponentDB.comAddRender` falls back to `getVariableID(tag)`, whose scope
/// lookup walks parent scopes. Synthetic state variables live in that chain
/// but not in the arena name maps, so a lowercase tag that names a state keeps
/// the state id instead of the `<path>:<tag>:<line>:<column>` placeholder.
fn resolve_state_src(arena: &VarArena, extras: &Extras, index: usize, src: String) -> String {
    if arena.candidates[index].type_ != "jsx" || !src.starts_with('/') {
        return src;
    }
    let loc = arena.candidates[index].loc;
    let suffix = format!(":{}:{}", loc.line, loc.column);
    let Some(prefix) = src.strip_suffix(&suffix) else {
        return src;
    };
    let Some((_, tag)) = prefix.rsplit_once(':') else {
        return src;
    };
    let mut current = arena.parent[index];
    while let Some(owner) = current {
        if is_react_scope_owner(&arena.candidates[owner]) {
            if let Some(state) = extras.state_vars[owner]
                .iter()
                .find(|state| state.name == tag)
            {
                return state.id.clone();
            }
        }
        current = arena.parent[owner];
    }
    src
}

fn emit_scope_vars(
    arena: &VarArena,
    render: &crate::render::RenderData,
    extras: &Extras,
    scope: usize,
) -> Vec<VarFact> {
    let mut out = Vec::new();
    for &index in &arena.scopes[scope].vars {
        out.push(emit_var(arena, render, extras, index));
    }
    if let Some(owner) = arena.scopes[scope].owner {
        // JS adds state variables while traversing the member that creates them,
        // so those sit in source order among the other class members (and their
        // position participates in the parent hash). Members discovered only
        // from the `State` type are appended by the resolve pass instead.
        let traversal = extras.state_traversal_counts[owner];
        for (index, state) in extras.state_vars[owner].iter().enumerate() {
            if index >= traversal {
                out.push(state.clone());
                continue;
            }
            let position = out
                .iter()
                .position(|existing| {
                    (existing.loc.line, existing.loc.column)
                        > (state.loc.line, state.loc.column)
                })
                .unwrap_or(out.len());
            out.insert(position, state.clone());
        }
    }
    out
}

fn emit_var(
    arena: &VarArena,
    render: &crate::render::RenderData,
    extras: &Extras,
    index: usize,
) -> VarFact {
    {
        let candidate = &arena.candidates[index];
        let var = match arena.var_scope[index] {
            Some(child) => emit_scope_vars(arena, render, extras, child),
            None => Vec::new(),
        };
        let special = arena.specials[index].as_ref();
        let react_fn = matches!(
            special.map(|info| info.kind),
            Some(SpecialKind::Memo) | Some(SpecialKind::Callback)
        ) || matches!(candidate.kind, "component" | "memo" | "callback")
            || (candidate.kind == "hook" && candidate.type_ == "function");
        let is_component = candidate.kind == "component";
        let effects_json = if react_fn {
            let mut effects = serde_json::Map::new();
            for effect in &extras.effects[index] {
                let scope = serde_json::json!({
                    "start": {"line": effect.scope.start.line, "column": effect.scope.start.column},
                    "end": {"line": effect.scope.end.line, "column": effect.scope.end.column},
                });
                let value = if effect.class_lifecycle {
                    serde_json::json!({
                        "id": effect.id,
                        "name": effect.name,
                        "loc": {"line": effect.loc.line, "column": effect.loc.column},
                        "reactDeps": effect.react_deps.iter().map(name_id_json).collect::<Vec<_>>(),
                        "scope": scope,
                    })
                } else {
                    serde_json::json!({
                        "id": effect.id,
                        "name": effect.name,
                        "scope": scope,
                        "loc": {"line": effect.loc.line, "column": effect.loc.column},
                        "reactDeps": effect.react_deps.iter().map(name_id_json).collect::<Vec<_>>(),
                    })
                };
                effects.insert(effect.id.clone(), value);
            }
            Some(serde_json::to_string(&effects).unwrap_or_else(|_| "{}".into()))
        } else {
            None
        };
        let mut dependencies = extras.dependencies[index].clone();
        if candidate.type_ == "jsx" {
            let loc_by_id: std::collections::HashMap<&str, (u32, u32)> = arena
                .ids
                .iter()
                .enumerate()
                .map(|(index, id)| (id.as_str(), (arena.candidates[index].loc.line, arena.candidates[index].loc.column)))
                .collect();
            if dependencies.iter().all(|dependency| loc_by_id.contains_key(dependency.id.as_str())) {
                dependencies.sort_by_key(|dependency| loc_by_id[dependency.id.as_str()]);
            }
        }
        VarFact {
            id: arena.ids[index].clone(),
            kind: candidate.kind.to_string(),
            name_type: candidate.name_type.to_string(),
            name: candidate.name.clone(),
            type_: candidate.type_.to_string(),
            loc: candidate.loc,
            child_count: candidate.child_count,
            parent_id: arena.enum_parents[index].clone(),
            name_json: arena.name_json[index].clone(),
            declaration_kind: candidate.declaration_kind.map(str::to_string),
            dependencies_json: deps_json(&dependencies, &extras.dependency_paths[index]),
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
            props_json: if react_fn {
                Some(serde_json::to_string(&extras.props[index]).unwrap_or_else(|_| "[]".into()))
            } else {
                None
            },
            prop_type_json: extras.prop_type[index]
                .as_ref()
                .map(serde_json::Value::to_string),
            state_type_json: extras.state_type[index]
                .as_ref()
                .map(serde_json::Value::to_string),
            setter: (candidate.kind == "state" && candidate.name == "state").then(|| "setState".to_string()),
            super_class_json: extras.super_class[index]
                .as_ref()
                .map(serde_json::Value::to_string),
            is_static: extras.is_static[index],
            member_kind: extras.member_kind[index].clone(),
            component_type: is_component.then(|| {
                if candidate.type_ == "class" {
                    "Class".to_string()
                } else {
                    "Function".to_string()
                }
            }),
            contexts: is_component.then(Vec::new),
            forward_ref: (is_component && arena.component_flags[index].0).then_some(true),
            memo: (is_component && arena.component_flags[index].1).then_some(true),
            src_id: render
                .jsx_src(index)
                .map(|src| resolve_state_src(arena, &extras, index, src)),
            render: render.root(index),
            // `JSXVariable.getData` and the plain data/state/ref/context
            // shapes do not serialize the attached-render map; functions
            // (BaseFunctionVariable) and DataVariable expose `children`, and
            // class components expose the render roots their methods attach.
            children: if (candidate.type_ == "function" && candidate.kind != "class")
                || (candidate.kind == "normal" && candidate.type_ == "data")
                || (candidate.kind == "component" && candidate.type_ == "class")
            {
                render.children(index)
            } else {
                Vec::new()
            },
            var,
        }
    }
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

    let mut block_entries: Vec<(usize, BlockScopeFact, Vec<BlockedVarFact>)> = Vec::new();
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

        let mut scoped_blocked = Vec::new();
        for &var in &scopes[index].vars {
            let candidate = &candidates[var];
            let child_count = var_scopes[var].map_or(0, |scope| scopes[scope].vars.len() as u32);
            scoped_blocked.push(BlockedVarFact {
                block_start: span.start,
                block_end: span.end,
                kind: candidate.kind.to_string(),
                name_type: candidate.name_type.to_string(),
                name: candidate.name.clone(),
                type_: candidate.type_.to_string(),
                line: candidate.loc.line,
                column: candidate.loc.column,
                child_count,
                variable: None,
            });
        }
        block_entries.push((
            index,
            BlockScopeFact {
                start: span.start,
                end: span.end,
                parent,
            },
            scoped_blocked,
        ));
    }

    // `Scope.getBlockScopes` walks the variable map first (recursing into
    // function/class scopes) and then the sorted child block scopes, which is
    // not the source order `build_scopes` created them in.
    fn collect_block_scopes(
        scope: usize,
        scopes: &[ScopeNode],
        var_scopes: &[Option<usize>],
        order: &mut Vec<usize>,
    ) {
        for &var in &scopes[scope].vars {
            if let Some(child) = var_scopes[var] {
                collect_block_scopes(child, scopes, var_scopes, order);
            }
        }
        let mut children = scopes[scope].block_children.clone();
        children.sort_by_key(|child| {
            let block = scopes[*child].block.expect("block child has a span");
            (block.start.line, block.start.column)
        });
        for child in children {
            order.push(child);
            collect_block_scopes(child, scopes, var_scopes, order);
        }
    }
    let mut block_order = Vec::new();
    collect_block_scopes(0, &scopes, &var_scopes, &mut block_order);

    let mut entries: std::collections::HashMap<usize, (BlockScopeFact, Vec<BlockedVarFact>)> =
        block_entries
            .into_iter()
            .map(|(index, fact, blocked)| (index, (fact, blocked)))
            .collect();
    let mut block_scopes = Vec::with_capacity(block_order.len());
    let mut blocked_vars = Vec::new();
    for index in &block_order {
        if let Some((fact, mut blocked)) = entries.remove(index) {
            block_scopes.push(fact);
            blocked_vars.append(&mut blocked);
        }
    }

    (
        block_scopes,
        blocked_vars,
        scopes,
        var_scopes,
        placement_of,
        block_order,
    )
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
        let Some((name_type, name)) = binding_display(self.source, self.lines, self.nodes, pattern)
        else {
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
        let (name_type, name) =
            binding_display(self.source, self.lines, self.nodes, &declarator.id)?;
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
            let Some((name_type, name)) =
                pattern_display(self.source, self.lines, self.nodes, &declarator.id)
            else {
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
        // Babel visits `ClassMethod` only: a bodyless `TSDeclareMethod`
        // (abstract method) is not a variable.
        method.value.body.as_ref()?;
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

    fn accessor_property(&self, property: &AccessorProperty<'_>) -> Option<Candidate> {
        let name = key_name(&property.key).unwrap_or_else(|| "unknown".to_string());
        Some(Candidate {
            kind: "property",
            name_type: "identifier",
            name,
            type_: "data",
            declaration_kind: Some("const"),
            loc: self.loc(property.key.span().start),
            scope: None,
            span: property.span,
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

fn is_react_memo_call(imports: &HashMap<String, ImportInfo>, call: &CallExpression<'_>) -> bool {
    match strip_parens(&call.callee) {
        Expression::Identifier(identifier) => imports
            .get(identifier.name.as_str())
            .is_some_and(|import| {
                import.source == "react"
                    && import.type_ == "named"
                    && import.imported_name.as_deref() == Some("memo")
            }),
        Expression::StaticMemberExpression(member) => {
            if member.property.name != "memo" {
                return false;
            }
            let Expression::Identifier(object) = &member.object else {
                return false;
            };
            imports.get(object.name.as_str()).is_some_and(|import| {
                import.source == "react"
                    && (import.type_ == "default" || import.type_ == "namespace")
            })
        }
        _ => false,
    }
}

fn function_params<'a, 'b>(function: &'b FnNode<'a, 'b>) -> &'b [FormalParameter<'a>] {
    match function {
        FnNode::Arrow(arrow) => &arrow.params.items,
        FnNode::Function(function) => &function.params.items,
    }
}

fn function_span(function: &FnNode<'_, '_>) -> Span {
    match function {
        FnNode::Arrow(arrow) => arrow.span,
        FnNode::Function(function) => function.span,
    }
}

/// Babel's `binding.referenced`: the symbol has at least one resolved
/// reference (reads and writes alike).
fn binding_referenced(scoping: &Scoping, identifier: &BindingIdentifier<'_>) -> bool {
    identifier.symbol_id.get().is_some_and(|symbol| {
        !scoping.get_resolved_reference_ids(symbol).is_empty()
    })
}

/// `isRefUsed` from `utils.ts`: a component's first parameter exposes `ref`
/// either through a destructured `{ ref }` whose binding is referenced, or
/// through a `props.ref` member expression anywhere in the function body.
fn is_ref_used(
    scoping: &Scoping,
    nodes: &AstNodes<'_>,
    function: &FnNode<'_, '_>,
) -> bool {
    let Some(first) = function_params(function).first() else {
        return false;
    };
    match &first.pattern {
        BindingPattern::ObjectPattern(object) => object.properties.iter().any(|property| {
            matches!(&property.key, PropertyKey::StaticIdentifier(key) if key.name == "ref")
                && matches!(
                    &property.value,
                    BindingPattern::BindingIdentifier(identifier)
                        if binding_referenced(scoping, identifier)
                )
        }),
        BindingPattern::BindingIdentifier(identifier) => {
            let name = identifier.name.as_str();
            let span = function_span(function);
            nodes.iter().any(|node| match node.kind() {
                AstKind::StaticMemberExpression(member) => {
                    member.span.start >= span.start
                        && member.span.end <= span.end
                        && matches!(
                            &member.object,
                            Expression::Identifier(object) if object.name == name
                        )
                        && member.property.name == "ref"
                }
                AstKind::ComputedMemberExpression(member) => {
                    member.span.start >= span.start
                        && member.span.end <= span.end
                        && matches!(
                            &member.object,
                            Expression::Identifier(object) if object.name == name
                        )
                        && matches!(
                            &member.expression,
                            Expression::Identifier(property) if property.name == "ref"
                        )
                }
                _ => false,
            })
        }
        _ => false,
    }
}

/// `isForwardRefRefUsed` from `utils.ts`: the second (ref) parameter exists
/// and its binding is referenced.
fn forward_ref_ref_used(scoping: &Scoping, function: &FnNode<'_, '_>) -> bool {
    let Some(second) = function_params(function).get(1) else {
        return false;
    };
    match &second.pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            binding_referenced(scoping, identifier)
        }
        _ => false,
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

pub(crate) fn scope_contains(scope: &SpanLoc, loc: LocFact) -> bool {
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

/// Reproduce the analyser's `getPattern` `VariableName` tree, ids included.
/// `parent_path` is the id path the pattern is nested under (`None` at the
/// declaration root).
fn variable_name_json(
    ctx: &Ctx<'_, '_, '_>,
    pattern: &BindingPattern<'_>,
    parent_path: Option<&str>,
) -> serde_json::Value {
    let loc_json = |loc: LocFact| serde_json::json!({"line": loc.line, "column": loc.column});
    let path_of = |suffix: &str| match parent_path {
        Some(parent) => format!("{parent}-{suffix}"),
        None => suffix.to_string(),
    };
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            let path = path_of(identifier.name.as_str());
            serde_json::json!({
                "type": "identifier",
                "name": identifier.name.as_str(),
                "loc": loc_json(ctx.loc(identifier.span.start)),
                "id": crate::hash::id(&[&path]),
            })
        }
        BindingPattern::ObjectPattern(object) => {
            let pattern_id = path_of("obj");
            let raw = pattern_display(ctx.source, ctx.lines, ctx.nodes, pattern)
                .map(|(_, raw)| raw)
                .unwrap_or_default();
            let mut properties = Vec::new();
            for property in &object.properties {
                let key = if property.computed {
                    "computed".to_string()
                } else {
                    key_name(&property.key).unwrap_or_else(|| "computed".to_string())
                };
                let child_path = format!("{pattern_id}-{key}");
                properties.push(serde_json::json!({
                    "key": key,
                    "value": variable_name_json(ctx, &property.value, Some(&child_path)),
                    "loc": loc_json(ctx.loc(property.key.span().start)),
                }));
            }
            if let Some(rest) = &object.rest {
                let rest_path = format!("{pattern_id}-rest");
                properties.push(serde_json::json!({
                    "key": "rest",
                    "value": {
                        "type": "rest",
                        "argument": variable_name_json(ctx, &rest.argument, Some(&rest_path)),
                        "loc": loc_json(ctx.loc(rest.argument.span().start)),
                        "id": crate::hash::id(&[&rest_path]),
                    },
                    "loc": loc_json(ctx.loc(rest.span.start)),
                }));
            }
            serde_json::json!({
                "type": "object",
                "properties": properties,
                "raw": raw,
                "loc": loc_json(ctx.loc(object.span.start)),
                "id": crate::hash::id(&[&pattern_id]),
            })
        }
        BindingPattern::ArrayPattern(array) => {
            let pattern_id = path_of("arr");
            let raw = pattern_display(ctx.source, ctx.lines, ctx.nodes, pattern)
                .map(|(_, raw)| raw)
                .unwrap_or_default();
            let mut elements = Vec::new();
            for (index, element) in array.elements.iter().enumerate() {
                let child_path = format!("{pattern_id}-{index}");
                let Some(element) = element else {
                    elements.push(serde_json::Value::Null);
                    continue;
                };
                elements.push(serde_json::json!({
                    "type": "element",
                    "value": variable_name_json(ctx, element, Some(&child_path)),
                    "loc": loc_json(ctx.loc(element.span().start)),
                }));
            }
            if let Some(rest) = &array.rest {
                let child_path = format!("{pattern_id}-{}", array.elements.len());
                elements.push(serde_json::json!({
                    "type": "rest",
                    "value": variable_name_json(ctx, &rest.argument, Some(&child_path)),
                    "loc": loc_json(ctx.loc(rest.span.start)),
                }));
            }
            serde_json::json!({
                "type": "array",
                "elements": elements,
                "raw": raw,
                "loc": loc_json(ctx.loc(array.span.start)),
                "id": crate::hash::id(&[&pattern_id]),
            })
        }
        BindingPattern::AssignmentPattern(assignment) => {
            variable_name_json(ctx, &assignment.left, parent_path)
        }
    }
}

fn binding_display<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    pattern: &BindingPattern<'_>,
) -> Option<(&'static str, String)> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            Some(("identifier", identifier.name.to_string()))
        }
        BindingPattern::ObjectPattern(_) | BindingPattern::ArrayPattern(_) => {
            pattern_display(source, lines, nodes, pattern)
        }
        _ => None,
    }
}

fn pattern_display<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    pattern: &BindingPattern<'_>,
) -> Option<(&'static str, String)> {
    match pattern {
        BindingPattern::ObjectPattern(_) => {
            Some(("object", generate_pattern(source, lines, nodes, pattern, 0)))
        }
        BindingPattern::ArrayPattern(_) => {
            Some(("array", generate_pattern(source, lines, nodes, pattern, 0)))
        }
        _ => None,
    }
}

fn generate_pattern<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    pattern: &BindingPattern<'_>,
    indent: usize,
) -> String {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => identifier.name.to_string(),
        BindingPattern::ObjectPattern(object) => {
            let pad = " ".repeat(indent + 2);
            let mut parts: Vec<String> = Vec::new();
            let mut cursor = object.span.start;
            for property in &object.properties {
                let leading = crate::render::comments_in(source, cursor, property.span.start)
                    .into_iter()
                    .map(|(_, text)| format!("{pad}{}", text.trim()))
                    .collect::<Vec<_>>();
                cursor = property.span().end;
                let key = if let PropertyKey::StringLiteral(literal) = &property.key {
                    source_slice(source, literal.span)
                } else {
                    key_name(&property.key).unwrap_or_else(|| "computed".to_string())
                };
                let body = if property.shorthand {
                    if let BindingPattern::AssignmentPattern(assignment) = &property.value {
                        format!(
                            "{pad}{key} = {}",
                            generate_expression(
                                source,
                                lines,
                                nodes,
                                &assignment.right,
                                indent + 2
                            )
                        )
                    } else {
                        format!("{pad}{key}")
                    }
                } else {
                    format!(
                        "{pad}{key}: {}",
                        generate_pattern(source, lines, nodes, &property.value, indent + 2)
                    )
                };
                if leading.is_empty() {
                    parts.push(body);
                } else {
                    parts.push(format!("{}\n{body}", leading.join("\n")));
                }
            }
            if let Some(rest) = &object.rest {
                let leading = crate::render::comments_in(source, cursor, rest.span.start)
                    .into_iter()
                    .map(|(_, text)| format!("{pad}{}", text.trim()))
                    .collect::<Vec<_>>();
                let body = format!(
                    "{pad}...{}",
                    generate_pattern(source, lines, nodes, &rest.argument, indent + 2)
                );
                if leading.is_empty() {
                    parts.push(body);
                } else {
                    parts.push(format!("{}\n{body}", leading.join("\n")));
                }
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
            let mut entries: Vec<(String, u32)> = Vec::new();
            let mut cursor = array.span.start;
            for element in &array.elements {
                if let Some(pattern) = element {
                    entries.push((
                        generate_pattern(source, lines, nodes, pattern, indent),
                        pattern.span().end,
                    ));
                    cursor = pattern.span().end;
                } else {
                    // Elision: Babel keeps the empty slot in the printed pattern.
                    entries.push((String::new(), cursor));
                }
            }
            if let Some(rest) = &array.rest {
                entries.push((
                    format!(
                        "...{}",
                        generate_pattern(source, lines, nodes, &rest.argument, indent)
                    ),
                    rest.span.end,
                ));
            }
            let mut trailing = Vec::new();
            let mut has_comments = false;
            for index in 0..entries.len() {
                let end = entries[index].1;
                let next = entries
                    .get(index + 1)
                    .map_or(array.span.end, |(_, end)| *end);
                let comments = crate::render::comments_in(source, end, next);
                if !comments.is_empty() {
                    has_comments = true;
                }
                trailing.push(comments);
            }
            if !has_comments {
                let parts = entries
                    .into_iter()
                    .map(|(text, _)| text)
                    .collect::<Vec<_>>();
                return format!("[{}]", parts.join(", "));
            }
            let last = entries.len().saturating_sub(1);
            let mut out = String::from("[");
            for (index, (text, _)) in entries.iter().enumerate() {
                out.push_str(text);
                let comments = trailing[index]
                    .iter()
                    .map(|(_, text)| text.trim())
                    .collect::<Vec<_>>();
                if index < last {
                    out.push(',');
                    if !comments.is_empty() {
                        out.push('\n');
                        out.push_str(&comments.join("\n"));
                        out.push('\n');
                    } else {
                        out.push('\n');
                    }
                } else {
                    for comment in comments {
                        out.push(' ');
                        out.push_str(comment);
                    }
                    out.push('\n');
                }
            }
            out.push(']');
            out
        }
        BindingPattern::AssignmentPattern(assignment) => format!(
            "{} = {}",
            generate_pattern(source, lines, nodes, &assignment.left, indent),
            generate_expression(source, lines, nodes, &assignment.right, indent)
        ),
    }
}

fn generate_expression<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    expression: &Expression<'_>,
    indent: usize,
) -> String {
    match expression {
        Expression::StringLiteral(literal) => source_slice(source, literal.span),
        Expression::NumericLiteral(literal) => literal.value.to_string(),
        Expression::BooleanLiteral(literal) => literal.value.to_string(),
        Expression::NullLiteral(_) => "null".to_string(),
        Expression::Identifier(identifier) => identifier.name.to_string(),
        Expression::ThisExpression(_) => "this".to_string(),
        // Babel generator formatting, including block bodies.
        Expression::ArrowFunctionExpression(_) => {
            crate::render::print_expression_at(source, lines, nodes, expression, indent)
        }
        Expression::ArrayExpression(array) => {
            let mut parts: Vec<String> = Vec::new();
            for element in &array.elements {
                parts.push(match element {
                    ArrayExpressionElement::SpreadElement(spread) => {
                        format!(
                            "...{}",
                            generate_expression(source, lines, nodes, &spread.argument, indent)
                        )
                    }
                    ArrayExpressionElement::Elision(_) => String::new(),
                    _ => element
                        .as_expression()
                        .map_or_else(String::new, |expression| {
                            generate_expression(source, lines, nodes, expression, indent)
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
                            generate_expression(source, lines, nodes, &spread.argument, indent + 2)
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
                                generate_expression(
                                    source,
                                    lines,
                                    nodes,
                                    &property.value,
                                    indent + 2
                                )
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
            generate_expression(source, lines, nodes, &member.object, indent),
            member.property.name
        ),
        Expression::ComputedMemberExpression(member) => format!(
            "{}[{}]",
            generate_expression(source, lines, nodes, &member.object, indent),
            generate_expression(source, lines, nodes, &member.expression, indent)
        ),
        Expression::ConditionalExpression(conditional) => format!(
            "{} ? {} : {}",
            generate_expression(source, lines, nodes, &conditional.test, indent),
            generate_expression(source, lines, nodes, &conditional.consequent, indent),
            generate_expression(source, lines, nodes, &conditional.alternate, indent)
        ),
        Expression::CallExpression(call) => {
            let mut arguments: Vec<String> = Vec::new();
            for argument in &call.arguments {
                arguments.push(match argument {
                    Argument::SpreadElement(spread) => {
                        format!(
                            "...{}",
                            generate_expression(source, lines, nodes, &spread.argument, indent)
                        )
                    }
                    _ => argument
                        .as_expression()
                        .map_or_else(String::new, |expression| {
                            generate_expression(source, lines, nodes, expression, indent)
                        }),
                });
            }
            format!(
                "{}({})",
                generate_expression(source, lines, nodes, &call.callee, indent),
                arguments.join(", ")
            )
        }
        Expression::UnaryExpression(unary) => format!(
            "{}{}",
            unary.operator.as_str(),
            generate_expression(source, lines, nodes, &unary.argument, indent)
        ),
        Expression::TSAsExpression(expression) => {
            generate_expression(source, lines, nodes, &expression.expression, indent)
        }
        Expression::TSSatisfiesExpression(expression) => {
            generate_expression(source, lines, nodes, &expression.expression, indent)
        }
        Expression::TSNonNullExpression(expression) => {
            generate_expression(source, lines, nodes, &expression.expression, indent)
        }
        Expression::ParenthesizedExpression(expression) => {
            generate_expression(source, lines, nodes, &expression.expression, indent)
        }
        Expression::JSXElement(element) => generate_jsx_element(source, lines, nodes, element),
        Expression::JSXFragment(fragment) => {
            let children = generate_jsx_children(source, lines, nodes, &fragment.children);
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

fn generate_jsx_element<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    element: &JSXElement<'_>,
) -> String {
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
                                generate_expression(source, lines, nodes, expression, 0)
                            ));
                        }
                    }
                    _ => {}
                }
            }
            JSXAttributeItem::SpreadAttribute(spread) => {
                attributes.push_str(&format!(
                    " {{...{}}}",
                    generate_expression(source, lines, nodes, &spread.argument, 0)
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
    let children = generate_jsx_children(source, lines, nodes, &element.children);
    format!("<{name}{attributes}>{children}</{name}>")
}

fn generate_jsx_children<'a>(
    source: &str,
    lines: &Lines<'a>,
    nodes: &AstNodes<'a>,
    children: &[JSXChild<'_>],
) -> String {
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
                        generate_expression(source, lines, nodes, expression, 0)
                    ));
                }
            }
            JSXChild::Element(element) => {
                out.push_str(&generate_jsx_element(source, lines, nodes, element))
            }
            JSXChild::Fragment(fragment) => out.push_str(&format!(
                "<>{}</>",
                generate_jsx_children(source, lines, nodes, &fragment.children)
            )),
            JSXChild::Spread(spread) => out.push_str(&format!(
                "{{...{}}}",
                generate_expression(source, lines, nodes, &spread.expression, 0)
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
                // Babel reports this as `OptionalCallExpression`, whose
                // `extractDependencies` branch links an identifier callee only
                // and does not walk the arguments.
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

pub(crate) fn is_react_variable(candidate: &Candidate) -> bool {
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
pub(crate) fn hidden_from_variable_tree(arena: &VarArena, index: usize) -> bool {
    let mut scope = Some(arena.placement[index]);
    while let Some(current) = scope {
        if arena.scopes[current].block.is_some() {
            return true;
        }
        scope = arena.scopes[current].parent;
    }
    false
}

/// `FileDB.addStateVariable` looks the component up in the file's root scope,
/// so states are only registered for components that are not nested inside
/// another variable or block scope.
fn state_owner_visible(arena: &VarArena, index: usize) -> bool {
    arena.parent[index].is_none() && !hidden_from_variable_tree(arena, index)
}

pub(crate) fn deepest_variable_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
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
            depth > best_depth
                || (depth == best_depth
                    && arena.enter_rank[index] > arena.enter_rank[best_index])
        }) {
            best = Some((depth, index));
        }
    }
    best.map(|(_, index)| index)
}

/// `Scope.findDeepestVariable`: the deepest function/class variable whose
/// scope contains `loc`.
fn base_function_at_for_return(arena: &VarArena, loc: LocFact, include_hidden: bool) -> Option<usize> {
    let mut best: Option<(usize, usize)> = None;
    for index in 0..arena.candidates.len() {
        let candidate = &arena.candidates[index];
        if candidate.type_ != "function" && candidate.kind != "class" {
            continue;
        }
        if !include_hidden && hidden_from_variable_tree(arena, index) {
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
            depth > best_depth
                || (depth == best_depth
                    && arena.enter_rank[index] > arena.enter_rank[best_index])
        }) {
            best = Some((depth, index));
        }
    }
    let index = best?.1;
    if !hidden_from_variable_tree(arena, index) {
        return Some(index);
    }
    // A named block-scoped function has a declaration location, so
    // `JSXElement` reaches it directly. A callback arrow has none; its JSX
    // return belongs to the enclosing visible function, if there is one.
    if !arena.candidates[index].name.starts_with("anonymous@") {
        return Some(index);
    }
    let mut current = arena.parent[index];
    while let Some(parent) = current {
        let candidate = &arena.candidates[parent];
        if candidate.type_ == "function" || candidate.kind == "class" {
            if !hidden_from_variable_tree(arena, parent) {
                return Some(parent);
            }
            return None;
        }
        current = arena.parent[parent];
    }
    None
}

pub(crate) fn base_function_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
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
            depth > best_depth
                || (depth == best_depth
                    && arena.enter_rank[index] > arena.enter_rank[best_index])
        }) {
            best = Some((depth, index));
        }
    }
    best.map(|(_, index)| index)
}

/// `File.getReactFunctionFromLoc`: exact loc variable when it is function-like,
/// else the deepest variable, then the nearest React function ancestor.
pub(crate) fn react_function_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    // `File.getVariable(loc)` wins over the deepest variable and can be a
    // block-hidden local whose `parent` is unset, which stops the walk.
    let exact = arena.loc_map.get(&(loc.line, loc.column)).copied();
    let mut current = match exact {
        Some(index) => {
            if hidden_from_variable_tree(arena, index) {
                return None;
            }
            Some(index)
        }
        None => deepest_variable_at(arena, loc),
    };
    while let Some(index) = current {
        if is_react_variable(&arena.candidates[index]) {
            return Some(index);
        }
        current = arena.parent[index];
    }
    None
}

/// `ComponentDB.getVariableID` (name based, dotted names descend var scopes).
pub(crate) fn get_variable_id(arena: &VarArena, name: &str) -> Option<String> {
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

pub(crate) fn owner_name_id(arena: &VarArena, owner: usize, name: &str) -> Option<String> {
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
        // `prop_names` only covers destructured parameters and same-file type
        // annotations. Props discovered from `props.foo` are in the props
        // list, which is exact; `ReactFunctionVariable.resolveReactDependencies`
        // checks it before falling back to scope name lookup (the fallback
        // would otherwise pick a same-named state).
        if find_prop_id(&extras.props[owner], prop).is_some()
            || extras.prop_names[owner].iter().any(|item| item == prop)
        {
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
                    // `resolveReactDefaultData` searches nested props before
                    // top-level props that have no children of their own.
                    for prop in &extras.props[owner] {
                        if let Some(children) =
                            prop.get("props").and_then(|value| value.as_array())
                        {
                            for child in children {
                                if child.get("name").and_then(|value| value.as_str())
                                    == Some(name)
                                {
                                    if let Some(id) =
                                        child.get("id").and_then(|value| value.as_str())
                                    {
                                        return Some(id.to_string());
                                    }
                                }
                            }
                        } else if prop.get("name").and_then(|value| value.as_str())
                            == Some(name)
                        {
                            if let Some(id) = prop.get("id").and_then(|value| value.as_str()) {
                                return Some(id.to_string());
                            }
                        }
                    }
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

/// Local name bound by a pattern, e.g. `hasPreviewImage` in
/// `{has_preview_image: hasPreviewImage}`.
fn binding_leaf_name(pattern: &BindingPattern<'_>) -> Option<String> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => Some(identifier.name.to_string()),
        BindingPattern::AssignmentPattern(assignment) => binding_leaf_name(&assignment.left),
        _ => None,
    }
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
                // The analyser's prop name is the local binding, not the
                // source key: `{has_preview_image: hasPreviewImage}` creates a
                // prop named `hasPreviewImage`.
                if let Some(name) = binding_leaf_name(&property.value)
                    .or_else(|| key_name(&property.key))
                {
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

fn type_reference(type_: &TSType<'_>) -> Option<serde_json::Value> {
    let TSType::TSTypeReference(reference) = type_ else {
        return None;
    };
    let TSTypeName::IdentifierReference(identifier) = &reference.type_name else {
        return None;
    };
    Some(serde_json::json!({
        "type": "ref",
        "refType": "named",
        "name": identifier.name.as_str(),
    }))
}

fn type_member_value<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    property: &TSPropertySignature<'_>,
) -> Option<serde_json::Value> {
    let PropertyKey::StaticIdentifier(key) = &property.key else {
        return None;
    };
    let loc = lines.loc(key.span.start);
    let _ = (source, nodes, imports);
    let type_code = property.type_annotation.as_ref().map_or_else(
        || "any".to_string(),
        |annotation| {
            crate::types::type_data_for(&annotation.type_annotation, lines)["type"]
                .as_str()
                .unwrap_or("any")
                .to_string()
        },
    );
    let _ = arena;
    Some(serde_json::json!({
        "name": key.name.as_str(),
        "type": type_code,
        "loc": { "line": loc.line, "column": loc.column },
    }))
}

fn resolve_members_of<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    type_: &TSType<'_>,
    depth: usize,
    out: &mut Vec<serde_json::Value>,
) {
    if depth > 5 {
        return;
    }
    match type_ {
        TSType::TSTypeLiteral(literal) => {
            for member in &literal.members {
                if let TSSignature::TSPropertySignature(property) = member {
                    if let Some(value) =
                        type_member_value(source, nodes, lines, imports, arena, property)
                    {
                        out.push(value);
                    }
                }
            }
        }
        // `extractPropertiesFromType` walks intersections and aliases.
        TSType::TSIntersectionType(intersection) => {
            for member in &intersection.types {
                resolve_members_of(source, nodes, lines, imports, arena, member, depth + 1, out);
            }
        }
        TSType::TSParenthesizedType(parenthesized) => resolve_members_of(
            source,
            nodes,
            lines,
            imports,
            arena,
            &parenthesized.type_annotation,
            depth + 1,
            out,
        ),
        TSType::TSTypeReference(reference) => {
            let TSTypeName::IdentifierReference(identifier) = &reference.type_name else {
                return;
            };
            let name = identifier.name.as_str();
            for (_, node) in nodes.iter_enumerated() {
                match node.kind() {
                    AstKind::TSTypeAliasDeclaration(declaration) if declaration.id.name == name => {
                        resolve_members_of(
                            source,
                            nodes,
                            lines,
                            imports,
                            arena,
                            &declaration.type_annotation,
                            depth + 1,
                            out,
                        );
                        return;
                    }
                    AstKind::TSInterfaceDeclaration(declaration) if declaration.id.name == name => {
                        for member in &declaration.body.body {
                            if let TSSignature::TSPropertySignature(property) = member {
                                if let Some(value) = type_member_value(
                                    source, nodes, lines, imports, arena, property,
                                ) {
                                    out.push(value);
                                }
                            }
                        }
                        for heritage in &declaration.extends {
                            if let TSTypeName::IdentifierReference(identifier) = &heritage.type_name
                            {
                                for (_, parent) in nodes.iter_enumerated() {
                                    let AstKind::TSTypeAliasDeclaration(alias) = parent.kind()
                                    else {
                                        continue;
                                    };
                                    if alias.id.name == identifier.name {
                                        resolve_members_of(
                                            source,
                                            nodes,
                                            lines,
                                            imports,
                                            arena,
                                            &alias.type_annotation,
                                            depth + 1,
                                            out,
                                        );
                                    }
                                }
                            }
                        }
                        return;
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn resolve_type_members<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    type_: &serde_json::Value,
) -> Vec<serde_json::Value> {
    if type_.get("type").and_then(serde_json::Value::as_str) != Some("ref") {
        return Vec::new();
    }
    let name = type_.get("name").and_then(serde_json::Value::as_str);
    let Some(name) = name else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (_, node) in nodes.iter_enumerated() {
        match node.kind() {
            AstKind::TSTypeAliasDeclaration(declaration) if declaration.id.name == name => {
                resolve_members_of(
                    source,
                    nodes,
                    lines,
                    imports,
                    arena,
                    &declaration.type_annotation,
                    0,
                    &mut out,
                );
                break;
            }
            AstKind::TSInterfaceDeclaration(declaration) if declaration.id.name == name => {
                for member in &declaration.body.body {
                    if let TSSignature::TSPropertySignature(property) = member {
                        if let Some(value) =
                            type_member_value(source, nodes, lines, imports, arena, property)
                        {
                            out.push(value);
                        }
                    }
                }
                break;
            }
            _ => {}
        }
    }
    out
}

fn extract_state_keys<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    value: &Expression<'a>,
    depth: usize,
    out: &mut Vec<(String, Option<serde_json::Value>)>,
) {
    if depth > 5 {
        return;
    }
    match value {
        Expression::ObjectExpression(object) => {
            for property in &object.properties {
                match property {
                    ObjectPropertyKind::ObjectProperty(property) => {
                        if property.computed {
                            continue;
                        }
                        let PropertyKey::StaticIdentifier(key) = &property.key else {
                            continue;
                        };
                        let state_type = crate::render::expression_data_for(
                            source,
                            lines,
                            nodes,
                            imports,
                            arena,
                            &property.value,
                        );
                        out.push((key.name.to_string(), state_type));
                    }
                    ObjectPropertyKind::SpreadProperty(spread) => {
                        let Expression::Identifier(identifier) = &spread.argument else {
                            continue;
                        };
                        for (_, node) in nodes.iter_enumerated() {
                            let AstKind::VariableDeclarator(declarator) = node.kind() else {
                                continue;
                            };
                            let BindingPattern::BindingIdentifier(binding) = &declarator.id else {
                                continue;
                            };
                            if binding.name != identifier.name {
                                continue;
                            }
                            if let Some(init) = &declarator.init {
                                extract_state_keys(
                                    source,
                                    nodes,
                                    lines,
                                    imports,
                                    arena,
                                    init,
                                    depth + 1,
                                    out,
                                );
                            }
                            break;
                        }
                    }
                }
            }
        }
        Expression::ArrowFunctionExpression(arrow) => match &arrow.body {
            ArrowFunctionBody::FunctionBody(body) => {
                extract_state_keys_from_body(
                    source,
                    nodes,
                    lines,
                    imports,
                    arena,
                    body,
                    depth + 1,
                    out,
                );
            }
            _ => {
                if let Some(body) = arrow.body.as_expression() {
                    extract_state_keys(source, nodes, lines, imports, arena, body, depth + 1, out);
                }
            }
        },
        Expression::FunctionExpression(function) => {
            if let Some(body) = &function.body {
                extract_state_keys_from_body(
                    source,
                    nodes,
                    lines,
                    imports,
                    arena,
                    body,
                    depth + 1,
                    out,
                );
            }
        }
        _ => {}
    }
}

fn extract_state_keys_from_body<'a>(
    source: &'a str,
    nodes: &'a AstNodes<'a>,
    lines: &'a Lines<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    body: &'a FunctionBody<'a>,
    depth: usize,
    out: &mut Vec<(String, Option<serde_json::Value>)>,
) {
    let Some(Statement::ReturnStatement(statement)) = body.statements.last() else {
        return;
    };
    let Some(argument) = &statement.argument else {
        return;
    };
    extract_state_keys(source, nodes, lines, imports, arena, argument, depth, out);
}

#[derive(Clone, Default)]
pub(crate) struct PropUse {
    pub(crate) name: String,
    pub(crate) type_: String,
    pub(crate) kind: String,
    pub(crate) loc: Option<LocFact>,
    pub(crate) default_value: Option<serde_json::Value>,
    pub(crate) props: Vec<PropUse>,
}

fn loc_json(loc: LocFact) -> serde_json::Value {
    serde_json::json!({ "line": loc.line, "column": loc.column })
}

fn strip_internal_source(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            map.remove("__source");
            for child in map.values_mut() {
                strip_internal_source(child);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                strip_internal_source(child);
            }
        }
        _ => {}
    }
}

fn prop_hash(prop: &PropUse) -> String {
    let mut input = format!("{}:{}:{}", prop.name, prop.type_, prop.kind);
    if let Some(default) = &prop.default_value {
        // The hash is taken from the analyser's `defaultValue` object, which
        // never contains the walker's internal source span.
        let mut default = default.clone();
        strip_internal_source(&mut default);
        input.push(':');
        input.push_str(&serde_json::to_string(&default).unwrap_or_default());
    }
    if !prop.props.is_empty() {
        input.push('[');
        input.push_str(
            &prop
                .props
                .iter()
                .map(prop_hash)
                .collect::<Vec<_>>()
                .join(","),
        );
        input.push(']');
    }
    crate::hash::id(&[&input])
}

/// `resolveComPropsTsTypeID` hashes `JSON.stringify({name,type,kind,loc})`.
fn prop_entity_hash(prop: &PropUse) -> String {
    let mut input = String::from("{\"name\":");
    input.push_str(&serde_json::to_string(&prop.name).unwrap_or_default());
    input.push_str(",\"type\":");
    input.push_str(&serde_json::to_string(&prop.type_).unwrap_or_default());
    input.push_str(",\"kind\":\"prop\"");
    if let Some(loc) = prop.loc {
        input.push_str(&format!(
            ",\"loc\":{{\"line\":{},\"column\":{}}}",
            loc.line, loc.column
        ));
    }
    input.push('}');
    crate::hash::id(&[&input])
}

fn prop_json_hashed(component_id: &str, prop: &PropUse, hash: String) -> serde_json::Value {
    let mut value = prop_json(component_id, prop);
    value["hash"] = serde_json::Value::String(hash);
    value
}

fn prop_exists(props: &[serde_json::Value], name: &str) -> bool {
    props.iter().any(|prop| prop["name"].as_str() == Some(name))
}

/// `ReactFunctionVariable.resolveReactDependencies`' `findProp`: search the
/// props tree, not only the destructured parameters' top level.
fn find_prop_id(props: &[serde_json::Value], name: &str) -> Option<String> {
    for prop in props {
        if prop.get("name").and_then(|value| value.as_str()) == Some(name) {
            if let Some(id) = prop.get("id").and_then(|value| value.as_str()) {
                return Some(id.to_string());
            }
        }
        if let Some(children) = prop.get("props").and_then(|value| value.as_array()) {
            if let Some(id) = find_prop_id(children, name) {
                return Some(id);
            }
        }
    }
    None
}

fn prop_json(component_id: &str, prop: &PropUse) -> serde_json::Value {
    let mut object = serde_json::Map::new();
    object.insert(
        "id".to_string(),
        serde_json::Value::String(format!("{component_id}:prop:{}", prop.name)),
    );
    object.insert(
        "name".to_string(),
        serde_json::Value::String(prop.name.clone()),
    );
    object.insert(
        "type".to_string(),
        serde_json::Value::String(prop.type_.clone()),
    );
    object.insert(
        "kind".to_string(),
        serde_json::Value::String(prop.kind.clone()),
    );
    if let Some(default) = &prop.default_value {
        object.insert("defaultValue".to_string(), default.clone());
    }
    if !prop.props.is_empty() {
        object.insert(
            "props".to_string(),
            serde_json::Value::Array(
                prop.props
                    .iter()
                    .map(|child| prop_json(component_id, child))
                    .collect(),
            ),
        );
    }
    if let Some(loc) = prop.loc {
        object.insert("loc".to_string(), loc_json(loc));
    }
    object.insert(
        "hash".to_string(),
        serde_json::Value::String(prop_hash(prop)),
    );
    serde_json::Value::Object(object)
}

#[derive(Default)]
struct PropChain {
    base_this: bool,
    base_name: Option<String>,
    segments: Vec<String>,
}

fn prop_chain(expression: &Expression<'_>) -> Option<PropChain> {
    match strip_parens(expression) {
        Expression::StaticMemberExpression(member) => {
            let mut chain = prop_chain(&member.object)?;
            chain.segments.push(member.property.name.to_string());
            Some(chain)
        }
        Expression::ComputedMemberExpression(member) => {
            let Expression::StringLiteral(literal) = strip_parens(&member.expression) else {
                return None;
            };
            let mut chain = prop_chain(&member.object)?;
            chain
                .segments
                .push(literal.value.as_str().unwrap_or_default().to_string());
            Some(chain)
        }
        Expression::TSNonNullExpression(expression) => prop_chain(&expression.expression),
        Expression::ParenthesizedExpression(expression) => prop_chain(&expression.expression),
        Expression::ThisExpression(_) => Some(PropChain {
            base_this: true,
            ..PropChain::default()
        }),
        Expression::Identifier(identifier) => Some(PropChain {
            base_name: Some(identifier.name.to_string()),
            ..PropChain::default()
        }),
        _ => None,
    }
}

fn react_owner_at(arena: &VarArena, loc: LocFact) -> Option<usize> {
    let mut current = deepest_variable_at(arena, loc);
    while let Some(index) = current {
        if is_react_variable(&arena.candidates[index]) {
            return Some(index);
        }
        current = arena.parent[index];
    }
    None
}

fn usage_prop_json(component_id: &str, prop: &PropUse, with_hash: bool) -> serde_json::Value {
    // `comAddPropUsage` spreads the usage prop (`name,type,kind,loc`) and then
    // appends the id; `extractAccessedProps` builds `id,name,type,kind,...`
    // followed by the hash. Preserve both key orders: the gate compares them.
    let mut object = serde_json::Map::new();
    if with_hash {
        object.insert(
            "id".to_string(),
            serde_json::Value::String(format!("{component_id}:prop:{}", prop.name)),
        );
    }
    object.insert(
        "name".to_string(),
        serde_json::Value::String(prop.name.clone()),
    );
    object.insert(
        "type".to_string(),
        serde_json::Value::String("any".to_string()),
    );
    object.insert(
        "kind".to_string(),
        serde_json::Value::String(prop.kind.clone()),
    );
    if let Some(default_value) = &prop.default_value {
        object.insert("defaultValue".to_string(), default_value.clone());
    }
    if !prop.props.is_empty() {
        object.insert(
            "props".to_string(),
            serde_json::Value::Array(
                prop.props
                    .iter()
                    .map(|child| usage_prop_json(component_id, child, with_hash))
                    .collect(),
            ),
        );
    }
    if let Some(loc) = prop.loc {
        object.insert("loc".to_string(), loc_json(loc));
    }
    if with_hash {
        object.insert(
            "hash".to_string(),
            serde_json::Value::String(prop_hash(prop)),
        );
    } else {
        object.insert(
            "id".to_string(),
            serde_json::Value::String(format!("{component_id}:prop:{}", prop.name)),
        );
    }
    serde_json::Value::Object(object)
}

fn add_usage_prop(
    props: &mut Vec<serde_json::Value>,
    component_id: &str,
    prop: &PropUse,
    with_hash: bool,
) {
    if prop_exists(props, &prop.name) {
        return;
    }
    props.push(usage_prop_json(component_id, prop, with_hash));
}

fn extract_accessed_props<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    pattern: &BindingPattern<'_>,
    out: &mut Vec<PropUse>,
) {
    match pattern {
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                let Some(name) = key_name(&property.key) else {
                    continue;
                };
                let mut default_value = None;
                let value = match &property.value {
                    BindingPattern::AssignmentPattern(assignment) => {
                        default_value = crate::render::expression_data_for(
                            source,
                            lines,
                            nodes,
                            imports,
                            arena,
                            &assignment.right,
                        );
                        &assignment.left
                    }
                    other => other,
                };
                let loc = Some(lines.loc(property.key.span().start));
                match value {
                    BindingPattern::BindingIdentifier(_) => out.push(PropUse {
                        name,
                        type_: "any".to_string(),
                        kind: "prop".to_string(),
                        loc,
                        default_value,
                        props: Vec::new(),
                    }),
                    BindingPattern::ObjectPattern(_) | BindingPattern::ArrayPattern(_) => {
                        let mut props = Vec::new();
                        extract_accessed_props(
                            source, lines, nodes, imports, arena, value, &mut props,
                        );
                        out.push(PropUse {
                            name,
                            type_: "any".to_string(),
                            kind: "prop".to_string(),
                            loc,
                            default_value,
                            props,
                        });
                    }
                    BindingPattern::AssignmentPattern(_) => {}
                }
            }
            if let Some(rest) = &object.rest {
                if let BindingPattern::BindingIdentifier(identifier) = &rest.argument {
                    out.push(PropUse {
                        name: identifier.name.to_string(),
                        type_: "any".to_string(),
                        kind: "spread".to_string(),
                        loc: Some(lines.loc(identifier.span.start)),
                        default_value: None,
                        props: Vec::new(),
                    });
                }
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for element in array.elements.iter().flatten() {
                extract_accessed_props(source, lines, nodes, imports, arena, element, out);
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            extract_accessed_props(source, lines, nodes, imports, arena, &assignment.left, out);
        }
        BindingPattern::BindingIdentifier(_) => {}
    }
}

fn qualified_name(name: &TSTypeName<'_>) -> String {
    match name {
        TSTypeName::IdentifierReference(identifier) => identifier.name.as_str().to_string(),
        TSTypeName::QualifiedName(name) => {
            format!(
                "{}.{}",
                qualified_name(&name.left),
                name.right.name.as_str()
            )
        }
        TSTypeName::ThisExpression(_) => "this".to_string(),
    }
}

/** `React.FC<T>` only; the analyser records `propType` from that exact form. */
fn react_fc_prop_type<'a>(annotation: &'a TSTypeAnnotation<'a>) -> Option<&'a TSType<'a>> {
    let TSType::TSTypeReference(reference) = &annotation.type_annotation else {
        return None;
    };
    let TSTypeName::QualifiedName(name) = &reference.type_name else {
        return None;
    };
    let TSTypeName::IdentifierReference(left) = &name.left else {
        return None;
    };
    if left.name.as_str() != "React" || name.right.name.as_str() != "FC" {
        return None;
    }
    let arguments = reference.type_arguments.as_ref()?;
    if arguments.params.len() != 1 {
        return None;
    }
    arguments.params.first()
}

fn fc_type_argument<'a>(annotation: &'a TSTypeAnnotation<'a>) -> Option<&'a TSType<'a>> {
    let TSType::TSTypeReference(reference) = &annotation.type_annotation else {
        return None;
    };
    let name = qualified_name(&reference.type_name);
    if name != "FC"
        && name != "FunctionComponent"
        && name != "React.FC"
        && name != "React.FunctionComponent"
    {
        return None;
    }
    reference
        .type_arguments
        .as_ref()
        .and_then(|arguments| arguments.params.first())
}

fn merge_resolved_props(extracted: &mut [PropUse], resolved: Vec<PropUse>) {
    for resolved_prop in resolved {
        if let Some(prop) = extracted
            .iter_mut()
            .find(|prop| prop.name == resolved_prop.name)
        {
            prop.type_ = resolved_prop.type_;
            if !resolved_prop.props.is_empty() {
                prop.props = resolved_prop.props;
            }
        }
    }
}

fn babel_type_name(type_: &TSType<'_>) -> &'static str {
    match type_ {
        TSType::TSAnyKeyword(_) => "TSAnyKeyword",
        TSType::TSBigIntKeyword(_) => "TSBigIntKeyword",
        TSType::TSBooleanKeyword(_) => "TSBooleanKeyword",
        TSType::TSNeverKeyword(_) => "TSNeverKeyword",
        TSType::TSNullKeyword(_) => "TSNullKeyword",
        TSType::TSNumberKeyword(_) => "TSNumberKeyword",
        TSType::TSObjectKeyword(_) => "TSObjectKeyword",
        TSType::TSStringKeyword(_) => "TSStringKeyword",
        TSType::TSSymbolKeyword(_) => "TSSymbolKeyword",
        TSType::TSUndefinedKeyword(_) => "TSUndefinedKeyword",
        TSType::TSUnknownKeyword(_) => "TSUnknownKeyword",
        TSType::TSVoidKeyword(_) => "TSVoidKeyword",
        TSType::TSArrayType(_) => "TSArrayType",
        TSType::TSConditionalType(_) => "TSConditionalType",
        TSType::TSConstructorType(_) => "TSConstructorType",
        TSType::TSFunctionType(_) => "TSFunctionType",
        TSType::TSImportType(_) => "TSImportType",
        TSType::TSIndexedAccessType(_) => "TSIndexedAccessType",
        TSType::TSInferType(_) => "TSInferType",
        TSType::TSIntersectionType(_) => "TSIntersectionType",
        TSType::TSLiteralType(_) => "TSLiteralType",
        TSType::TSMappedType(_) => "TSMappedType",
        TSType::TSTemplateLiteralType(_) => "TSTemplateLiteralType",
        TSType::TSTupleType(_) => "TSTupleType",
        TSType::TSTypeLiteral(_) => "TSTypeLiteral",
        TSType::TSTypePredicate(_) => "TSTypePredicate",
        TSType::TSTypeQuery(_) => "TSTypeQuery",
        TSType::TSTypeReference(_) => "TSTypeReference",
        TSType::TSParenthesizedType(_) => "TSParenthesizedType",
        TSType::TSUnionType(_) => "TSUnionType",
        TSType::TSThisType(_) => "TSThisType",
        _ => "TSAnyKeyword",
    }
}

fn annotation_type_name(annotation: Option<&TSTypeAnnotation<'_>>) -> &'static str {
    annotation.map_or("any", |annotation| {
        babel_type_name(&annotation.type_annotation)
    })
}

fn extract_pattern_props<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    pattern: &BindingPattern<'a>,
    annotation: Option<&TSTypeAnnotation<'a>>,
    out: &mut Vec<PropUse>,
) {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => out.push(PropUse {
            name: identifier.name.to_string(),
            type_: annotation_type_name(annotation).to_string(),
            kind: "prop".to_string(),
            loc: Some(lines.loc(identifier.span.start)),
            default_value: None,
            props: Vec::new(),
        }),
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                let Some(name) = key_name(&property.key) else {
                    continue;
                };
                let mut default_value = None;
                let value = match &property.value {
                    BindingPattern::AssignmentPattern(assignment) => {
                        default_value = crate::render::expression_data_for(
                            source,
                            lines,
                            nodes,
                            imports,
                            arena,
                            &assignment.right,
                        );
                        &assignment.left
                    }
                    other => other,
                };
                match value {
                    BindingPattern::BindingIdentifier(identifier) => out.push(PropUse {
                        name: identifier.name.to_string(),
                        type_: "any".to_string(),
                        kind: "prop".to_string(),
                        loc: Some(lines.loc(identifier.span.start)),
                        default_value,
                        props: Vec::new(),
                    }),
                    BindingPattern::ObjectPattern(_) | BindingPattern::ArrayPattern(_) => {
                        let mut props = Vec::new();
                        extract_pattern_props(
                            source, lines, nodes, imports, arena, value, None, &mut props,
                        );
                        out.push(PropUse {
                            name,
                            type_: "any".to_string(),
                            kind: "prop".to_string(),
                            loc: Some(lines.loc(property.key.span().start)),
                            default_value,
                            props,
                        });
                    }
                    BindingPattern::AssignmentPattern(_) => {}
                }
            }
            if let Some(rest) = &object.rest {
                if let BindingPattern::BindingIdentifier(identifier) = &rest.argument {
                    out.push(PropUse {
                        name: identifier.name.to_string(),
                        type_: "any".to_string(),
                        kind: "spread".to_string(),
                        loc: Some(lines.loc(identifier.span.start)),
                        default_value: None,
                        props: Vec::new(),
                    });
                }
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for element in array.elements.iter().flatten() {
                extract_pattern_props(source, lines, nodes, imports, arena, element, None, out);
            }
            if let Some(rest) = &array.rest {
                if let BindingPattern::BindingIdentifier(identifier) = &rest.argument {
                    out.push(PropUse {
                        name: identifier.name.to_string(),
                        type_: "any".to_string(),
                        kind: "spread".to_string(),
                        loc: Some(lines.loc(identifier.span.start)),
                        default_value: None,
                        props: Vec::new(),
                    });
                }
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            extract_pattern_props(
                source,
                lines,
                nodes,
                imports,
                arena,
                &assignment.left,
                annotation,
                out,
            );
        }
    }
}

fn find_type_declaration<'a>(
    nodes: &'a AstNodes<'a>,
    name: &str,
    exported_ok: bool,
) -> Option<oxc_span::Span> {
    for (_, node) in nodes.iter_enumerated() {
        let span = match node.kind() {
            AstKind::TSTypeAliasDeclaration(declaration) if declaration.id.name == name => {
                declaration.span
            }
            AstKind::TSInterfaceDeclaration(declaration) if declaration.id.name == name => {
                declaration.span
            }
            _ => continue,
        };
        if !exported_ok {
            // `propExtractor.resolveType` scans the program body directly, so
            // an exported type declaration never supplies prop types.
            let parent_exported = matches!(
                nodes.get_node(nodes.parent_id(node.id())).kind(),
                AstKind::ExportDeclaration(_)
            );
            if parent_exported {
                continue;
            }
        }
        return Some(span);
    }
    None
}

fn resolve_printed_members<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    type_: &TSType<'a>,
    depth: usize,
    out: &mut Vec<PropUse>,
) {
    if depth > 5 {
        return;
    }
    match type_ {
        TSType::TSTypeLiteral(literal) => {
            for member in &literal.members {
                let TSSignature::TSPropertySignature(property) = member else {
                    continue;
                };
                let Some(name) = key_name(&property.key) else {
                    continue;
                };
                let type_ = property.type_annotation.as_ref().map_or_else(
                    || "any".to_string(),
                    |annotation| {
                        crate::render::print_type_for(
                            source,
                            lines,
                            nodes,
                            imports,
                            arena,
                            &annotation.type_annotation,
                        )
                    },
                );
                out.push(PropUse {
                    name,
                    type_,
                    kind: "prop".to_string(),
                    loc: Some(lines.loc(property.key.span().start)),
                    default_value: None,
                    props: Vec::new(),
                });
            }
        }
        TSType::TSTypeReference(reference) => {
            let TSTypeName::IdentifierReference(identifier) = &reference.type_name else {
                return;
            };
            let Some(span) = find_type_declaration(nodes, identifier.name.as_str(), false) else {
                return;
            };
            for (_, node) in nodes.iter_enumerated() {
                if node.kind().span() != span {
                    continue;
                }
                match node.kind() {
                    AstKind::TSTypeAliasDeclaration(declaration) => resolve_printed_members(
                        source,
                        lines,
                        nodes,
                        imports,
                        arena,
                        &declaration.type_annotation,
                        depth + 1,
                        out,
                    ),
                    AstKind::TSInterfaceDeclaration(declaration) => {
                        resolve_interface_printed(
                            source,
                            lines,
                            nodes,
                            imports,
                            arena,
                            declaration,
                            depth + 1,
                            out,
                        );
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn resolve_interface_printed<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    declaration: &TSInterfaceDeclaration<'a>,
    depth: usize,
    out: &mut Vec<PropUse>,
) {
    if depth > 5 {
        return;
    }
    for member in &declaration.body.body {
        let TSSignature::TSPropertySignature(property) = member else {
            continue;
        };
        let Some(name) = key_name(&property.key) else {
            continue;
        };
        let type_ = property.type_annotation.as_ref().map_or_else(
            || "any".to_string(),
            |annotation| {
                crate::render::print_type_for(
                    source,
                    lines,
                    nodes,
                    imports,
                    arena,
                    &annotation.type_annotation,
                )
            },
        );
        out.push(PropUse {
            name,
            type_,
            kind: "prop".to_string(),
            loc: Some(lines.loc(property.key.span().start)),
            default_value: None,
            props: Vec::new(),
        });
    }
    for heritage in &declaration.extends {
        let TSTypeName::IdentifierReference(identifier) = &heritage.type_name else {
            continue;
        };
        let Some(span) = find_type_declaration(nodes, identifier.name.as_str(), false) else {
            continue;
        };
        for (_, node) in nodes.iter_enumerated() {
            if node.kind().span() != span {
                continue;
            }
            if let AstKind::TSInterfaceDeclaration(parent) = node.kind() {
                resolve_interface_printed(
                    source,
                    lines,
                    nodes,
                    imports,
                    arena,
                    parent,
                    depth + 1,
                    out,
                );
            }
        }
    }
}

fn push_state_var(
    path: &str,
    extras: &mut Extras,
    owner: usize,
    component_id: &str,
    name: &str,
    loc: LocFact,
    state_type: Option<&serde_json::Value>,
    setter: &str,
) {
    let id = crate::hash::id(&[path, component_id, "state", name]);
    if extras.states[owner].iter().any(|existing| existing == &id) {
        return;
    }
    extras.states[owner].push(id.clone());
    extras.state_vars[owner].push(VarFact {
        id,
        kind: "state".to_string(),
        name_type: "identifier".to_string(),
        name: name.to_string(),
        type_: "data".to_string(),
        loc,
        child_count: 0,
        parent_id: None,
        name_json: serde_json::json!({
            "type": "identifier",
            "name": name,
            "loc": {"line": loc.line, "column": loc.column},
            "id": crate::hash::id(&[path, component_id, "state-name", name]),
        })
        .to_string(),
        declaration_kind: None,
        dependencies_json: "{}".to_string(),
        states: None,
        refs: None,
        hooks: None,
        effects_json: None,
        react_deps_json: None,
        call_json: None,
        default_data_json: None,
        context: None,
        async_: None,
        return_json: None,
        scope: None,
        prop_name: None,
        props_json: None,
        prop_type_json: None,
        state_type_json: state_type.map(serde_json::Value::to_string),
        setter: Some(setter.to_string()),
        super_class_json: None,
        is_static: None,
        member_kind: None,
        component_type: None,
        contexts: None,
        forward_ref: None,
        memo: None,
        src_id: None,
        render: None,
        children: Vec::new(),
        var: Vec::new(),
    });
}

fn compute_extras<'a>(
    path: &'a str,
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
        props: vec![Vec::new(); count],
        prop_type: vec![None; count],
        state_type: vec![None; count],
        super_class: vec![None; count],
        is_static: vec![None; count],
        member_kind: vec![None; count],
        state_vars: (0..count).map(|_| Vec::new()).collect(),
        state_traversal_counts: vec![0; count],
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

    // Class metadata: superclass, generic prop/state types and member flags.
    for (_, node) in nodes.iter_enumerated() {
        match node.kind() {
            AstKind::Class(class) => {
                let Some(index) = arena
                    .candidates
                    .iter()
                    .position(|candidate| candidate.span.start == class.span.start)
                else {
                    continue;
                };
                if arena.candidates[index].kind == "component" {
                    extras.async_[index] = Some(false);
                    extras.prop_name[index] = Some("this.props".to_string());
                }
                let Some(heritage) = &class.heritage else {
                    continue;
                };
                let name = match strip_parens(&heritage.expression) {
                    Expression::Identifier(identifier) => identifier.name.to_string(),
                    other => crate::render::print_expression_for(
                        source, lines, nodes, imports, arena, other,
                    ),
                };
                extras.super_class[index] = Some(serde_json::json!({ "name": name }));
                let is_component = arena.candidates[index].kind == "component";
                if is_component {
                    if let Some(arguments) = &heritage.type_arguments {
                        if let Some(parameter) = arguments.params.first() {
                            extras.prop_type[index] = type_reference(parameter);
                        }
                        if let Some(parameter) = arguments.params.get(1) {
                            extras.state_type[index] = type_reference(parameter);
                        }
                    }
                }
            }
            AstKind::MethodDefinition(method) => {
                let Some(index) = arena
                    .candidates
                    .iter()
                    .position(|candidate| candidate.span.start == method.span.start)
                else {
                    continue;
                };
                extras.is_static[index] = Some(method.r#static);
                extras.async_[index] = Some(method.value.r#async);
                extras.member_kind[index] =
                    Some(if matches!(method.key, PropertyKey::PrivateIdentifier(_)) {
                        "private-method".to_string()
                    } else {
                        match method.kind {
                            MethodDefinitionKind::Constructor => "constructor",
                            MethodDefinitionKind::Get => "get",
                            MethodDefinitionKind::Set => "set",
                            MethodDefinitionKind::Method => "method",
                        }
                        .to_string()
                    });
                if method.kind == MethodDefinitionKind::Constructor
                    && !matches!(method.key, PropertyKey::PrivateIdentifier(_))
                {
                    for parameter in &method.value.params.items {
                        if parameter.accessibility.is_none()
                            && !parameter.readonly
                            && !parameter.r#override
                        {
                            continue;
                        }
                        let Some(property_index) = arena
                            .candidates
                            .iter()
                            .position(|candidate| candidate.span.start == parameter.span.start)
                        else {
                            continue;
                        };
                        extras.member_kind[property_index] =
                            Some(match parameter.accessibility {
                                Some(TSAccessibility::Public) => "public-property",
                                Some(TSAccessibility::Private) => "private-property",
                                Some(TSAccessibility::Protected) => "protected-property",
                                None => "property",
                            }
                            .to_string());
                    }
                }
            }
            AstKind::PropertyDefinition(property) => {
                let Some(index) = arena
                    .candidates
                    .iter()
                    .position(|candidate| candidate.span.start == property.span.start)
                else {
                    continue;
                };
                let private = matches!(property.key, PropertyKey::PrivateIdentifier(_));
                extras.is_static[index] = Some(!private && property.r#static);
                extras.member_kind[index] = Some(
                    if private {
                        "private-property"
                    } else {
                        "property"
                    }
                    .to_string(),
                );
            }
            AstKind::AccessorProperty(property) => {
                let Some(index) = arena
                    .candidates
                    .iter()
                    .position(|candidate| candidate.span.start == property.span.start)
                else {
                    continue;
                };
                let private = matches!(property.key, PropertyKey::PrivateIdentifier(_));
                extras.is_static[index] = Some(!private && property.r#static);
                extras.member_kind[index] = Some(
                    if private {
                        "private-property"
                    } else {
                        "property"
                    }
                    .to_string(),
                );
            }
            _ => {}
        }
    }

    // Class state variables: `this.state = {...}` assignments and `state = {...}`
    // class fields, in AST (enter) order, followed by `stateType` members.
    for (_, node) in nodes.iter_enumerated() {
        let (value, loc, owner, setter) = match node.kind() {
            AstKind::AssignmentExpression(assignment) => {
                let AssignmentTarget::StaticMemberExpression(member) = &assignment.left else {
                    continue;
                };
                if !matches!(&member.object, Expression::ThisExpression(_))
                    || member.property.name != "state"
                {
                    continue;
                }
                let loc = ctx.loc(member.span().start);
                let mut owner = deepest_variable_at(arena, loc);
                if owner.is_some_and(|index| arena.candidates[index].kind == "method") {
                    owner = owner.and_then(|index| arena.parent[index]);
                }
                let Some(owner) = owner else { continue };
                (
                    Some(&assignment.right),
                    ctx.loc(member.property.span.start),
                    owner,
                    "this.setState",
                )
            }
            AstKind::CallExpression(call) => {
                let Expression::StaticMemberExpression(member) = strip_parens(&call.callee) else {
                    continue;
                };
                if !matches!(&member.object, Expression::ThisExpression(_))
                    || member.property.name != "setState"
                {
                    continue;
                }
                let Some(argument) = call
                    .arguments
                    .first()
                    .and_then(|argument| argument.as_expression())
                else {
                    continue;
                };
                let loc = ctx.loc(member.span().start);
                let mut owner = deepest_variable_at(arena, loc);
                if owner.is_some_and(|index| arena.candidates[index].kind == "method") {
                    owner = owner.and_then(|index| arena.parent[index]);
                }
                let Some(owner) = owner else { continue };
                (
                    Some(argument),
                    ctx.loc(member.property.span.start),
                    owner,
                    "this.setState",
                )
            }
            AstKind::PropertyDefinition(property) => {
                if !matches!(&property.key, PropertyKey::StaticIdentifier(identifier) if identifier.name == "state")
                {
                    continue;
                }
                let loc = ctx.loc(property.key.span().start);
                let Some(owner) = deepest_variable_at(arena, loc) else {
                    continue;
                };
                let Some(value) = property.value.as_ref() else {
                    continue;
                };
                (Some(value), loc, owner, "this.setState")
            }
            _ => continue,
        };
        let candidate = &arena.candidates[owner];
        if candidate.kind != "component" || candidate.type_ != "class" {
            continue;
        }
        let component_id = arena.ids[owner].clone();
        if component_id.is_empty() || !state_owner_visible(arena, owner) {
            continue;
        }
        let mut keys = Vec::new();
        extract_state_keys(
            source,
            nodes,
            lines,
            imports,
            arena,
            value.unwrap(),
            0,
            &mut keys,
        );
        for (name, state_type) in keys {
            push_state_var(
                path,
                &mut extras,
                owner,
                &arena.ids[owner],
                &name,
                loc,
                state_type.as_ref(),
                setter,
            );
        }
    }

    // `stateType` members are added for every class component with a state type,
    // after the initializer states (resolveComClassStateTsTypeID).
    for owner in 0..count {
        extras.state_traversal_counts[owner] = extras.state_vars[owner].len();
    }
    for index in 0..count {
        if arena.candidates[index].kind != "component"
            || arena.candidates[index].type_ != "class"
            || arena.ids[index].is_empty()
            || !state_owner_visible(arena, index)
        {
            continue;
        }
        let Some(state_type) = extras.state_type[index].clone() else {
            continue;
        };
        for member in resolve_type_members(source, nodes, lines, imports, arena, &state_type) {
            let name = member["name"].as_str().unwrap_or_default().to_string();
            let member_loc = member["loc"]
                .as_object()
                .map(|loc| LocFact {
                    line: loc["line"].as_u64().unwrap_or(0) as u32,
                    column: loc["column"].as_u64().unwrap_or(0) as u32,
                })
                .unwrap_or(LocFact { line: 0, column: 0 });
            let member_type = member
                .get("type")
                .cloned()
                .filter(|value| !value.is_null())
                .map(|value| match value {
                    serde_json::Value::String(name) => serde_json::json!({ "type": name }),
                    other => other,
                });
            push_state_var(
                path,
                &mut extras,
                index,
                &arena.ids[index],
                &name,
                member_loc,
                member_type.as_ref(),
                "this.setState",
            );
        }
    }

    // Lifecycle methods are effects on the owning class component.
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::MethodDefinition(method) = node.kind() else {
            continue;
        };
        let Some(index) = arena
            .candidates
            .iter()
            .position(|candidate| candidate.span.start == method.span.start)
        else {
            continue;
        };
        if matches!(method.key, PropertyKey::PrivateIdentifier(_)) {
            continue;
        }
        let Some(name) = key_name(&method.key) else {
            continue;
        };
        if !matches!(
            name.as_str(),
            "componentDidMount"
                | "componentDidUpdate"
                | "componentWillUnmount"
                | "componentDidCatch"
                | "getDerivedStateFromProps"
                | "getSnapshotBeforeUpdate"
                | "shouldComponentUpdate"
        ) {
            continue;
        }
        let Some(owner) = arena.parent[index] else {
            continue;
        };
        if arena.candidates[owner].kind != "component" || arena.candidates[owner].type_ != "class" {
            continue;
        }
        let loc = ctx.loc(method.key.span().start);
        let scope = method.value.body.as_ref().map_or_else(
            || ctx.span_loc(method.value.span),
            |body| ctx.span_loc(body.span),
        );
        extras.effects[owner].push(EffectInfo {
            id: format!("{}:effect:{}:{}", arena.ids[owner], loc.line, loc.column),
            name,
            scope,
            loc,
            react_deps: Vec::new(),
            class_lifecycle: true,
        });
    }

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
            let loc_by_id: std::collections::HashMap<&str, (u32, u32)> = arena
                .ids
                .iter()
                .enumerate()
                .map(|(index, id)| (id.as_str(), (arena.candidates[index].loc.line, arena.candidates[index].loc.column)))
                .collect();
            let position = extras.dependencies[parent]
                .iter()
                .position(|dependency| {
                    loc_by_id
                        .get(dependency.id.as_str())
                        .is_some_and(|loc| *loc > (candidate.loc.line, candidate.loc.column))
                })
                .unwrap_or(extras.dependencies[parent].len());
            extras.dependencies[parent].insert(
                position,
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

    // M4c props: component/hook parameters and `React.FC` type arguments.
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let loc = ctx.loc(declarator.id.span().start);
        let target = arena
            .loc_map
            .get(&(loc.line, loc.column))
            .copied()
            .or_else(|| special_at.get(&(loc.line, loc.column)).copied());
        let Some(index) = target else { continue };
        let candidate = &arena.candidates[index];
        if !matches!(
            (candidate.kind, candidate.type_),
            ("component", _) | ("hook", "function")
        ) {
            continue;
        }
        // `getProps` uses the pre-placement id from the pattern name; a later
        // duplicate-name/loc adjustment only rewrites the variable id.
        let component_id = crate::hash::id(&[path, &arena.candidates[index].name]);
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
                if candidate.kind == "hook" {
                    None
                } else {
                    init.and_then(as_call).and_then(nested_argument_function)
                }
            }
            _ => None,
        });
        let Some(function) = function else { continue };
        let params = match &function {
            FnNode::Arrow(arrow) => &arrow.params,
            FnNode::Function(function) => &function.params,
        };
        let mut props: Vec<PropUse> = Vec::new();
        for parameter in &params.items {
            // `getProps` skips ArrayPattern parameters (no prop usage).
            if matches!(parameter.pattern, BindingPattern::ArrayPattern(_)) {
                continue;
            }
            extract_pattern_props(
                source,
                lines,
                nodes,
                imports,
                arena,
                &parameter.pattern,
                parameter.type_annotation.as_deref(),
                &mut props,
            );
        }
        let mut prop_type: Option<&TSType<'_>> = None;
        let mut resolution_type: Option<&TSType<'_>> = None;
        if candidate.kind == "component" {
            if let Some(annotation) = &declarator.type_annotation {
                resolution_type = fc_type_argument(annotation);
                prop_type = react_fc_prop_type(annotation);
                if let Some(type_) = prop_type {
                    extras.prop_type[index] = type_reference(type_);
                }
            }
        }
        let mut resolved = Vec::new();
        if let Some(type_) = resolution_type.or(prop_type) {
            resolve_printed_members(
                source,
                lines,
                nodes,
                imports,
                arena,
                type_,
                0,
                &mut resolved,
            );
        }
        if resolved.is_empty() {
            for parameter in &params.items {
                let Some(annotation) = &parameter.type_annotation else {
                    continue;
                };
                resolve_printed_members(
                    source,
                    lines,
                    nodes,
                    imports,
                    arena,
                    &annotation.type_annotation,
                    0,
                    &mut resolved,
                );
                if !resolved.is_empty() {
                    break;
                }
            }
        }
        if props.is_empty() {
            props = resolved;
        } else {
            merge_resolved_props(&mut props, resolved);
        }
        extras.props[index] = props
            .iter()
            .map(|prop| prop_json(&component_id, prop))
            .collect();
    }

    // Function-declaration components and hooks extract props the same way.
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::Function(function) = node.kind() else {
            continue;
        };
        if function.r#type != FunctionType::FunctionDeclaration {
            continue;
        }
        let Some(index) = arena.candidates.iter().position(|candidate| {
            candidate.span.start == function.span.start
                && (matches!(
                    (candidate.kind, candidate.type_),
                    ("component", _) | ("hook", "function")
                ))
        }) else {
            continue;
        };
        let component_id = crate::hash::id(&[path, &arena.candidates[index].name]);
        let mut props: Vec<PropUse> = Vec::new();
        for parameter in &function.params.items {
            if matches!(parameter.pattern, BindingPattern::ArrayPattern(_)) {
                continue;
            }
            extract_pattern_props(
                source,
                lines,
                nodes,
                imports,
                arena,
                &parameter.pattern,
                parameter.type_annotation.as_deref(),
                &mut props,
            );
        }
        let mut resolved = Vec::new();
        for parameter in &function.params.items {
            let Some(annotation) = &parameter.type_annotation else {
                continue;
            };
            resolve_printed_members(
                source,
                lines,
                nodes,
                imports,
                arena,
                &annotation.type_annotation,
                0,
                &mut resolved,
            );
            if !resolved.is_empty() {
                break;
            }
        }
        if props.is_empty() {
            props = resolved;
        } else {
            merge_resolved_props(&mut props, resolved);
        }
        extras.props[index] = props
            .iter()
            .map(|prop| prop_json(&component_id, prop))
            .collect();
    }

    // Prop usage in source order: member reads and destructuring reads.
    for (_, node) in nodes.iter_enumerated() {
        if let AstKind::VariableDeclarator(declarator) = node.kind() {
            let Some(init) = declarator.init.as_ref() else {
                continue;
            };
            let loc = ctx.loc(declarator.id.span().start);
            let Some(owner) = react_owner_at(arena, loc) else {
                continue;
            };
            // `visitDestructuring` only requires a React function; hooks and
            // memo/callback functions read `props` the same way.
            if !is_react_variable(&arena.candidates[owner]) {
                continue;
            }
            let component_id = arena.ids[owner].clone();
            if component_id.is_empty() {
                continue;
            }
            let from_this_props = prop_chain(init)
                .is_some_and(|chain| chain.base_this && chain.segments == ["props".to_string()]);
            let from_props_param = match (strip_parens(init), extras.prop_name[owner].as_deref()) {
                (Expression::Identifier(identifier), Some(prop_name)) => {
                    identifier.name.as_str() == prop_name
                }
                _ => false,
            };
            if !from_this_props && !from_props_param {
                continue;
            }
            // `getVariable(loc)` returns the block-placed declarator variable
            // first; its parent chain never reaches the component, so the JS
            // analyser skips these destructuring reads.
            if arena
                .loc_map
                .get(&(loc.line, loc.column))
                .copied()
                .is_some_and(|index| hidden_from_variable_tree(arena, index))
            {
                continue;
            }
            let mut accessed = Vec::new();
            extract_accessed_props(
                source,
                lines,
                nodes,
                imports,
                arena,
                &declarator.id,
                &mut accessed,
            );
            for prop in &accessed {
                add_usage_prop(&mut extras.props[owner], &component_id, prop, true);
            }
            continue;
        }
        let (loc, chain) = match node.kind() {
            AstKind::StaticMemberExpression(member) => {
                let Some(mut chain) = prop_chain(&member.object) else {
                    continue;
                };
                chain.segments.push(member.property.name.to_string());
                (ctx.loc(member.span.start), chain)
            }
            AstKind::ComputedMemberExpression(member) => {
                let Expression::StringLiteral(literal) = strip_parens(&member.expression) else {
                    continue;
                };
                let Some(mut chain) = prop_chain(&member.object) else {
                    continue;
                };
                chain
                    .segments
                    .push(literal.value.as_str().unwrap_or_default().to_string());
                (ctx.loc(member.span.start), chain)
            }
            _ => continue,
        };
        let Some(owner) = react_owner_at(arena, loc) else {
            continue;
        };
        if arena.candidates[owner].kind != "component" {
            continue;
        }
        let component_id = arena.ids[owner].clone();
        if component_id.is_empty() {
            continue;
        }
        let prop_name = extras.prop_name[owner].as_deref();
        let mut used: Option<String> = None;
        if chain.base_this && chain.segments.len() >= 2 && chain.segments[0] == "props" {
            used = Some(chain.segments[1].clone());
        } else if let (Some(base), Some(prop_name)) = (chain.base_name.as_deref(), prop_name) {
            if base == prop_name && !chain.segments.is_empty() {
                used = Some(chain.segments[0].clone());
            }
        }
        if used.is_none() {
            if let Some(base) = chain.base_name.as_deref() {
                if !chain.segments.is_empty() && prop_exists(&extras.props[owner], base) {
                    used = Some(base.to_string());
                }
            }
        }
        let Some(name) = used else { continue };
        let prop = PropUse {
            name,
            type_: "any".to_string(),
            kind: "prop".to_string(),
            loc: Some(loc),
            default_value: None,
            props: Vec::new(),
        };
        add_usage_prop(&mut extras.props[owner], &component_id, &prop, false);
    }

    // Type members not covered by usage/parameters are appended at resolve time.
    for index in 0..count {
        if arena.candidates[index].kind != "component" {
            continue;
        }
        let Some(prop_type) = extras.prop_type[index].clone() else {
            continue;
        };
        let component_id = arena.ids[index].clone();
        if component_id.is_empty() {
            continue;
        }
        for member in resolve_type_members(source, nodes, lines, imports, arena, &prop_type) {
            let name = member["name"].as_str().unwrap_or_default().to_string();
            let loc = member["loc"].as_object().map(|loc| LocFact {
                line: loc["line"].as_u64().unwrap_or(0) as u32,
                column: loc["column"].as_u64().unwrap_or(0) as u32,
            });
            let type_ = member["type"].as_str().unwrap_or("any").to_string();
            let prop = PropUse {
                name,
                type_,
                kind: "prop".to_string(),
                loc,
                default_value: None,
                props: Vec::new(),
            };
            if prop_exists(&extras.props[index], &prop.name) {
                continue;
            }
            let hash = prop_entity_hash(&prop);
            extras.props[index].push(prop_json_hashed(&component_id, &prop, hash));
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
            class_lifecycle: false,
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
                let value = return_value(source, lines, nodes, imports, arena, &ctx, argument);
                let is_jsx = matches!(
                    strip_parens(argument),
                    Expression::JSXElement(_) | Expression::JSXFragment(_)
                );
                let Some(owner) = base_function_at_for_return(arena, loc, is_jsx) else {
                    continue;
                };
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
                let is_jsx = matches!(
                    body,
                    Expression::JSXElement(_) | Expression::JSXFragment(_)
                );
                let Some(owner) = base_function_at_for_return(arena, body_loc, is_jsx) else {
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

    // `resolveTsTypeID`: local type references become the declaration's id. The
    // JS resolver looks the component up in the file root scope, so components
    // nested in a function keep their unresolved reference.
    for index in 0..extras.prop_type.len() {
        if !state_owner_visible(arena, index) {
            continue;
        }
        resolve_ts_type_slot(&mut extras.prop_type[index], nodes, path, workspace_exports);
        resolve_ts_type_slot(
            &mut extras.state_type[index],
            nodes,
            path,
            workspace_exports,
        );
    }

    extras
}

fn resolve_ts_type_slot(
    slot: &mut Option<serde_json::Value>,
    nodes: &AstNodes<'_>,
    path: &str,
    workspace_exports: &HashMap<String, String>,
) {
    let Some(value) = slot else { return };
    if value.get("type").and_then(serde_json::Value::as_str) != Some("ref") {
        return;
    }
    let Some(name) = value.get("name").and_then(serde_json::Value::as_str) else {
        return;
    };
    if find_type_declaration(nodes, name, true).is_some() {
        value["name"] = serde_json::Value::String(crate::hash::id(&[path, name]));
    } else if let Some(id) = workspace_exports.get(name).filter(|id| !id.is_empty()) {
        value["name"] = serde_json::Value::String(id.clone());
    }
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
        .join("\n");
    let Some(literal) = value
        .get_mut("literal")
        .and_then(|literal| literal.get_mut("value"))
        .and_then(|value| value.as_str().map(str::to_string))
    else {
        return Some(value);
    };
    value["literal"]["value"] = serde_json::Value::String(format!("{comments}\n{literal}"));
    if let Some(source) = value.get("__source").and_then(|source| source.as_str()) {
        value["__source"] =
            serde_json::Value::String(format!("{comments}\n{source}"));
    }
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
