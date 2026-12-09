//! M6c: assemble the analyser's persisted per-file payloads in Rust.
//!
//! The extraction pass already walks the AST once and produces `VarFact`
//! trees whose JSON fragments are byte-compatible with the analyser's
//! serializers. This module turns those facts into the three payloads the JS
//! side writes verbatim:
//!
//! * `blob_json` — `JSON.stringify(File.getData())` minus the row-backed
//!   fields (`import`, `export`, `starExports`, `defaultExport`, `tsTypes`,
//!   `relations`) that are rehydrated from entity rows.
//! * `rows_json` — those row-backed fields.
//! * `blocked_vars_json` — `JSON.stringify(File.getBlockedVars())`.
//!
//! Ids are derived here with the same xxh3 vectors the analyser uses. Variable
//! hashes are computed over the exact `getDataInternal()` JSON shape, which is
//! why each variable's serialized form is built separately from its hash
//! input.

use std::collections::HashMap;

use serde_json::Value;

use crate::render::RenderFact;
use crate::{
    BlockScopeFact, FileFacts, LocFact, RelationFact, ScopeSpanFact, VarFact,
};

/// Resolution results JS owns (filesystem/tsconfig) and passes back in.
pub(crate) struct PayloadInput<'a> {
    pub path: &'a str,
    pub hash: &'a str,
    pub finger_print: &'a str,
    pub package_id: Option<&'a str>,
    /// Raw module specifier -> resolved import path.
    pub import_resolutions: &'a HashMap<String, String>,
    /// Raw dynamic specifier -> resolved project path (absent when unresolved).
    pub dynamic_resolutions: &'a HashMap<String, String>,
}

pub(crate) struct PayloadOutput {
    pub blob_json: String,
    pub rows_json: String,
    pub blocked_vars_json: String,
    /// True when a `literal-type` `__source` span is present; JS must replay
    /// Babel's generator over those values before persisting the blob.
    pub has_literal_source: bool,
}

fn quote(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn loc_json(loc: &LocFact) -> String {
    format!("{{\"line\":{},\"column\":{}}}", loc.line, loc.column)
}

fn scope_json(scope: &ScopeSpanFact) -> String {
    format!(
        "{{\"start\":{},\"end\":{}}}",
        loc_json(&scope.start),
        loc_json(&scope.end)
    )
}

/// Small ordered JSON object writer: key order is the persistence contract.
struct Obj {
    text: String,
}
impl Obj {
    fn new() -> Self {
        Self {
            text: String::from("{"),
        }
    }
    fn raw(&mut self, key: &str, value: &str) -> &mut Self {
        if self.text.len() > 1 {
            self.text.push(',');
        }
        self.text.push_str(&quote(key));
        self.text.push(':');
        self.text.push_str(value);
        self
    }
    fn string(&mut self, key: &str, value: &str) -> &mut Self {
        self.raw(key, &quote(value))
    }
    fn bool(&mut self, key: &str, value: bool) -> &mut Self {
        self.raw(key, if value { "true" } else { "false" })
    }
    fn opt_string(&mut self, key: &str, value: &Option<String>) -> &mut Self {
        if let Some(value) = value {
            self.string(key, value);
        }
        self
    }
    fn opt_bool(&mut self, key: &str, value: Option<bool>) -> &mut Self {
        if let Some(value) = value {
            self.bool(key, value);
        }
        self
    }
    fn opt_raw(&mut self, key: &str, value: &Option<String>) -> &mut Self {
        if let Some(value) = value {
            self.raw(key, value);
        }
        self
    }
    fn finish(self) -> String {
        format!("{}}}", self.text)
    }
}

fn truthy_json(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed != "null" && trimmed != "false"
}

/// Emit a render node in `ComponentInfoRender.getData()` key order.
fn render_json(render: &RenderFact, has_source: &mut bool) -> String {
    *has_source |= render.dependencies_json.contains("\"__source\"");
    let mut obj = Obj::new();
    obj.string("id", &render.id)
        .string("srcId", &render.src_id)
        .string("instanceId", &render.instance_id)
        .string("tag", &render.tag)
        .raw("dependencies", &render.dependencies_json)
        .bool("isDependency", render.is_dependency)
        .raw("loc", &loc_json(&render.loc))
        .opt_string("parentId", &render.parent_id)
        .raw("renderIndex", &render.render_index.to_string())
        .string("kind", &render.kind)
        .raw("children", &render_map(&render.children, has_source));
    obj.finish()
}

fn render_map(renders: &[RenderFact], has_source: &mut bool) -> String {
    let mut text = String::from("{");
    for (index, render) in renders.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&quote(&render.id));
        text.push(':');
        text.push_str(&render_json(render, has_source));
    }
    text.push('}');
    text
}

