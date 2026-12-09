//! Usage relations (M5): `usageCollector.ts`, `memberExpression.ts` prop reads
//! and `componentDB.comAddPropUsage`, gated byte-for-byte against the golden
//! `fileData.relations` usage edges.

use std::collections::{HashMap, HashSet};

use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_semantic::{AstNodes, Scoping};
use oxc_span::{GetSpan, Span};

use crate::hash;
use crate::vars::{
    deepest_variable_at, get_variable_id, hidden_from_variable_tree, is_react_variable,
    react_function_at, scope_contains, Extras, ImportInfo, NameId, VarArena,
};
use crate::{Lines, LocFact, RelationFact};

type ImportMap = HashMap<String, ImportInfo>;

#[derive(Clone)]
struct Owner {
    id: String,
    kind: &'static str,
    parent: Option<usize>,
}

#[derive(Default)]
struct Target {
    id: String,
    hidden: Option<&'static str>,
}

struct MemberTarget {
    id: String,
    hidden: Option<&'static str>,
    access_path: Option<Vec<String>>,
    is_optional: bool,
    is_computed: bool,
}

struct Collector<'a> {
    path: &'a str,
    lines: &'a Lines<'a>,
    nodes: &'a AstNodes<'a>,
    scoping: &'a Scoping,
    arena: &'a VarArena,
    jsx_src: &'a HashMap<String, String>,
    extras: &'a mut Extras,
    imports: &'a ImportMap,
    ts_types: HashMap<String, String>,
    seen: HashSet<String>,
    prop_seen: HashSet<(String, String, u32, u32)>,
    usage_props: HashMap<usize, HashSet<String>>,
    relations: Vec<RelationFact>,
}

pub(crate) fn collect_usage(
    path: &str,
    lines: &Lines<'_>,
    nodes: &AstNodes<'_>,
    scoping: &Scoping,
    arena: &VarArena,
    jsx_src: &HashMap<String, String>,
    extras: &mut Extras,
    imports: &ImportMap,
) -> Vec<RelationFact> {
    let mut ts_types = HashMap::new();
    for (_, node) in nodes.iter_enumerated() {
        match node.kind() {
            AstKind::TSTypeAliasDeclaration(declaration) => {
                ts_types.insert(
                    declaration.id.name.to_string(),
                    hash::id(&[path, declaration.id.name.as_str()]),
                );
            }
            AstKind::TSInterfaceDeclaration(declaration) => {
                ts_types.insert(
                    declaration.id.name.to_string(),
                    hash::id(&[path, declaration.id.name.as_str()]),
                );
            }
            _ => {}
        }
    }
    let mut collector = Collector {
        path,
        lines,
        nodes,
        scoping,
        arena,
        jsx_src,
        extras,
        imports,
        ts_types,
        seen: HashSet::new(),
        prop_seen: HashSet::new(),
        usage_props: HashMap::new(),
        relations: Vec::new(),
    };
    collector.prop_pass();
    collector.usage_pass();
    collector.relations
}

impl<'a> Collector<'a> {
    fn loc(&self, offset: u32) -> LocFact {
        self.lines.loc(offset)
    }

    fn owner_candidate(&self, index: usize) -> Owner {
        Owner {
            id: self.arena.ids[index].clone(),
            kind: self.arena.candidates[index].kind,
            parent: self.arena.parent[index],
        }
    }

    fn module_owner(&self) -> Owner {
        Owner {
            id: format!("scope:module:{}", self.path),
            kind: "module",
            parent: None,
        }
    }

    fn exact_at(&self, loc: LocFact) -> Option<usize> {
        self.arena.loc_map.get(&(loc.line, loc.column)).copied()
    }

    fn is_component(&self, index: usize) -> bool {
        self.arena.candidates[index].kind == "component"
    }

    fn is_react(&self, index: usize) -> bool {
        is_react_variable(&self.arena.candidates[index])
    }

    fn candidate_index(&self, id: &str) -> Option<usize> {
        self.arena.ids.iter().position(|candidate| candidate == id)
    }

    /// Babel only treats arrow/functions *expressions* as the owner function;
    /// object and class methods are not `FunctionExpression` there.
    fn is_expression_function(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let parent = self.nodes.parent_id(node_id);
        !matches!(
            self.nodes.kind(parent),
            AstKind::ObjectProperty(property) if property.method
        ) && !matches!(
            self.nodes.kind(parent),
            AstKind::MethodDefinition(_) | AstKind::PropertyDefinition(_)
        )
    }

