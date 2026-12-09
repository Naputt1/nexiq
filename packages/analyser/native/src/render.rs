//! M4a: JSX render tree extraction.
//!
//! Replays `analyzer/JSXElement.ts` (and the attribute branch of
//! `analyzer/arrowFunctionExpression.ts`) over the oxc semantic node tree, in
//! the analyser's enter order, and mirrors `File.addRender` attachment rules:
//!
//! - `<div />` becomes a `jsx` render node; its `srcId` is the rendered
//!   target (in-file variable id, imported name, self target for host tags)
//!   and its `instanceId` is
//!   `getDeterministicId(`${path}-${tag}-${line}-${column}`)`.
//! - `{cond ? a : b}`, `{cond && <a />}` and `{items.map(...)}` become
//!   `ternary` / `expression` / `loop` structural nodes.
//! - `attr={() => ...}` becomes an `attribute` node owned by the element.
//! - Root renders attach to the JSX variable's `render`; root renders inside a
//!   component attach to that component's `children` map.
//!
//! Dependencies carry attribute values; `valueId` is only emitted when the
//! target is a variable this slice models, so nothing is guessed for props,
//! state or other M4b/M4c entities.

use std::collections::{HashMap, HashSet};

use napi_derive::napi;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_semantic::{AstNodes, NodeId};
use oxc_span::{GetSpan, Span};
use oxc_syntax::precedence::GetPrecedence;
use serde_json::{json, Value};

use crate::hash;
use crate::vars::{base_function_at, VarArena};
use crate::{Lines, LocFact};

/// Rendered dependency (`ComponentInfoRenderDependency`). Serialized into
/// `dependenciesJson` because napi has no recursive value type.
#[derive(Clone)]
pub(crate) struct Dep {
    id: String,
    name: String,
    value: Value,
    value_id: Option<String>,
    value_path: Option<Vec<String>>,
}

impl Dep {
    fn to_json(&self) -> Value {
        let mut map = serde_json::Map::new();
        map.insert("id".into(), Value::String(self.id.clone()));
        map.insert("name".into(), Value::String(self.name.clone()));
        map.insert("value".into(), self.value.clone());
        if let Some(value_id) = &self.value_id {
            map.insert("valueId".into(), Value::String(value_id.clone()));
        }
        if let Some(value_path) = &self.value_path {
            if !value_path.is_empty() {
                map.insert(
                    "valuePath".into(),
                    Value::Array(value_path.iter().cloned().map(Value::String).collect()),
                );
            }
        }
        Value::Object(map)
    }
}

pub(crate) struct RenderNode {
    id: String,
    src_id: String,
    /// `srcId` as computed for `File.addRender` before the component-target
    /// fallback; `JSXVariable.srcId` keeps this value.
    instance_id: String,
    tag: String,
    dependencies: Vec<Dep>,
    is_dependency: bool,
    loc: LocFact,
    parent_id: Option<String>,
    render_index: u32,
    kind: String,
    child_ids: Vec<String>,
    /// Variable whose usage relations fill `dependencies[].valueId`
    /// (`File.addRender`'s `getDependenciesIds(variable.id, ...)`).
    owner_id: Option<String>,
    /// True when the analyser first mounted this render during `resolve()`,
    /// after usage relations were flushed. Renders that mount during the
    /// traversal itself never see those relations and keep `valueId` unset.
    deferred: bool,
}

/// A render node serialized on a variable (`render` / `children`).
#[napi(object)]
#[derive(Clone)]
pub struct RenderFact {
    pub id: String,
    #[napi(js_name = "srcId")]
    pub src_id: String,
    #[napi(js_name = "instanceId")]
    pub instance_id: String,
    pub tag: String,
    /// JSON array of `ComponentInfoRenderDependency`.
    pub dependencies_json: String,
    pub is_dependency: bool,
    pub loc: LocFact,
    pub parent_id: Option<String>,
    pub render_index: u32,
    pub kind: String,
    pub children: Vec<RenderFact>,
}

pub(crate) struct RenderData {
    nodes: Vec<RenderNode>,
    index: HashMap<String, usize>,
    roots: HashMap<usize, usize>,
    children: HashMap<usize, Vec<usize>>,
    /// `JSXVariable.srcId`, set by `File.addRender` when a render starts at
    /// the JSX variable's location.
    jsx_src: HashMap<usize, String>,
    jsx_src_usage: HashMap<usize, String>,
    /// `ComponentFileVarDependency` entries a JSX variable accumulates from
    /// `addJSXVariable` child linking and `JSXExpressionContainer` refs.
    jsx_deps: HashMap<usize, Vec<(String, String, Option<Vec<String>>)>>,
    /// Names bound by `.map`/loop callback parameters. Their `key={...}`
    /// values still resolve to class state, unlike a method parameter.
    map_param_names: HashSet<String>,
}

impl RenderData {
    pub(crate) fn root(&self, candidate: usize) -> Option<RenderFact> {
        self.roots.get(&candidate).map(|&index| self.fact(index))
    }

    pub(crate) fn jsx_src(&self, candidate: usize) -> Option<String> {
        self.jsx_src.get(&candidate).cloned()
    }

    pub(crate) fn jsx_src_usage(&self, candidate: usize) -> Option<String> {
        self.jsx_src_usage.get(&candidate).cloned()
    }

    pub(crate) fn jsx_deps(&self, candidate: usize) -> &[(String, String, Option<Vec<String>>)] {
        self.jsx_deps
            .get(&candidate)
            .map_or(&[], |dependencies| dependencies.as_slice())
    }

    pub(crate) fn children(&self, candidate: usize) -> Vec<RenderFact> {
        match self.children.get(&candidate) {
            Some(children) => children.iter().map(|&index| self.fact(index)).collect(),
            None => Vec::new(),
        }
    }

    /// Fills dependency ids `fill_dependency_ids` leaves unresolved, using
    /// variables that only exist after `compute_extras` (class states).
    pub(crate) fn resolve_missing_value_ids<F>(&mut self, resolve: F)
    where
        F: Fn(&str, LocFact) -> Option<String>,
    {
        for node in &mut self.nodes {
            let loc = node.loc;
            for dependency in &mut node.dependencies {
                if dependency.value_id.is_some() {
                    continue;
                }
                // `key={...}` attribute values are serialized without a
                // resolved id even when the expression names class state.
                if dependency.name == "key" && !node.deferred {
                    let map_param = dependency_lookup_name(dependency)
                        .is_some_and(|name| self.map_param_names.contains(name));
                    if !map_param {
                        continue;
                    }
                }
                if let Some(name) = dependency_lookup_name(dependency) {
                    if let Some(id) = resolve(name, loc) {
                        dependency.value_id = Some(id);
                    }
                }
            }
        }
    }

    /// Reproduce `File.addRender`'s `getDependenciesIds`: each render
    /// dependency gets the `valueId` of the usage relation that targets the
    /// owning variable, then falls back to the owning scope chain.
    pub(crate) fn fill_usage_value_ids(
        &mut self,
        arena: &VarArena,
        relations: &[crate::RelationFact],
    ) {
        let mut labels_by_owner: HashMap<&str, HashMap<String, &str>> = HashMap::new();
        for relation in relations {
            if !relation.kind.starts_with("usage-") {
                continue;
            }
            let Ok(data) = serde_json::from_str::<Value>(&relation.data_json) else {
                continue;
            };
            let mut labels: Vec<String> = Vec::new();
            if let Some(display) = data.get("displayLabel").and_then(Value::as_str) {
                labels.push(display.to_string());
                if let Some(base) = display.split(['.', '[', '?']).next() {
                    labels.push(base.to_string());
                }
            }
            if let Some(path) = data.get("accessPath").and_then(Value::as_array) {
                let parts: Vec<&str> = path.iter().filter_map(Value::as_str).collect();
                if !parts.is_empty() {
                    labels.push(parts.join("."));
                    labels.push(parts[parts.len() - 1].to_string());
                }
            }
            let map = labels_by_owner
                .entry(relation.to_id.as_str())
                .or_default();
            for label in labels {
                map.entry(label).or_insert(relation.from_id.as_str());
            }
        }

        let candidate_by_id: HashMap<&str, usize> = arena
            .ids
            .iter()
            .enumerate()
            .map(|(index, id)| (id.as_str(), index))
            .collect();
        let scope_lookup = |owner: &str, name: &str| -> Option<String> {
            let mut current = candidate_by_id.get(owner).copied();
            while let Some(index) = current {
                if matches!(arena.candidates[index].type_, "function" | "class") {
                    if let Some(scope) = arena.var_scope[index] {
                        if let Some(id) = arena.name_maps[scope].get(name) {
                            return Some(id.clone());
                        }
                        if let Some(&candidate) = arena.var_maps[scope].get(name) {
                            return Some(arena.ids[candidate].clone());
                        }
                    }
                }
                current = arena.scopes[arena.placement[index]].owner;
            }
            arena
                .name_maps
                .first()
                .and_then(|map| map.get(name))
                .cloned()
                .or_else(|| {
                    arena
                        .var_maps
                        .first()
                        .and_then(|map| map.get(name))
                        .map(|&candidate| arena.ids[candidate].clone())
                })
        };

        for node in &mut self.nodes {
            if !node.deferred {
                // Renders mounted during traversal still see relations emitted
                // before their loc. `getDependenciesIds` prefers the direct
                // label, but must not jump to a class state that is shadowed
                // by a nearer block binding.
                let Some(owner) = node.owner_id.as_deref() else {
                    continue;
                };
                let Some(labels) = labels_by_owner.get(owner) else {
                    continue;
                };
                for dependency in &mut node.dependencies {
                    if dependency.value_id.is_some() {
                        continue;
                    }
                    let Some(name) = dependency_lookup_name(dependency) else {
                        continue;
                    };
                    let Some(id) = labels.get(name) else {
                        continue;
                    };
                    let target = arena.ids.iter().enumerate().find(|(_, candidate_id)| {
                        *id == candidate_id.as_str()
                            || id.starts_with(&format!("{}:", candidate_id))
                    });
                    if let Some((index, _)) = target {
                        if arena.candidates[index].kind == "state" {
                            continue;
                        }
                        dependency.value_id = Some((*id).to_string());
                    }
                }
                continue;
            }
            let Some(owner) = node.owner_id.as_deref() else {
                continue;
            };
            let labels = labels_by_owner.get(owner);
            for dependency in &mut node.dependencies {
                let Some(name) = dependency_lookup_name(dependency) else {
                    continue;
                };
                if let Some(map) = labels {
                    if let Some(id) = map.get(name) {
                        let keep_existing = dependency
                            .value_id
                            .as_deref()
                            .is_some_and(|existing| {
                                existing.contains(":prop:")
                                    || (existing.contains(":state:")
                                        && id.contains(":state:"))
                            });
                        if !keep_existing {
                            dependency.value_id = Some((*id).to_string());
                        }
                        continue;
                    }
                }
                if dependency.value_id.is_some() {
                    continue;
                }
                // `File.getDependenciesIds` only reaches the scope fallback
                // when the owner is present in the root variable tree; block
                // hidden JSX variables have no `parent` and stop there.
                let named = dependency.value.get("refType").and_then(Value::as_str) == Some("named");
                let visible = named
                    && candidate_by_id
                        .get(owner)
                        .is_some_and(|&index| !crate::vars::hidden_from_variable_tree(arena, index));
                if visible {
                    if let Some(id) = scope_lookup(owner, &name) {
                        dependency.value_id = Some(id);
                    }
                }
            }
        }
    }

    /// Root render nodes that have no owning variable candidate. The analyser
    /// materializes one `JSXVariable` per such root (`jsx@line:column`), which
    /// is serialized only when it lives inside a block scope.
    pub(crate) fn anonymous_roots(&self) -> Vec<(LocFact, String, RenderFact)> {
        self.nodes
            .iter()
            .enumerate()
            .filter(|(_, node)| node.parent_id.is_none())
            .map(|(index, node)| (node.loc, node.instance_id.clone(), self.fact(index)))
            .collect()
    }

    fn fact(&self, index: usize) -> RenderFact {
        let node = &self.nodes[index];
        let dependencies: Vec<Value> = node.dependencies.iter().map(Dep::to_json).collect();
        RenderFact {
            id: node.id.clone(),
            src_id: node.src_id.clone(),
            instance_id: node.instance_id.clone(),
            tag: node.tag.clone(),
            dependencies_json: serde_json::to_string(&dependencies).unwrap_or_else(|_| "[]".into()),
            is_dependency: node.is_dependency,
            loc: node.loc,
            parent_id: node.parent_id.clone(),
            render_index: node.render_index,
            kind: node.kind.clone(),
            children: node
                .child_ids
                .iter()
                .filter_map(|id| self.index.get(id))
                .map(|&child| self.fact(child))
                .collect(),
        }
    }
}

/// The name a `ComponentInfoRenderDependency` resolves against the scope:
/// `ref` named names, else the root binding of a qualified ref.
fn dependency_lookup_name(dependency: &Dep) -> Option<&str> {
    let value = &dependency.value;
    if value.get("type").and_then(Value::as_str) != Some("ref") {
        return None;
    }
    match value.get("refType").and_then(Value::as_str) {
        Some("named") => value.get("name").and_then(Value::as_str),
        // Qualified refs resolve their root binding; the analyser looks up
        // `names[0]` against the scope.
        Some("qualified") => value
            .get("names")
            .and_then(Value::as_array)
            .and_then(|names| names.first())
            .and_then(Value::as_str),
        _ => None,
    }
}

struct Sim<'a> {
    path: &'a str,
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: HashMap<String, ImportEntry>,
    /// Local names whose import source resolves inside the workspace, supplied
    /// by the gate from the analyser's `PackageJson.isDependency`. `None` falls
    /// back to a source-shape heuristic for the standalone CLI.
    workspace_imports: Option<HashSet<String>>,
    workspace_exports: HashMap<String, String>,
    /// Component ids created by `memo`/`forwardRef`/`connect`: the analyser
    /// never attaches hook renders to those components' children maps.
    wrapped_components: HashSet<String>,
    /// Position of the event being dispatched; variables declared later are
    /// not in the analyser's maps yet, so they cannot resolve a render tag.
    traversal_loc: LocFact,
    /// Replay runs after the whole file is walked.
    replaying: bool,
    arena: &'a VarArena,
    jsx_stack: Vec<usize>,
    render_stack: Vec<String>,
    param_scopes: Vec<HashMap<String, Dep>>,
    map_param_names: HashSet<String>,
    nodes_out: Vec<RenderNode>,
    index: HashMap<String, usize>,
    roots: HashMap<usize, usize>,
    render_children: HashMap<usize, Vec<usize>>,
    candidate_children: HashMap<usize, Vec<usize>>,
    pending: Vec<PendingRender>,
    jsx_src: HashMap<usize, String>,
    jsx_src_usage: HashMap<usize, String>,
    jsx_deps: HashMap<usize, Vec<(String, String, Option<Vec<String>>)>>,
}

struct ImportEntry {
    source: String,
    type_: String,
}

/// A render whose insertion the analyser defers (`addResolveTask`): either the
/// tag's `srcId` is unresolved during traversal, or its parent render is not in
/// the render map yet. Deferred nodes are replayed at the end of the file, in
/// creation order, with kind `jsx` (the resolve task drops the original kind).
struct PendingRender {
    tag: String,
    deps: Vec<Dep>,
    loc: LocFact,
    /// Attribute renders keep their kind (the arrow visitor's resolve task
    /// stores it); every other deferred render replays as `jsx`.
    kind: String,
    parent: Option<String>,
    src_override: Option<String>,
}

#[derive(Clone, Copy)]
enum Action {
    JsxEnter(NodeId),
    JsxExit,
    FragmentEnter(NodeId),
    FragmentExit,
    ConditionalEnter(NodeId),
    ConditionalExit,
    LogicalEnter(NodeId),
    LogicalExit,
    MapEnter(NodeId),
    MapExit,
    AttributeEnter(NodeId),
    ChildEnter(NodeId),
    HookEnter(NodeId),
}

#[derive(Clone, Copy)]
struct Event {
    start: (u32, u32),
    end: (u32, u32),
    action: Action,
}