/// A variable plus its hash, serialized in `getData()` order.
fn var_json(variable: &VarFact, file: &str, blocked: bool, has_source: &mut bool) -> String {
    emit_var(variable, file, blocked, has_source)
}

fn var_map(vars: &[VarFact], file: &str, blocked: bool, has_source: &mut bool) -> String {
    let mut text = String::from("{");
    for (index, variable) in vars.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&quote(&variable.id));
        text.push(':');
        text.push_str(&var_json(variable, file, blocked, has_source));
    }
    text.push('}');
    text
}

fn emit_var(variable: &VarFact, file: &str, blocked: bool, has_source: &mut bool) -> String {
    let kind = variable.kind.as_str();
    let type_ = variable.type_.as_str();
    let nested = var_map(&variable.var, file, blocked, has_source);
    let children = render_map(&variable.children, has_source);
    let children_non_empty = !variable.children.is_empty();

    let is_normal_data = kind == "normal" && type_ == "data";
    let is_jsx = type_ == "jsx";
    let is_class = kind == "class";
    let is_call_hook = kind == "hook" && type_ == "data";
    let is_state = kind == "state";
    let is_ref = kind == "ref";
    let is_context = kind == "context";
    let is_property = kind == "property";
    let is_component = kind == "component";
    let is_memo_callback = kind == "memo" || kind == "callback";
    let is_hook_function = kind == "hook" && type_ == "function";
    let is_plain_function = (kind == "normal" && type_ == "function") || kind == "method";
    let is_react_function =
        is_component || is_hook_function || is_memo_callback;
    let is_function = is_plain_function || is_react_function;
    let is_class_component = is_component && variable.component_type.as_deref() == Some("Class");

    // `getDataInternal()`: the exact hash input. Built from the same fragments
    // as the public shape but in each class's internal order.
    let mut internal = Obj::new();
    if is_function {
        internal.raw("var", &nested);
        if let Some(scope) = &variable.scope {
            internal.raw("scope", &scope_json(scope));
        }
        internal.opt_bool("async", variable.async_);
        internal.opt_raw("return", &variable.return_json);
        internal.opt_raw("superClass", &variable.super_class_json);
    }
    if is_component {
        if let Some(component_type) = &variable.component_type {
            internal.string("componentType", component_type);
        }
        if let Some(contexts) = &variable.contexts {
            internal.raw("contexts", &string_array(contexts));
        }
        internal.bool("forwardRef", variable.forward_ref.unwrap_or(false));
        internal.bool("memo", variable.memo.unwrap_or(false));
        internal.opt_raw("propType", &variable.prop_type_json);
        if is_class_component {
            internal.opt_raw("stateType", &variable.state_type_json);
        }
    }
    if is_memo_callback {
        internal.opt_raw("reactDeps", &variable.react_deps_json);
    }
    if is_normal_data {
        internal.raw("name", &variable.name_json);
        internal.raw("children", &children);
    } else if is_jsx {
        internal.raw(
            "render",
            &variable
                .render
                .as_ref()
                .map(|render| render_json(render, has_source))
                .unwrap_or_else(|| "null".to_string()),
        );
        if let Some(src_id) = &variable.src_id {
            internal.string("srcId", src_id);
        }
    } else if is_class {
        internal.raw("name", &variable.name_json);
        internal.raw("var", &nested);
        if let Some(scope) = &variable.scope {
            internal.raw("scope", &scope_json(scope));
        }
        internal.opt_raw("superClass", &variable.super_class_json);
    } else if is_call_hook {
        internal.raw("name", &variable.name_json);
        internal.opt_raw("call", &variable.call_json);
    } else if is_state {
        internal.raw("name", &variable.name_json);
        internal.opt_string("setter", &variable.setter);
        internal.opt_raw("stateType", &variable.state_type_json);
    } else if is_ref {
        internal.raw("name", &variable.name_json);
        internal.opt_raw("defaultData", &variable.default_data_json);
    } else if is_context {
        internal.raw("name", &variable.name_json);
        internal.opt_string("context", &variable.context);
    } else if is_property {
        internal.raw("name", &variable.name_json);
    }
    let internal = internal.finish();
    let hash = crate::hash::id(&[&internal]);

    // Public `getData()` shape.
    let mut obj = Obj::new();
    obj.string("id", &variable.id)
        .raw("name", &variable.name_json)
        .string("kind", kind)
        .string("type", type_)
        .string("file", file)
        .string("hash", &hash)
        .opt_string("parentId", &variable.parent_id)
        .opt_string("declarationKind", &variable.declaration_kind)
        .raw("dependencies", &variable.dependencies_json)
        .raw("loc", &loc_json(&variable.loc));
    obj.opt_bool("isStatic", variable.is_static)
        .opt_string("memberKind", &variable.member_kind);

    if is_function {
        obj.raw("var", &nested);
        if let Some(scope) = &variable.scope {
            obj.raw("scope", &scope_json(scope));
        }
        obj.opt_bool("async", variable.async_)
            .opt_raw("return", &variable.return_json)
            .opt_raw("superClass", &variable.super_class_json);
        let attach_children = (!blocked && type_ == "function" && kind != "class")
            || (is_component && children_non_empty);
        if attach_children && children_non_empty {
            obj.raw("children", &children);
        }
        if is_react_function {
            if let Some(states) = &variable.states {
                obj.raw("states", &string_array(states));
            }
            if let Some(refs) = &variable.refs {
                obj.raw("refs", &string_array(refs));
            }
            if let Some(props) = &variable.props_json {
                obj.raw("props", props);
            }
            obj.opt_string("propName", &variable.prop_name);
            if let Some(hooks) = &variable.hooks {
                obj.raw("hooks", &string_array(hooks));
            }
            if let Some(effects) = &variable.effects_json {
                obj.raw("effects", effects);
            }
        }
        if is_component {
            if let Some(component_type) = &variable.component_type {
                obj.string("componentType", component_type);
            }
            if let Some(contexts) = &variable.contexts {
                obj.raw("contexts", &string_array(contexts));
            }
            if variable.forward_ref.unwrap_or(false) {
                obj.bool("forwardRef", true);
            }
            if variable.memo.unwrap_or(false) {
                obj.bool("memo", true);
            }
            if let Some(prop_type) = &variable.prop_type_json {
                if truthy_json(prop_type) {
                    obj.raw("propType", prop_type);
                }
            }
        }
        if is_class_component {
            if let Some(state_type) = &variable.state_type_json {
                if truthy_json(state_type) {
                    obj.raw("stateType", state_type);
                }
            }
        }
        if is_memo_callback {
            if let Some(react_deps) = &variable.react_deps_json {
                obj.raw("reactDeps", react_deps);
            }
        }
    } else if is_normal_data {
        obj.raw("children", &children);
    } else if is_jsx {
        let render = variable
            .render
            .as_ref()
            .map(|_| render_root_json(variable, blocked, has_source))
            .unwrap_or_else(|| "null".to_string());
        obj.raw("render", &render);
        if let Some(src_id) = &variable.src_id {
            obj.string("srcId", src_id);
        }
    } else if is_class {
        obj.raw("var", &nested);
        if let Some(scope) = &variable.scope {
            obj.raw("scope", &scope_json(scope));
        }
        obj.opt_raw("superClass", &variable.super_class_json);
    } else if is_call_hook {
        obj.opt_raw("call", &variable.call_json);
    } else if is_state {
        obj.opt_string("setter", &variable.setter)
            .opt_raw("stateType", &variable.state_type_json);
    } else if is_ref {
        obj.opt_raw("defaultData", &variable.default_data_json);
    } else if is_context {
        obj.opt_string("context", &variable.context);
    }

    obj.finish()
}