    fn declaration_loc(&self, kind: AstKind<'a>) -> Option<LocFact> {
        match kind {
            AstKind::VariableDeclarator(declarator) => Some(self.loc(declarator.id.span().start)),
            AstKind::Function(function) if function.r#type == FunctionType::FunctionDeclaration => {
                function.id.as_ref().map(|id| self.loc(id.span.start))
            }
            AstKind::MethodDefinition(method) => Some(self.loc(method.key.span().start)),
            AstKind::PropertyDefinition(property) => Some(self.loc(property.key.span().start)),
            AstKind::Class(class) if class.r#type == ClassType::ClassDeclaration => {
                class.id.as_ref().map(|id| self.loc(id.span.start))
            }
            _ => None,
        }
    }

    fn hook_info_from_loc(&self, loc: LocFact) -> Option<usize> {
        if let Some(index) = self.exact_at(loc) {
            let candidate = &self.arena.candidates[index];
            if candidate.type_ == "function" || candidate.kind == "class" {
                return Some(index);
            }
        }
        deepest_variable_at(self.arena, loc)
    }

    fn get_owner(&self, node_id: oxc_syntax::node::NodeId, span: Span) -> Option<Owner> {
        let loc = self.loc(span.start);
        let mut ancestor_kinds = Vec::new();
        let mut ancestor_nodes = Vec::new();
        let mut ancestor = node_id;
        loop {
            let parent = self.nodes.parent_id(ancestor);
            if parent == ancestor {
                break;
            }
            ancestor_kinds.push(self.nodes.kind(parent));
            ancestor_nodes.push(parent);
            ancestor = parent;
        }
        let ancestors = ancestor_kinds;

        let fn_index = ancestors
            .iter()
            .enumerate()
            .position(|(index, kind)| match kind {
                AstKind::ArrowFunctionExpression(_) => true,
                AstKind::Function(function) => {
                    function.r#type == FunctionType::FunctionExpression
                        && self.is_expression_function(ancestor_nodes[index])
                }
                _ => false,
            });

        if let Some(fn_index) = fn_index {
            let fn_start = self.loc(ancestors[fn_index].span().start);
            if let Some(AstKind::JSXAttribute(attribute)) = ancestors[fn_index + 1..]
                .iter()
                .find(|kind| matches!(kind, AstKind::JSXAttribute(_)))
            {
                if let JSXAttributeName::Identifier(name) = &attribute.name {
                    let attr_loc = self.loc(name.span.start);
                    return Some(Owner {
                        id: hash::id(&[
                            self.path,
                            &format!("{}@{}:{}", name.name, attr_loc.line, attr_loc.column),
                        ]),
                        kind: "attribute",
                        parent: None,
                    });
                }
            }
            if let Some(index) = self.owner_at(fn_start) {
                return Some(self.owner_candidate(index));
            }
        }

        if let Some(jsx) = ancestors
            .iter()
            .find(|kind| matches!(kind, AstKind::JSXElement(_) | AstKind::JSXFragment(_)))
        {
            if let Some(index) = self.exact_at(self.loc(jsx.span().start)) {
                if self.arena.candidates[index].type_ == "jsx" {
                    return Some(self.owner_candidate(index));
                }
            }
        }

        if let Some(containing) = self.hook_info_from_loc(loc) {
            let candidate = &self.arena.candidates[containing];
            if candidate.kind == "component" || candidate.kind == "hook" {
                let end = self.loc(span.end);
                for effect in &self.extras.effects[containing] {
                    if loc.line >= effect.scope.start.line && end.line <= effect.scope.end.line {
                        return Some(Owner {
                            id: effect.id.clone(),
                            kind: "effect",
                            parent: Some(containing),
                        });
                    }
                }
            }
        }

        if let Some(decl_loc) = ancestors
            .iter()
            .find_map(|kind| self.declaration_loc(*kind))
        {
            if let Some(index) = self.owner_at(decl_loc) {
                return Some(self.owner_candidate(index));
            }
        }

        self.hook_info_from_loc(loc)
            .map(|index| self.owner_candidate(index))
    }

    fn enclosing_react_owner(&self, node_id: oxc_syntax::node::NodeId) -> Option<Owner> {
        let mut current = node_id;
        loop {
            let kind = self.nodes.kind(current);
            if let Some(loc) = self.declaration_loc(kind) {
                if let Some(index) = self.exact_at(loc) {
                    let candidate = &self.arena.candidates[index];
                    if candidate.kind == "component" || candidate.kind == "hook" {
                        return Some(self.owner_candidate(index));
                    }
                }
            }
            let parent = self.nodes.parent_id(current);
            if parent == current {
                break;
            }
            current = parent;
        }
        None
    }

    fn import_display(&self, name: &str) -> String {
        if let Some(info) = self.imports.get(name) {
            if info.type_ == "named" {
                if let Some(imported) = &info.imported_name {
                    return imported.clone();
                }
            }
        }
        name.to_string()
    }

    fn relation_owner_id(&self, owner: &Owner) -> String {
        match self.jsx_src.get(&owner.id) {
            Some(src) if !src.starts_with("unresolved:") => src.clone(),
            _ => owner.id.clone(),
        }
    }

    fn owner_at(&self, loc: LocFact) -> Option<usize> {
        for (index, special) in self.arena.specials.iter().enumerate() {
            if self.arena.ids[index].is_empty() {
                continue;
            }
            if matches!(
                special.as_ref().map(|info| info.kind),
                Some(crate::vars::SpecialKind::CallHook)
                    | Some(crate::vars::SpecialKind::Memo)
                    | Some(crate::vars::SpecialKind::Callback)
                    | Some(crate::vars::SpecialKind::Context)
            ) {
                let candidate = &self.arena.candidates[index];
                if candidate.loc.line == loc.line && candidate.loc.column == loc.column {
                    return Some(index);
                }
            }
        }
        self.exact_at(loc)
    }

    fn display_label(&self, name: &str, target: &str) -> String {
        if target.starts_with("symbol:import:") {
            self.import_display(name)
        } else {
            name.to_string()
        }
    }

    fn variable_id(&self, name: &str) -> Option<String> {
        let parts: Vec<&str> = name.split('.').collect();
        let mut scope = 0usize;
        let mut failed = false;
        for (index, part) in parts.iter().enumerate() {
            let Some(candidate) = self.arena.var_maps[scope].get(*part).copied() else {
                failed = true;
                break;
            };
            let id = self.arena.name_maps[scope].get(*part).cloned();
            if index + 1 == parts.len() {
                return id;
            }
            let candidate_ref = &self.arena.candidates[candidate];
            if !matches!(
                candidate_ref.kind,
                "component" | "hook" | "class" | "normal" | "memo" | "callback"
            ) || candidate_ref.type_ != "function"
            {
                return self.arena.name_maps[scope].get(*part).cloned();
            }
            let Some(child_scope) = self.arena.var_scope[candidate] else {
                return self.arena.name_maps[scope].get(*part).cloned();
            };
            scope = child_scope;
        }
        if failed {
            if let Some(id) = self.arena.name_maps[0].get(name) {
                return Some(id.clone());
            }
        }
        let _ = get_variable_id;
        self.ts_types.get(name).cloned()
    }

    /// `File.getVariableID` returns the variable's own id (`getByName(name).id`),
    /// not the pattern-suffix id registered in the scope name map.
    fn base_variable_id(&self, name: &str) -> Option<String> {
        let parts: Vec<&str> = name.split('.').collect();
        let mut scope = 0usize;
        for (index, part) in parts.iter().enumerate() {
            let candidate = self.arena.var_maps[scope].get(*part).copied()?;
            if index + 1 == parts.len() {
                return Some(self.arena.ids[candidate].clone());
            }
            let entry = &self.arena.candidates[candidate];
            if !matches!(
                entry.kind,
                "component" | "hook" | "class" | "normal" | "memo" | "callback"
            ) || entry.type_ != "function"
            {
                return Some(self.arena.ids[candidate].clone());
            }
            scope = self.arena.var_scope[candidate]?;
        }
        None
    }

    fn deepest_scope(&self, scope: usize, loc: LocFact) -> usize {
        for child in &self.arena.scopes[scope].block_children {
            if let Some(block) = self.arena.scopes[*child].block {
                if scope_contains(&block, loc) {
                    return self.deepest_scope(*child, loc);
                }
            }
        }
        for index in &self.arena.scopes[scope].vars {
            let candidate = &self.arena.candidates[*index];
            if candidate.type_ != "function"
                && candidate.type_ != "class"
                && candidate.kind != "class"
            {
                continue;
            }
            if let Some(span) = candidate.scope {
                if scope_contains(&span, loc) {
                    if let Some(child_scope) = self.arena.var_scope[*index] {
                        return self.deepest_scope(child_scope, loc);
                    }
                }
            }
        }
        scope
    }

    fn id_by_name(&self, mut scope: usize, name: &str) -> Option<String> {
        loop {
            if let Some(id) = self.arena.name_maps[scope].get(name) {
                return Some(id.clone());
            }
            match self.arena.scopes[scope].parent {
                Some(parent) => scope = parent,
                None => return None,
            }
        }
    }

    fn class_state_by_loc(&self, loc: LocFact, name: &str) -> Option<String> {
        for (index, candidate) in self.arena.candidates.iter().enumerate() {
            if candidate.kind != "class" && candidate.type_ != "class" {
                continue;
            }
            let Some(span) = candidate.scope else {
                continue;
            };
            if !scope_contains(&span, loc) {
                continue;
            }
            if let Some(state) = self.class_assigned_state_var(index, name) {
                return Some(state.id.clone());
            }
        }
        None
    }

    fn reference_id(&self, name: &str, loc: LocFact) -> Option<String> {
        let scope = self.deepest_scope(0, loc);
        if let Some(id) = self.id_by_name(scope, name) {
            return Some(id);
        }
        if let Some(id) = self.class_state_by_loc(loc, name) {
            return Some(id);
        }
        if self.imports.contains_key(name) {
            return Some(format!("symbol:import:{}:{}", self.path, name));
        }
        if let Some(id) = self.ts_types.get(name) {
            return Some(id.clone());
        }
        self.variable_id(name)
    }

    fn find_react_state_target(&self, owner: Option<&Owner>, name: &str) -> Option<Target> {
        let mut current = owner.and_then(|owner| {
            if let Some(index) = self.candidate_index(&owner.id) {
                if hidden_from_variable_tree(self.arena, index) {
                    return None;
                }
                Some(index)
            } else {
                owner.parent
            }
        });
        while let Some(index) = current {
            if is_react_variable(&self.arena.candidates[index]) {
                if let Some(state) = self.class_assigned_state_var(index, name) {
                    return Some(Target {
                        id: state.id.clone(),
                        hidden: None,
                    });
                }
                for state_id in &self.extras.states[index] {
                    let Some(state_index) = self.candidate_index(state_id) else {
                        continue;
                    };
                    let state = &self.arena.candidates[state_index];
                    if state.kind == "state"
                        && state.name_type == "identifier"
                        && state.name == name
                    {
                        return Some(Target {
                            id: state_id.clone(),
                            hidden: None,
                        });
                    }
                }
            }
            current = self.arena.parent[index];
        }
        None
    }

    fn resolve_identifier_target(
        &self,
        owner: Option<&Owner>,
        name: &str,
        loc: LocFact,
    ) -> Option<Target> {
        if let Some(owner) = owner {
            if name == "props" || name == "state" {
                let mut current = self.candidate_index(&owner.id).or(owner.parent);
                if let Some(index) = current {
                    if crate::vars::hidden_from_variable_tree(self.arena, index) {
                        current = None;
                    }
                }
                while let Some(index) = current {
                    if self.is_component(index) {
                        return Some(Target {
                            id: self.arena.ids[index].clone(),
                            hidden: None,
                        });
                    }
                    current = self.arena.parent[index];
                }
            }
        }
        if let Some(target) = self.find_react_state_target(owner, name) {
            return Some(target);
        }
        if owner.is_some_and(|owner| self.candidate_index(&owner.id).is_none()) {
            if let Some(index) = react_function_at(self.arena, loc) {
                let synthetic = Owner {
                    id: self.arena.ids[index].clone(),
                    kind: "component",
                    parent: None,
                };
                if let Some(target) = self.find_react_state_target(Some(&synthetic), name) {
                    return Some(target);
                }
            }
        }
        self.reference_id(name, loc)
            .map(|id| Target { id, hidden: None })
    }

    fn member_read_label(&self, name: &str, target: &str) -> Option<String> {
        if target.starts_with("symbol:import:") {
            return Some(self.import_display(name));
        }
        if self.base_variable_id(name).as_deref() == Some(target) {
            return Some(name.to_string());
        }
        None
    }

    fn emit(
        &mut self,
        kind: &str,
        from_id: &str,
        to_id: &str,
        loc: LocFact,
        owner: &Owner,
        extras: &[Extra<'_>],
    ) {
        let extras_json = extra_json(extras);
        let usage_id = hash::id(&[
            self.path,
            &owner.id,
            from_id,
            to_id,
            kind,
            &format!("{}:{}", loc.line, loc.column),
            &extras_json,
        ]);
        let dedupe = format!("{usage_id}:{kind}");
        if !self.seen.insert(dedupe) {
            return;
        }
        let data = occurrence_json(&usage_id, self.path, loc, owner, extras);
        self.relations.push(RelationFact {
            from_id: from_id.to_string(),
            to_id: to_id.to_string(),
            kind: kind.to_string(),
            line: loc.line,
            column: loc.column,
            data_json: data,
        });
    }

    fn prop_name(&self, component: usize) -> Option<String> {
        self.extras.prop_name[component].clone()
    }

    fn component_props(&self, component: usize) -> Vec<String> {
        self.extras.props[component]
            .iter()
            .filter_map(|prop| {
                prop.get("name")
                    .and_then(|name| name.as_str())
                    .map(str::to_string)
            })
            .collect()
    }

    fn emit_prop(
        &mut self,
        component: usize,
        prop_name: &str,
        loc: LocFact,
        access_path: &[String],
        is_optional: Option<bool>,
        display_label: &str,
    ) {
        let component_id = self.arena.ids[component].clone();
        let from_id = format!("{component_id}:prop:{prop_name}");
        let key = (from_id.clone(), component_id.clone(), loc.line, loc.column);
        if !self.prop_seen.insert(key) {
            return;
        }
        let mut hash_extras = Vec::new();
        hash_extras.push(Extra::Array("accessPath", access_path.to_vec()));
        if let Some(optional) = is_optional {
            hash_extras.push(Extra::Bool("isOptional", optional));
        }
        hash_extras.push(Extra::Str("displayLabel", display_label));
        let extras_json = extra_json(&hash_extras);
        let usage_id = hash::id(&[
            self.path,
            &component_id,
            &from_id,
            "usage-read",
            &format!("{}:{}", loc.line, loc.column),
            &extras_json,
        ]);
        let mut occurrence_fields = vec![(
            "accessPath".to_string(),
            Extra::Array("accessPath", access_path.to_vec()),
        )];
        if let Some(optional) = is_optional {
            occurrence_fields.push((
                "isOptional".to_string(),
                Extra::Bool("isOptional", optional),
            ));
        }
        occurrence_fields.push(("isComputed".to_string(), Extra::Bool("isComputed", false)));
        occurrence_fields.push((
            "displayLabel".to_string(),
            Extra::Str("displayLabel", display_label),
        ));
        let data = occurrence_json_ordered(
            &usage_id,
            self.path,
            loc,
            &Owner {
                id: component_id.clone(),
                kind: self.arena.candidates[component].kind,
                parent: None,
            },
            &occurrence_fields,
        );
        self.relations.push(RelationFact {
            from_id,
            to_id: component_id,
            kind: "usage-read".to_string(),
            line: loc.line,
            column: loc.column,
            data_json: data,
        });
    }

    fn prop_pass(&mut self) {
        let node_ids: Vec<_> = self
            .nodes
            .iter_enumerated()
            .map(|(node_id, _)| node_id)
            .collect();
        for node_id in node_ids {
            match self.nodes.kind(node_id) {
                AstKind::CallExpression(call) => {
                    self.origin_prop(node_id, call);
                }
                AstKind::StaticMemberExpression(member) => {
                    let loc = self.loc(member.span.start);
                    let chain = chain_from_static(member);
                    self.member_prop(&chain, loc);
                }
                AstKind::ComputedMemberExpression(member) => {
                    let loc = self.loc(member.span.start);
                    let chain = chain_from_computed(member);
                    self.member_prop(&chain, loc);
                }
                AstKind::VariableDeclarator(declarator) => {
                    self.destructuring_prop(&declarator.id, declarator.init.as_ref());
                }
                AstKind::AssignmentExpression(assignment) => {
                    if let AssignmentTarget::ObjectAssignmentTarget(target) = &assignment.left {
                        self.assignment_destructuring_prop(target, &assignment.right);
                    }
                }
                _ => {}
            }
        }
    }

    /// `JSXElement.resolveOrigin` for `{expr.map(...)}`: unwrap intermediate
    /// calls and report a prop access for the receiver, before the member
    /// visitor can report the full chain.
    fn origin_prop(&mut self, node_id: oxc_syntax::node::NodeId, call: &CallExpression<'a>) {
        if !matches!(
            self.nodes.kind(self.nodes.parent_id(node_id)),
            AstKind::JSXExpressionContainer(_)
        ) {
            return;
        }
        let Expression::StaticMemberExpression(member) = &call.callee else {
            return;
        };
        if member.property.name.as_str() != "map" {
            return;
        }
        let loc = self.loc(call.span.start);
        let Some(component) = react_function_at(self.arena, loc) else {
            return;
        };
        if !self.is_component(component) {
            return;
        }
        let mut target = &member.object;
        while let Expression::CallExpression(inner) = target {
            let Expression::StaticMemberExpression(callee) = &inner.callee else {
                return;
            };
            target = &callee.object;
        }
        let Some(chain) = expression_chain(target) else {
            return;
        };
        let prop_name = self.prop_name(component);
        if let Some((prop, access_path)) = props_access(&chain, prop_name.as_deref()) {
            self.mark_usage_prop(component, &prop);
            self.emit_prop(
                component,
                &prop,
                self.loc(target.span().start),
                &access_path,
                Some(chain.optional),
                &prop,
            );
        }
    }

    fn mark_usage_prop(&mut self, component: usize, name: &str) {
        self.usage_props
            .entry(component)
            .or_default()
            .insert(name.to_string());
    }

    fn member_prop(&mut self, chain: &Option<Chain<'a>>, loc: LocFact) {
        let Some(chain) = chain else {
            return;
        };
        let Some(component) = react_function_at(self.arena, loc) else {
            return;
        };
        if !self.is_component(component) {
            return;
        }
        let prop_name = self.prop_name(component);
        if let Some((prop, access_path)) = props_access(chain, prop_name.as_deref()) {
            self.mark_usage_prop(component, &prop);
            self.emit_prop(
                component,
                &prop,
                loc,
                &access_path,
                Some(chain.optional),
                &prop,
            );
            return;
        }
        let Expression::Identifier(base) = chain.base else {
            return;
        };
        let known = if self.arena.candidates[component].type_ == "function" {
            self.component_props(component)
                .iter()
                .any(|name| name == base.name.as_str())
        } else {
            self.usage_props
                .get(&component)
                .is_some_and(|names| names.contains(base.name.as_str()))
        };
        if !known {
            return;
        }
        let mut access_path = vec![base.name.to_string()];
        access_path.extend(chain.segments.iter().cloned());
        self.emit_prop(
            component,
            base.name.as_str(),
            loc,
            &access_path,
            Some(chain.optional),
            base.name.as_str(),
        );
    }

    fn destructuring_prop(&mut self, pattern: &BindingPattern<'a>, init: Option<&Expression<'a>>) {
        let BindingPattern::ObjectPattern(object) = pattern else {
            return;
        };
        let Some(init) = init else {
            return;
        };
        let chain = expression_chain(init);
        let is_this_props = matches!(
            &chain,
            Some(chain)
                if matches!(chain.base, Expression::ThisExpression(_))
                    && chain.segments.len() == 1
                    && chain.segments[0] == "props"
        );
        let loc = self.loc(object.span.start);
        let Some(component) = react_function_at(self.arena, loc) else {
            return;
        };
        if !self.is_react(component) {
            return;
        }
        let is_props_param = match init {
            Expression::Identifier(identifier) => {
                self.prop_name(component).as_deref() == Some(identifier.name.as_str())
            }
            _ => false,
        };
        if !is_this_props && !is_props_param {
            return;
        }
        for (name, prop_loc) in accessed_props(object, self.lines) {
            let loc = prop_loc.unwrap_or(loc);
            self.mark_usage_prop(component, &name);
            self.emit_prop(component, &name, loc, &[name.clone()], None, &name);
        }
    }

    fn assignment_destructuring_prop(
        &mut self,
        target: &ObjectAssignmentTarget<'a>,
        init: &Expression<'a>,
    ) {
        let chain = expression_chain(init);
        let is_this_props = matches!(
            &chain,
            Some(chain)
                if matches!(chain.base, Expression::ThisExpression(_))
                    && chain.segments.len() == 1
                    && chain.segments[0] == "props"
        );
        let loc = self.loc(target.span.start);
        let Some(component) = react_function_at(self.arena, loc) else {
            return;
        };
        if !self.is_react(component) {
            return;
        }
        let is_props_param = match init {
            Expression::Identifier(identifier) => {
                self.prop_name(component).as_deref() == Some(identifier.name.as_str())
            }
            _ => false,
        };
        if !is_this_props && !is_props_param {
            return;
        }
        for property in &target.properties {
            match property {
                AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(property) => {
                    let name = property.binding.name.to_string();
                    let loc = self.loc(property.binding.span.start);
                    self.mark_usage_prop(component, &name);
                    self.emit_prop(component, &name, loc, &[name.clone()], None, &name);
                }
                AssignmentTargetProperty::AssignmentTargetPropertyProperty(property) => {
                    let Some(name) = assignment_key_name(&property.name) else {
                        continue;
                    };
                    let loc = self.loc(property.name.span().start);
                    self.mark_usage_prop(component, &name);
                    self.emit_prop(component, &name, loc, &[name.clone()], None, &name);
                }
            }
        }
    }

    fn usage_pass(&mut self) {
        let node_ids: Vec<_> = self
            .nodes
            .iter_enumerated()
            .map(|(node_id, _)| node_id)
            .collect();
        for node_id in node_ids {
            match self.nodes.kind(node_id) {
                AstKind::IdentifierReference(_) => self.handle_identifier(node_id),
                AstKind::BindingIdentifier(binding) if self.type_binding_position(node_id) => {
                    self.handle_type_qualified(node_id, binding.name.as_str(), binding.span);
                }
                AstKind::MethodDefinition(method)
                    if method.r#type == MethodDefinitionType::TSAbstractMethodDefinition =>
                {
                    for parameter in &method.value.params.items {
                        if let BindingPattern::BindingIdentifier(binding) = &parameter.pattern {
                            self.handle_type_qualified(
                                node_id,
                                binding.name.as_str(),
                                binding.span,
                            );
                        }
                    }
                }
                AstKind::MethodDefinition(method) => {
                    self.handle_parameter_properties(method);
                }
                AstKind::TSFunctionType(function_type) => {
                    for parameter in &function_type.params.items {
                        if let BindingPattern::BindingIdentifier(binding) = &parameter.pattern {
                            self.handle_type_qualified(
                                node_id,
                                binding.name.as_str(),
                                binding.span,
                            );
                        }
                    }
                }
                AstKind::TSQualifiedName(qualified) => {
                    self.handle_qualified_type_name(node_id, qualified);
                }
                AstKind::TSTypeAliasDeclaration(declaration) => {
                    let name = declaration.id.name.as_str();
                    self.handle_type_qualified(node_id, name, declaration.id.span);
                }
                AstKind::TSInterfaceDeclaration(declaration) => {
                    let name = declaration.id.name.as_str();
                    self.handle_type_qualified(node_id, name, declaration.id.span);
                }
                AstKind::TSMethodSignature(signature) => {
                    if let PropertyKey::StaticIdentifier(key) = &signature.key {
                        self.handle_type_qualified(node_id, key.name.as_str(), key.span);
                    }
                }
                AstKind::TSPropertySignature(signature) => {
                    if signature.computed {
                        if let PropertyKey::StaticIdentifier(key) = &signature.key {
                            self.handle_type_qualified(node_id, key.name.as_str(), key.span);
                        }
                    }
                }
                AstKind::BindingIdentifier(_) => self.handle_shorthand_binding(node_id),
                AstKind::CallExpression(call) => self.handle_call(node_id, call),
                AstKind::NewExpression(expression) => self.handle_new(node_id, expression),
                AstKind::AssignmentExpression(assignment) => {
                    self.handle_assignment(node_id, assignment);
                }
                AstKind::UpdateExpression(update) => self.handle_update(node_id, update),
                AstKind::ExportFromDeclaration(declaration) => {
                    self.handle_re_export(node_id, declaration);
                }
                AstKind::JSXOpeningElement(element) => self.handle_jsx(node_id, element),
                _ => {}
            }
        }
    }

    /// Babel visits the parameter property as a referenced identifier inside
    /// the constructor: it emits `usage-read` from the property entity to the
    /// constructor, labelled with the parameter name.
    fn handle_parameter_properties(&mut self, method: &MethodDefinition<'_>) {
        if method.kind != MethodDefinitionKind::Constructor {
            return;
        }
        let Some(constructor_index) = self
            .arena
            .candidates
            .iter()
            .position(|candidate| candidate.span.start == method.span.start)
        else {
            return;
        };
        let constructor = self.owner_candidate(constructor_index);
        for parameter in &method.value.params.items {
            if parameter.accessibility.is_none() {
                continue;
            }
            let BindingPattern::BindingIdentifier(identifier) = &parameter.pattern else {
                continue;
            };
            let Some(property_index) = self
                .arena
                .candidates
                .iter()
                .position(|candidate| candidate.span.start == parameter.span.start)
            else {
                continue;
            };
            let loc = self.loc(identifier.span.start);
            let from_id = self.arena.ids[property_index].clone();
            let display = identifier.name.as_str();
            self.emit(
                "usage-read",
                &from_id,
                &constructor.id,
                loc,
                &constructor,
                &[Extra::Str("displayLabel", display)],
            );
        }
    }

    fn handle_shorthand_binding(&mut self, node_id: oxc_syntax::node::NodeId) {
        let AstKind::BindingIdentifier(identifier) = self.nodes.kind(node_id) else {
            return;
        };
        let mut current = node_id;
        loop {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                return;
            }
            match self.nodes.kind(parent) {
                AstKind::AssignmentPattern(_) => current = parent,
                AstKind::BindingProperty(property) => {
                    if !property.shorthand {
                        return;
                    }
                    break;
                }
                _ => return,
            }
        }
        let name = identifier.name.as_str();
        self.emit_binding_read(node_id, name, identifier.span);
    }

    /// Babel treats a shorthand object property as a referenced identifier even
    /// inside an assignment target (`({a, b} = x)`), and usage collection reads
    /// its binding.
    fn emit_binding_read(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        name: &str,
        span: oxc_span::Span,
    ) {
        let loc = self.loc(span.start);
        let Some(owner) = self.get_owner(node_id, span) else {
            return;
        };
        let Some(target) = self.resolve_identifier_target(Some(&owner), name, loc) else {
            return;
        };
        if target.id == owner.id {
            return;
        }
        let display = self.display_label(name, &target.id);
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", &display),
        ];
        let relation_owner = self.relation_owner_id(&owner);
        self.emit(
            "usage-read",
            &target.id,
            &relation_owner,
            loc,
            &owner,
            &extras,
        );
    }

    /// Babel visits the left side of a qualified type name before its right
    /// side; oxc gives us the whole chain on the parent node, so emit the
    /// identifiers from the root down.
    fn handle_qualified_type_name(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        qualified: &TSQualifiedName<'_>,
    ) {
        match &qualified.left {
            TSTypeName::IdentifierReference(identifier) => {
                self.handle_type_qualified(node_id, identifier.name.as_str(), identifier.span);
            }
            TSTypeName::QualifiedName(inner) => {
                self.handle_qualified_type_name(node_id, inner);
            }
            TSTypeName::ThisExpression(_) => {}
        }
        let right = &qualified.right;
        self.handle_type_qualified(node_id, right.name.as_str(), right.span);
    }

    /// Babel visits the right-hand IdentifierName of a TSQualifiedName
    /// (`React.ReactNode`) as a referenced identifier; oxc represents it as a
    /// plain IdentifierName, so replay the plain-read path for it.
    fn type_binding_position(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let mut current = node_id;
        loop {
            current = self.nodes.parent_id(current);
            match self.nodes.kind(current) {
                AstKind::TSTypeAnnotation(_)
                | AstKind::TSFunctionType(_)
                | AstKind::TSMethodSignature(_)
                | AstKind::TSPropertySignature(_)
                | AstKind::TSIndexSignature(_)
                | AstKind::TSTypeLiteral(_)
                | AstKind::TSTypeAliasDeclaration(_)
                | AstKind::TSInterfaceDeclaration(_)
                | AstKind::TSMappedType(_)
                | AstKind::TSConditionalType(_)
                | AstKind::TSArrayType(_)
                | AstKind::TSTypeOperator(_)
                | AstKind::TSUnionType(_)
                | AstKind::TSIntersectionType(_) => return true,
                AstKind::Function(_)
                | AstKind::ArrowFunctionExpression(_)
                | AstKind::VariableDeclarator(_)
                | AstKind::MethodDefinition(_)
                | AstKind::PropertyDefinition(_)
                | AstKind::Class(_)
                | AstKind::CatchClause(_) => return false,
                AstKind::Program(_) => return false,
                _ => {}
            }
        }
    }

    fn handle_type_qualified(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        name: &str,
        span: oxc_span::Span,
    ) {
        let loc = self.loc(span.start);
        let owner = self.get_owner(node_id, span);
        let is_module_import = owner.is_none() && self.imports.contains_key(name);
        if owner.is_none() && !is_module_import {
            return;
        }
        let Some(target) = self.resolve_identifier_target(owner.as_ref(), name, loc) else {
            return;
        };
        let effective = owner.clone().unwrap_or_else(|| self.module_owner());
        if target.id == effective.id {
            return;
        }
        if owner.is_none() && !target.id.starts_with("symbol:import:") {
            return;
        }
        let relation_owner = self.relation_owner_id(&effective);
        let display = self.display_label(name, &target.id);
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", &display),
        ];
        self.emit(
            "usage-read",
            &target.id,
            &relation_owner,
            loc,
            &effective,
            &extras,
        );
    }

    fn handle_identifier(&mut self, node_id: oxc_syntax::node::NodeId) {
        let AstKind::IdentifierReference(identifier) = self.nodes.kind(node_id) else {
            return;
        };
        let name = identifier.name.as_str();
        let span = identifier.span;
        let flags = identifier
            .reference_id
            .get()
            .map(|reference_id| self.scoping.get_reference(reference_id).flags());
        if flags.map(|flags| flags.is_write()).unwrap_or(false) {
            return;
        }
        let skip = self.skip_identifier(node_id);
        if skip {
            return;
        }
        let loc = self.loc(span.start);
        let mut owner = self.get_owner(node_id, span);
        if flags.map(|flags| flags.is_type()).unwrap_or(false) && matches!(name, "Props" | "State")
        {
            if let Some(current) = owner.as_ref() {
                if let Some(index) = self.candidate_index(&current.id) {
                    let loc = self.arena.candidates[index].loc;
                    let mut parent = self.arena.parent[index];
                    while let Some(parent_index) = parent {
                        if let Some(effect) =
                            self.extras.effects[parent_index].iter().find(|effect| {
                                effect.loc.line == loc.line && effect.loc.column == loc.column
                            })
                        {
                            owner = Some(Owner {
                                id: effect.id.clone(),
                                kind: "effect",
                                parent: Some(parent_index),
                            });
                            break;
                        }
                        parent = self.arena.parent[parent_index];
                    }
                }
            }
        }
        let is_module_import = owner.is_none() && self.imports.contains_key(name);
        if owner.is_none() && !is_module_import {
            return;
        }
        let Some(target) = self.resolve_identifier_target(owner.as_ref(), name, loc) else {
            return;
        };
        let effective = owner.clone().unwrap_or_else(|| self.module_owner());
        if target.id == effective.id {
            return;
        }
        if owner.is_none() && !target.id.starts_with("symbol:import:") {
            return;
        }
        let owner_target_id = self.relation_owner_id(&effective);
        let display = self.display_label(name, &target.id);

        if let Some(top_member) = self.top_member(node_id) {
            if let Some(chain) = member_chain_tolerant(self.nodes, top_member) {
                let member_display =
                    self.member_read_label(name, &target.id).unwrap_or_else(|| {
                        let mut label = display.clone();
                        for segment in &chain.segments {
                            label.push('.');
                            label.push_str(segment);
                        }
                        label
                    });
                let extras = vec![
                    Extra::Array("accessPath", chain.segments.clone()),
                    Extra::Bool("isOptional", chain.outer_optional),
                    Extra::Bool("isComputed", chain.outer_computed),
                    Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
                    Extra::Str("displayLabel", &member_display),
                ];
                self.emit(
                    "usage-read",
                    &target.id,
                    &owner_target_id,
                    loc,
                    &effective,
                    &extras,
                );
                return;
            }
        }
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", &display),
        ];
        self.emit(
            "usage-read",
            &target.id,
            &owner_target_id,
            loc,
            &effective,
            &extras,
        );
    }

    fn skip_identifier(&self, node_id: oxc_syntax::node::NodeId) -> bool {
        let parent = self.nodes.parent_id(node_id);
        let span = self.nodes.kind(node_id).span();
        match self.nodes.kind(parent) {
            AstKind::CallExpression(call) => {
                matches!(&call.callee, Expression::Identifier(identifier) if identifier.span == span)
            }
            AstKind::NewExpression(expression) => {
                matches!(&expression.callee, Expression::Identifier(identifier) if identifier.span == span)
            }
            AstKind::JSXOpeningElement(_) | AstKind::JSXClosingElement(_) => true,
            AstKind::JSXMemberExpression(_) => true,
            AstKind::StaticMemberExpression(member) => member.property.span() == span,
            _ => false,
        }
    }

    fn top_member(&self, node_id: oxc_syntax::node::NodeId) -> Option<oxc_syntax::node::NodeId> {
        let mut current = node_id;
        loop {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                return None;
            }
            let span = self.nodes.kind(current).span();
            if let AstKind::ParenthesizedExpression(paren) = self.nodes.kind(parent) {
                if paren.expression.span() == span {
                    current = parent;
                    continue;
                }
            }
            let optional = match self.nodes.kind(parent) {
                AstKind::StaticMemberExpression(member) => member.optional,
                AstKind::ComputedMemberExpression(member) => member.optional,
                _ => return None,
            };
            // Continue the walk below from this first member.
            return self.climb_member(current, optional);
        }
    }

    fn climb_member(
        &self,
        mut current: oxc_syntax::node::NodeId,
        optional: bool,
    ) -> Option<oxc_syntax::node::NodeId> {
        let mut found = None;
        loop {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                break;
            }
            let current_span = self.nodes.kind(current).span();
            if let AstKind::ParenthesizedExpression(paren) = self.nodes.kind(parent) {
                if paren.expression.span() == current_span {
                    current = parent;
                    continue;
                }
            }
            let is_object = match self.nodes.kind(parent) {
                AstKind::StaticMemberExpression(member) => {
                    (optional || !member.optional) && member.object.span() == current_span
                }
                AstKind::ComputedMemberExpression(member) => {
                    (optional || !member.optional) && member.object.span() == current_span
                }
                _ => false,
            };
            if !is_object {
                break;
            }
            found = Some(parent);
            current = parent;
        }
        found
    }

    fn handle_call(&mut self, node_id: oxc_syntax::node::NodeId, call: &'a CallExpression<'a>) {
        let loc = self.loc(call.span.start);
        let owner = self.get_owner(node_id, call.span);
        let callee = strip_parens(&call.callee);
        match callee {
            Expression::Identifier(identifier) => {
                let name = identifier.name.as_str();
                if owner.is_none() {
                    if !self.imports.contains_key(name) {
                        return;
                    }
                    let Some(target) = self.resolve_identifier_target(None, name, loc) else {
                        return;
                    };
                    if !target.id.starts_with("symbol:import:") {
                        return;
                    }
                    let module = self.module_owner();
                    let display = self.display_label(name, &target.id);
                    let extras = vec![
                        Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
                        Extra::Str("displayLabel", &display),
                    ];
                    self.emit("usage-call", &module.id, &target.id, loc, &module, &extras);
                    return;
                }
                let owner = owner.unwrap();
                let Some(target) = self.resolve_identifier_target(Some(&owner), name, loc) else {
                    return;
                };
                if target.id == owner.id {
                    return;
                }
                let display = self.display_label(name, &target.id);
                let extras = vec![
                    Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
                    Extra::Str("displayLabel", &display),
                ];
                self.emit("usage-call", &owner.id, &target.id, loc, &owner, &extras);
            }
            Expression::StaticMemberExpression(_)
            | Expression::ComputedMemberExpression(_)
            | Expression::PrivateFieldExpression(_) => {
                let Some(owner) = owner else {
                    return;
                };
                let Some(chain) = expression_chain(&call.callee) else {
                    return;
                };
                let Some(target) = self.member_target_for_chain(node_id, &chain) else {
                    return;
                };
                if target.id == owner.id {
                    return;
                }
                if target.hidden == Some("state-setter") {
                    self.handle_state_setter(call, &owner, &target);
                }
                let mut extras = Vec::new();
                if let Some(access_path) = &target.access_path {
                    extras.push(Extra::Array("accessPath", access_path.clone()));
                }
                extras.push(Extra::Bool("isOptional", target.is_optional));
                extras.push(Extra::Bool("isComputed", target.is_computed));
                extras.push(Extra::OptStr(
                    "hiddenIntermediate",
                    target.hidden.map(str::to_string),
                ));
                if let Some(label) = target.access_path.as_ref().map(|path| path.join(".")) {
                    extras.push(Extra::OptStr("displayLabel", Some(label.clone())));
                }
                self.emit("usage-call", &owner.id, &target.id, loc, &owner, &extras);
            }
            _ => {}
        }
    }

    fn owner_component(&self, owner: &Owner) -> Option<usize> {
        let mut current = self.candidate_index(&owner.id).or(owner.parent);
        while let Some(candidate) = current {
            if hidden_from_variable_tree(self.arena, candidate) {
                return None;
            }
            if self.is_component(candidate) {
                return Some(candidate);
            }
            current = self.arena.parent[candidate];
        }
        None
    }

    fn handle_state_setter(
        &mut self,
        call: &'a CallExpression<'a>,
        owner: &Owner,
        target: &MemberTarget,
    ) {
        let first = call.arguments.first();
        let (params, body) = match first {
            Some(Argument::ArrowFunctionExpression(callback)) => (
                Some(&callback.params),
                Some(ArrowBody::Arrow(&callback.body)),
            ),
            Some(Argument::FunctionExpression(function)) => (
                Some(&function.params),
                function.body.as_deref().map(ArrowBody::Function),
            ),
            _ => (None, None),
        };
        if let Some(params) = params {
            for (index, param) in params.items.iter().enumerate() {
                let BindingPattern::BindingIdentifier(identifier) = &param.pattern else {
                    continue;
                };
                let loc = self.loc(identifier.span.start);
                let Some(param_var) = self.exact_at(loc) else {
                    continue;
                };
                if index == 0 {
                    self.add_dependency(param_var, &target.id, identifier.name.as_str());
                } else if index == 1 {
                    if let Some(component) = self.owner_component(owner) {
                        self.add_dependency(
                            param_var,
                            &self.arena.ids[component],
                            identifier.name.as_str(),
                        );
                    }
                }
            }
        }
        let object = match first {
            Some(Argument::ObjectExpression(object)) => Some(&**object),
            _ => body.as_ref().and_then(|body| body.object_expression()),
        };
        let Some(object) = object else {
            return;
        };
        for property in &object.properties {
            let ObjectPropertyKind::ObjectProperty(property) = property else {
                continue;
            };
            if property.computed {
                continue;
            }
            let PropertyKey::StaticIdentifier(key) = &property.key else {
                continue;
            };
            let state_name = key.name.as_str();
            if let Some(candidate) = self.owner_component(owner) {
                let is_class = self.arena.candidates[candidate].kind == "class"
                    || self.arena.candidates[candidate].type_ == "class";
                let key_loc = self.loc(key.span.start);
                let state_id = if is_class {
                    self.extras.state_vars[candidate]
                        .iter()
                        .find(|state| state.name == state_name && state.loc.line == key_loc.line)
                        .map(|state| state.id.clone())
                        .or_else(|| self.class_write_target(candidate, state_name))
                } else {
                    self.arena.var_scope[candidate]
                        .and_then(|scope| self.arena.name_maps[scope].get(state_name).cloned())
                        .or_else(|| {
                            self.extras.state_vars[candidate]
                                .iter()
                                .find(|state| state.name == state_name)
                                .map(|state| state.id.clone())
                        })
                };
                if let Some(state_id) = state_id {
                    let loc = self.loc(key.span.start);
                    let extras = vec![
                        Extra::Str("displayLabel", state_name),
                        Extra::Str("hiddenIntermediate", "state-setter"),
                    ];
                    self.emit("usage-write", &owner.id, &state_id, loc, owner, &extras);
                }
            }
        }
    }

    fn add_dependency(&mut self, parent: usize, id: &str, name: &str) {
        if self.arena.candidates[parent].kind == "component" {
            return;
        }
        let dependencies = &mut self.extras.dependencies[parent];
        if let Some(existing) = dependencies.iter_mut().find(|dep| dep.id == id) {
            existing.name = name.to_string();
        } else {
            dependencies.push(NameId {
                id: id.to_string(),
                name: name.to_string(),
            });
        }
    }

    fn handle_new(&mut self, node_id: oxc_syntax::node::NodeId, expression: &'a NewExpression<'a>) {
        let Expression::Identifier(identifier) = strip_parens(&expression.callee) else {
            return;
        };
        let loc = self.loc(expression.span.start);
        let Some(owner) = self.get_owner(node_id, expression.span) else {
            return;
        };
        let name = identifier.name.as_str();
        let Some(target) = self.resolve_identifier_target(Some(&owner), name, loc) else {
            return;
        };
        if target.id == owner.id {
            return;
        }
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", name),
        ];
        self.emit("usage-call", &owner.id, &target.id, loc, &owner, &extras);
    }

    fn handle_assignment(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        assignment: &'a AssignmentExpression<'a>,
    ) {
        let loc = self.loc(assignment.left.span().start);
        let Some(owner) = self.get_owner(node_id, assignment.span) else {
            return;
        };
        match &assignment.left {
            AssignmentTarget::AssignmentTargetIdentifier(identifier) => {
                let name = identifier.name.as_str();
                let Some(target) = self.resolve_identifier_target(Some(&owner), name, loc) else {
                    return;
                };
                if target.id == owner.id {
                    return;
                }
                let extras = vec![
                    Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
                    Extra::Str("displayLabel", name),
                ];
                self.emit("usage-write", &owner.id, &target.id, loc, &owner, &extras);
            }
            AssignmentTarget::StaticMemberExpression(member) => {
                let chain = chain_from_static(member);
                self.write_member_target(node_id, &owner, &chain, loc);
            }
            AssignmentTarget::ComputedMemberExpression(member) => {
                let chain = chain_from_computed(member);
                self.write_member_target(node_id, &owner, &chain, loc);
            }
            AssignmentTarget::ObjectAssignmentTarget(target) => {
                for property in &target.properties {
                    if let AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(binding) =
                        property
                    {
                        let name = binding.binding.name.as_str();
                        self.emit_binding_read(node_id, name, binding.binding.span);
                    }
                }
            }
            _ => {}
        }
    }

    fn write_member_target(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        owner: &Owner,
        chain: &Option<Chain<'a>>,
        loc: LocFact,
    ) {
        let Some(chain) = chain else {
            return;
        };
        let Some(mut target) = self.member_target_for_chain(node_id, chain) else {
            return;
        };
        if chain.segments.len() == 1 && matches!(chain.base, Expression::ThisExpression(_)) {
            if let Some(class) = self.class_for(node_id) {
                let name = &chain.segments[0];
                if let Some(id) = self.class_write_target(class, name) {
                    target.id = id;
                }
                if name == "state" && self.class_state_object_assignment(class) {
                    if let Some(state) = self.extras.state_vars[class]
                        .iter()
                        .find(|state| state.name == "state")
                    {
                        target.id = state.id.clone();
                    }
                }
            }
        }
        if target.id == owner.id {
            return;
        }
        let mut extras = Vec::new();
        if let Some(access_path) = &target.access_path {
            extras.push(Extra::Array("accessPath", access_path.clone()));
        }
        extras.push(Extra::Bool("isOptional", target.is_optional));
        extras.push(Extra::Bool("isComputed", target.is_computed));
        extras.push(Extra::OptStr(
            "hiddenIntermediate",
            target.hidden.map(str::to_string),
        ));
        let label = target
            .access_path
            .as_ref()
            .map(|path| path.join("."))
            .filter(|label| !label.is_empty());
        if let Some(label) = label {
            extras.push(Extra::OptStr("displayLabel", Some(label)));
        }
        self.emit("usage-write", &owner.id, &target.id, loc, owner, &extras);
    }

    fn handle_update(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        update: &'a UpdateExpression<'a>,
    ) {
        let SimpleAssignmentTarget::AssignmentTargetIdentifier(identifier) = &update.argument
        else {
            return;
        };
        let loc = self.loc(identifier.span.start);
        let Some(owner) = self.get_owner(node_id, update.span) else {
            return;
        };
        let Some(target) =
            self.resolve_identifier_target(Some(&owner), identifier.name.as_str(), loc)
        else {
            return;
        };
        if target.id == owner.id {
            return;
        }
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", identifier.name.as_str()),
        ];
        self.emit("usage-write", &owner.id, &target.id, loc, &owner, &extras);
    }

    fn handle_re_export(
        &mut self,
        _node_id: oxc_syntax::node::NodeId,
        declaration: &'a ExportFromDeclaration<'a>,
    ) {
        let module = self.module_owner();
        for specifier in &declaration.specifiers {
            let ModuleExportName::IdentifierName(local) = &specifier.local else {
                continue;
            };
            if local.name != "default" {
                continue;
            }
            let ModuleExportName::IdentifierName(exported) = &specifier.exported else {
                continue;
            };
            let exported = exported.name.to_string();
            if !self.imports.contains_key(&exported) {
                continue;
            }
            let loc = self.loc(specifier.exported.span().start);
            let target_id = format!("symbol:import:{}:{}", self.path, exported);
            let display = self.display_label(&exported, &target_id);
            let extras = vec![Extra::Str("displayLabel", &display)];
            self.emit("usage-read", &target_id, &module.id, loc, &module, &extras);
        }
    }

    fn handle_jsx(
        &mut self,
        node_id: oxc_syntax::node::NodeId,
        element: &'a JSXOpeningElement<'a>,
    ) {
        let (tag, tag_span) = match &element.name {
            JSXElementName::Identifier(name) => (name.name.as_str(), name.span),
            JSXElementName::IdentifierReference(name) => (name.name.as_str(), name.span),
            _ => return,
        };
        if !tag
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_uppercase())
        {
            return;
        }
        let loc = self.loc(tag_span.start);
        let Some(owner) = self.get_owner(node_id, element.span) else {
            return;
        };
        let Some(target) = self.resolve_identifier_target(Some(&owner), tag, loc) else {
            return;
        };
        let render_owner = if owner.kind == "attribute" {
            self.enclosing_react_owner(node_id).unwrap_or(owner)
        } else {
            owner
        };
        if target.id == render_owner.id {
            return;
        }
        let display = self.display_label(tag, &target.id);
        let extras = vec![
            Extra::OptStr("hiddenIntermediate", target.hidden.map(str::to_string)),
            Extra::Str("displayLabel", &display),
        ];
        self.emit(
            "usage-render-call",
            &render_owner.id,
            &target.id,
            loc,
            &render_owner,
            &extras,
        );
    }

    fn member_target_for_chain(
        &self,
        node_id: oxc_syntax::node::NodeId,
        chain: &Chain<'a>,
    ) -> Option<MemberTarget> {
        let property_name = chain.segments.last()?.clone();
        let Expression::ThisExpression(_) = chain.base else {
            return None;
        };
        let class = self.class_for(node_id)?;
        let class_id = self.arena.ids[class].clone();
        if let Some(scope) = self.arena.var_scope[class] {
            if let Some(id) = self.arena.name_maps[scope].get(&property_name).cloned() {
                return Some(MemberTarget {
                    id,
                    hidden: None,
                    access_path: Some(chain.segments.clone()),
                    is_optional: chain.outer_optional,
                    is_computed: chain.outer_computed,
                });
            }
            if property_name == "props" || property_name == "state" {
                return Some(MemberTarget {
                    id: class_id,
                    hidden: None,
                    access_path: Some(chain.segments.clone()),
                    is_optional: chain.outer_optional,
                    is_computed: chain.outer_computed,
                });
            }
            if property_name == "setState" {
                let state_id = self.arena.name_maps[scope]
                    .get("state")
                    .cloned()
                    .or_else(|| {
                        if !self.class_state_object_assignment(class) {
                            return None;
                        }
                        self.extras.state_vars[class]
                            .iter()
                            .find(|state| state.name == "state")
                            .map(|state| state.id.clone())
                    })
                    .unwrap_or(class_id);
                return Some(MemberTarget {
                    id: state_id,
                    hidden: Some("state-setter"),
                    access_path: Some(chain.segments.clone()),
                    is_optional: chain.outer_optional,
                    is_computed: chain.outer_computed,
                });
            }
        }
        None
    }

    /// `ClassVariable.addStateVariable` only puts a `state` child into the
    /// class scope when the constructor actually assigns that key on
    /// `this.state`; state members harvested from a TS `type State` live in the
    /// tree but are not name-resolvable there.
    fn class_state_object_assignment(&self, class: usize) -> bool {
        let class_loc = self.arena.candidates[class].loc;
        let Some(span) = self.nodes.iter().find_map(|node| match node.kind() {
            AstKind::Class(class_node)
                if class_node
                    .id
                    .as_ref()
                    .is_some_and(|id| self.loc(id.span.start) == class_loc) =>
            {
                Some(class_node.span())
            }
            _ => None,
        }) else {
            return false;
        };
        self.nodes.iter().any(|node| {
            let node_span = node.kind().span();
            if node_span.start < span.start || node_span.end > span.end {
                return false;
            }
            let AstKind::AssignmentExpression(assignment) = node.kind() else {
                return false;
            };
            matches!(
                assignment.left.as_simple_assignment_target(),
                Some(SimpleAssignmentTarget::StaticMemberExpression(member))
                    if matches!(member.object, Expression::ThisExpression(_))
                        && member.property.name == "state"
                        && matches!(assignment.right, Expression::ObjectExpression(_))
            )
        })
    }

    fn class_state_assignment_loc(&self, class: usize, key: &str) -> Option<LocFact> {
        let class_loc = self.arena.candidates[class].loc;
        let span = self.nodes.iter().find_map(|node| match node.kind() {
            AstKind::Class(class_node)
                if class_node
                    .id
                    .as_ref()
                    .is_some_and(|id| self.loc(id.span.start) == class_loc) =>
            {
                Some(class_node.span())
            }
            _ => None,
        })?;
        self.nodes.iter().find_map(|node| {
            let node_span = node.kind().span();
            if node_span.start < span.start || node_span.end > span.end {
                return None;
            }
            match node.kind() {
                AstKind::AssignmentExpression(assignment) => {
                    let Some(SimpleAssignmentTarget::StaticMemberExpression(member)) =
                        assignment.left.as_simple_assignment_target()
                    else {
                        return None;
                    };
                    if !matches!(member.object, Expression::ThisExpression(_))
                        || member.property.name != "state"
                    {
                        return None;
                    }
                    let Expression::ObjectExpression(object) = &assignment.right else {
                        return None;
                    };
                    let found = object.properties.iter().any(|property| {
                        matches!(
                            property,
                            ObjectPropertyKind::ObjectProperty(property)
                                if !property.computed
                                    && matches!(&property.key, PropertyKey::StaticIdentifier(name) if name.name == key)
                        )
                    });
                    found.then(|| self.loc(member.property.span.start))
                }
                AstKind::CallExpression(call) => {
                    let Expression::StaticMemberExpression(member) = &call.callee else {
                        return None;
                    };
                    if !matches!(member.object, Expression::ThisExpression(_))
                        || member.property.name != "setState"
                    {
                        return None;
                    }
                    let Some(Argument::ObjectExpression(object)) = call.arguments.first() else {
                        return None;
                    };
                    let found = object.properties.iter().any(|property| {
                        matches!(
                            property,
                            ObjectPropertyKind::ObjectProperty(property)
                                if !property.computed
                                    && matches!(&property.key, PropertyKey::StaticIdentifier(name) if name.name == key)
                        )
                    });
                    found.then(|| self.loc(member.property.span.start))
                }
                AstKind::PropertyDefinition(property)
                    if !property.computed
                        && matches!(&property.key, PropertyKey::StaticIdentifier(name) if name.name == "state") =>
                {
                    let Some(Expression::ObjectExpression(object)) = &property.value else {
                        return None;
                    };
                    let found = object.properties.iter().any(|property| {
                        matches!(
                            property,
                            ObjectPropertyKind::ObjectProperty(property)
                                if !property.computed
                                    && matches!(&property.key, PropertyKey::StaticIdentifier(name) if name.name == key)
                        )
                    });
                    found.then(|| self.loc(property.key.span().start))
                }
                _ => None,
            }
        })
    }

    fn class_write_target(&self, class: usize, name: &str) -> Option<String> {
        let mut best: Option<(LocFact, String)> = None;
        if let Some(id) = self.class_scope_id(class, name) {
            if let Some(index) = self.arena.ids.iter().position(|candidate| *candidate == id) {
                let loc = self.arena.candidates[index].loc;
                best = Some((loc, id));
            }
        }
        let class_span = self.class_span(class)?;
        for (index, candidate) in self.arena.candidates.iter().enumerate() {
            if candidate.name != name || candidate.kind != "property" {
                continue;
            }
            if candidate.loc.line < class_span.0.line || candidate.loc.line > class_span.1.line {
                continue;
            }
            if best
                .as_ref()
                .is_none_or(|(_, id)| *id != self.arena.ids[index])
            {
                if best
                    .as_ref()
                    .is_none_or(|(loc, _)| self.loc_later(candidate.loc, *loc))
                {
                    best = Some((candidate.loc, self.arena.ids[index].clone()));
                }
            }
        }
        if let Some(state) = self.class_assigned_state_var(class, name) {
            if best
                .as_ref()
                .is_none_or(|(loc, _)| self.loc_later(state.loc, *loc))
            {
                best = Some((state.loc, state.id.clone()));
            }
        }
        best.map(|(_, id)| id)
    }

    fn loc_later(&self, left: LocFact, right: LocFact) -> bool {
        (left.line, left.column) > (right.line, right.column)
    }

    fn class_span(&self, class: usize) -> Option<(LocFact, LocFact)> {
        let class_loc = self.arena.candidates[class].loc;
        self.nodes.iter().find_map(|node| match node.kind() {
            AstKind::Class(class_node)
                if class_node
                    .id
                    .as_ref()
                    .is_some_and(|id| self.loc(id.span.start) == class_loc) =>
            {
                Some((
                    self.loc(class_node.span.start),
                    self.loc(class_node.span.end),
                ))
            }
            _ => None,
        })
    }

    fn class_scope_id(&self, class: usize, name: &str) -> Option<String> {
        self.arena.var_scope[class].and_then(|scope| self.arena.name_maps[scope].get(name).cloned())
    }

    fn class_assigned_state_var(&self, class: usize, name: &str) -> Option<&crate::vars::VarFact> {
        let loc = self.class_state_assignment_loc(class, name)?;
        self.extras.state_vars[class]
            .iter()
            .find(|state| state.name == name && state.loc == loc)
    }

    fn class_for(&self, node_id: oxc_syntax::node::NodeId) -> Option<usize> {
        let mut current = node_id;
        loop {
            let parent = self.nodes.parent_id(current);
            if parent == current {
                break;
            }
            current = parent;
            let kind = self.nodes.kind(current);
            let class = match kind {
                AstKind::Class(class) if class.r#type == ClassType::ClassDeclaration => {
                    class.id.as_ref().map(|id| self.loc(id.span.start))
                }
                AstKind::Class(class) if class.r#type == ClassType::ClassExpression => {
                    let parent = self.nodes.parent_id(current);
                    match self.nodes.kind(parent) {
                        AstKind::VariableDeclarator(declarator) => {
                            Some(self.loc(declarator.id.span().start))
                        }
                        _ => None,
                    }
                }
                _ => None,
            };
            if let Some(loc) = class {
                let index = self.exact_at(loc)?;
                let candidate = &self.arena.candidates[index];
                if candidate.kind == "class" || candidate.type_ == "class" {
                    return Some(index);
                }
                return None;
            }
        }
        None
    }
}