pub(crate) fn extract_render_model(
    path: &str,
    source: &str,
    lines: &Lines<'_>,
    nodes: &AstNodes<'_>,
    imports: &[crate::ImportFact],
    workspace_imports: Option<Vec<String>>,
    workspace_exports_json: Option<String>,
    arena: &VarArena,
) -> RenderData {
    let mut import_map = HashMap::new();
    for import in imports {
        for specifier in &import.specifiers {
            import_map.insert(
                specifier.local_name.clone(),
                ImportEntry {
                    source: import.source.clone(),
                    type_: specifier.type_.clone(),
                },
            );
        }
    }

    let mut wrapped_components: HashSet<String> = HashSet::new();
    for (_, node) in nodes.iter_enumerated() {
        let AstKind::VariableDeclarator(declarator) = node.kind() else {
            continue;
        };
        let Some(init) = &declarator.init else {
            continue;
        };
        let Expression::CallExpression(call) = init else {
            continue;
        };
        let Some(name) = crate::callee_name(&call.callee) else {
            continue;
        };
        if !matches!(name.as_str(), "memo" | "forwardRef" | "connect") {
            continue;
        }
        let loc = lines.loc(declarator.id.span().start);
        if let Some(candidate) = arena.loc_map.get(&(loc.line, loc.column)) {
            if arena.candidates[*candidate].kind == "component" {
                wrapped_components.insert(arena.ids[*candidate].clone());
            }
        }
    }

    let mut sim = Sim {
        path,
        source,
        lines,
        nodes,
        imports: import_map,
        workspace_imports: workspace_imports.map(|names| names.into_iter().collect()),
        workspace_exports: workspace_exports_json
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default(),
        wrapped_components,
        traversal_loc: LocFact { line: 0, column: 0 },
        replaying: false,
        arena,
        jsx_stack: Vec::new(),
        render_stack: Vec::new(),
        param_scopes: Vec::new(),
        map_param_names: HashSet::new(),
        nodes_out: Vec::new(),
        index: HashMap::new(),
        roots: HashMap::new(),
        render_children: HashMap::new(),
        candidate_children: HashMap::new(),
        pending: Vec::new(),
        jsx_src: HashMap::new(),
        jsx_src_usage: HashMap::new(),
        jsx_deps: HashMap::new(),
    };
    for node in nodes.iter() {
        let AstKind::CallExpression(call) = node.kind() else {
            continue;
        };
        let Some(argument) = call.arguments.first() else {
            continue;
        };
        let params = match argument {
            Argument::ArrowFunctionExpression(callback) => Some(&callback.params),
            Argument::FunctionExpression(callback) => Some(&callback.params),
            _ => None,
        };
        if let Some(params) = params {
            if let Some(param) = params.items.first() {
                binding_names(&param.pattern, &mut sim.map_param_names);
            }
        }
    }

    let mut enters: Vec<Event> = Vec::new();
    let mut exits: Vec<Event> = Vec::new();
    for (node_id, node) in nodes.iter_enumerated() {
        let span = node.kind().span();
        let start = sim.loc(span.start);
        let end = sim.loc(span.end);
        let key = (start.line, start.column);
        let end_key = (end.line, end.column);
        let mut push = |action: Action, exit_action: Option<Action>| {
            enters.push(Event {
                start: key,
                end: end_key,
                action,
            });
            if let Some(action) = exit_action {
                exits.push(Event {
                    start: key,
                    end: end_key,
                    action,
                });
            }
        };
        match node.kind() {
            AstKind::JSXElement(_) => push(Action::JsxEnter(node_id), Some(Action::JsxExit)),
            AstKind::JSXFragment(_) => {
                push(Action::FragmentEnter(node_id), Some(Action::FragmentExit))
            }
            AstKind::JSXExpressionContainer(_) => {
                push(Action::ChildEnter(node_id), None);
            }
            AstKind::ConditionalExpression(_) => {
                if sim.parent_is_expression_container(node_id) {
                    push(
                        Action::ConditionalEnter(node_id),
                        Some(Action::ConditionalExit),
                    );
                }
            }
            AstKind::LogicalExpression(_) => {
                if sim.parent_is_expression_container(node_id) {
                    push(Action::LogicalEnter(node_id), Some(Action::LogicalExit));
                }
            }
            AstKind::CallExpression(_) => {
                if sim.parent_is_expression_container(node_id) && sim.is_map_call(node_id) {
                    push(Action::MapEnter(node_id), Some(Action::MapExit));
                } else if sim.is_hook_call(node_id) {
                    push(Action::HookEnter(node_id), None);
                }
            }
            AstKind::ArrowFunctionExpression(_) => {
                if sim.is_attribute_arrow(node_id) {
                    push(Action::AttributeEnter(node_id), None);
                }
            }
            _ => {}
        }
    }

    enters.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    exits.sort_by(|a, b| {
        a.end
            .cmp(&b.end)
            .then(b.start.cmp(&a.start))
            .then(a.start.cmp(&b.start))
    });

    let (mut enter_index, mut exit_index) = (0usize, 0usize);
    while enter_index < enters.len() || exit_index < exits.len() {
        let take_exit = match (enters.get(enter_index), exits.get(exit_index)) {
            (Some(enter), Some(exit)) => exit.end <= enter.start,
            (Some(_), None) => false,
            (None, Some(_)) => true,
            (None, None) => break,
        };
        if take_exit {
            sim.exit_event(exits[exit_index]);
            exit_index += 1;
        } else {
            sim.enter_event(enters[enter_index]);
            enter_index += 1;
        }
    }

    sim.replay_pending();
    sim.propagate_deferred();
    sim.fill_dependency_ids();

    for (parent, children) in &sim.render_children {
        sim.nodes_out[*parent].child_ids = children
            .iter()
            .map(|&child| sim.nodes_out[child].instance_id.clone())
            .collect();
    }

    RenderData {
        nodes: sim.nodes_out,
        index: sim.index,
        roots: sim.roots,
        children: sim.candidate_children,
        jsx_src: sim.jsx_src,
        jsx_src_usage: sim.jsx_src_usage,
        jsx_deps: sim.jsx_deps,
        map_param_names: sim.map_param_names,
    }
}

/// Standalone printer for the variable model: `getExpressionData` and the
/// Babel-style payload printer only read the source text, so a scratch `Sim`
/// with no render state is enough.
fn scratch_sim<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
) -> Sim<'a> {
    let mut import_map = HashMap::new();
    for import in imports {
        for specifier in &import.specifiers {
            import_map.insert(
                specifier.local_name.clone(),
                ImportEntry {
                    source: import.source.clone(),
                    type_: specifier.type_.clone(),
                },
            );
        }
    }
    Sim {
        path: "",
        source,
        lines,
        nodes,
        imports: import_map,
        workspace_imports: None,
        workspace_exports: HashMap::new(),
        wrapped_components: HashSet::new(),
        traversal_loc: LocFact { line: 0, column: 0 },
        replaying: true,
        arena,
        jsx_stack: Vec::new(),
        render_stack: Vec::new(),
        param_scopes: Vec::new(),
        map_param_names: HashSet::new(),
        nodes_out: Vec::new(),
        index: HashMap::new(),
        roots: HashMap::new(),
        render_children: HashMap::new(),
        candidate_children: HashMap::new(),
        pending: Vec::new(),
        jsx_src: HashMap::new(),
        jsx_src_usage: HashMap::new(),
        jsx_deps: HashMap::new(),
    }
}

/// `JSON.stringify` drops the fraction of integral numbers, so `250.0` has to
/// serialize as `250` for hashes and serialized defaults.
fn json_number(value: f64) -> serde_json::Value {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        serde_json::Value::from(value as i64)
    } else {
        serde_json::Value::from(value)
    }
}

pub(crate) fn expression_data_for<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    expression: &Expression<'_>,
) -> Option<Value> {
    scratch_sim(source, lines, nodes, imports, arena).expression_data(expression)
}

pub(crate) fn print_expression_for<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    expression: &Expression<'_>,
) -> String {
    scratch_sim(source, lines, nodes, imports, arena).print_expression(expression, 0)
}

/// Babel-generator formatting for a bare expression (pattern defaults, JSX
/// attribute values) where no variable model exists yet.
pub(crate) fn print_expression_at<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    expression: &Expression<'_>,
    indent: usize,
) -> String {
    let arena = crate::vars::empty_arena();
    scratch_sim(source, lines, nodes, &[], &arena).print_expression(expression, indent)
}

pub(crate) fn print_type_for<'a>(
    source: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    imports: &'a [crate::ImportFact],
    arena: &'a VarArena,
    type_: &TSType<'_>,
) -> String {
    scratch_sim(source, lines, nodes, imports, arena).print_type(type_, 0)
}

impl<'a> Sim<'a> {
    fn loc(&self, offset: u32) -> LocFact {
        self.lines.loc(offset)
    }