/// Reproduce `getData()` for a JSX variable's root render, including the
/// blocked-synthetic renderIndex reset.
fn render_root_json(variable: &VarFact, blocked: bool, has_source: &mut bool) -> String {
    let Some(render) = &variable.render else {
        return "null".to_string();
    };
    let mut fact = render.clone();
    if blocked && fact.parent_id.is_none() && variable.name.starts_with("jsx@") {
        fact.render_index = 0;
    }
    render_json(&fact, has_source)
}

/// Insert `scopeId` in the base-field position (after `loc`) for blocked vars.
fn insert_scope_id(json: String, id: &str) -> String {
    // `buildBlockedVars` spreads `scopeId` after `getData()`, so it is the
    // final key of the top-level object. Appending before the closing brace is
    // exact; searching for `loc` would hit the nested `name.loc` instead.
    let mut out = json;
    out.pop();
    out.push_str(",\"scopeId\":");
    out.push_str(&quote(id));
    out.push('}');
    out
}

fn string_array(values: &[String]) -> String {
    let mut text = String::from("[");
    for (index, value) in values.iter().enumerate() {
        if index > 0 {
            text.push(',');
        }
        text.push_str(&quote(value));
    }
    text.push(']');
    text
}

fn find_variable_id(
    vars: &[VarFact],
    name: &str,
    line: u32,
    column: u32,
) -> Option<String> {
    for variable in vars {
        if variable.name == name && variable.loc.line == line && variable.loc.column == column {
            return Some(variable.id.clone());
        }
        if let Some(found) = find_variable_id(&variable.var, name, line, column) {
            return Some(found);
        }
    }
    None
}