struct Chain<'a> {
    base: &'a Expression<'a>,
    segments: Vec<String>,
    optional: bool,
    outer_optional: bool,
    outer_computed: bool,
}

fn chain_from_static<'a>(member: &'a StaticMemberExpression<'a>) -> Option<Chain<'a>> {
    chain_walk(
        &member.object,
        vec![member.property.name.to_string()],
        member.optional,
    )
    .map(|mut chain| {
        chain.outer_optional = member.optional;
        chain.outer_computed = false;
        chain
    })
}

fn chain_from_computed<'a>(member: &'a ComputedMemberExpression<'a>) -> Option<Chain<'a>> {
    let Expression::StringLiteral(literal) = &member.expression else {
        return None;
    };
    chain_walk(
        &member.object,
        vec![literal.value.as_str().unwrap_or("").to_string()],
        member.optional,
    )
    .map(|mut chain| {
        chain.outer_optional = member.optional;
        chain.outer_computed = true;
        chain
    })
}

fn chain_walk<'a>(
    mut current: &'a Expression<'a>,
    mut segments: Vec<String>,
    mut optional: bool,
) -> Option<Chain<'a>> {
    loop {
        match current {
            Expression::ParenthesizedExpression(paren) => current = &paren.expression,
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::StaticMemberExpression(member) => {
                    optional |= member.optional;
                    segments.insert(0, member.property.name.to_string());
                    current = &member.object;
                }
                ChainElement::ComputedMemberExpression(member) => {
                    optional |= member.optional;
                    let Expression::StringLiteral(literal) = &member.expression else {
                        return None;
                    };
                    segments.insert(0, literal.value.as_str().unwrap_or("").to_string());
                    current = &member.object;
                }
                ChainElement::TSNonNullExpression(non_null) => current = &non_null.expression,
                ChainElement::CallExpression(_) | ChainElement::PrivateFieldExpression(_) => {
                    return None
                }
            },
            Expression::StaticMemberExpression(member) => {
                optional |= member.optional;
                segments.insert(0, member.property.name.to_string());
                current = &member.object;
            }
            Expression::ComputedMemberExpression(member) => {
                optional |= member.optional;
                let Expression::StringLiteral(literal) = &member.expression else {
                    return None;
                };
                segments.insert(0, literal.value.as_str().unwrap_or("").to_string());
                current = &member.object;
            }
            _ => {
                return Some(Chain {
                    base: current,
                    segments,
                    optional,
                    outer_optional: optional,
                    outer_computed: false,
                });
            }
        }
    }
}