    fn parent_is_expression_container(&self, node_id: NodeId) -> bool {
        let mut current = node_id;
        for _ in 0..8 {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                return false;
            }
            current = parent;
            match self.nodes.get_node(current).kind() {
                AstKind::ParenthesizedExpression(_) => continue,
                AstKind::JSXExpressionContainer(_) => return true,
                _ => return false,
            }
        }
        false
    }

    fn is_map_call(&self, node_id: NodeId) -> bool {
        let AstKind::CallExpression(call) = self.nodes.get_node(node_id).kind() else {
            return false;
        };
        let Expression::StaticMemberExpression(member) = &call.callee else {
            return false;
        };
        member.property.name == "map"
    }

    fn is_hook_call(&self, node_id: NodeId) -> bool {
        let AstKind::CallExpression(call) = self.nodes.get_node(node_id).kind() else {
            return false;
        };
        let Expression::Identifier(identifier) = &call.callee else {
            return false;
        };
        let name = identifier.name.as_str();
        if !name.starts_with("use") {
            return false;
        }
        // `comAddHook` returns early when the hook resolves to the `react`
        // package; those calls create no render.
        !matches!(
            self.imports.get(name),
            Some(entry) if entry.source == "react"
        )
    }

    fn hook_enter(&mut self, node_id: NodeId) {
        let AstKind::CallExpression(call) = self.nodes.get_node(node_id).kind() else {
            return;
        };
        let Expression::Identifier(identifier) = &call.callee else {
            return;
        };
        let tag = identifier.name.as_str().to_string();
        let Some(entry) = self.imports.get(&tag) else {
            // `comAddHook` needs a resolvable import; a local `useX` helper
            // without one never produces a render.
            return;
        };
        let source = entry.source.clone();
        let loc = self.loc(call.span.start);
        let Some(component) = self
            .deepest_variable(loc)
            .and_then(|candidate| self.nearest_component(candidate))
        else {
            return;
        };
        if self.wrapped_components.contains(&self.arena.ids[component]) {
            return;
        }
        let dependency = match &self.workspace_imports {
            Some(workspace) => !workspace.contains(&tag),
            None => is_dependency_source(&source),
        };
        if dependency {
            self.add_render(&tag, Vec::new(), loc, "hook");
        } else {
            // `comAddHook` defers unresolved workspace hooks to `resolve()`.
            self.pending.push(PendingRender {
                tag,
                deps: Vec::new(),
                loc,
                kind: "hook".to_string(),
                parent: None,
                src_override: None,
            });
        }
    }

    /// `JSXExpressionContainer` adds a render for a child expression that is a
    /// JSX/component variable (`{items}`), at the container's start.
    fn child_enter(&mut self, node_id: NodeId) {
        if self.jsx_stack.is_empty() {
            return;
        }
        let AstKind::JSXExpressionContainer(container) = self.nodes.get_node(node_id).kind() else {
            return;
        };
        let Some(expression) = container.expression.as_expression() else {
            return;
        };
        let loc = self.loc(container.span.start);
        let mut dependencies = Vec::new();
        self.extract_dependencies(expression, "child", &mut dependencies);
        if let Some(&jsx) = self.jsx_stack.last() {
            // `JSXExpressionContainer` records every extracted dependency on the
            // enclosing JSX variable (`addVariableDependency`).
            for dependency in &dependencies {
                let (id, name, path) = if let Some(value_id) = &dependency.value_id {
                    (
                        value_id.clone(),
                        dependency.name.clone(),
                        dependency.value_path.clone(),
                    )
                } else {
                    let value = &dependency.value;
                    if value.get("type").and_then(|v| v.as_str()) != Some("ref")
                        || value.get("refType").and_then(|v| v.as_str()) != Some("named")
                    {
                        continue;
                    }
                    let Some(name) = value.get("name").and_then(|v| v.as_str()) else {
                        continue;
                    };
                    (hash::id(&[name]), name.to_string(), None)
                };
                self.add_jsx_dependency(jsx, id, name, path);
            }
        }
        for dependency in &dependencies {
            if dependency.value_id.is_some() {
                continue;
            }
            let value = &dependency.value;
            if value.get("type").and_then(|v| v.as_str()) != Some("ref")
                || value.get("refType").and_then(|v| v.as_str()) != Some("named")
            {
                continue;
            }
            let Some(name) = value.get("name").and_then(|v| v.as_str()) else {
                continue;
            };
            // `JSXElement.ts` first looks the name up in the enclosing
            // function's own var map, then falls back to the file-wide lookup.
            // The fallback only accepts component variables: JSX variables are
            // still typed "data" while rendering, so `isJSXVariable` is false.
            let mut candidate = self.lookup_candidate(name, loc);
            let fallback = |sim: &Sim<'a>| {
                sim.arena.var_maps[0].get(name).copied().filter(|&index| {
                    sim.visible(index) && sim.arena.candidates[index].kind == "component"
                })
            };
            if candidate.is_none() {
                candidate = fallback(self);
            }
            // A shadowing local that is not a component does not stop
            // `File.getVariableID` from finding the file-level component.
            if candidate.is_none_or(|index| self.arena.candidates[index].kind != "component") {
                candidate = fallback(self);
            }
            let Some(candidate) = candidate else {
                continue;
            };
            if !self.visible(candidate) || self.arena.candidates[candidate].kind != "component" {
                continue;
            }
            let parent = self.current_render();
            self.add_render_with_parent(name, Vec::new(), loc, "jsx", parent);
        }
    }

    fn lookup_candidate(&self, name: &str, loc: LocFact) -> Option<usize> {
        let mut scope = self
            .deepest_variable(loc)
            .and_then(|candidate| self.arena.var_scope[candidate])
            .unwrap_or(0);
        loop {
            if let Some(&candidate) = self.arena.var_maps[scope].get(name) {
                if self.visible(candidate) {
                    return Some(candidate);
                }
                return None;
            }
            scope = self.arena.scopes[scope].parent?;
        }
    }

    fn lookup_name_id_for(
        &self,
        name: &str,
        _loc: LocFact,
        owner: Option<usize>,
        visible: bool,
    ) -> Option<String> {
        let mut current = owner;
        while let Some(index) = current {
            if let Some(scope) = self.arena.var_scope[index] {
                if let Some(id) = self.lookup_name_id_in_scope(name, scope, visible) {
                    return Some(id);
                }
            }
            current = self.arena.scopes[self.arena.placement[index]].owner;
        }
        self.lookup_name_id_in_scope(name, 0, visible)
    }

    fn lookup_name_id_in_scope(
        &self,
        name: &str,
        mut scope: usize,
        visible: bool,
    ) -> Option<String> {
        loop {
            if let Some(id) = self.arena.name_maps[scope].get(name) {
                if !visible {
                    return Some(id.clone());
                }
                if let Some(&candidate) = self.arena.var_maps[scope].get(name) {
                    if self.visible(candidate) {
                        return Some(id.clone());
                    }
                }
                return None;
            }
            scope = self.arena.scopes[scope].parent?;
        }
    }

    /// `File.getDependenciesIds`: a named ref resolves to an owned variable's
    /// id once the whole file is known.
    fn fill_dependency_ids(&mut self) {
        let mut resolved: Vec<Vec<Option<String>>> = Vec::with_capacity(self.nodes_out.len());
        for node in &self.nodes_out {
            let loc = node.loc;
            let mut row = Vec::with_capacity(node.dependencies.len());
            for dependency in &node.dependencies {
                if dependency.value_id.is_some() {
                    row.push(None);
                    continue;
                }
                let Some(lookup_name) = dependency_lookup_name(dependency) else {
                    row.push(None);
                    continue;
                };
                let owner_index = node
                    .owner_id
                    .as_deref()
                    .and_then(|owner| {
                        self.arena
                            .ids
                            .iter()
                            .position(|id| id == owner)
                    });
                let resolved_id = self.lookup_name_id_for(
                    lookup_name,
                    loc,
                    owner_index,
                    !node.deferred,
                );
                let resolved_id = resolved_id.filter(|id| {
                    self.arena.candidates.iter().enumerate().any(|(index, candidate)| {
                        // Pattern bindings register `id:path` names for the
                        // owning variable, so accept its derived ids too.
                        let matches = self.arena.ids[index] == *id
                            || id.starts_with(&format!("{}:", self.arena.ids[index]));
                        // A render mounted during traversal cannot see a
                        // variable declared later in the file. Deferred
                        // renders are mounted from `resolve()`, after the
                        // whole file exists, so they can.
                        matches
                            && (node.deferred
                                || (candidate.loc.line, candidate.loc.column)
                                    <= (node.loc.line, node.loc.column))
                    })
                });
                row.push(resolved_id);
            }
            resolved.push(row);
        }
        for (node, row) in self.nodes_out.iter_mut().zip(resolved) {
            for (dependency, id) in node.dependencies.iter_mut().zip(row) {
                if let Some(id) = id {
                    dependency.value_id = Some(id);
                }
            }
        }
    }

    fn is_attribute_arrow(&self, node_id: NodeId) -> bool {
        let container = self.nodes.parent_id(node_id);
        if container == node_id
            || !matches!(
                self.nodes.get_node(container).kind(),
                AstKind::JSXExpressionContainer(_)
            )
        {
            return false;
        }
        let attribute = self.nodes.parent_id(container);
        attribute != container
            && matches!(
                self.nodes.get_node(attribute).kind(),
                AstKind::JSXAttribute(_)
            )
    }

    fn current_render(&self) -> Option<String> {
        self.render_stack.last().cloned()
    }

    fn enter_event(&mut self, event: Event) {
        self.traversal_loc = LocFact {
            line: event.start.0,
            column: event.start.1,
        };
        match event.action {
            Action::JsxEnter(node_id) => self.jsx_enter(node_id),
            Action::JsxExit => {
                self.jsx_stack.pop();
                self.render_stack.pop();
            }
            Action::FragmentEnter(node_id) => self.fragment_enter(node_id),
            Action::FragmentExit => {
                self.jsx_stack.pop();
                self.render_stack.pop();
            }
            Action::ConditionalEnter(node_id) => {
                let loc = self.loc(self.nodes.get_node(node_id).kind().span().start);
                let instance = self.add_render("Ternary", Vec::new(), loc, "ternary");
                self.render_stack.push(instance);
            }
            Action::ConditionalExit => {
                self.render_stack.pop();
            }
            Action::LogicalEnter(node_id) => {
                let kind = match self.nodes.get_node(node_id).kind() {
                    AstKind::LogicalExpression(expression)
                        if matches!(expression.operator, LogicalOperator::And) =>
                    {
                        "ShortCircuit"
                    }
                    _ => "Logical",
                };
                let loc = self.loc(self.nodes.get_node(node_id).kind().span().start);
                let instance = self.add_render(kind, Vec::new(), loc, "expression");
                self.render_stack.push(instance);
            }
            Action::LogicalExit => {
                self.render_stack.pop();
            }
            Action::MapEnter(node_id) => {
                let AstKind::CallExpression(call) = self.nodes.get_node(node_id).kind() else {
                    return;
                };
                let loc = self.loc(call.span.start);
                let origin = self.resolve_origin(call);
                let instance =
                    self.add_render("Loop", origin.clone().into_iter().collect(), loc, "loop");
                self.render_stack.push(instance);
                let mut scope = HashMap::new();
                let binding_origin = origin.clone().unwrap_or_else(|| Dep {
                    id: String::new(),
                    name: String::new(),
                    value: json!({"type": "ref", "refType": "named", "name": ""}),
                    value_id: None,
                    value_path: None,
                });
                if let Some(Argument::ArrowFunctionExpression(callback)) = call.arguments.first() {
                    if let Some(param) = callback.params.items.first() {
                        self.bind_map_pattern(
                            &param.pattern,
                            &binding_origin,
                            &mut Vec::new(),
                            &mut scope,
                        );
                    }
                } else if let Some(Argument::FunctionExpression(callback)) = call.arguments.first()
                {
                    if let Some(param) = callback.params.items.first() {
                        self.bind_map_pattern(
                            &param.pattern,
                            &binding_origin,
                            &mut Vec::new(),
                            &mut scope,
                        );
                    }
                }
                self.map_param_names.extend(scope.keys().cloned());
                self.param_scopes.push(scope);
            }
            Action::MapExit => {
                self.param_scopes.pop();
                self.render_stack.pop();
            }
            Action::AttributeEnter(node_id) => self.attribute_enter(node_id),
            Action::ChildEnter(node_id) => self.child_enter(node_id),
            Action::HookEnter(node_id) => self.hook_enter(node_id),
        }
    }

    fn exit_event(&mut self, event: Event) {
        match event.action {
            Action::JsxExit => {
                self.jsx_stack.pop();
                self.render_stack.pop();
            }
            Action::FragmentExit => {
                self.jsx_stack.pop();
                self.render_stack.pop();
            }
            Action::ConditionalExit | Action::LogicalExit => {
                self.render_stack.pop();
            }
            Action::MapExit => {
                self.param_scopes.pop();
                self.render_stack.pop();
            }
            _ => {}
        }
    }

    fn jsx_candidate(&self, loc: LocFact) -> Option<usize> {
        self.arena
            .loc_map
            .get(&(loc.line, loc.column))
            .copied()
            .filter(|&index| {
                let candidate = &self.arena.candidates[index];
                candidate.type_ == "jsx"
            })
    }

    /// `ComponentFileVarDependency` object keyed by id: the last entry wins.
    fn add_jsx_dependency(
        &mut self,
        jsx: usize,
        id: String,
        name: String,
        value_path: Option<Vec<String>>,
    ) {
        let dependencies = self.jsx_deps.entry(jsx).or_default();
        if let Some(existing) = dependencies.iter_mut().find(|(key, _, _)| *key == id) {
            existing.1 = name;
            if value_path.is_some() {
                existing.2 = value_path;
            }
        } else {
            dependencies.push((id, name, value_path));
        }
    }

    fn jsx_enter(&mut self, node_id: NodeId) {
        let AstKind::JSXElement(element) = self.nodes.get_node(node_id).kind() else {
            return;
        };
        let opening_span = element.opening_element.span;
        let (tag, member_deps) = match &element.opening_element.name {
            JSXElementName::Identifier(identifier) => (identifier.name.to_string(), Vec::new()),
            JSXElementName::IdentifierReference(identifier) => {
                (identifier.name.to_string(), Vec::new())
            }
            JSXElementName::NamespacedName(name) => (
                format!("{}:{}", name.namespace.name, name.name.name),
                Vec::new(),
            ),
            JSXElementName::MemberExpression(member) => {
                let tag = self.slice(member.span).to_string();
                let names = self.jsx_member_names(member);
                let base_name = names.first().cloned().unwrap_or_default();
                let mut deps = Vec::new();
                if let Some(base_id) = self.get_variable_id(&base_name) {
                    deps.push(Dep {
                        id: base_id,
                        name: base_name,
                        value: json!({"type": "ref", "refType": "qualified", "names": names}),
                        value_id: None,
                        value_path: None,
                    });
                }
                (tag, deps)
            }
            JSXElementName::ThisExpression(_) => ("this".to_string(), Vec::new()),
        };
        if tag.is_empty() {
            return;
        }
        let _ = opening_span;
        let loc = self.loc(element.span.start);

        let mut dependencies = Vec::new();
        for attribute in &element.opening_element.attributes {
            match attribute {
                JSXAttributeItem::Attribute(attribute) => {
                    let JSXAttributeName::Identifier(name) = &attribute.name else {
                        continue;
                    };
                    let attribute_name = name.name.to_string();
                    match &attribute.value {
                        Some(JSXAttributeValue::ExpressionContainer(container)) => {
                            if let Some(expression) = container.expression.as_expression() {
                                self.extract_dependencies(
                                    expression,
                                    &attribute_name,
                                    &mut dependencies,
                                );
                            }
                        }
                        Some(JSXAttributeValue::StringLiteral(literal)) => {
                            dependencies.push(Dep {
                                id: hash::id(&[&attribute_name]),
                                name: attribute_name.clone(),
                                value: json!({
                                    "type": "literal-type",
                                    "literal": {"type": "string", "value": literal.value.as_str().unwrap_or("")}
                                }),
                                value_id: None,
                                value_path: None,
                            });
                        }
                        _ => {}
                    }
                }
                JSXAttributeItem::SpreadAttribute(spread) => {
                    self.extract_dependencies(&spread.argument, "...", &mut dependencies);
                }
            }
        }
        dependencies.splice(0..0, member_deps);

        let candidate = self.jsx_candidate(loc);
        if let (Some(parent_jsx), Some(jsx)) = (self.jsx_stack.last().copied(), candidate) {
            // `ComponentDB.addJSXVariable` links the enclosing JSX variable to
            // the variable it just created.
            let id = self.arena.ids[jsx].clone();
            let name = self.arena.candidates[jsx].name.clone();
            self.add_jsx_dependency(parent_jsx, id, name, None);
        }
        if let Some(index) = candidate {
            self.jsx_stack.push(index);
        }
        let parent = self.current_render();
        let instance = self.add_render_with_parent(&tag, dependencies, loc, "jsx", parent);
        self.render_stack.push(instance);
    }

    fn fragment_enter(&mut self, node_id: NodeId) {
        let AstKind::JSXFragment(fragment) = self.nodes.get_node(node_id).kind() else {
            return;
        };
        let loc = self.loc(fragment.span.start);
        let candidate = self.jsx_candidate(loc);
        if let (Some(parent_jsx), Some(jsx)) = (self.jsx_stack.last().copied(), candidate) {
            let id = self.arena.ids[jsx].clone();
            let name = self.arena.candidates[jsx].name.clone();
            self.add_jsx_dependency(parent_jsx, id, name, None);
        }
        if let Some(index) = candidate {
            self.jsx_stack.push(index);
        }
        let parent = self.current_render();
        let instance = self.add_render_with_parent("Fragment", Vec::new(), loc, "jsx", parent);
        self.render_stack.push(instance);
    }

    fn attribute_enter(&mut self, node_id: NodeId) {
        let container = self.nodes.parent_id(node_id);
        if container == node_id {
            return;
        }
        let attribute_node = self.nodes.parent_id(container);
        if attribute_node == container {
            return;
        }
        let AstKind::JSXAttribute(attribute) = self.nodes.get_node(attribute_node).kind() else {
            return;
        };
        let JSXAttributeName::Identifier(name) = &attribute.name else {
            return;
        };
        let Some(parent) = self.current_render() else {
            return;
        };
        let name = name.name.to_string();
        let loc = self.loc(attribute.name.span().start);
        let src_id = hash::id(&[self.path, &format!("{}@{}:{}", name, loc.line, loc.column)]);
        self.add_render_with_override(
            &name,
            Vec::new(),
            loc,
            "attribute",
            Some(parent),
            Some(src_id),
        );
    }

    fn add_render(&mut self, tag: &str, deps: Vec<Dep>, loc: LocFact, kind: &str) -> String {
        let parent = self.current_render();
        self.add_render_with_parent(tag, deps, loc, kind, parent)
    }

    fn add_render_with_parent(
        &mut self,
        tag: &str,
        deps: Vec<Dep>,
        loc: LocFact,
        kind: &str,
        parent: Option<String>,
    ) -> String {
        self.add_render_with_override(tag, deps, loc, kind, parent, None)
    }

    fn add_render_with_override(
        &mut self,
        tag: &str,
        deps: Vec<Dep>,
        loc: LocFact,
        kind: &str,
        parent: Option<String>,
        src_override: Option<String>,
    ) -> String {
        self.mount_render(tag, deps, loc, kind, parent, src_override, false)
    }

    /// Insert one render. `allow_fallback` is true while replaying deferred
    /// renders: only then is an unresolved uppercase tag replaced with
    /// `unresolved:<tag>`; during traversal such a render is queued instead.
    fn mount_render(
        &mut self,
        tag: &str,
        deps: Vec<Dep>,
        loc: LocFact,
        kind: &str,
        parent: Option<String>,
        src_override: Option<String>,
        allow_fallback: bool,
    ) -> String {
        let instance_id = hash::id(&[&format!(
            "{}-{}-{}-{}",
            self.path, tag, loc.line, loc.column
        )]);
        let (src, is_dependency) =
            self.resolve_src(tag, loc, kind, src_override.clone(), allow_fallback);
        if !allow_fallback {
            if let (Some(jsx), Some(resolved)) = (self.jsx_candidate(loc), src.as_ref()) {
                if !resolved.is_empty() {
                    // The JS analyser stores srcId on the JSX variable while
                    // traversing, even when the render itself is deferred until
                    // its parent resolves.
                    self.jsx_src_usage.insert(jsx, resolved.clone());
                    if tag.contains('.') {
                        self.jsx_src_usage.insert(jsx, crate::hash::id(&[tag]));
                    }
                }
            }
        }
        let parent_ready = parent
            .as_ref()
            .map_or(true, |parent| self.index.contains_key(parent));
        if !allow_fallback && (src.is_none() || !parent_ready) {
            let replay_kind = if kind == "attribute" {
                "attribute"
            } else {
                "jsx"
            };
            self.pending.push(PendingRender {
                tag: tag.to_string(),
                deps,
                loc,
                kind: replay_kind.to_string(),
                parent,
                src_override: if kind == "attribute" {
                    src_override.clone()
                } else {
                    None
                },
            });
            return instance_id;
        }

        let mut src_id = src.unwrap_or_default();
        if allow_fallback && src_id.is_empty() && is_component_target(tag, kind) && !tag.is_empty()
        {
            src_id = format!("unresolved:{tag}");
        }
        if let Some(jsx) = self.jsx_candidate(loc) {
            if !src_id.is_empty() {
                self.jsx_src.insert(jsx, src_id.clone());
                if tag.contains('.') {
                    self.jsx_src_usage.insert(jsx, crate::hash::id(&[tag]));
                }
            }
        }
        if let Some(&existing) = self.index.get(&instance_id) {
            let existing_kind = self.nodes_out[existing].kind.clone();
            let effective_kind = if existing_kind != "jsx" && kind == "jsx" {
                existing_kind
            } else {
                kind.to_string()
            };
            let existing_src = self.nodes_out[existing].src_id.clone();
            let is_dependency = is_dependency || self.nodes_out[existing].is_dependency;
            let effective_parent = parent.or_else(|| self.nodes_out[existing].parent_id.clone());
            let render_index = self.nodes_out[existing].render_index;
            self.nodes_out[existing].src_id = if is_component_target(tag, &effective_kind) {
                if !src_id.is_empty() {
                    src_id
                } else {
                    existing_src
                }
            } else {
                instance_id.clone()
            };
            self.nodes_out[existing].dependencies = deps;
            self.nodes_out[existing].is_dependency = is_dependency;
            self.nodes_out[existing].parent_id = effective_parent;
            self.nodes_out[existing].render_index = render_index;
            self.nodes_out[existing].kind = effective_kind;
            return instance_id;
        }

        let effective_kind = kind.to_string();
        let final_src = if is_component_target(tag, &effective_kind) {
            src_id
        } else {
            instance_id.clone()
        };
        let render_index = match &parent {
            Some(parent_id) => {
                if let Some(&parent) = self.index.get(parent_id) {
                    let children = self.render_children.entry(parent).or_default();
                    let index = children.len() as u32;
                    children.push(self.nodes_out.len());
                    index
                } else {
                    0
                }
            }
            None => 0,
        };
        // `File.addRender` uses the JSX variable found at the render's own
        // location; only when there is none does it fall back to the parent
        // render's variable. That matters for dependency value ids because
        // usage relations target the innermost JSX variable.
        let parent_node = parent
            .as_ref()
            .and_then(|parent| self.index.get(parent))
            .map(|&parent_index| parent_index);
        let parent_owner = parent_node.and_then(|parent_index| {
            self.nodes_out[parent_index].owner_id.clone()
        });
        let own_deferred = self.is_deferred_render(tag, kind, is_dependency);
        let deferred = own_deferred
            || parent_node.is_some_and(|parent_index| self.nodes_out[parent_index].deferred);
        let owner_id = if kind == "hook" {
            base_function_at(self.arena, loc)
        } else {
            self.jsx_candidate(loc)
                .or_else(|| base_function_at(self.arena, loc))
        }
        .map(|candidate| self.arena.ids[candidate].clone())
            .or_else(|| {
                // `File.addRender` only fills dependency value ids when a
                // variable owns the render; root renders with no variable are
                // stored as blocked anonymous JSX vars without value ids.
                if parent.is_some() {
                    parent_owner
                } else {
                    None
                }
            });
        let index = self.nodes_out.len();
        self.nodes_out.push(RenderNode {
            id: instance_id.clone(),
            src_id: final_src,
            instance_id: instance_id.clone(),
            tag: tag.to_string(),
            dependencies: deps,
            is_dependency,
            loc,
            parent_id: parent.clone(),
            render_index,
            kind: effective_kind,
            child_ids: Vec::new(),
            owner_id,
            deferred,
        });
        self.index.insert(instance_id.clone(), index);
        if parent.is_none() {
            let jsx = self.jsx_candidate(loc);
            let variable = jsx.or_else(|| self.deepest_variable(loc));
            let blocked = variable.and_then(|candidate| self.block_scope_owner(candidate));
            let target = match (blocked, variable) {
                // A render inside a block scope attaches to that scope's own
                // variable in the analyser, so it never reaches the component
                // children map that `fileData.var` exposes.
                (Some(owner), _) => Some(owner),
                (None, Some(candidate)) => self.nearest_component(candidate).or(Some(candidate)),
                (None, None) => None,
            };
            if let Some(target) = target {
                if let Some(jsx) = jsx {
                    self.roots.entry(jsx).or_insert(index);
                }
                let map = self.candidate_children.entry(target).or_default();
                self.nodes_out[index].render_index = map.len() as u32;
                map.push(index);
            }
        }
        instance_id
    }

    /// Whether `comAddRender` found the target during traversal. Component
    /// tags that only resolve during `resolve()` (workspace imports and
    /// unresolved project imports), or that sit under such a parent, are
    /// mounted only after usage relations have been flushed.
    fn is_deferred_render(&self, tag: &str, kind: &str, is_dependency: bool) -> bool {
        if kind == "hook" {
            return false;
        }
        if tag == "Fragment" || kind == "loop" {
            return false;
        }
        let first = tag.chars().next().unwrap_or('a');
        if first.is_lowercase() || tag.contains('.') {
            return false;
        }
        if is_dependency {
            return false;
        }
        if self.get_variable_id(tag).is_some() {
            return false;
        }
        match self.imports.get(tag) {
            Some(entry) => match &self.workspace_imports {
                Some(workspace) => workspace.contains(tag),
                None => !is_dependency_source(&entry.source),
            },
            None => true,
        }
    }

    fn resolve_src(
        &self,
        tag: &str,
        loc: LocFact,
        kind: &str,
        src_override: Option<String>,
        replay: bool,
    ) -> (Option<String>, bool) {
        if let Some(src) = src_override {
            return (Some(src), false);
        }
        let mut src_id = String::new();
        let mut is_dependency = false;
        if kind == "hook" {
            // `comAddHook` only emits the render when `_getExportId` resolved
            // the hook during resolve(); a workspace barrel that did not
            // resolve, or a local hook with no import, produces no render.
            let Some(entry) = self.imports.get(tag) else {
                return (None, false);
            };
            if entry.source == "react" {
                return (None, false);
            }
            let dependency = match &self.workspace_imports {
                Some(workspace) => !workspace.contains(tag),
                None => is_dependency_source(&entry.source),
            };
            if dependency {
                return (Some(tag.to_string()), true);
            }
            return if self.workspace_exports.contains_key(tag) {
                (Some(tag.to_string()), false)
            } else {
                (None, false)
            };
        }
        if tag == "Fragment" || kind == "loop" {
            src_id = format!("{}:{}:{}:{}", self.path, tag, loc.line, loc.column);
        } else {
            if let Some(variable) = self.deepest_variable(loc) {
                // `File.addRender` only searches a local scope when the
                // deepest variable at the loc is a base function or class;
                // a JSX/arrow-local binding is not resolved for the tag.
                let node = &self.arena.candidates[variable];
                if node.type_ == "function" || node.type_ == "class" {
                    if let Some(mut scope) = self.arena.var_scope[variable] {
                        // `Variable.var` is the function/class scope; block
                        // scopes nested in the body are not searched here.
                        while self.arena.scopes[scope].block.is_some() {
                            let Some(parent) = self.arena.scopes[scope].parent else {
                                break;
                            };
                            scope = parent;
                        }
                        if let Some(id) = self.lookup_id(scope, tag) {
                            src_id = id;
                        }
                    }
                }
            }
            if src_id.is_empty() {
                if let Some(id) = self.get_variable_id(tag) {
                    src_id = id;
                }
            }
            if src_id.is_empty() {
                if let Some(entry) = self.imports.get(tag) {
                    let dependency = match &self.workspace_imports {
                        Some(workspace) => !workspace.contains(tag),
                        None => is_dependency_source(&entry.source),
                    };
                    if dependency {
                        src_id = tag.to_string();
                        is_dependency = true;
                    } else if replay {
                        // Workspace import: the analyser resolves the target
                        // file's export id during `resolve()`. When the export
                        // does not resolve (barrel star exports are stored
                        // relative to the barrel), `comAddRender` still mounts
                        // the node with an `unresolved:` srcId.
                        src_id = self
                            .workspace_exports
                            .get(tag)
                            .cloned()
                            .unwrap_or_else(|| format!("unresolved:{}", tag));
                    }
                    let _ = &entry.type_;
                }
            }
        }
        if src_id.is_empty() {
            let first = tag.chars().next().unwrap_or('a');
            if first.is_lowercase() {
                src_id = format!("{}:{}:{}:{}", self.path, tag, loc.line, loc.column);
            } else if tag.contains('.') {
                src_id = hash::id(&[tag]);
            }
        }
        if src_id.is_empty() {
            (None, is_dependency)
        } else {
            (Some(src_id), is_dependency)
        }
    }

    fn replay_pending(&mut self) {
        self.replaying = true;
        let pending = std::mem::take(&mut self.pending);
        for item in pending {
            if item.kind == "hook" {
                let (src, _) = self.resolve_src(&item.tag, item.loc, "hook", None, true);
                if src.is_none() {
                    continue;
                }
            }
            self.mount_render(
                &item.tag,
                item.deps,
                item.loc,
                &item.kind,
                item.parent,
                item.src_override,
                true,
            );
        }
        self.replaying = false;
    }

    /// A deferred render replays from `resolve()` after usage relations and
    /// every variable exist. Descendants of such a render replay with it, so
    /// they see the completed file even when their own tag mounted directly.
    fn propagate_deferred(&mut self) {
        let own: Vec<bool> = self
            .nodes_out
            .iter()
            .map(|node| self.is_deferred_render(&node.tag, &node.kind, node.is_dependency))
            .collect();
        for index in 0..self.nodes_out.len() {
            let inherited = self.nodes_out[index]
                .parent_id
                .as_deref()
                .and_then(|parent| self.index.get(parent).copied())
                .is_some_and(|parent| self.nodes_out[parent].deferred);
            self.nodes_out[index].deferred = own[index] || inherited;
        }
    }

    fn nearest_component(&self, candidate: usize) -> Option<usize> {
        // `File.addRender` walks up to the nearest `ComponentVariable` /
        // `Scope`; a nested hook variable does not stop the walk, but a hook
        // at module scope is the render owner in its own right. Remember the
        // first hook and keep looking for a component ancestor.
        let mut current = Some(candidate);
        let mut first_hook = None;
        while let Some(index) = current {
            let node = &self.arena.candidates[index];
            if node.kind == "component" {
                return Some(index);
            }
            if node.kind == "hook" && node.type_ == "function" && first_hook.is_none() {
                first_hook = Some(index);
            }
            current = self.arena.parent[index];
        }
        first_hook
    }

    /// Nearest candidate whose own placement is a block scope: renders there
    /// are attached below the block variable, which M3b already reports as
    /// blocked and M4a does not model.
    fn block_scope_owner(&self, candidate: usize) -> Option<usize> {
        let mut current = Some(candidate);
        while let Some(index) = current {
            let scope = self.arena.placement[index];
            if self.arena.scopes[scope].block.is_some() {
                return Some(index);
            }
            current = self.arena.parent[index];
        }
        None
    }

    fn deepest_variable(&self, loc: LocFact) -> Option<usize> {
        let mut best: Option<(usize, usize)> = None;
        for (index, candidate) in self.arena.candidates.iter().enumerate() {
            if self.arena.var_scope[index].is_none() {
                continue;
            }
            let Some(scope) = candidate.scope else {
                continue;
            };
            if !contains(&scope, loc) {
                continue;
            }
            let depth = self.depth(index);
            if best.map_or(true, |(_, best_depth)| depth >= best_depth) {
                best = Some((index, depth));
            }
        }
        best.map(|(index, _)| index)
    }

    fn depth(&self, mut index: usize) -> usize {
        let mut depth = 0;
        while let Some(parent) = self.arena.parent[index] {
            depth += 1;
            index = parent;
        }
        depth
    }

    /// Whether the analyser would already have added this variable when it
    /// reached `traversal_loc`.
    fn visible(&self, candidate: usize) -> bool {
        if self.replaying {
            return true;
        }
        let (line, column) = (
            self.arena.candidates[candidate].loc.line,
            self.arena.candidates[candidate].loc.column,
        );
        (line, column) <= (self.traversal_loc.line, self.traversal_loc.column)
    }

    fn lookup_id(&self, scope: usize, name: &str) -> Option<String> {
        let mut current = Some(scope);
        while let Some(index) = current {
            if let Some(&candidate) = self.arena.var_maps[index].get(name) {
                if self.visible(candidate) && !crate::vars::hidden_from_variable_tree(self.arena, candidate) {
                    return self.arena.name_maps[index].get(name).cloned();
                }
            }
            current = self.arena.scopes[index].parent;
        }
        None
    }

    fn get_variable_id(&self, tag: &str) -> Option<String> {
        let parts: Vec<&str> = tag.split('.').collect();
        let mut scope = 0usize;
        let mut id = None;
        for (position, part) in parts.iter().enumerate() {
            let candidate = *self.arena.var_maps[scope].get(*part)?;
            if !self.visible(candidate) {
                return None;
            }
            id = self.arena.name_maps[scope].get(*part).cloned();
            if position + 1 < parts.len() {
                let node = &self.arena.candidates[candidate];
                // `File.getVariableID` descends into base functions and
                // classes; class components serialize as `type: "class"`
                // (even though `kind` is `component`).
                let is_container = matches!(node.type_, "function" | "class");
                if !is_container {
                    // `File.getVariableID` gives up on a dotted name whose
                    // base is not a function/class (e.g. `UserContext.Provider`),
                    // then `comAddRender` falls back to `hash(tag)`.
                    return None;
                }
                scope = self.arena.var_scope[candidate]?;
            }
        }
        id
    }

    fn slice(&self, span: Span) -> &'a str {
        &self.source[span.start as usize..span.end as usize]
    }

    fn jsx_member_names(&self, member: &JSXMemberExpression<'_>) -> Vec<String> {
        fn walk<'b>(member: &'b JSXMemberExpression<'b>, out: &mut Vec<String>) {
            match &member.object {
                JSXMemberExpressionObject::IdentifierReference(identifier) => {
                    out.push(identifier.name.to_string())
                }
                JSXMemberExpressionObject::MemberExpression(inner) => walk(inner, out),
                JSXMemberExpressionObject::ThisExpression(_) => out.push("this".to_string()),
            }
            out.push(member.property.name.to_string());
        }
        let mut out = Vec::new();
        walk(member, &mut out);
        out
    }

    fn extract_dependencies(&self, expression: &Expression<'_>, name: &str, out: &mut Vec<Dep>) {
        if let Some((base, segments)) = self.member_chain(expression) {
            if let Some(linked) = self.param_dependency(&base) {
                let mut value_path = linked.value_path.clone().unwrap_or_default();
                value_path.extend(segments);
                out.push(Dep {
                    id: hash::id(&[name]),
                    name: name.to_string(),
                    value: linked.value.clone(),
                    value_id: linked.value_id.clone(),
                    value_path: if value_path.is_empty() {
                        None
                    } else {
                        Some(value_path)
                    },
                });
                return;
            }
        }
        if let Expression::CallExpression(call) = expression {
            if let Some((base, segments)) = self.member_chain(&call.callee) {
                if base == "this" && segments.len() >= 2 && segments[0] == "props" {
                    let prop = &segments[1];
                    out.push(Dep {
                        id: hash::id(&[prop]),
                        name: prop.to_string(),
                        value: json!({
                            "type": "ref",
                            "refType": "named",
                            "name": prop,
                        }),
                        value_id: None,
                        value_path: Some(vec![prop.clone()]),
                    });
                    return;
                }
            }
        }
        if let Some(value) = self.expression_data(expression) {
            out.push(Dep {
                id: hash::id(&[name]),
                name: name.to_string(),
                value,
                value_id: None,
                value_path: None,
            });
            return;
        }
        if matches!(expression, Expression::ThisExpression(_)) {
            out.push(Dep {
                id: hash::id(&["this"]),
                name: "this".to_string(),
                value: json!({"type": "this"}),
                value_id: None,
                value_path: None,
            });
            return;
        }
        let mut refs = Vec::new();
        self.walk_refs(expression, &mut refs);
        if refs.is_empty() {
            out.push(Dep {
                id: hash::id(&[name]),
                name: name.to_string(),
                value: json!({
                    "type": "literal-type",
                    "literal": {"type": "string", "value": self.print_expression(expression, 0)},
                    "__source": self.source.get(expression.span().start as usize..expression.span().end as usize).unwrap_or("")
                }),
                value_id: None,
                value_path: None,
            });
            return;
        }
        for ref_name in refs {
            if let Some(linked) = self.param_dependency(&ref_name) {
                out.push(Dep {
                    id: hash::id(&[name]),
                    name: name.to_string(),
                    value: linked.value.clone(),
                    value_id: linked.value_id.clone(),
                    value_path: linked.value_path.clone(),
                });
            } else {
                out.push(Dep {
                    id: hash::id(&[name]),
                    name: name.to_string(),
                    value: json!({"type": "ref", "refType": "named", "name": ref_name}),
                    value_id: None,
                    value_path: None,
                });
            }
        }
    }

    fn param_dependency(&self, name: &str) -> Option<Dep> {
        for scope in self.param_scopes.iter().rev() {
            if let Some(dep) = scope.get(name) {
                return Some(dep.clone());
            }
        }
        None
    }

    fn member_chain(&self, expression: &Expression<'_>) -> Option<(String, Vec<String>)> {
        fn walk(expression: &Expression<'_>, segments: &mut Vec<String>) -> Option<String> {
            match expression {
                Expression::ChainExpression(inner) => {
                    let member = inner.expression.member_expression()?;
                    let (object, last) = chain_member_parts(member)?;
                    let base = walk(object, segments)?;
                    segments.push(last);
                    Some(base)
                }
                Expression::TSNonNullExpression(inner) => walk(&inner.expression, segments),
                Expression::TSSatisfiesExpression(inner) => walk(&inner.expression, segments),
                Expression::TSInstantiationExpression(inner) => walk(&inner.expression, segments),
                Expression::TSTypeAssertion(inner) => walk(&inner.expression, segments),
                Expression::ParenthesizedExpression(inner) => walk(&inner.expression, segments),
                Expression::Identifier(identifier) => Some(identifier.name.to_string()),
                Expression::StaticMemberExpression(member) => {
                    let base = walk(&member.object, segments)?;
                    segments.push(member.property.name.to_string());
                    Some(base)
                }
                Expression::ComputedMemberExpression(member) => {
                    let Expression::Identifier(identifier) = &member.expression else {
                        return None;
                    };
                    let base = walk(&member.object, segments)?;
                    segments.push(identifier.name.to_string());
                    Some(base)
                }
                _ => None,
            }
        }
        let mut segments = Vec::new();
        let base = walk(expression, &mut segments)?;
        Some((base, segments))
    }

    fn expression_data(&self, expression: &Expression<'_>) -> Option<Value> {
        match expression {
            Expression::BooleanLiteral(literal) => Some(json!({
                "type": "literal-type",
                "literal": {"type": "boolean", "value": literal.value}
            })),
            Expression::NumericLiteral(literal) => Some(json!({
                "type": "literal-type",
                "literal": {"type": "number", "value": json_number(literal.value)}
            })),
            Expression::StringLiteral(literal) => Some(json!({
                "type": "literal-type",
                "literal": {"type": "string", "value": literal.value.as_str().unwrap_or("")}
            })),
            Expression::BigIntLiteral(literal) => Some(json!({
                "type": "literal-type",
                "literal": {"type": "bigint", "value": literal.raw.as_ref().map(|raw| raw.as_str()).unwrap_or("")}
            })),
            Expression::NullLiteral(_) => Some(json!({"type": "null"})),
            Expression::RegExpLiteral(literal) => Some(json!({
                "type": "literal-type",
                "literal": {"type": "string", "value": literal.regex.pattern.text.as_str()}
            })),
            Expression::Identifier(identifier) => {
                if identifier.name == "undefined" {
                    Some(json!({"type": "undefined"}))
                } else {
                    Some(json!({
                        "type": "ref",
                        "refType": "named",
                        "name": identifier.name.as_str()
                    }))
                }
            }
            Expression::StaticMemberExpression(_)
            | Expression::ComputedMemberExpression(_)
            | Expression::PrivateFieldExpression(_) => self
                .qualified_ref(expression)
                .map(|names| json!({"type": "ref", "refType": "qualified", "names": names})),
            Expression::BinaryExpression(_)
            | Expression::NewExpression(_)
            | Expression::CallExpression(_)
            | Expression::ImportExpression(_) => Some(self.literal_string(expression)),
            Expression::TSNonNullExpression(inner) => self.expression_data(&inner.expression),
            Expression::TSSatisfiesExpression(inner) => self.expression_data(&inner.expression),
            Expression::TSInstantiationExpression(inner) => self.expression_data(&inner.expression),
            Expression::TSTypeAssertion(inner) => self.expression_data(&inner.expression),
            Expression::TSAsExpression(_) => None,
            Expression::UnaryExpression(inner) => self.expression_data(&inner.argument),
            Expression::TemplateLiteral(template) => {
                let mut values = Vec::new();
                for item in &template.expressions {
                    if let Some(value) = self.expression_data(item) {
                        values.push(value);
                    }
                }
                match values.len() {
                    0 => Some(json!({
                        "type": "literal-type",
                        "literal": {"type": "string", "value": ""}
                    })),
                    1 => values.into_iter().next(),
                    _ => Some(json!({"type": "literal-array", "elements": values})),
                }
            }
            Expression::ArrayExpression(array) => {
                let mut items = Vec::new();
                for element in &array.elements {
                    if let ArrayExpressionElement::SpreadElement(spread) = element {
                        if let Some(value) = self.expression_data(&spread.argument) {
                            items.push(value);
                        }
                    } else if let Some(value) = element.as_expression() {
                        if let Some(data) = self.expression_data(value) {
                            items.push(data);
                        }
                    }
                }
                Some(json!({"type": "literal-array", "elements": items}))
            }
            Expression::ParenthesizedExpression(inner) => self.expression_data(&inner.expression),
            Expression::ChainExpression(inner) => {
                if let Some(member) = inner.expression.member_expression() {
                    let (object, last) = chain_member_parts(member)?;
                    let mut names = self.qualified_ref(object)?;
                    names.push(last);
                    return Some(json!({"type": "ref", "refType": "qualified", "names": names}));
                }
                if matches!(inner.expression, ChainElement::CallExpression(_)) {
                    return Some(self.literal_string(expression));
                }
                None
            }
            Expression::ThisExpression(_) => Some(json!({"type": "this"})),
            Expression::ConditionalExpression(inner) => self
                .expression_data(&inner.test)
                .or_else(|| self.expression_data(&inner.consequent))
                .or_else(|| self.expression_data(&inner.alternate))
                .or_else(|| Some(self.literal_string(expression))),
            Expression::LogicalExpression(inner) => self
                .expression_data(&inner.left)
                .or_else(|| self.expression_data(&inner.right))
                .or_else(|| Some(self.literal_string(expression))),
            Expression::AssignmentExpression(inner) => self.expression_data(&inner.right),
            Expression::SequenceExpression(inner) => inner
                .expressions
                .last()
                .and_then(|e| self.expression_data(e)),
            Expression::AwaitExpression(inner) => self.expression_data(&inner.argument),
            Expression::YieldExpression(inner) => inner
                .argument
                .as_ref()
                .and_then(|a| self.expression_data(a))
                .or_else(|| Some(json!({"type": "undefined"}))),
            Expression::ObjectExpression(object) => {
                let mut properties = serde_json::Map::new();
                for property in &object.properties {
                    match property {
                        ObjectPropertyKind::ObjectProperty(property) => {
                            if property.computed {
                                if let Some(key) = property.key.as_expression() {
                                    if let Some(key_data) = self.expression_data(key) {
                                        let record = key_data.as_object();
                                        if let Some(name) = record.and_then(|record| {
                                            if record.get("type").and_then(|v| v.as_str())
                                                == Some("ref")
                                            {
                                                record
                                                    .get("name")
                                                    .and_then(|v| v.as_str())
                                                    .map(|name| name.to_string())
                                            } else {
                                                None
                                            }
                                        }) {
                                            properties.insert(name, key_data);
                                        }
                                    }
                                }
                                if let Some(value) = self.expression_data(&property.value) {
                                    if let Some(name) = value.as_object().and_then(|record| {
                                        if record.get("type").and_then(|v| v.as_str())
                                            == Some("ref")
                                        {
                                            record
                                                .get("name")
                                                .and_then(|v| v.as_str())
                                                .map(|name| name.to_string())
                                        } else {
                                            None
                                        }
                                    }) {
                                        properties.insert(name, value);
                                    }
                                }
                            } else if property.method {
                                let key = match &property.key {
                                    PropertyKey::StaticIdentifier(identifier) => {
                                        identifier.name.as_str().to_string()
                                    }
                                    _ => continue,
                                };
                                properties.insert(key, json!({"type": "function"}));
                            } else {
                                let key = match &property.key {
                                    PropertyKey::StaticIdentifier(identifier) => {
                                        identifier.name.to_string()
                                    }
                                    PropertyKey::StringLiteral(literal) => {
                                        literal.value.as_str().unwrap_or("").to_string()
                                    }
                                    _ => continue,
                                };
                                let Some(value) = self.expression_data(&property.value) else {
                                    continue;
                                };
                                properties.insert(key, value);
                            }
                        }
                        ObjectPropertyKind::SpreadProperty(spread) => {
                            let Some(value) = self.expression_data(&spread.argument) else {
                                continue;
                            };
                            properties.insert("...".to_string(), value);
                        }
                    }
                }
                Some(json!({"type": "literal-object", "properties": properties}))
            }
            _ => None,
        }
    }

    /// Babel printer used for expression payloads that carry no reference
    /// (`generateFn(expr).code`). Only the constructs that appear in render
    /// positions are reproduced: strings keep their source quotes, objects and
    /// block bodies reflow with two-space indentation.
    fn print_expression(&self, expression: &Expression<'_>, indent: usize) -> String {
        match expression {
            Expression::StringLiteral(_) | Expression::RegExpLiteral(_) => {
                self.slice(expression.span()).to_string()
            }
            Expression::NumericLiteral(_) => self.slice(expression.span()).to_string(),
            Expression::BooleanLiteral(literal) => literal.value.to_string(),
            Expression::NullLiteral(_) => "null".to_string(),
            Expression::Identifier(identifier) => identifier.name.to_string(),
            Expression::ThisExpression(_) => "this".to_string(),
            Expression::ParenthesizedExpression(inner) => {
                self.print_expression(&inner.expression, indent)
            }
            Expression::TSAsExpression(inner) => format!(
                "{} as {}",
                self.print_cast_inner(&inner.expression, indent),
                self.slice(inner.type_annotation.span()).trim()
            ),
            Expression::TSSatisfiesExpression(inner) => format!(
                "{} satisfies {}",
                self.print_cast_inner(&inner.expression, indent),
                self.slice(inner.type_annotation.span()).trim()
            ),
            Expression::TSNonNullExpression(_)
            | Expression::TSTypeAssertion(_)
            | Expression::TSInstantiationExpression(_) => self.slice(expression.span()).to_string(),
            Expression::UnaryExpression(unary) => {
                let operator = unary.operator.as_str();
                let space = if operator.starts_with(|c: char| c.is_alphabetic()) {
                    " "
                } else {
                    ""
                };
                let argument = match crate::strip_parens(&unary.argument) {
                    Expression::BinaryExpression(_)
                    | Expression::LogicalExpression(_)
                    | Expression::ConditionalExpression(_)
                    | Expression::AssignmentExpression(_)
                    | Expression::SequenceExpression(_) => {
                        format!("({})", self.print_expression(&unary.argument, indent))
                    }
                    _ => self.print_expression(&unary.argument, indent),
                };
                format!("{operator}{space}{argument}")
            }
            Expression::StaticMemberExpression(member) => {
                let leading = self.member_comments(member.object.span().end, member.property.span);
                format!(
                    "{}{}{leading}{}",
                    self.print_member_object(&member.object, indent),
                    if member.optional { "?." } else { "." },
                    member.property.name
                )
            }
            Expression::ComputedMemberExpression(member) => {
                let leading =
                    self.member_comments(member.object.span().end, member.expression.span());
                format!(
                    "{}{}[{leading}{}]",
                    self.print_member_object(&member.object, indent),
                    if member.optional { "?." } else { "" },
                    self.print_expression(&member.expression, indent)
                )
            }
            Expression::ChainExpression(inner) => self.print_chain(&inner.expression, indent),
            Expression::ImportExpression(import) => {
                let prefix = self
                    .source
                    .get(import.span.start as usize..import.source.span().start as usize)
                    .unwrap_or("import(")
                    .trim_end()
                    .to_string();
                let mut out = format!("{prefix}{}", self.print_expression(&import.source, indent));
                if let Some(options) = &import.options {
                    out.push_str(", ");
                    out.push_str(&self.print_expression(options, indent));
                }
                out.push(')');
                out
            }
            Expression::BinaryExpression(binary) => {
                let precedence = binary.precedence();
                let left = self.print_expression(&binary.left, indent);
                let right = self.print_expression(&binary.right, indent);
                let left = if needs_parentheses(&binary.left, precedence, false) {
                    format!("({left})")
                } else {
                    left
                };
                let right = if needs_parentheses(&binary.right, precedence, true) {
                    format!("({right})")
                } else {
                    right
                };
                format!("{left} {} {right}", binary.operator.as_str())
            }
            Expression::LogicalExpression(logical) => {
                let precedence = logical.precedence();
                let left = self.print_expression(&logical.left, indent);
                let left = if needs_parentheses(&logical.left, precedence, false) {
                    format!("({left})")
                } else {
                    left
                };
                let right = self.print_expression(&logical.right, indent);
                let same_operator = matches!(
                    crate::strip_parens(&logical.right),
                    Expression::LogicalExpression(inner)
                        if inner.operator == logical.operator
                );
                let right = if !same_operator && needs_parentheses(&logical.right, precedence, true)
                {
                    format!("({right})")
                } else {
                    right
                };
                let leading = self.leading_comments(logical.left.span().end, logical.right.span());
                format!("{left} {} {leading}{right}", logical.operator.as_str())
            }
            Expression::ConditionalExpression(conditional) => format!(
                "{} ? {} : {}",
                self.print_expression(&conditional.test, indent),
                self.print_expression(&conditional.consequent, indent),
                self.print_expression(&conditional.alternate, indent)
            ),
            Expression::TemplateLiteral(template) => {
                let mut out = String::from("`");
                for (index, quasi) in template.quasis.iter().enumerate() {
                    out.push_str(quasi.value.raw.as_str());
                    if let Some(expression) = template.expressions.get(index) {
                        out.push_str("${");
                        out.push_str(&self.print_expression(expression, indent));
                        out.push('}');
                    }
                }
                out.push('`');
                out
            }
            Expression::ArrayExpression(array) => {
                let mut parts = Vec::new();
                for element in &array.elements {
                    let value = match element {
                        ArrayExpressionElement::SpreadElement(spread) => {
                            format!("...{}", self.print_expression(&spread.argument, indent))
                        }
                        ArrayExpressionElement::Elision(_) => String::new(),
                        _ => element
                            .as_expression()
                            .map_or_else(String::new, |value| self.print_expression(value, indent)),
                    };
                    parts.push(value);
                }
                format!("[{}]", parts.join(", "))
            }
            Expression::ObjectExpression(object) => {
                let mut parts: Vec<(bool, String)> = Vec::new();
                let mut cursor = object.span.start + 1;
                for property in &object.properties {
                    let start = property.span().start;
                    for comment in self.comments_between(cursor, start) {
                        parts.push((true, comment));
                    }
                    let rendered = match property {
                        ObjectPropertyKind::SpreadProperty(spread) => {
                            format!("...{}", self.print_expression(&spread.argument, indent + 2))
                        }
                        ObjectPropertyKind::ObjectProperty(property) => {
                            let key = if property.computed {
                                let Some(key) = property.key.as_expression() else {
                                    continue;
                                };
                                format!("[{}]", self.print_expression(key, indent + 2))
                            } else {
                                self.print_property_key(&property.key)
                            };
                            if property.method || !property.shorthand {
                                format!(
                                    "{key}: {}",
                                    self.print_expression(&property.value, indent + 2)
                                )
                            } else {
                                key
                            }
                        }
                    };
                    parts.push((false, rendered));
                    cursor = property.span().end;
                }
                let end = object.span.end.saturating_sub(1);
                let mut cursor = cursor;
                for (position, comment) in self.comments_with_positions(cursor, end) {
                    let inline = !self
                        .source
                        .get(cursor as usize..position as usize)
                        .unwrap_or("")
                        .contains('\n');
                    cursor = position;
                    if inline {
                        if let Some((false, last)) = parts.last_mut() {
                            last.push(' ');
                            last.push_str(&comment);
                            continue;
                        }
                    }
                    parts.push((true, comment));
                }
                if parts.is_empty() {
                    "{}".to_string()
                } else {
                    let mut out = String::from("{\n");
                    for (index, (_, text)) in parts.iter().enumerate() {
                        if index > 0 {
                            if parts[index - 1].0 {
                                out.push('\n');
                            } else {
                                out.push_str(",\n");
                            }
                        }
                        out.push_str(&" ".repeat(indent + 2));
                        out.push_str(text);
                    }
                    out.push('\n');
                    out.push_str(&" ".repeat(indent));
                    out.push('}');
                    out
                }
            }
            Expression::NewExpression(new) => {
                let mut arguments = Vec::new();
                for argument in &new.arguments {
                    match argument {
                        Argument::SpreadElement(spread) => arguments.push(format!(
                            "...{}",
                            self.print_expression(&spread.argument, indent)
                        )),
                        _ => {
                            if let Some(value) = argument.as_expression() {
                                arguments.push(self.print_expression(value, indent));
                            }
                        }
                    }
                }
                let type_arguments = new
                    .type_arguments
                    .as_deref()
                    .map(|parameters| self.print_type_arguments(parameters, 0))
                    .unwrap_or_default();
                format!(
                    "new {}{}({})",
                    self.print_expression(&new.callee, indent),
                    type_arguments,
                    arguments.join(", ")
                )
            }
            Expression::CallExpression(call) => {
                let mut arguments = Vec::new();
                let mut cursor = call.callee.span().end;
                for (index, argument) in call.arguments.iter().enumerate() {
                    let (span, value) = match argument {
                        Argument::SpreadElement(spread) => (
                            spread.span,
                            format!("...{}", self.print_expression(&spread.argument, indent)),
                        ),
                        _ => {
                            let Some(value) = argument.as_expression() else {
                                continue;
                            };
                            (value.span(), self.print_expression(value, indent))
                        }
                    };
                    let leading = self.leading_comments(cursor, span);
                    let prefix = if index == 0 && !leading.is_empty() {
                        " "
                    } else {
                        ""
                    };
                    arguments.push(format!("{prefix}{leading}{value}"));
                    cursor = span.end;
                }
                if let Some(last) = arguments.last_mut() {
                    let trailing = self.comments_between(cursor, call.span.end).join(" ");
                    if !trailing.is_empty() {
                        last.push(' ');
                        last.push_str(&trailing);
                        last.push(' ');
                    }
                }
                let type_arguments = call
                    .type_arguments
                    .as_deref()
                    .map(|parameters| self.print_type_arguments(parameters, 0))
                    .unwrap_or_default();
                format!(
                    "{}{}({})",
                    self.print_member_object(&call.callee, indent),
                    type_arguments,
                    arguments.join(", ")
                )
            }
            Expression::ArrowFunctionExpression(arrow) => {
                let mut parts = arrow
                    .params
                    .items
                    .iter()
                    .map(|param| self.print_parameter(param, indent))
                    .collect::<Vec<_>>();
                let async_prefix = if arrow.r#async { "async " } else { "" };
                if let Some(rest) = &arrow.params.rest {
                    let mut text = format!(
                        "...{}",
                        self.print_binding_pattern(&rest.rest.argument, indent)
                    );
                    if let Some(annotation) = &rest.type_annotation {
                        text.push_str(": ");
                        text.push_str(&self.print_type(&annotation.type_annotation, indent));
                    }
                    parts.push(text);
                }
                let params = parts.join(", ");
                let body = if let Some(expression) = arrow.body.as_expression() {
                    let printed = self.print_expression(expression, indent);
                    let is_object = match expression {
                        Expression::ObjectExpression(_) => true,
                        Expression::ParenthesizedExpression(inner) => {
                            matches!(inner.expression, Expression::ObjectExpression(_))
                        }
                        _ => false,
                    };
                    let printed = if is_object {
                        format!("({printed})")
                    } else {
                        printed
                    };
                    let arrow_start = self
                        .source
                        .get(arrow.span.start as usize..expression.span().start as usize)
                        .and_then(|prefix| prefix.rfind("=>").map(|index| index + 2))
                        .map(|index| arrow.span.start + index as u32)
                        .unwrap_or(expression.span().start);
                    let leading = self
                        .comments_between(arrow_start, expression.span().start)
                        .join(" ");
                    if leading.is_empty() {
                        printed
                    } else {
                        format!("{leading} {printed}")
                    }
                } else if let ArrowFunctionBody::FunctionBody(arrow_body) = &arrow.body {
                    self.print_statements(&arrow_body.statements, arrow_body.span, indent)
                } else {
                    String::new()
                };
                let untyped_single = arrow.params.items.len() == 1
                    && arrow.params.rest.is_none()
                    && matches!(
                        &arrow.params.items[0].pattern,
                        BindingPattern::BindingIdentifier(_)
                    )
                    && arrow.params.items[0].type_annotation.is_none()
                    && arrow.params.items[0].initializer.is_none()
                    && !arrow.params.items[0].optional
                    && arrow.return_type.is_none();
                let params = if params.is_empty() {
                    "()".to_string()
                } else if untyped_single {
                    params
                } else {
                    format!("({params})")
                };
                let returns = arrow
                    .return_type
                    .as_deref()
                    .map(|annotation| self.slice(annotation.span).trim().to_string())
                    .unwrap_or_default();
                format!("{async_prefix}{params}{returns} => {body}")
            }
            Expression::AssignmentExpression(assignment) => format!(
                "{} {} {}",
                self.slice(assignment.left.span()).trim(),
                assignment.operator.as_str(),
                self.print_expression(&assignment.right, indent)
            ),
            Expression::SequenceExpression(sequence) => sequence
                .expressions
                .iter()
                .map(|value| self.print_expression(value, indent))
                .collect::<Vec<_>>()
                .join(", "),
            Expression::AwaitExpression(await_) => {
                format!("await {}", self.print_expression(&await_.argument, indent))
            }
            Expression::UpdateExpression(update) => {
                let argument = self.slice(update.argument.span()).trim().to_string();
                if update.prefix {
                    format!("{}{argument}", update.operator.as_str())
                } else {
                    format!("{argument}{}", update.operator.as_str())
                }
            }
            Expression::JSXElement(element) => self.print_jsx_element(element, indent),
            Expression::JSXFragment(fragment) => {
                format!(
                    "<>{}</>",
                    self.print_jsx_children(&fragment.children, indent)
                )
            }
            _ => self.slice(expression.span()).to_string(),
        }
    }

    fn leading_comments(&self, from: u32, to: Span) -> String {
        let comments = self.comments_between(from, to.start).join(" ");
        if comments.is_empty() {
            String::new()
        } else {
            format!("{comments} ")
        }
    }

    fn member_comments(&self, from: u32, to: Span) -> String {
        let comments = self.comments_between(from, to.start).join(" ");
        if comments.is_empty() {
            String::new()
        } else {
            format!(" {comments} ")
        }
    }

    fn print_cast_inner(&self, expression: &Expression<'_>, indent: usize) -> String {
        let printed = self.print_expression(expression, indent);
        match crate::strip_parens(expression) {
            Expression::ConditionalExpression(_)
            | Expression::AssignmentExpression(_)
            | Expression::SequenceExpression(_)
            | Expression::BinaryExpression(_)
            | Expression::LogicalExpression(_) => format!("({printed})"),
            _ => printed,
        }
    }

    fn print_chain(&self, element: &oxc_ast::ast::ChainElement<'_>, indent: usize) -> String {
        match element {
            oxc_ast::ast::ChainElement::CallExpression(call) => {
                let mut arguments = Vec::new();
                for argument in &call.arguments {
                    match argument {
                        Argument::SpreadElement(spread) => arguments.push(format!(
                            "...{}",
                            self.print_expression(&spread.argument, indent)
                        )),
                        _ => {
                            if let Some(value) = argument.as_expression() {
                                arguments.push(self.print_expression(value, indent));
                            }
                        }
                    }
                }
                let optional = if call.optional { "?." } else { "" };
                format!(
                    "{}{}({})",
                    self.print_expression(&call.callee, indent),
                    optional,
                    arguments.join(", ")
                )
            }
            oxc_ast::ast::ChainElement::StaticMemberExpression(member) => {
                let operator = if member.optional { "?." } else { "." };
                let leading = self.member_comments(member.object.span().end, member.property.span);
                format!(
                    "{}{operator}{leading}{}",
                    self.print_member_object(&member.object, indent),
                    member.property.name
                )
            }
            oxc_ast::ast::ChainElement::ComputedMemberExpression(member) => {
                let operator = if member.optional { "?." } else { "" };
                let leading =
                    self.member_comments(member.object.span().end, member.expression.span());
                format!(
                    "{}{operator}[{leading}{}]",
                    self.print_member_object(&member.object, indent),
                    self.print_expression(&member.expression, indent)
                )
            }
            oxc_ast::ast::ChainElement::PrivateFieldExpression(member) => {
                let operator = if member.optional { "?." } else { "." };
                let leading = self.member_comments(member.object.span().end, member.field.span);
                format!(
                    "{}{operator}{leading}#{}",
                    self.print_member_object(&member.object, indent),
                    member.field.name
                )
            }
            oxc_ast::ast::ChainElement::TSNonNullExpression(inner) => {
                format!("{}!", self.print_expression(&inner.expression, indent))
            }
        }
    }

    fn print_member_object(&self, object: &Expression<'_>, indent: usize) -> String {
        let printed = self.print_expression(object, indent);
        let wrap = match object {
            Expression::ParenthesizedExpression(inner) => matches!(
                inner.expression,
                Expression::TSAsExpression(_)
                    | Expression::TSSatisfiesExpression(_)
                    | Expression::TSTypeAssertion(_)
                    | Expression::LogicalExpression(_)
                    | Expression::BinaryExpression(_)
                    | Expression::ConditionalExpression(_)
                    | Expression::AssignmentExpression(_)
                    | Expression::SequenceExpression(_)
                    | Expression::ArrowFunctionExpression(_)
                    | Expression::FunctionExpression(_)
            ),
            Expression::TSAsExpression(_)
            | Expression::TSSatisfiesExpression(_)
            | Expression::TSTypeAssertion(_)
            | Expression::LogicalExpression(_)
            | Expression::BinaryExpression(_)
            | Expression::ConditionalExpression(_)
            | Expression::AssignmentExpression(_)
            | Expression::SequenceExpression(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_) => true,
            _ => false,
        };
        if wrap {
            format!("({printed})")
        } else {
            printed
        }
    }

    fn print_property_key(&self, key: &PropertyKey<'_>) -> String {
        match key {
            PropertyKey::StaticIdentifier(identifier) => identifier.name.to_string(),
            PropertyKey::StringLiteral(literal) => self.slice(literal.span).to_string(),
            PropertyKey::NumericLiteral(literal) => literal.value.to_string(),
            _ => String::new(),
        }
    }

    fn print_statement(&self, statement: &Statement<'_>, indent: usize) -> String {
        match statement {
            Statement::ExpressionStatement(statement) => {
                format!("{};", self.print_expression(&statement.expression, indent))
            }
            Statement::ReturnStatement(statement) => match &statement.argument {
                Some(argument) => format!("return {};", self.print_expression(argument, indent)),
                None => "return;".to_string(),
            },
            Statement::VariableDeclaration(declaration) => {
                let kind = match declaration.kind {
                    VariableDeclarationKind::Const => "const",
                    VariableDeclarationKind::Let => "let",
                    VariableDeclarationKind::Var => "var",
                    _ => "const",
                };
                let mut parts = Vec::new();
                for declarator in &declaration.declarations {
                    let name = self.print_declarator_name(declarator, indent);
                    match &declarator.init {
                        Some(init) => {
                            parts.push(format!("{name} = {}", self.print_expression(init, indent)))
                        }
                        None => parts.push(name),
                    }
                }
                format!("{kind} {};", parts.join(", "))
            }
            Statement::IfStatement(statement) => {
                let mut out = format!("if ({}) ", self.print_expression(&statement.test, indent));
                out.push_str(&self.print_statement(&statement.consequent, indent));
                if let Some(alternate) = &statement.alternate {
                    out.push_str(" else ");
                    out.push_str(&self.print_statement(alternate, indent));
                }
                out
            }
            Statement::ForStatement(statement) => {
                let init = statement
                    .init
                    .as_ref()
                    .map_or_else(String::new, |init| match init {
                        ForStatementInit::VariableDeclaration(declaration) => {
                            self.print_variable_declaration(declaration, indent, false)
                        }
                        _ => init
                            .as_expression()
                            .map_or_else(String::new, |value| self.print_expression(value, indent)),
                    });
                let test = statement
                    .test
                    .as_ref()
                    .map_or_else(String::new, |value| self.print_expression(value, indent));
                let update = statement
                    .update
                    .as_ref()
                    .map_or_else(String::new, |value| self.print_expression(value, indent));
                format!(
                    "for ({init}; {test}; {update}) {}",
                    self.print_statement(&statement.body, indent)
                )
            }
            Statement::ForInStatement(statement) => {
                let left = match &statement.left {
                    ForStatementLeft::VariableDeclaration(declaration) => {
                        self.print_variable_declaration(declaration, indent, false)
                    }
                    left => left
                        .as_assignment_target()
                        .map(|target| self.print_assignment_target(target, indent))
                        .unwrap_or_default(),
                };
                format!(
                    "for ({left} in {}) {}",
                    self.print_expression(&statement.right, indent),
                    self.print_statement(&statement.body, indent)
                )
            }
            Statement::ForOfStatement(statement) => {
                let left = match &statement.left {
                    ForStatementLeft::VariableDeclaration(declaration) => {
                        self.print_variable_declaration(declaration, indent, false)
                    }
                    left => left
                        .as_assignment_target()
                        .map(|target| self.print_assignment_target(target, indent))
                        .unwrap_or_default(),
                };
                format!(
                    "for ({left} of {}) {}",
                    self.print_expression(&statement.right, indent),
                    self.print_statement(&statement.body, indent)
                )
            }
            Statement::WhileStatement(statement) => format!(
                "while ({}) {}",
                self.print_expression(&statement.test, indent),
                self.print_statement(&statement.body, indent)
            ),
            Statement::DoWhileStatement(statement) => format!(
                "do {} while ({});",
                self.print_statement(&statement.body, indent),
                self.print_expression(&statement.test, indent)
            ),
            Statement::ThrowStatement(statement) => {
                format!(
                    "throw {};",
                    self.print_expression(&statement.argument, indent)
                )
            }
            Statement::SwitchStatement(statement) => {
                let discriminant = self.print_expression(&statement.discriminant, indent);
                let mut out = format!("switch ({discriminant}) {{");
                for case in &statement.cases {
                    out.push('\n');
                    out.push_str(&" ".repeat(indent + 2));
                    match &case.test {
                        Some(test) => out.push_str(&format!(
                            "case {}:",
                            self.print_expression(test, indent + 2)
                        )),
                        None => out.push_str("default:"),
                    }
                    for statement in &case.consequent {
                        out.push('\n');
                        out.push_str(&" ".repeat(indent + 4));
                        out.push_str(&self.print_statement(statement, indent + 4));
                    }
                }
                out.push('\n');
                out.push_str(&" ".repeat(indent));
                out.push('}');
                out
            }
            Statement::TryStatement(statement) => {
                let mut out = format!("try {}", self.print_block(&statement.block, indent));
                if let Some(handler) = &statement.handler {
                    out.push_str(" catch ");
                    if let Some(param) = &handler.param {
                        out.push_str(&format!(
                            "({}) ",
                            self.print_binding_pattern(&param.pattern, indent)
                        ));
                    }
                    out.push_str(&self.print_block(&handler.body, indent));
                }
                if let Some(finalizer) = &statement.finalizer {
                    out.push_str(" finally ");
                    out.push_str(&self.print_block(finalizer, indent));
                }
                out
            }
            Statement::BreakStatement(statement) => match &statement.label {
                Some(label) => format!("break {};", label.name),
                None => "break;".to_string(),
            },
            Statement::ContinueStatement(statement) => match &statement.label {
                Some(label) => format!("continue {};", label.name),
                None => "continue;".to_string(),
            },
            Statement::LabeledStatement(statement) => format!(
                "{}: {}",
                statement.label.name,
                self.print_statement(&statement.body, indent)
            ),
            Statement::EmptyStatement(_) => ";".to_string(),
            Statement::BlockStatement(block) => self.print_block(block, indent),
            _ => self.slice(statement.span()).to_string(),
        }
    }

    fn print_block(&self, block: &oxc_ast::ast::BlockStatement<'_>, indent: usize) -> String {
        self.print_statements(&block.body, block.span, indent)
    }

    fn print_statements(&self, statements: &[Statement<'_>], span: Span, indent: usize) -> String {
        let mut inner = Vec::new();
        let mut cursor = span.start + 1;
        // Babel's generator drops blank lines between plain statements but
        // keeps one before a leading comment; reproduce that so generated
        // literals hash identically.
        let mut last_line = self.loc(span.start).line;
        for statement in statements {
            let comments = self.comments_with_positions(cursor, statement.span().start);
            let first_line = comments
                .first()
                .map_or_else(|| self.loc(statement.span().start).line, |(offset, _)| {
                    self.loc(*offset).line
                });
            if !comments.is_empty() && first_line > last_line + 1 {
                inner.push(String::new());
            }
            for (_, comment) in comments {
                inner.push(format!("{}{}", " ".repeat(indent + 2), comment));
            }
            inner.push(format!(
                "{}{}",
                " ".repeat(indent + 2),
                self.print_statement(statement, indent + 2)
            ));
            cursor = statement.span().end;
            last_line = self.loc(statement.span().end).line;
        }
        for comment in self.comments_between(cursor, span.end.saturating_sub(1)) {
            inner.push(format!("{}{}", " ".repeat(indent + 2), comment));
        }
        let inner = inner.join("\n");
        if inner.is_empty() {
            "{}".to_string()
        } else {
            format!("{{\n{inner}\n{}}}", " ".repeat(indent))
        }
    }

    fn comments_between(&self, from: u32, to: u32) -> Vec<String> {
        self.comments_with_positions(from, to)
            .into_iter()
            .map(|(_, text)| text)
            .collect()
    }

    fn comments_with_positions(&self, from: u32, to: u32) -> Vec<(u32, String)> {
        comments_in(self.source, from, to)
    }

    fn print_declarator_name(&self, declarator: &VariableDeclarator<'_>, indent: usize) -> String {
        let mut out = self.print_binding_pattern(&declarator.id, indent);
        if let Some(annotation) = &declarator.type_annotation {
            out.push_str(": ");
            out.push_str(&self.print_type(&annotation.type_annotation, indent));
        }
        out
    }

    fn print_variable_declaration(
        &self,
        declaration: &VariableDeclaration<'_>,
        indent: usize,
        semicolon: bool,
    ) -> String {
        let kind = match declaration.kind {
            VariableDeclarationKind::Const => "const",
            VariableDeclarationKind::Let => "let",
            VariableDeclarationKind::Var => "var",
            _ => "const",
        };
        let mut parts = Vec::new();
        for declarator in &declaration.declarations {
            let name = self.print_declarator_name(declarator, indent);
            match &declarator.init {
                Some(init) => {
                    parts.push(format!("{name} = {}", self.print_expression(init, indent)))
                }
                None => parts.push(name),
            }
        }
        format!(
            "{kind} {}{}",
            parts.join(", "),
            if semicolon { ";" } else { "" }
        )
    }

    fn print_assignment_target(
        &self,
        target: &oxc_ast::ast::AssignmentTarget<'_>,
        _indent: usize,
    ) -> String {
        match target {
            oxc_ast::ast::AssignmentTarget::AssignmentTargetIdentifier(identifier) => {
                identifier.name.to_string()
            }
            _ => self.slice(target.span()).trim().to_string(),
        }
    }

    fn print_parameter(&self, parameter: &FormalParameter<'_>, indent: usize) -> String {
        let mut out = self.print_binding_pattern(&parameter.pattern, indent);
        if parameter.optional {
            out.push('?');
        }
        if let Some(annotation) = &parameter.type_annotation {
            out.push_str(": ");
            out.push_str(&self.print_type(&annotation.type_annotation, indent));
        }
        if let Some(initializer) = &parameter.initializer {
            out.push_str(" = ");
            out.push_str(&self.print_expression(initializer, indent));
        }
        out
    }

    fn print_type_arguments(
        &self,
        parameters: &TSTypeParameterInstantiation<'_>,
        indent: usize,
    ) -> String {
        format!(
            "<{}>",
            parameters
                .params
                .iter()
                .map(|parameter| self.print_type(parameter, indent))
                .collect::<Vec<_>>()
                .join(", ")
        )
    }

    fn print_type(&self, type_: &TSType<'_>, indent: usize) -> String {
        if let TSType::TSUnionType(union) = type_ {
            return union
                .types
                .iter()
                .map(|item| self.print_type(item, indent))
                .collect::<Vec<_>>()
                .join(" | ");
        }
        if let TSType::TSIntersectionType(intersection) = type_ {
            return intersection
                .types
                .iter()
                .map(|item| self.print_type(item, indent))
                .collect::<Vec<_>>()
                .join(" & ");
        }
        if let TSType::TSFunctionType(function) = type_ {
            let params = function
                .params
                .items
                .iter()
                .map(|parameter| {
                    let mut text = self.print_binding_pattern(&parameter.pattern, indent);
                    if parameter.optional {
                        text.push('?');
                    }
                    if let Some(annotation) = &parameter.type_annotation {
                        text.push_str(": ");
                        text.push_str(&self.print_type(&annotation.type_annotation, indent));
                    }
                    if let Some(initializer) = &parameter.initializer {
                        text.push_str(" = ");
                        text.push_str(&self.print_expression(initializer, indent));
                    }
                    text
                })
                .collect::<Vec<_>>()
                .join(", ");
            let type_parameters = function
                .type_parameters
                .as_deref()
                .map(|parameters| self.slice(parameters.span()).trim().to_string())
                .unwrap_or_default();
            return format!(
                "{type_parameters}({params}) => {}",
                self.print_type(&function.return_type.type_annotation, indent)
            );
        }
        if let TSType::TSParenthesizedType(parenthesized) = type_ {
            return format!(
                "({})",
                self.print_type(&parenthesized.type_annotation, indent)
            );
        }
        if let TSType::TSTypeReference(reference) = type_ {
            let name = self.slice(reference.type_name.span()).trim().to_string();
            let arguments = reference
                .type_arguments
                .as_deref()
                .map(|parameters| self.print_type_arguments(parameters, indent))
                .unwrap_or_default();
            return format!("{name}{arguments}");
        }
        let TSType::TSTypeLiteral(literal) = type_ else {
            return self.slice(type_.span()).trim().to_string();
        };
        if literal.members.is_empty() {
            return "{}".to_string();
        }
        let inner = " ".repeat(indent + 2);
        let parts: Vec<String> = literal
            .members
            .iter()
            .map(|member| match member {
                TSSignature::TSPropertySignature(property) => {
                    let mut text = String::new();
                    if property.readonly {
                        text.push_str("readonly ");
                    }
                    text.push_str(&self.print_property_key(&property.key));
                    if property.optional {
                        text.push('?');
                    }
                    if let Some(annotation) = &property.type_annotation {
                        text.push_str(": ");
                        text.push_str(&self.print_type(&annotation.type_annotation, indent + 2));
                    }
                    text.push(';');
                    text
                }
                TSSignature::TSIndexSignature(signature) => format!(
                    "[{}]: {};",
                    self.slice(signature.parameter.span()).trim(),
                    self.print_type(&signature.type_annotation.type_annotation, indent + 2)
                ),
                _ => {
                    let mut text = self.slice(member.span()).trim().to_string();
                    if !text.ends_with(';') {
                        text.push(';');
                    }
                    text
                }
            })
            .collect();
        format!(
            "{{\n{}\n{}}}",
            parts
                .iter()
                .map(|part| format!("{inner}{part}"))
                .collect::<Vec<_>>()
                .join("\n"),
            " ".repeat(indent)
        )
    }

    fn print_binding_pattern(&self, pattern: &BindingPattern<'_>, indent: usize) -> String {
        match pattern {
            BindingPattern::BindingIdentifier(identifier) => identifier.name.to_string(),
            BindingPattern::ObjectPattern(object) => {
                let mut parts = Vec::new();
                for property in &object.properties {
                    let key = match &property.key {
                        PropertyKey::StaticIdentifier(identifier) => identifier.name.to_string(),
                        PropertyKey::StringLiteral(_) => {
                            self.slice(property.key.span()).to_string()
                        }
                        _ => self.slice(property.key.span()).to_string(),
                    };
                    match (&property.value, property.shorthand) {
                        (BindingPattern::AssignmentPattern(assignment), true) => {
                            parts.push(format!(
                                "{key} = {}",
                                self.print_expression(&assignment.right, indent + 2)
                            ));
                        }
                        (_, true) => parts.push(key),
                        _ => parts.push(format!(
                            "{key}: {}",
                            self.print_binding_pattern(&property.value, indent + 2)
                        )),
                    }
                }
                if let Some(rest) = &object.rest {
                    parts.push(format!(
                        "...{}",
                        self.print_binding_pattern(&rest.argument, indent + 2)
                    ));
                }
                if parts.is_empty() {
                    "{}".to_string()
                } else {
                    let pad = " ".repeat(indent + 2);
                    format!(
                        "{{\n{}{}\n{}}}",
                        pad,
                        parts.join(&format!(",\n{pad}")),
                        " ".repeat(indent)
                    )
                }
            }
            BindingPattern::ArrayPattern(array) => {
                let mut parts = Vec::new();
                for element in &array.elements {
                    if let Some(element) = element {
                        parts.push(self.print_binding_pattern(element, indent + 2));
                    }
                }
                if let Some(rest) = &array.rest {
                    parts.push(format!(
                        "...{}",
                        self.print_binding_pattern(&rest.argument, indent + 2)
                    ));
                }
                format!("[{}]", parts.join(", "))
            }
            BindingPattern::AssignmentPattern(assignment) => format!(
                "{} = {}",
                self.print_binding_pattern(&assignment.left, indent),
                self.print_expression(&assignment.right, indent)
            ),
        }
    }

    fn print_jsx_element(&self, element: &JSXElement<'_>, indent: usize) -> String {
        let name = self.slice(element.opening_element.name.span());
        let mut attributes = String::new();
        let mut cursor = element.opening_element.name.span().end;
        let pad = " ".repeat(indent);
        let mut at_line_start = false;
        for attribute in &element.opening_element.attributes {
            let comments = self.comments_between(cursor, attribute.span().start);
            if !comments.is_empty() {
                for comment in comments {
                    attributes.push_str(&format!("\n\n{pad}{comment}"));
                }
                attributes.push_str(&format!("\n{pad}"));
                at_line_start = true;
            }
            cursor = attribute.span().end;
            match attribute {
                JSXAttributeItem::Attribute(attribute) => {
                    let JSXAttributeName::Identifier(identifier) = &attribute.name else {
                        continue;
                    };
                    if !at_line_start {
                        attributes.push(' ');
                    }
                    at_line_start = false;
                    attributes.push_str(identifier.name.as_str());
                    match &attribute.value {
                        Some(JSXAttributeValue::StringLiteral(literal)) => {
                            attributes.push('=');
                            attributes.push_str(&self.slice(literal.span));
                        }
                        Some(JSXAttributeValue::ExpressionContainer(container)) => {
                            if let Some(expression) = container.expression.as_expression() {
                                attributes.push_str(&format!(
                                    "={{{}}}",
                                    self.print_expression(
                                        expression,
                                        if indent > 0
                                            && matches!(expression, Expression::ObjectExpression(_))
                                        {
                                            indent + 2
                                        } else {
                                            indent
                                        },
                                    )
                                ));
                            }
                        }
                        _ => {}
                    }
                }
                JSXAttributeItem::SpreadAttribute(spread) => {
                    if !at_line_start {
                        attributes.push(' ');
                    }
                    at_line_start = false;
                    attributes.push_str(&format!(
                        "{{...{}}}",
                        self.print_expression(&spread.argument, indent)
                    ));
                }
            }
        }
        if element.closing_element.is_none() {
            return format!("<{name}{attributes} />");
        }
        format!(
            "<{name}{attributes}>{}</{name}>",
            self.print_jsx_children(&element.children, indent)
        )
    }

    fn print_jsx_children(&self, children: &[JSXChild<'_>], indent: usize) -> String {
        let mut out = String::new();
        for child in children {
            match child {
                JSXChild::Text(text) => out.push_str(self.slice(text.span)),
                JSXChild::ExpressionContainer(container) => {
                    if let Some(expression) = container.expression.as_expression() {
                        out.push_str(&format!(
                            "{{{}}}",
                            self.print_expression(expression, indent)
                        ));
                    }
                }
                JSXChild::Element(element) => {
                    out.push_str(&self.print_jsx_element(element, indent))
                }
                JSXChild::Fragment(fragment) => out.push_str(&format!(
                    "<>{}</>",
                    self.print_jsx_children(&fragment.children, indent)
                )),
                JSXChild::Spread(spread) => out.push_str(&format!(
                    "{{...{}}}",
                    self.print_expression(&spread.expression, indent)
                )),
            }
        }
        out
    }

    fn literal_string(&self, expression: &Expression<'_>) -> Value {
        json!({
            "type": "literal-type",
            "literal": {"type": "string", "value": self.print_expression(expression, 0)},
            "__source": self
                .source
                .get(expression.span().start as usize..expression.span().end as usize)
                .unwrap_or("")
        })
    }

    fn qualified_ref(&self, expression: &Expression<'_>) -> Option<Vec<String>> {
        fn walk<'b>(expression: &Expression<'b>, out: &mut Vec<String>) -> bool {
            match expression {
                Expression::ChainExpression(inner) => {
                    let Some(member) = inner.expression.member_expression() else {
                        return false;
                    };
                    let Some((object, last)) = chain_member_parts(member) else {
                        return false;
                    };
                    if !walk(object, out) {
                        return false;
                    }
                    out.push(last);
                    true
                }
                Expression::Identifier(identifier) => {
                    out.push(identifier.name.to_string());
                    true
                }
                Expression::StaticMemberExpression(member) => {
                    if !walk(&member.object, out) {
                        return false;
                    }
                    out.push(member.property.name.to_string());
                    true
                }
                Expression::ComputedMemberExpression(member) => {
                    let Expression::Identifier(identifier) = &member.expression else {
                        return false;
                    };
                    if !walk(&member.object, out) {
                        return false;
                    }
                    out.push(identifier.name.to_string());
                    true
                }
                Expression::ThisExpression(_) => {
                    out.push("this".to_string());
                    true
                }
                Expression::Super(_) => {
                    out.push("super".to_string());
                    true
                }
                Expression::TSNonNullExpression(inner) => walk(&inner.expression, out),
                Expression::TSAsExpression(inner) => walk(&inner.expression, out),
                Expression::TSSatisfiesExpression(inner) => walk(&inner.expression, out),
                Expression::TSInstantiationExpression(inner) => walk(&inner.expression, out),
                Expression::TSTypeAssertion(inner) => walk(&inner.expression, out),
                Expression::ParenthesizedExpression(inner) => walk(&inner.expression, out),
                Expression::CallExpression(call) => match &call.callee {
                    Expression::Identifier(_) => walk(&call.callee, out),
                    Expression::StaticMemberExpression(member) if !member.optional => {
                        walk(&call.callee, out)
                    }
                    Expression::ComputedMemberExpression(member) if !member.optional => {
                        walk(&call.callee, out)
                    }
                    // `getMemberExpressionNames` only recurses into a plain
                    // `MemberExpression` callee, never an optional one.
                    _ => false,
                },
                _ => false,
            }
        }
        let mut out = Vec::new();
        if walk(expression, &mut out) {
            Some(out)
        } else {
            None
        }
    }

    fn walk_refs(&self, expression: &Expression<'_>, out: &mut Vec<String>) {
        fn walk<'b>(expression: &Expression<'b>, out: &mut Vec<String>) {
            match expression {
                Expression::Identifier(identifier) => out.push(identifier.name.to_string()),
                Expression::ObjectExpression(object) => {
                    for property in &object.properties {
                        match property {
                            ObjectPropertyKind::ObjectProperty(property) => {
                                walk(&property.value, out)
                            }
                            ObjectPropertyKind::SpreadProperty(spread) => {
                                walk(&spread.argument, out)
                            }
                        }
                    }
                }
                Expression::LogicalExpression(inner) => {
                    walk(&inner.left, out);
                    walk(&inner.right, out);
                }
                Expression::ConditionalExpression(inner) => {
                    walk(&inner.test, out);
                    walk(&inner.consequent, out);
                    walk(&inner.alternate, out);
                }
                Expression::TemplateLiteral(template) => {
                    for item in &template.expressions {
                        walk(item, out);
                    }
                }
                Expression::BinaryExpression(inner) => {
                    walk(&inner.left, out);
                    walk(&inner.right, out);
                }
                Expression::CallExpression(call) => {
                    for argument in &call.arguments {
                        if let Some(argument) = argument.as_expression() {
                            walk(argument, out);
                        }
                    }
                }
                Expression::ChainExpression(inner) => {
                    if let Some(member) = inner.expression.member_expression() {
                        if let Some((object, _last)) = chain_member_parts(member) {
                            walk(object, out);
                        }
                    }
                }
                Expression::StaticMemberExpression(member) => walk(&member.object, out),
                Expression::ComputedMemberExpression(member) => walk(&member.object, out),
                Expression::TSNonNullExpression(inner) => walk(&inner.expression, out),
                Expression::TSAsExpression(inner) => walk(&inner.expression, out),
                Expression::TSSatisfiesExpression(inner) => walk(&inner.expression, out),
                Expression::TSInstantiationExpression(inner) => walk(&inner.expression, out),
                Expression::TSTypeAssertion(inner) => walk(&inner.expression, out),
                Expression::ParenthesizedExpression(inner) => walk(&inner.expression, out),
                Expression::UnaryExpression(inner) => walk(&inner.argument, out),
                Expression::AssignmentExpression(inner) => walk(&inner.right, out),
                Expression::SequenceExpression(inner) => {
                    for item in &inner.expressions {
                        walk(item, out);
                    }
                }
                Expression::AwaitExpression(inner) => walk(&inner.argument, out),
                Expression::YieldExpression(inner) => {
                    if let Some(argument) = &inner.argument {
                        walk(argument, out);
                    }
                }
                _ => {}
            }
        }
        walk(expression, out);
    }

    fn resolve_origin(&self, call: &CallExpression<'_>) -> Option<Dep> {
        let Expression::StaticMemberExpression(member) = &call.callee else {
            return None;
        };
        let component = self.react_function_at(self.loc(call.span.start))?;
        let mut target: &Expression<'_> = &member.object;
        while let Expression::CallExpression(inner) = target {
            let Expression::StaticMemberExpression(inner_member) = &inner.callee else {
                break;
            };
            target = &inner_member.object;
        }

        let prop_name = self
            .component_prop_name(component)
            .unwrap_or_else(|| "props".into());
        if let Some((prop, access_path)) = self.props_access(target, &prop_name) {
            let id = format!("{}:prop:{}", self.arena.ids[component], prop);
            return Some(Dep {
                id: hash::id(&[&prop]),
                name: prop.clone(),
                value: json!({"type": "ref", "refType": "named", "name": prop}),
                value_id: Some(id),
                value_path: Some(access_path),
            });
        }
        if let Some((base, segments)) = self.member_chain(target) {
            if self
                .component_props(component)
                .iter()
                .any(|prop| prop == &base)
            {
                // `JSXElement.ts:resolveOrigin` falls back to `findProp` for a
                // destructured prop. Props are deferred (M3c/M4b), so the id is
                // omitted; the access path is still exact.
                let mut value_path = vec![base.clone()];
                value_path.extend(segments);
                return Some(Dep {
                    id: hash::id(&[&base]),
                    name: base.clone(),
                    value: json!({"type": "ref", "refType": "named", "name": base}),
                    value_id: Some(format!("{}:prop:{}", self.arena.ids[component], base)),
                    value_path: Some(value_path),
                });
            }
            if let Some(param) = self.param_dependency(&base) {
                if param.value_id.is_some() {
                    let mut value_path = param.value_path.clone().unwrap_or_default();
                    value_path.extend(segments);
                    return Some(Dep {
                        value_path: Some(value_path),
                        ..param
                    });
                }
            }
            if let Some((prop, mut access_path)) = self.initializer_props_access(&base) {
                access_path.extend(segments);
                return Some(Dep {
                    id: hash::id(&[&prop]),
                    name: prop.clone(),
                    value: json!({"type": "ref", "refType": "named", "name": prop}),
                    value_id: Some(format!("{}:prop:{}", self.arena.ids[component], prop)),
                    value_path: Some(access_path),
                });
            }
            if let Some(id) = self.get_variable_id(&base) {
                return Some(Dep {
                    id: hash::id(&[&base]),
                    name: base.clone(),
                    value: json!({"type": "ref", "refType": "named", "name": base}),
                    value_id: Some(id),
                    value_path: if segments.is_empty() {
                        None
                    } else {
                        Some(segments)
                    },
                });
            }
        }
        None
    }

    fn this_member_chain(expression: &Expression<'_>) -> Option<Vec<String>> {
        fn walk(expression: &Expression<'_>, segments: &mut Vec<String>) -> bool {
            match expression {
                Expression::ThisExpression(_) => true,
                Expression::StaticMemberExpression(member) => {
                    if !walk(&member.object, segments) {
                        return false;
                    }
                    segments.push(member.property.name.to_string());
                    true
                }
                Expression::ParenthesizedExpression(inner) => walk(&inner.expression, segments),
                Expression::TSNonNullExpression(inner) => walk(&inner.expression, segments),
                _ => false,
            }
        }
        let mut segments = Vec::new();
        walk(expression, &mut segments).then_some(segments)
    }

    /// A local `const teams = this.state.teams || this.props.teams || []`
    /// then `teams.map(...)`: `JSXElement.resolveOrigin` follows the local
    /// initializer to the props member. Find that declaration for `base`.
    fn initializer_props_access(&self, base: &str) -> Option<(String, Vec<String>)> {
        fn find(expression: &Expression<'_>) -> Option<(String, Vec<String>)> {
            match expression {
                Expression::LogicalExpression(logical) => {
                    find(&logical.left).or_else(|| find(&logical.right))
                }
                Expression::ConditionalExpression(inner) => {
                    find(&inner.consequent).or_else(|| find(&inner.alternate))
                }
                Expression::ParenthesizedExpression(inner) => find(&inner.expression),
                Expression::TSNonNullExpression(inner) => find(&inner.expression),
                Expression::TSSatisfiesExpression(inner) => find(&inner.expression),
                Expression::TSAsExpression(inner) => find(&inner.expression),
                _ => {
                    let segments = Sim::this_member_chain(expression)?;
                    if segments.first().map(String::as_str) == Some("props") {
                        let prop = segments.get(1)?.clone();
                        return Some((prop, segments[1..].to_vec()));
                    }
                    None
                }
            }
        }
        for node in self.nodes.iter() {
            let AstKind::VariableDeclarator(declarator) = self.nodes.kind(node.id()) else {
                continue;
            };
            // Only bindings the traversal had reached can feed a render. A
            // same-named destructuring in a later class method is unrelated.
            if self.loc(declarator.span.start) > self.traversal_loc {
                continue;
            }
            let Some(init) = &declarator.init else {
                continue;
            };
            if let BindingPattern::BindingIdentifier(binding) = &declarator.id {
                if binding.name.as_str() == base {
                    if let Some(found) = find(init) {
                        return Some(found);
                    }
                }
                continue;
            }
            let BindingPattern::ObjectPattern(pattern) = &declarator.id else {
                continue;
            };
            let this_props = Sim::this_member_chain(init)
                .is_some_and(|segments| segments == ["props".to_string()]);
            if !this_props {
                continue;
            }
            for property in &pattern.properties {
                let key = match &property.key {
                    PropertyKey::StaticIdentifier(identifier) => identifier.name.as_str(),
                    _ => continue,
                };
                let value = match &property.value {
                    BindingPattern::BindingIdentifier(binding) => binding.name.as_str(),
                    BindingPattern::AssignmentPattern(assignment) => {
                        match &assignment.left {
                            BindingPattern::BindingIdentifier(binding) => binding.name.as_str(),
                            _ => continue,
                        }
                    }
                    _ => continue,
                };
                if value == base {
                    return Some((key.to_string(), vec![key.to_string()]));
                }
            }
        }
        None
    }

    fn props_access(
        &self,
        expression: &Expression<'_>,
        prop_name: &str,
    ) -> Option<(String, Vec<String>)> {
        if let Some(segments) = Self::this_member_chain(expression) {
            if segments.first().map(String::as_str) == Some("props") {
                return Some((segments.get(1)?.clone(), segments[1..].to_vec()));
            }
        }
        let (base, segments) = self.member_chain(expression)?;
        if base == "this" && segments.first().map(String::as_str) == Some("props") {
            return Some((segments.get(1)?.clone(), segments[1..].to_vec()));
        }
        if base == prop_name && !segments.is_empty() {
            return Some((segments[0].clone(), segments));
        }
        None
    }

    fn component_prop_name(&self, component: usize) -> Option<String> {
        let span = self.arena.candidates[component].span;
        for node in self.nodes.iter() {
            match node.kind() {
                AstKind::Function(function) if function.span.start == span.start => {
                    let param = function.params.items.first()?;
                    return param.pattern.get_identifier_name().map(|n| n.to_string());
                }
                AstKind::ArrowFunctionExpression(arrow) if arrow.span.start == span.start => {
                    let param = arrow.params.items.first()?;
                    return param.pattern.get_identifier_name().map(|n| n.to_string());
                }
                _ => {}
            }
        }
        None
    }

    fn component_props(&self, component: usize) -> Vec<String> {
        let span = self.arena.candidates[component].span;
        let mut names = Vec::new();
        let mut signature_name: Option<String> = None;
        let mut signature: Option<&FormalParameters<'_>> = None;
        for node in self.nodes.iter() {
            match node.kind() {
                AstKind::Function(function) if function.span == span => {
                    signature = Some(&function.params);
                }
                AstKind::ArrowFunctionExpression(arrow) if arrow.span == span => {
                    signature = Some(&arrow.params);
                }
                AstKind::VariableDeclarator(declarator) if declarator.span == span => {
                    let mut init = declarator.init.as_ref();
                    while let Some(Expression::CallExpression(call)) = init {
                        if let Some(index) = call.arguments.iter().position(|argument| {
                            matches!(
                                argument,
                                Argument::ArrowFunctionExpression(_)
                                    | Argument::FunctionExpression(_)
                            )
                        }) {
                            init = call.arguments[index].as_expression();
                            break;
                        }
                        init = None;
                    }
                    match init {
                        Some(Expression::ArrowFunctionExpression(arrow)) => {
                            signature = Some(&arrow.params);
                        }
                        Some(Expression::FunctionExpression(function)) => {
                            signature = Some(&function.params);
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        if let Some(first) = signature.and_then(|params| params.items.first()) {
            match &first.pattern {
                BindingPattern::BindingIdentifier(identifier) => {
                    signature_name = Some(identifier.name.to_string());
                    names.push(identifier.name.to_string());
                }
                BindingPattern::ObjectPattern(object) => {
                    for property in &object.properties {
                        match &property.key {
                            PropertyKey::StaticIdentifier(identifier) => {
                                names.push(identifier.name.to_string());
                            }
                            PropertyKey::StringLiteral(literal) => {
                                names.push(literal.value.as_str().unwrap_or("").to_string());
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        if let Some(props_name) = signature_name {
            for node in self.nodes.iter() {
                let AstKind::VariableDeclarator(declarator) = node.kind() else {
                    continue;
                };
                if declarator.span.start < span.start || declarator.span.end > span.end {
                    continue;
                }
                let Some(Expression::Identifier(init)) = &declarator.init else {
                    continue;
                };
                if init.name.as_str() != props_name {
                    continue;
                }
                let BindingPattern::ObjectPattern(object) = &declarator.id else {
                    continue;
                };
                for property in &object.properties {
                    match &property.key {
                        PropertyKey::StaticIdentifier(identifier) => {
                            names.push(identifier.name.to_string());
                        }
                        PropertyKey::StringLiteral(literal) => {
                            names.push(literal.value.as_str().unwrap_or("").to_string());
                        }
                        _ => {}
                    }
                }
            }
        }
        names
    }

    fn react_function_at(&self, loc: LocFact) -> Option<usize> {
        let exact = self.arena.loc_map.get(&(loc.line, loc.column)).copied();
        let start = exact.or_else(|| self.deepest_variable(loc))?;
        let mut current = Some(start);
        while let Some(index) = current {
            let candidate = &self.arena.candidates[index];
            if candidate.kind == "component" || candidate.kind == "hook" {
                return Some(index);
            }
            current = self.arena.parent[index];
        }
        None
    }

    fn bind_map_pattern(
        &self,
        pattern: &BindingPattern<'_>,
        origin: &Dep,
        path: &mut Vec<String>,
        out: &mut HashMap<String, Dep>,
    ) {
        match pattern {
            BindingPattern::BindingIdentifier(identifier) => {
                let name = identifier.name.to_string();
                let mut value_path = if origin.value_id.is_some() {
                    origin.value_path.clone().unwrap_or_default()
                } else {
                    Vec::new()
                };
                value_path.extend(path.iter().cloned());
                let dep = Dep {
                    id: hash::id(&[&name]),
                    name: name.clone(),
                    value: json!({"type": "ref", "refType": "named", "name": name}),
                    value_id: origin.value_id.clone(),
                    value_path: if value_path.is_empty() || origin.value_id.is_none() {
                        None
                    } else {
                        Some(value_path)
                    },
                };
                out.insert(name, dep);
            }
            BindingPattern::ObjectPattern(object) => {
                for property in &object.properties {
                    let key = if property.computed {
                        continue;
                    } else {
                        match &property.key {
                            PropertyKey::StaticIdentifier(identifier) => {
                                identifier.name.to_string()
                            }
                            PropertyKey::StringLiteral(literal) => {
                                literal.value.as_str().unwrap_or("").to_string()
                            }
                            _ => continue,
                        }
                    };
                    path.push(key);
                    self.bind_map_pattern(&property.value, origin, path, out);
                    path.pop();
                }
                if let Some(rest) = &object.rest {
                    self.bind_map_pattern(&rest.argument, origin, path, out);
                }
            }
            BindingPattern::ArrayPattern(array) => {
                for (index, element) in array.elements.iter().enumerate() {
                    if let Some(element) = element {
                        path.push(index.to_string());
                        self.bind_map_pattern(element, origin, path, out);
                        path.pop();
                    }
                }
                if let Some(rest) = &array.rest {
                    self.bind_map_pattern(&rest.argument, origin, path, out);
                }
            }
            BindingPattern::AssignmentPattern(assignment) => {
                self.bind_map_pattern(&assignment.left, origin, path, out);
            }
        }
    }
}

fn binding_names(pattern: &BindingPattern<'_>, out: &mut HashSet<String>) {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            out.insert(identifier.name.to_string());
        }
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                binding_names(&property.value, out);
            }
            if let Some(rest) = &object.rest {
                binding_names(&rest.argument, out);
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for element in array.elements.iter().flatten() {
                binding_names(element, out);
            }
            if let Some(rest) = &array.rest {
                binding_names(&rest.argument, out);
            }
        }
        BindingPattern::AssignmentPattern(assignment) => {
            binding_names(&assignment.left, out);
        }
    }
}

/// `STRUCTURAL_RENDER_TAGS` + the component-target predicate from
/// `db/fileDB.ts`: only `jsx` renders with an uppercase or dotted tag target
/// the rendered entity; everything else targets its own render site.
fn is_component_target(tag: &str, kind: &str) -> bool {
    if kind != "jsx" || tag.is_empty() {
        return false;
    }
    if matches!(
        tag,
        "Fragment" | "Loop" | "Ternary" | "ShortCircuit" | "Logical"
    ) {
        return false;
    }
    let first = tag.chars().next().unwrap_or('a');
    first.is_uppercase() || tag.contains('.')
}

fn is_dependency_source(source: &str) -> bool {
    source.starts_with("node:") || source.starts_with('@') || !source.contains('/')
}

fn needs_parentheses(
    expression: &Expression<'_>,
    parent: oxc_syntax::precedence::Precedence,
    right: bool,
) -> bool {
    let child = match expression {
        Expression::ParenthesizedExpression(inner) => {
            return needs_parentheses(&inner.expression, parent, right);
        }
        Expression::BinaryExpression(binary) => binary.precedence(),
        Expression::LogicalExpression(logical) => logical.precedence(),
        Expression::ConditionalExpression(_) | Expression::AssignmentExpression(_) => {
            return true;
        }
        Expression::SequenceExpression(_) => return true,
        _ => return false,
    };
    child < parent
        || (child == parent
            && (if right {
                !parent.is_right_associative()
            } else {
                parent.is_right_associative()
            }))
}

fn chain_member_parts<'a>(
    member: &'a MemberExpression<'a>,
) -> Option<(&'a Expression<'a>, String)> {
    match member {
        MemberExpression::StaticMemberExpression(inner) => {
            Some((&inner.object, inner.property.name.to_string()))
        }
        MemberExpression::ComputedMemberExpression(inner) => {
            let Expression::Identifier(identifier) = &inner.expression else {
                return None;
            };
            Some((&inner.object, identifier.name.to_string()))
        }
        MemberExpression::PrivateFieldExpression(inner) => {
            Some((&inner.object, inner.field.name.to_string()))
        }
    }
}

pub(crate) fn comments_in(source: &str, from: u32, to: u32) -> Vec<(u32, String)> {
    let Some(slice) = source.get(from as usize..to as usize) else {
        return Vec::new();
    };
    let bytes = slice.as_bytes();
    let mut out = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'/' {
            let end = slice[index..]
                .find('\n')
                .map_or(bytes.len(), |offset| index + offset);
            out.push((
                from + index as u32,
                slice[index..end].trim_end().to_string(),
            ));
            index = end;
        } else if bytes[index] == b'/' && index + 1 < bytes.len() && bytes[index + 1] == b'*' {
            let end = slice[index + 2..]
                .find("*/")
                .map_or(bytes.len(), |offset| index + 2 + offset + 2);
            out.push((from + index as u32, slice[index..end].to_string()));
            index = end;
        } else {
            index += 1;
        }
    }
    out
}

fn contains(scope: &crate::vars::SpanLoc, loc: LocFact) -> bool {
    let after_start = (loc.line, loc.column) >= (scope.start.line, scope.start.column);
    let before_end = (loc.line, loc.column) <= (scope.end.line, scope.end.column);
    after_start && before_end
}