fn block_span_key(scope: &BlockScopeFact) -> String {
    format!(
        "{}:{}:{}:{}",
        scope.start.line, scope.start.column, scope.end.line, scope.end.column
    )
}

fn block_id(path: &str, start: &LocFact, end: &LocFact) -> String {
    let key = format!(
        "{}:{}:{}:{}",
        start.line, start.column, end.line, end.column
    );
    crate::hash::id(&[path, "block-scope", &key])
}

fn block_scopes_json(
    facts: &FileFacts,
    path: &str,
    variable_id_by_name: &HashMap<String, String>,
) -> Vec<String> {
    let mut out = Vec::with_capacity(facts.block_scopes.len());
    for scope in &facts.block_scopes {
        let mut obj = Obj::new();
        obj.string("id", &block_id(path, &scope.start, &scope.end));
        if let Some(parent) = &scope.parent {
            let parent_id = if parent.kind == "block" {
                match (&parent.start, &parent.end) {
                    (Some(start), Some(end)) => Some(block_id(path, start, end)),
                    _ => None,
                }
            } else if let Some(owner) = &parent.owner {
                let found = find_variable_id(&facts.vars, &owner.name, owner.line, owner.column)
                    .or_else(|| {
                        facts
                            .blocked_vars
                            .iter()
                            .filter_map(|blocked| blocked.variable.as_ref())
                            .find_map(|variable| {
                                find_variable_id(
                                    std::slice::from_ref(variable),
                                    &owner.name,
                                    owner.line,
                                    owner.column,
                                )
                            })
                    })
                    .or_else(|| variable_id_by_name.get(&owner.name).cloned())
                    .unwrap_or_else(|| crate::hash::id(&[path, &owner.name]));
                Some(format!("scope:block:{found}"))
            } else {
                None
            };
            if let Some(parent_id) = parent_id {
                obj.string("parentId", &parent_id);
            }
        }
        let mut span = Obj::new();
        span.raw("start", &loc_json(&scope.start))
            .raw("end", &loc_json(&scope.end));
        obj.raw("scope", &span.finish());
        out.push(obj.finish());
    }
    out
}

struct RelationOwned {
    from_id: String,
    to_id: String,
    kind: String,
    line: u32,
    column: u32,
    data_json: Option<String>,
}