fn expression_chain<'a>(expression: &'a Expression<'a>) -> Option<Chain<'a>> {
    match expression {
        Expression::ParenthesizedExpression(paren) => expression_chain(&paren.expression),
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::StaticMemberExpression(member) => chain_from_static(member),
            ChainElement::ComputedMemberExpression(member) => chain_from_computed(member),
            ChainElement::TSNonNullExpression(non_null) => expression_chain(&non_null.expression),
            ChainElement::CallExpression(_) | ChainElement::PrivateFieldExpression(_) => None,
        },
        Expression::StaticMemberExpression(member) => chain_from_static(member),
        Expression::ComputedMemberExpression(member) => chain_from_computed(member),
        _ => None,
    }
}

fn member_chain_tolerant<'a>(
    nodes: &'a AstNodes<'a>,
    node_id: oxc_syntax::node::NodeId,
) -> Option<Chain<'a>> {
    let (base, segments, optional, computed, outer_optional) = match nodes.kind(node_id) {
        AstKind::StaticMemberExpression(member) => (
            &member.object,
            vec![member.property.name.to_string()],
            member.optional,
            false,
            member.optional,
        ),
        AstKind::ComputedMemberExpression(member) => {
            let Expression::StringLiteral(literal) = &member.expression else {
                return Some(Chain {
                    base: &member.object,
                    segments: Vec::new(),
                    optional: member.optional,
                    outer_optional: member.optional,
                    outer_computed: true,
                });
            };
            (
                &member.object,
                vec![literal.value.as_str().unwrap_or("").to_string()],
                member.optional,
                true,
                member.optional,
            )
        }
        _ => return None,
    };
    Some(tolerant_walk(
        base,
        segments,
        optional,
        computed,
        outer_optional,
    ))
}

fn tolerant_walk<'a>(
    mut current: &'a Expression<'a>,
    mut segments: Vec<String>,
    mut optional: bool,
    outer_computed: bool,
    outer_optional: bool,
) -> Chain<'a> {
    loop {
        match current {
            Expression::ParenthesizedExpression(paren) => current = &paren.expression,
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::StaticMemberExpression(member) => {
                    optional |= member.optional;
                    segments.insert(0, member.property.name.to_string());
                    current = &member.object;
                }
                ChainElement::ComputedMemberExpression(member) => {
                    optional |= member.optional;
                    let Expression::StringLiteral(literal) = &member.expression else {
                        return Chain {
                            base: current,
                            segments,
                            optional,
                            outer_optional,
                            outer_computed,
                        };
                    };
                    segments.insert(0, literal.value.as_str().unwrap_or("").to_string());
                    current = &member.object;
                }
                ChainElement::TSNonNullExpression(non_null) => current = &non_null.expression,
                ChainElement::CallExpression(_) | ChainElement::PrivateFieldExpression(_) => {
                    return Chain {
                        base: current,
                        segments,
                        optional,
                        outer_optional,
                        outer_computed,
                    };
                }
            },
            Expression::StaticMemberExpression(member) => {
                optional |= member.optional;
                segments.insert(0, member.property.name.to_string());
                current = &member.object;
            }
            Expression::ComputedMemberExpression(member) => {
                optional |= member.optional;
                let Expression::StringLiteral(literal) = &member.expression else {
                    return Chain {
                        base: current,
                        segments,
                        optional,
                        outer_optional,
                        outer_computed,
                    };
                };
                segments.insert(0, literal.value.as_str().unwrap_or("").to_string());
                current = &member.object;
            }
            _ => {
                return Chain {
                    base: current,
                    segments,
                    optional,
                    outer_optional,
                    outer_computed,
                };
            }
        }
    }
}