impl RelationOwned {
    fn from_fact(fact: &RelationFact) -> Self {
        Self {
            from_id: fact.from_id.clone(),
            to_id: fact.to_id.clone(),
            kind: fact.kind.clone(),
            line: fact.line,
            column: fact.column,
            data_json: (!fact.data_json.is_empty()).then(|| fact.data_json.clone()),
        }
    }
    fn plain(&self) -> bool {
        let Some(data) = &self.data_json else {
            return true;
        };
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return false;
        };
        match value {
            Value::Object(map) => !matches!(map.get("accessPath"), Some(Value::Array(_))),
            _ => false,
        }
    }
    fn is_traversal(&self) -> bool {
        if self.kind == "re-export" || self.kind == "dynamic-import" {
            return true;
        }
        if self.kind != "usage-read" {
            return false;
        }
        let Some(data) = &self.data_json else {
            return true;
        };
        let Ok(value) = serde_json::from_str::<Value>(data) else {
            return false;
        };
        match value {
            Value::Object(map) => {
                map.get("ownerKind").and_then(Value::as_str) == Some("component")
                    && self.from_id.contains(":prop:")
            }
            _ => false,
        }
    }
    fn json(&self) -> String {
        let mut obj = Obj::new();
        obj.string("from_id", &self.from_id)
            .string("to_id", &self.to_id)
            .string("kind", &self.kind)
            .raw("line", &self.line.to_string())
            .raw("column", &self.column.to_string())
            .opt_raw("data_json", &self.data_json);
        obj.finish()
    }
}

fn dotted_render_relations(facts: &FileFacts) -> Vec<RelationOwned> {
    let mut ids_by_name: HashMap<String, String> = HashMap::new();
    for variable in &facts.vars {
        collect_variable_names(variable, &mut ids_by_name);
    }
    // `comAddRender` resolves the dotted base through `file.getVariableID`,
    // which only sees the root/function-nested tree — never block-scoped vars.
    // Keep the lookup identical or we emit relations JS cannot see.
    let mut out = Vec::new();
    for variable in &facts.vars {
        collect_dotted_renders(variable, &ids_by_name, &mut out);
    }
    for blocked in &facts.blocked_vars {
        if let Some(variable) = &blocked.variable {
            collect_dotted_renders(variable, &ids_by_name, &mut out);
        }
    }
    out
}

fn collect_variable_names(variable: &VarFact, ids: &mut HashMap<String, String>) {
    ids.entry(variable.name.clone()).or_insert_with(|| variable.id.clone());
    for child in &variable.var {
        collect_variable_names(child, ids);
    }
}

fn collect_dotted_renders(
    variable: &VarFact,
    ids: &HashMap<String, String>,
    out: &mut Vec<RelationOwned>,
) {
    for render in &variable.children {
        collect_dotted_render(render, ids, out);
    }
    if let Some(render) = &variable.render {
        collect_dotted_render(render, ids, out);
    }
    for child in &variable.var {
        collect_dotted_renders(child, ids, out);
    }
}

fn collect_dotted_render(
    render: &RenderFact,
    ids: &HashMap<String, String>,
    out: &mut Vec<RelationOwned>,
) {
    if render.tag.contains('.') && !render.src_id.is_empty() {
        // JS only records the dotted relation once `addRender` resolved the
        // tag to a real variable. Path-like fallback srcIds never register.
        if !render.src_id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return;
        }
        if let Some(base) = render.tag.split('.').next() {
            if let Some(base_id) = ids.get(base) {
                out.push(RelationOwned {
                    from_id: base_id.clone(),
                    to_id: render.src_id.clone(),
                    kind: "usage-read".to_string(),
                    line: render.loc.line,
                    column: render.loc.column,
                    data_json: None,
                });
            }
        }
    }
    for child in &render.children {
        collect_dotted_render(child, ids, out);
    }
}