fn props_access(chain: &Chain<'_>, prop_name: Option<&str>) -> Option<(String, Vec<String>)> {
    if matches!(chain.base, Expression::ThisExpression(_))
        && chain.segments.first().map(String::as_str) == Some("props")
        && chain.segments.len() >= 2
    {
        return Some((chain.segments[1].clone(), chain.segments[1..].to_vec()));
    }
    if let Expression::Identifier(identifier) = chain.base {
        if Some(identifier.name.as_str()) == prop_name && !chain.segments.is_empty() {
            return Some((chain.segments[0].clone(), chain.segments.clone()));
        }
    }
    None
}

fn accessed_props<'a>(
    pattern: &'a ObjectPattern<'a>,
    lines: &Lines<'_>,
) -> Vec<(String, Option<LocFact>)> {
    let mut out = Vec::new();
    for property in &pattern.properties {
        if property.computed {
            continue;
        }
        let (key, offset) = match &property.key {
            PropertyKey::StaticIdentifier(identifier) => {
                (identifier.name.to_string(), Some(identifier.span.start))
            }
            PropertyKey::StringLiteral(literal) => (
                literal.value.as_str().unwrap_or("").to_string(),
                Some(literal.span.start),
            ),
            _ => (String::new(), None),
        };
        if key.is_empty() {
            continue;
        }
        out.push((key, offset.map(|offset| lines.loc(offset))));
    }
    if let Some(rest) = &pattern.rest {
        if let BindingPattern::BindingIdentifier(identifier) = &rest.argument {
            out.push((
                identifier.name.to_string(),
                Some(lines.loc(identifier.span.start)),
            ));
        }
    }
    out
}