fn relations_json(facts: &FileFacts, input: &PayloadInput<'_>) -> Vec<String> {
    let mut relations: Vec<RelationOwned> = facts.relations.iter().map(RelationOwned::from_fact).collect();
    relations.extend(dotted_render_relations(facts));

    // Re-export relations appended by `buildFromFacts`.
    for statement in &facts.imports {
        if !statement.re_export {
            continue;
        }
        let source = resolve_import(input, &statement.source);
        for specifier in &statement.specifiers {
            let from_id = format!(
                "symbol:re-export:{}:{}",
                input.path, specifier.local_name
            );
            let exists = relations.iter().any(|relation| {
                relation.kind == "re-export"
                    && relation.from_id == from_id
                    && relation.line == specifier.loc.line
                    && relation.column == specifier.loc.column
            });
            if exists {
                continue;
            }
            let mut data = Obj::new();
            data.string("name", &specifier.local_name)
                .string(
                    "importedName",
                    specifier
                        .imported_name
                        .as_deref()
                        .unwrap_or(&specifier.local_name),
                )
                .string("source", &source);
            relations.push(RelationOwned {
                from_id: from_id.clone(),
                to_id: from_id,
                kind: "re-export".to_string(),
                line: specifier.loc.line,
                column: specifier.loc.column,
                data_json: Some(data.finish()),
            });
        }
    }

    // Dynamic imports: JS-owned target resolution, raw source in the payload.
    for dynamic in &facts.dynamic_imports {
        let Some(target) = input.dynamic_resolutions.get(&dynamic.source) else {
            continue;
        };
        if target == input.path {
            continue;
        }
        let mut data = Obj::new();
        data.string("source", &dynamic.source);
        relations.push(RelationOwned {
            from_id: dynamic.owner.clone(),
            to_id: target.clone(),
            kind: "dynamic-import".to_string(),
            line: dynamic.loc.line,
            column: dynamic.loc.column,
            data_json: Some(data.finish()),
        });
    }

    // Same-line type-annotation reads: Babel visits parameters left to right.
    let mut start = 0;
    while start < relations.len() {
        let mut end = start + 1;
        let first_line = relations[start].line;
        let first_kind = relations[start].kind.clone();
        let first_to = relations[start].to_id.clone();
        let first_plain = relations[start].plain();
        if first_plain {
            while end < relations.len()
                && relations[end].line == first_line
                && relations[end].kind == first_kind
                && relations[end].to_id == first_to
                && relations[end].plain()
            {
                end += 1;
            }
            if end - start > 1 {
                relations[start..end].sort_by_key(|relation| relation.column);
            }
        }
        start = end;
    }

    // Restore the analyser's two-pass append order.
    let mut traversal: Vec<RelationOwned> = Vec::new();
    let mut usage: Vec<RelationOwned> = Vec::new();
    for relation in relations {
        if relation.is_traversal() {
            traversal.push(relation);
        } else {
            usage.push(relation);
        }
    }
    traversal.sort_by_key(|relation| (relation.line, relation.column));
    traversal.extend(usage);
    traversal.iter().map(RelationOwned::json).collect()
}

fn resolve_import(input: &PayloadInput<'_>, source: &str) -> String {
    input
        .import_resolutions
        .get(source)
        .cloned()
        .unwrap_or_else(|| source.to_string())
}

fn imports_json(facts: &FileFacts, input: &PayloadInput<'_>) -> String {
    let mut map = String::from("{");
    let mut first = true;
    for statement in &facts.imports {
        let source = resolve_import(input, &statement.source);
        for specifier in &statement.specifiers {
            if !first {
                map.push(',');
            }
            first = false;
            map.push_str(&quote(&specifier.local_name));
            map.push(':');
            let mut obj = Obj::new();
            obj.string("localName", &specifier.local_name)
                .raw(
                    "importedName",
                    &specifier
                        .imported_name
                        .as_ref()
                        .map(|name| quote(name))
                        .unwrap_or_else(|| "null".to_string()),
                )
                .string("source", &source)
                .string("type", &specifier.type_)
                .string("importKind", &specifier.import_kind);
            map.push_str(&obj.finish());
        }
    }
    map.push('}');
    map
}

fn exports_json(
    facts: &FileFacts,
    input: &PayloadInput<'_>,
    variable_id_by_name: &HashMap<String, String>,
    type_id_by_name: &HashMap<String, String>,
) -> String {
    let mut map = String::from("{");
    let mut first = true;
    for exported in &facts.exports {
        if !first {
            map.push(',');
        }
        first = false;
        let id = variable_id_by_name
            .get(&exported.name)
            .cloned()
            .or_else(|| type_id_by_name.get(&exported.name).cloned())
            .unwrap_or_else(|| crate::hash::id(&[input.path, &exported.name]));
        map.push_str(&quote(&exported.name));
        map.push(':');
        let mut obj = Obj::new();
        obj.string("id", &id)
            .string("name", &exported.name)
            .string("type", &exported.type_)
            .string("exportKind", &exported.export_kind);
        map.push_str(&obj.finish());
    }
    map.push('}');
    map
}

fn star_exports_json(facts: &FileFacts, input: &PayloadInput<'_>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for star in &facts.star_exports {
        let source = resolve_import(input, &star.source);
        if !out.contains(&source) {
            out.push(source);
        }
    }
    out
}

fn default_export(facts: &FileFacts) -> Option<String> {
    facts
        .exports
        .iter()
        .find(|exported| exported.type_ == "default")
        .map(|exported| exported.name.clone())
}

fn has_source_in(value: &str, flag: &mut bool) {
    *flag |= value.contains("\"__source\"");
}

fn ts_types_json(facts: &FileFacts, path: &str) -> (String, HashMap<String, String>) {
    let mut types: Vec<Value> = serde_json::from_str(&facts.ts_types_json).unwrap_or_default();
    let mut ids: HashMap<String, String> = HashMap::new();
    let mut out = String::from("{");
    let mut first = true;
    for type_ in types.iter_mut() {
        let Some(name) = type_
            .get("name")
            .and_then(|name| name.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string)
        else {
            continue;
        };
        let type_id = crate::hash::id(&[path, &name]);
        let name_id = crate::hash::id(&[&name]);
        ids.insert(name, type_id.clone());
        if let Some(object) = type_.as_object_mut() {
            if let Some(name_object) = object.get_mut("name").and_then(Value::as_object_mut) {
                name_object.insert("id".to_string(), Value::String(name_id));
            }
            object.insert("id".to_string(), Value::String(type_id.clone()));
        }
        if !first {
            out.push(',');
        }
        first = false;
        out.push_str(&quote(&type_id));
        out.push(':');
        out.push_str(&serde_json::to_string(type_).unwrap_or_else(|_| "{}".to_string()));
    }
    out.push('}');
    (out, ids)
}

fn blocked_vars_json(
    facts: &FileFacts,
    path: &str,
    block_ids: &HashMap<String, String>,
    has_source: &mut bool,
) -> String {
    let mut scopes: Vec<(String, Vec<String>)> = Vec::new();
    let mut index_by_id: HashMap<String, usize> = HashMap::new();
    for blocked in &facts.blocked_vars {
        let Some(variable) = &blocked.variable else {
            continue;
        };
        let key = format!(
            "{}:{}:{}:{}",
            blocked.block_start.line,
            blocked.block_start.column,
            blocked.block_end.line,
            blocked.block_end.column
        );
        let Some(id) = block_ids.get(&key) else {
            continue;
        };
        let entry = index_by_id.entry(id.clone()).or_insert_with(|| {
            scopes.push((id.clone(), Vec::new()));
            scopes.len() - 1
        });
        let mut json = var_json(variable, path, true, has_source);
        // `buildBlockedVars` sets `scopeId` after `getData`.
        json = insert_scope_id(json, id);
        scopes[*entry].1.push(format!("{}:{}", quote(&variable.id), json));
    }
    let mut out = String::from("{");
    for (position, (id, variables)) in scopes.iter().enumerate() {
        if position > 0 {
            out.push(',');
        }
        out.push_str(&quote(id));
        out.push(':');
        out.push('{');
        out.push_str(&variables.join(","));
        out.push('}');
    }
    out.push('}');
    out
}

/// Assemble every persisted payload for one extracted file.
pub(crate) fn build_payload(
    facts: &FileFacts,
    input: &PayloadInput<'_>,
) -> PayloadOutput {
    let mut has_literal_source = false;
    has_source_in(&facts.ts_types_json, &mut has_literal_source);

    // Root-scope name -> id, mirroring `buildFromFacts`.
    let mut variable_id_by_name: HashMap<String, String> = HashMap::new();
    for variable in &facts.vars {
        variable_id_by_name.insert(variable.name.clone(), variable.id.clone());
    }
    let (types_json, type_id_by_name) = ts_types_json(facts, input.path);
    let imports = imports_json(facts, input);
    let exports = exports_json(facts, input, &variable_id_by_name, &type_id_by_name);
    let stars = star_exports_json(facts, input);
    let default_export = default_export(facts);
    let relations = relations_json(facts, input);
    let block_scopes = block_scopes_json(facts, input.path, &variable_id_by_name);

    let mut block_ids: HashMap<String, String> = HashMap::new();
    for scope in &facts.block_scopes {
        block_ids.insert(
            block_span_key(scope),
            block_id(input.path, &scope.start, &scope.end),
        );
    }

    let var_map_json = var_map(&facts.vars, input.path, false, &mut has_literal_source);
    let blocked = blocked_vars_json(facts, input.path, &block_ids, &mut has_literal_source);

    // Blob: `getData()` minus the row-backed fields.
    let mut blob = Obj::new();
    blob.string("path", input.path)
        .string("fingerPrint", input.finger_print)
        .string("hash", input.hash)
        .opt_string("package_id", &input.package_id.map(str::to_string))
        .raw("var", &var_map_json);
    if !block_scopes.is_empty() {
        blob.raw("blockScopes", &format!("[{}]", block_scopes.join(",")));
    }
    if let Some(entry_point) = &facts.entry_point_json {
        blob.raw("entryPoint", entry_point);
    }
    let blob_json = blob.finish();
    // The flag drives JS-side Babel regeneration, so any `__source` fragment
    // anywhere in the payload (not just render dependencies) must trip it.
    has_source_in(&blob_json, &mut has_literal_source);
    has_source_in(&blocked, &mut has_literal_source);

    // Rows: the fields rehydrated from entity rows.
    let mut rows = Obj::new();
    rows.raw("import", &imports)
        .raw("export", &exports)
        .raw("starExports", &string_array(&stars));
    if let Some(default_export) = &default_export {
        rows.string("defaultExport", default_export);
    }
    rows.raw("tsTypes", &types_json)
        .raw("relations", &format!("[{}]", relations.join(",")));

    PayloadOutput {
        blob_json,
        rows_json: rows.finish(),
        blocked_vars_json: blocked,
        has_literal_source,
    }
}