fn assignment_key_name(name: &PropertyKey<'_>) -> Option<String> {
    match name {
        PropertyKey::StaticIdentifier(identifier) => Some(identifier.name.to_string()),
        PropertyKey::StringLiteral(literal) => {
            Some(literal.value.as_str().unwrap_or("").to_string())
        }
        _ => None,
    }
}

fn strip_parens<'a>(expression: &'a Expression<'a>) -> &'a Expression<'a> {
    let mut current = expression;
    loop {
        match current {
            Expression::ParenthesizedExpression(paren) => current = &paren.expression,
            _ => return current,
        }
    }
}

enum ArrowBody<'a> {
    Arrow(&'a ArrowFunctionBody<'a>),
    Function(&'a FunctionBody<'a>),
}

impl<'a> ArrowBody<'a> {
    fn object_expression(&self) -> Option<&'a ObjectExpression<'a>> {
        let expression = match self {
            ArrowBody::Arrow(body) => match body.as_expression() {
                Some(expression) => expression,
                None => return body.as_function_body().and_then(last_return_object),
            },
            ArrowBody::Function(body) => return last_return_object(body),
        };
        match strip_parens(expression) {
            Expression::ObjectExpression(object) => Some(object),
            _ => None,
        }
    }
}

fn last_return_object<'a>(body: &'a FunctionBody<'a>) -> Option<&'a ObjectExpression<'a>> {
    let statement = body.statements.last()?;
    let Statement::ReturnStatement(return_statement) = statement else {
        return None;
    };
    let expression = return_statement.argument.as_ref()?;
    match strip_parens(expression) {
        Expression::ObjectExpression(object) => Some(object),
        _ => None,
    }
}