/// True when Babel's generator may format this literal differently from the
/// native printer. All observed divergences are multi-line JSX, block-bodied
/// arrows, or comments; everything else is byte-identical.
fn literal_candidate(source: &str) -> bool {
    source.contains('\n')
        && (source.contains('<') || source.contains("=>") || source.contains("//"))
}

fn strip_value(value: &mut Value) -> bool {
    match value {
        Value::Object(map) => {
            let mut changed = false;
            if map.get("type").and_then(Value::as_str) == Some("literal-type") {
                if let Some(Value::String(source)) = map.get("__source") {
                    if !literal_candidate(source) {
                        map.remove("__source");
                        changed = true;
                    }
                }
            }
            for child in map.values_mut() {
                changed |= strip_value(child);
            }
            changed
        }
        Value::Array(items) => {
            let mut changed = false;
            for child in items {
                changed |= strip_value(child);
            }
            changed
        }
        _ => false,
    }
}

fn strip_json(raw: &str) -> String {
    if !raw.contains("__source") {
        return raw.to_string();
    }
    let Ok(mut value) = serde_json::from_str::<Value>(raw) else {
        return raw.to_string();
    };
    if !strip_value(&mut value) {
        return raw.to_string();
    }
    serde_json::to_string(&value).unwrap_or_else(|_| raw.to_string())
}

fn strip_render(render: &mut RenderFact) {
    render.dependencies_json = strip_json(&render.dependencies_json);
    for child in &mut render.children {
        strip_render(child);
    }
}

fn strip_var(variable: &mut VarFact) {
    variable.name_json = strip_json(&variable.name_json);
    variable.dependencies_json = strip_json(&variable.dependencies_json);
    for field in [
        &mut variable.effects_json,
        &mut variable.react_deps_json,
        &mut variable.call_json,
        &mut variable.default_data_json,
        &mut variable.return_json,
        &mut variable.props_json,
        &mut variable.prop_type_json,
        &mut variable.state_type_json,
        &mut variable.super_class_json,
    ] {
        if let Some(raw) = field {
            *raw = strip_json(raw);
        }
    }
    if let Some(render) = &mut variable.render {
        strip_render(render);
    }
    for render in &mut variable.children {
        strip_render(render);
    }
    for child in &mut variable.var {
        strip_var(child);
    }
}

/// Remove `__source` from every literal the native printer already matches.
/// Candidate literals keep it so the JS pass can regenerate them with Babel.
pub(crate) fn strip_non_candidate_sources(facts: &mut FileFacts) {
    facts.ts_types_json = strip_json(&facts.ts_types_json);
    if let Some(raw) = &mut facts.entry_point_json {
        *raw = strip_json(raw);
    }
    for relation in &mut facts.relations {
        relation.data_json = strip_json(&relation.data_json);
    }
    for variable in &mut facts.vars {
        strip_var(variable);
    }
    for blocked in &mut facts.blocked_vars {
        if let Some(variable) = &mut blocked.variable {
            strip_var(variable);
        }
    }
}