enum Extra<'a> {
    Str(&'a str, &'a str),
    OptStr(&'a str, Option<String>),
    Bool(&'a str, bool),
    Array(&'a str, Vec<String>),
}

fn extra_json(extras: &[Extra<'_>]) -> String {
    let mut out = String::from("{");
    let mut first = true;
    for extra in extras {
        let (key, value) = match extra {
            Extra::Str(key, value) => (*key, serde_json::Value::String((*value).to_string())),
            Extra::OptStr(key, value) => {
                let Some(value) = value else {
                    continue;
                };
                (*key, serde_json::Value::String(value.clone()))
            }
            Extra::Bool(key, value) => (*key, serde_json::Value::Bool(*value)),
            Extra::Array(key, value) => (
                *key,
                serde_json::Value::Array(
                    value
                        .iter()
                        .map(|item| serde_json::Value::String(item.clone()))
                        .collect(),
                ),
            ),
        };
        if !first {
            out.push(',');
        }
        first = false;
        out.push_str(&serde_json::to_string(key).unwrap());
        out.push(':');
        out.push_str(&serde_json::to_string(&value).unwrap());
    }
    out.push('}');
    out
}

fn occurrence_json(
    usage_id: &str,
    path: &str,
    loc: LocFact,
    owner: &Owner,
    extras: &[Extra<'_>],
) -> String {
    fn rank(key: &str) -> usize {
        match key {
            "accessPath" => 0,
            "isOptional" => 1,
            "isComputed" => 2,
            "hiddenIntermediate" => 3,
            "displayLabel" => 4,
            _ => 5,
        }
    }
    let mut extras: Vec<&Extra<'_>> = extras.iter().collect();
    extras.sort_by_key(|extra| {
        let key = match extra {
            Extra::Str(key, _)
            | Extra::OptStr(key, _)
            | Extra::Bool(key, _)
            | Extra::Array(key, _) => *key,
        };
        rank(key)
    });
    let mut out = String::from("{");
    out.push_str("\"usageId\":");
    out.push_str(&serde_json::to_string(usage_id).unwrap());
    out.push_str(",\"filePath\":");
    out.push_str(&serde_json::to_string(path).unwrap());
    out.push_str(&format!(",\"line\":{},\"column\":{}", loc.line, loc.column));
    out.push_str(",\"ownerId\":");
    out.push_str(&serde_json::to_string(&owner.id).unwrap());
    out.push_str(",\"ownerKind\":");
    out.push_str(&serde_json::to_string(owner.kind).unwrap());
    for extra in extras {
        let key = match extra {
            Extra::Str(key, _)
            | Extra::OptStr(key, _)
            | Extra::Bool(key, _)
            | Extra::Array(key, _) => *key,
        };
        append_extra(&mut out, key, extra);
    }
    out.push('}');
    out
}

fn occurrence_json_ordered(
    usage_id: &str,
    path: &str,
    loc: LocFact,
    owner: &Owner,
    extras: &[(String, Extra<'_>)],
) -> String {
    let mut out = String::from("{");
    out.push_str("\"usageId\":");
    out.push_str(&serde_json::to_string(usage_id).unwrap());
    out.push_str(",\"filePath\":");
    out.push_str(&serde_json::to_string(path).unwrap());
    out.push_str(&format!(",\"line\":{},\"column\":{}", loc.line, loc.column));
    out.push_str(",\"ownerId\":");
    out.push_str(&serde_json::to_string(&owner.id).unwrap());
    out.push_str(",\"ownerKind\":");
    out.push_str(&serde_json::to_string(owner.kind).unwrap());
    for (key, extra) in extras {
        append_extra(&mut out, key, extra);
    }
    out.push('}');
    out
}

fn append_extra(out: &mut String, key: &str, extra: &Extra<'_>) {
    let value = match extra {
        Extra::Str(_, value) => serde_json::Value::String((*value).to_string()),
        Extra::OptStr(_, Some(value)) => serde_json::Value::String(value.clone()),
        Extra::OptStr(_, None) => return,
        Extra::Bool(_, value) => serde_json::Value::Bool(*value),
        Extra::Array(_, value) => serde_json::Value::Array(
            value
                .iter()
                .map(|item| serde_json::Value::String(item.clone()))
                .collect(),
        ),
    };
    out.push(',');
    out.push_str(&serde_json::to_string(key).unwrap());
    out.push(':');
    out.push_str(&serde_json::to_string(&value).unwrap());
}
