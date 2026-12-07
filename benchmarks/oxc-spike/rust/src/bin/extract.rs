// Prototype partial-analyser extractor: imports/exports, var skeleton (components,
// class members, useState/class state), and JSX render tree for 3 fixture files.
// Read-only spike code; intentionally not a full analyser.
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast::AstKind;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::{GetSpan, SourceType, Span};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use xxhash_rust::xxh3::Xxh3;

fn did(parts: &[&str]) -> String {
    let mut h = Xxh3::with_seed(0);
    for p in parts {
        h.update(p.as_bytes());
    }
    format!("{:x}", h.digest())
}

struct Lines {
    starts: Vec<u32>,
    src: String,
}

impl Lines {
    fn new(src: &str) -> Self {
        let mut starts = vec![0u32];
        for (i, b) in src.bytes().enumerate() {
            if b == b'\n' {
                starts.push(i as u32 + 1);
            }
        }
        Self { starts, src: src.to_string() }
    }
    fn loc(&self, off: u32) -> (u32, u32) {
        let line = self.starts.partition_point(|s| *s <= off) - 1;
        let start = self.starts[line] as usize;
        let col = self.src[start..off as usize].encode_utf16().count();
        (line as u32 + 1, col as u32)
    }
}

#[derive(Clone)]
struct Comp {
    id: String,
    name: String,
    kind: &'static str, // class | function
    span: Span,
    loc: (u32, u32),
    export_kind: &'static str,
}

#[derive(Clone)]
struct JsxNode {
    span: Span,
    tag: String,
    frag: bool,
    parent: Option<usize>,
}

fn member_name(key: &PropertyKey) -> Option<String> {
    key.name().and_then(|n| n.as_str().map(|s| s.to_string()))
}

fn expr_tag(name: &JSXElementName) -> String {
    match name {
        JSXElementName::Identifier(id) => id.name.to_string(),
        JSXElementName::IdentifierReference(id) => id.name.to_string(),
        JSXElementName::ThisExpression(_) => "this".to_string(),
        JSXElementName::NamespacedName(ns) => {
            format!("{}:{}", ns.namespace.name, ns.name.name)
        }
        JSXElementName::MemberExpression(m) => {
            fn obj(o: &JSXMemberExpressionObject) -> String {
                match o {
                    JSXMemberExpressionObject::IdentifierReference(id) => id.name.to_string(),
                    JSXMemberExpressionObject::ThisExpression(_) => "this".to_string(),
                    JSXMemberExpressionObject::MemberExpression(m) => {
                        format!("{}.{}", obj(&m.object), m.property.name)
                    }
                }
            }
            format!("{}.{}", obj(&m.object), m.property.name)
        }
    }
}

fn super_name(expr: &Expression) -> Option<String> {
    match expr {
        Expression::Identifier(id) => Some(id.name.to_string()),
        Expression::StaticMemberExpression(m) => Some(m.property.name.to_string()),
        _ => None,
    }
}

fn is_class_component(class: &Class) -> bool {
    let has_render = class.body.body.iter().any(|e| match e {
        ClassElement::MethodDefinition(m) => {
            member_name(&m.key).as_deref() == Some("render")
        }
        _ => false,
    });
    has_render
        || class
            .heritage
            .as_ref()
            .and_then(|h| super_name(&h.expression))
            .map(|n| n.ends_with("Component"))
            .unwrap_or(false)
}

fn jsx_count_in(span: Span, jsx: &[JsxNode]) -> usize {
    jsx.iter().filter(|j| j.span.start >= span.start && j.span.end <= span.end).count()
}

fn nearest_comp(span: Span, comps: &[Comp]) -> Option<usize> {
    comps
        .iter()
        .enumerate()
        .filter(|(_, c)| span.start >= c.span.start && span.end <= c.span.end)
        .min_by_key(|(_, c)| c.span.end - c.span.start)
        .map(|(i, _)| i)
}

fn build_jsx_tree(nodes: &[JsxNode], root: usize, kids: &HashMap<usize, Vec<usize>>, lines: &Lines) -> Value {
    let n = &nodes[root];
    let (l, c) = lines.loc(n.span.start);
    let id = did(&[&format!("{}-{}-{}-{}", "", n.tag, l, c)]);
    let _ = id; // instance id needs the file path; replaced below by caller
    let mut m = Map::new();
    m.insert("tag".into(), json!(n.tag));
    m.insert("frag".into(), json!(n.frag));
    m.insert("loc".into(), json!({"line": l, "column": c}));
    let children: Vec<Value> = kids
        .get(&root)
        .map(|v| v.iter().map(|k| build_jsx_tree(nodes, *k, kids, lines)).collect())
        .unwrap_or_default();
    m.insert("children".into(), Value::Array(children));
    Value::Object(m)
}

fn fix_ids(v: &mut Value, path: &str, node: &JsxNode, lines: &Lines, idx: &mut HashMap<String, usize>) {
    // Recursively assign real ids using <path>-<tag>-<line>-<col>.
    if let Value::Object(m) = v {
        let tag = m.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string();
        let loc = m.get("loc").cloned().unwrap_or(json!({}));
        let l = loc.get("line").and_then(|x| x.as_u64()).unwrap_or(0);
        let c = loc.get("column").and_then(|x| x.as_u64()).unwrap_or(0);
        let id = did(&[&format!("{}-{}-{}-{}", path, tag, l, c)]);
        m.insert("id".into(), json!(id));
        if let Some(kids) = m.get_mut("children").and_then(|x| x.as_array_mut()) {
            for k in kids.iter_mut() {
                // Recompute per child from its own loc/tag (already filled by build).
                if let Value::Object(km) = k {
                    let ktag = km.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let kloc = km.get("loc").cloned().unwrap_or(json!({}));
                    let kl = kloc.get("line").and_then(|x| x.as_u64()).unwrap_or(0);
                    let kc = kloc.get("column").and_then(|x| x.as_u64()).unwrap_or(0);
                    km.insert("id".into(), json!(did(&[&format!("{}-{}-{}-{}", path, ktag, kl, kc)])));
                    assign_desc(km);
                }
            }
        }
    }
    let _ = (node, lines, idx);
}

fn assign_desc(m: &mut Map<String, Value>) {
    if let Some(kids) = m.get_mut("children").and_then(|x| x.as_array_mut()) {
        for k in kids.iter_mut() {
            if let Value::Object(km) = k {
                let ktag = km.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let kloc = km.get("loc").cloned().unwrap_or(json!({}));
                let kl = kloc.get("line").and_then(|x| x.as_u64()).unwrap_or(0);
                let kc = kloc.get("column").and_then(|x| x.as_u64()).unwrap_or(0);
                let path = km.get("_path").and_then(|x| x.as_str()).unwrap_or("").to_string();
                km.insert("id".into(), json!(did(&[&format!("{}-{}-{}-{}", path, ktag, kl, kc)])));
                km.remove("_path");
                assign_desc(km);
            }
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = args.get(1).expect("file path");
    let src_path = args.get(2).expect("source path");
    let src = std::fs::read_to_string(src_path).unwrap();
    let lines = Lines::new(&src);
    let allocator = Allocator::default();
    let source_type = SourceType::from_path(src_path).unwrap();
    let ret = Parser::new(&allocator, &src, source_type).parse();
    assert!(ret.diagnostics.is_empty(), "parse errors: {:?}", ret.diagnostics);
    let program = &ret.program;
    let sem_ret = SemanticBuilder::new().with_build_nodes(true).build(program);
    assert!(sem_ret.diagnostics.is_empty(), "semantic errors: {:?}", sem_ret.diagnostics);
    let semantic = sem_ret.semantic;

    // Collect JSX nodes and their containment tree.
    let mut nodes: Vec<JsxNode> = Vec::new();
    for node in semantic.nodes().iter() {
        match node.kind() {
            AstKind::JSXElement(el) => {
                nodes.push(JsxNode { span: el.span, tag: expr_tag(&el.opening_element.name), frag: false, parent: None })
            }
            AstKind::JSXFragment(fr) => {
                nodes.push(JsxNode { span: fr.span, tag: "Fragment".into(), frag: true, parent: None })
            }
            _ => {}
        }
    }
    let mut order: Vec<usize> = (0..nodes.len()).collect();
    order.sort_by_key(|i| (nodes[*i].span.end - nodes[*i].span.start, nodes[*i].span.start));
    for &i in &order {
        let mut best: Option<(usize, u32)> = None;
        for &j in &order {
            if i == j {
                continue;
            }
            let (a, b) = (nodes[i].span, nodes[j].span);
            if b.start <= a.start && b.end >= a.end && (b.end - b.start) > (a.end - a.start) {
                let len = b.end - b.start;
                if best.map(|(_, l)| len < l).unwrap_or(true) {
                    best = Some((j, len));
                }
            }
        }
        nodes[i].parent = best.map(|(j, _)| j);
    }
    let mut kids: HashMap<usize, Vec<usize>> = HashMap::new();
    for (i, n) in nodes.iter().enumerate() {
        if let Some(p) = n.parent {
            kids.entry(p).or_default().push(i);
        }
    }

    // Components: top-level classes and uppercase functions/arrow consts containing JSX.
    let mut comps: Vec<Comp> = Vec::new();
    let mut vars: Vec<Value> = Vec::new();
    let mut imports: Vec<Value> = Vec::new();
    let mut exports = Map::new();

    let jsx_all: Vec<JsxNode> = nodes.clone();

    fn add_class(comps: &mut Vec<Comp>, lines: &Lines, path: &str, class: &Class, export_kind: &'static str) -> Option<(String, String, (u32, u32))> {
        if let Some(id) = &class.id {
            let (l, c) = lines.loc(id.span.start);
            let idv = did(&[path, id.name.as_str()]);
            comps.push(Comp {
                id: idv.clone(),
                name: id.name.to_string(),
                kind: "class",
                span: class.span,
                loc: (l, c),
                export_kind,
            });
            return Some((id.name.to_string(), idv, (l, c)));
        }
        None
    }

    for stmt in &program.body {
        match stmt {
            Statement::ImportDeclaration(d) => {
                let mut specs = Vec::new();
                if let Some(list) = &d.specifiers {
                    for s in list {
                        match s {
                            ImportDeclarationSpecifier::ImportSpecifier(sp) => specs.push(json!({
                                "local": sp.local.name.as_str(),
                                "imported": sp.imported.name().as_str(),
                                "type": matches!(sp.import_kind, ImportOrExportKind::Type),
                            })),
                            ImportDeclarationSpecifier::ImportDefaultSpecifier(sp) => specs.push(json!({
                                "local": sp.local.name.as_str(), "imported": "default", "type": false,
                            })),
                            ImportDeclarationSpecifier::ImportNamespaceSpecifier(sp) => specs.push(json!({
                                "local": sp.local.name.as_str(), "imported": "*", "type": false,
                            })),
                        }
                    }
                }
                imports.push(json!({
                    "source": d.source.value.as_str(),
                    "typeOnly": matches!(d.import_kind, ImportOrExportKind::Type),
                    "specifiers": specs,
                }));
            }
            Statement::ExportDefaultDeclaration(d) => {
                match &d.declaration {
                    ExportDefaultDeclarationKind::ClassDeclaration(class) => {
                        if let Some((name, idv, (l, c))) = add_class(&mut comps, &lines, path, class, "class") {
                            exports.insert(name.clone(), json!({"id": idv, "name": name, "type": "default", "exportKind": "class"}));
                            let _ = (l, c);
                        }
                    }
                    ExportDefaultDeclarationKind::FunctionDeclaration(f) => {
                        if let Some(id) = &f.id {
                            let (l, c) = lines.loc(id.span.start);
                            let idv = did(&[path, id.name.as_str()]);
                            comps.push(Comp { id: idv.clone(), name: id.name.to_string(), kind: "function", span: f.span, loc: (l, c), export_kind: "component" });
                            exports.insert(id.name.to_string(), json!({"id": idv, "name": id.name.as_str(), "type": "default", "exportKind": "component"}));
                        }
                    }
                    kind => {
                        if let Some(expr) = kind.as_expression() {
                            if let Expression::Identifier(id) = expr {
                                exports.insert(id.name.to_string(), json!({"id": did(&[path, id.name.as_str()]), "name": id.name.as_str(), "type": "default", "exportKind": "value"}));
                            }
                        }
                    }
                }
            }
            Statement::ExportDeclaration(d) => {
                let decl = &d.declaration;
                {
                    match decl {
                        Declaration::TSTypeAliasDeclaration(t) => {
                            exports.insert(t.id.name.to_string(), json!({"id": did(&[path, t.id.name.as_str()]), "name": t.id.name.as_str(), "type": "type", "exportKind": "type"}));
                        }
                        Declaration::TSInterfaceDeclaration(t) => {
                            exports.insert(t.id.name.to_string(), json!({"id": did(&[path, t.id.name.as_str()]), "name": t.id.name.as_str(), "type": "type", "exportKind": "type"}));
                        }
                        Declaration::ClassDeclaration(class) => {
                            if let Some(id) = &class.id {
                                exports.insert(id.name.to_string(), json!({"id": did(&[path, id.name.as_str()]), "name": id.name.as_str(), "type": "named", "exportKind": "class"}));
                            }
                        }
                        Declaration::FunctionDeclaration(f) => {
                            if let Some(id) = &f.id {
                                exports.insert(id.name.to_string(), json!({"id": did(&[path, id.name.as_str()]), "name": id.name.as_str(), "type": "named", "exportKind": "component"}));
                            }
                        }
                        _ => {}
                    }
                }
            }
            Statement::ExportNamedDeclaration(d) => {
                for sp in &d.specifiers {
                    if let ModuleExportName::IdentifierName(n) = &sp.exported {
                        exports.insert(n.name.to_string(), json!({"id": did(&[path, n.name.as_str()]), "name": n.name.as_str(), "type": "named", "exportKind": "value"}));
                    }
                }
            }
            Statement::ExportFromDeclaration(d) => {
                for sp in &d.specifiers {
                    if let ModuleExportName::IdentifierName(n) = &sp.exported {
                        exports.insert(n.name.to_string(), json!({"id": did(&[path, n.name.as_str()]), "name": n.name.as_str(), "type": "named", "exportKind": "value"}));
                    }
                }
            }
            Statement::ExportAllDeclaration(d) => {
                exports.insert("*".into(), json!({"source": d.source.value.as_str()}));
            }
            Statement::ClassDeclaration(class) => {
                add_class(&mut comps, &lines, path, class, "class");
            }
            Statement::FunctionDeclaration(f) => {
                if let Some(id) = &f.id {
                    let (l, c) = lines.loc(id.span.start);
                    let name = id.name.to_string();
                    let has_jsx = jsx_count_in(f.span, &jsx_all) > 0;
                    if has_jsx && name.chars().next().map(|ch| ch.is_uppercase()).unwrap_or(false) {
                        comps.push(Comp { id: did(&[path, &name]), name, kind: "function", span: f.span, loc: (l, c), export_kind: "component" });
                    } else {
                        vars.push(json!({"id": did(&[path, &name, &format!("{l}:{c}")]), "name": name, "kind": "normal", "type": "function", "loc": {"line": l, "column": c}}));
                    }
                }
            }
            Statement::VariableDeclaration(d) => {
                for decl in &d.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &decl.id {
                        let (l, c) = lines.loc(id.span.start);
                        let name = id.name.to_string();
                        let is_arrow = matches!(&decl.init, Some(Expression::ArrowFunctionExpression(_)));
                        let has_jsx = jsx_count_in(decl.span, &jsx_all) > 0;
                        if is_arrow && has_jsx && name.chars().next().map(|ch| ch.is_uppercase()).unwrap_or(false) {
                            if let Some(Expression::ArrowFunctionExpression(a)) = &decl.init {
                                comps.push(Comp { id: did(&[path, &name]), name: name.clone(), kind: "function", span: a.span, loc: (l, c), export_kind: "value" });
                                continue;
                            }
                        }
                        vars.push(json!({"id": did(&[path, &name, &format!("{l}:{c}")]), "name": name, "kind": "normal", "type": if is_arrow {"function"} else {"data"}, "loc": {"line": l, "column": c}}));
                    }
                }
            }
            _ => {}
        }
    }

    // Class members + class state.
    let mut members: Vec<Value> = Vec::new();
    let mut states: Vec<Value> = Vec::new();
    for stmt in &program.body {
        let class = match stmt {
            Statement::ClassDeclaration(c) => Some(&**c),
            Statement::ExportDefaultDeclaration(d) => match &d.declaration {
                ExportDefaultDeclarationKind::ClassDeclaration(c) => Some(&**c),
                _ => None,
            },
            _ => None,
        };
        if let Some(class) = class {
            if !is_class_component(class) {
                continue;
            }
            let comp = comps.iter().find(|c| c.span.start == class.span.start).cloned();
            let Some(comp) = comp else { continue };
            for el in &class.body.body {
                match el {
                    ClassElement::MethodDefinition(m) => {
                        let name = member_name(&m.key).unwrap_or_default();
                        let (l, c) = lines.loc(m.key.span().start);
                        let mk = match m.kind {
                            MethodDefinitionKind::Constructor => "constructor",
                            MethodDefinitionKind::Get => "get",
                            MethodDefinitionKind::Set => "set",
                            _ => "method",
                        };
                        members.push(json!({"component": comp.id, "name": name, "kind": "method", "type": "function", "memberKind": mk, "isStatic": m.r#static, "loc": {"line": l, "column": c}, "id": did(&[path, &name])}));
                    }
                    ClassElement::PropertyDefinition(p) => {
                        let name = member_name(&p.key).unwrap_or_default();
                        let (l, c) = lines.loc(p.key.span().start);
                        members.push(json!({"component": comp.id, "name": name, "kind": "property", "type": "data", "memberKind": "property", "isStatic": p.r#static, "loc": {"line": l, "column": c}, "id": did(&[path, &name])}));
                    }
                    ClassElement::AccessorProperty(p) => {
                        let name = member_name(&p.key).unwrap_or_default();
                        let (l, c) = lines.loc(p.key.span().start);
                        members.push(json!({"component": comp.id, "name": name, "kind": "property", "type": "data", "memberKind": "accessor", "isStatic": p.r#static, "loc": {"line": l, "column": c}, "id": did(&[path, &name])}));
                    }
                    _ => {}
                }
            }
            // this.state = {...}
            for node in semantic.nodes().iter() {
                if let AstKind::AssignmentExpression(a) = node.kind() {
                    if a.span.start < class.span.start || a.span.end > class.span.end {
                        continue;
                    }
                    let Some(left) = a.left.as_member_expression() else { continue };
                    if left.static_property_name().as_ref().and_then(|n| n.as_str()) != Some("state") {
                        continue;
                    }
                    let Expression::ObjectExpression(obj) = &a.right else { continue };
                    let (sl, sc) = match left {
                        MemberExpression::StaticMemberExpression(m) => lines.loc(m.property.span.start),
                        _ => lines.loc(a.span.start),
                    };
                    for prop in &obj.properties {
                        let ObjectPropertyKind::ObjectProperty(p) = prop else { continue };
                        let name = member_name(&p.key).unwrap_or_default();
                        let (l, c) = (sl, sc);
                        let sid = did(&[path, &comp.id, "state", &name]);
                        states.push(json!({"component": comp.id, "name": name, "id": sid, "setter": "this.setState", "kind": "state", "type": "data", "loc": {"line": l, "column": c}}));
                    }
                }
            }
        }
    }

    // useState states in function components.
    for node in semantic.nodes().iter() {
        if let AstKind::VariableDeclarator(d) = node.kind() {
            let Some(init) = &d.init else { continue };
            let Expression::CallExpression(call) = init else { continue };
            let callee = match &call.callee {
                Expression::Identifier(id) => id.name.to_string(),
                Expression::StaticMemberExpression(m) => m.property.name.to_string(),
                _ => continue,
            };
            if callee != "useState" {
                continue;
            }
            let Some(ci) = nearest_comp(d.span, &comps) else { continue };
            if comps[ci].kind != "function" {
                continue;
            }
            let BindingPattern::ArrayPattern(arr) = &d.id else { continue };
            let names: Vec<String> = arr
                .elements
                .iter()
                .flatten()
                .filter_map(|bp| bp.get_identifier_name().map(|n| n.to_string()))
                .collect();
            if names.len() < 2 {
                continue;
            }
            let (l, c) = lines.loc(arr.span.start);
            let sid = format!("{}:state:[{}, {}]", comps[ci].id, names[0], names[1]);
            states.push(json!({"component": comps[ci].id, "name": names[0], "valueName": names[0], "setterName": names[1], "id": sid, "loc": {"line": l, "column": c}, "kind": "state", "type": "data"}));
        }
    }

    // Anonymous arrow function vars (Babel analyser records these as normal vars).
    let arrows: Vec<(&ArrowFunctionExpression, Span)> = semantic
        .nodes()
        .iter()
        .filter_map(|n| match n.kind() {
            AstKind::ArrowFunctionExpression(a) => Some((a, a.span)),
            _ => None,
        })
        .collect();
    // top-level `const X = styled(...).attrs(() => ...)`
    let mut top_level_decls: Vec<Span> = Vec::new();
    let mut top_level_arrow_init: Vec<Span> = Vec::new();
    for stmt in &program.body {
        if let Statement::VariableDeclaration(d) = stmt {
            for decl in &d.declarations {
                top_level_decls.push(decl.span);
                if let Some(Expression::ArrowFunctionExpression(a)) = &decl.init {
                    top_level_arrow_init.push(a.span);
                }
            }
        }
    }
    for (a, sp) in &arrows {
        if top_level_arrow_init.iter().any(|s| sp.start >= s.start && sp.end <= s.end) {
            continue;
        }
        if top_level_decls.iter().any(|s| sp.start >= s.start && sp.end <= s.end) {
            let nested = arrows.iter().any(|(_, o)| {
                o.start != sp.start && o.start >= sp.start && o.end <= sp.end
                    && top_level_decls.iter().any(|s| o.start >= s.start && o.end <= s.end)
            });
            if nested {
                continue;
            }
            let (l, c) = lines.loc(sp.start);
            let name = format!("anonymous@{l}:{c}");
            vars.push(json!({"id": did(&[path, &name]), "name": name, "kind": "normal", "type": "function", "loc": {"line": l, "column": c}}));
        }
    }
    // class property arrow `setExpanded = () => {}`
    for stmt in &program.body {
        let class = match stmt {
            Statement::ClassDeclaration(c) => Some(&**c),
            Statement::ExportDefaultDeclaration(d) => match &d.declaration {
                ExportDefaultDeclarationKind::ClassDeclaration(c) => Some(&**c),
                _ => None,
            },
            _ => None,
        };
        let Some(class) = class else { continue };
        if !is_class_component(class) {
            continue;
        }
        let Some(comp) = comps.iter().find(|c| c.span.start == class.span.start).cloned() else { continue };
        for el in &class.body.body {
            if let ClassElement::PropertyDefinition(p) = el {
                if let Some(Expression::ArrowFunctionExpression(a)) = &p.value {
                    let (l, c) = lines.loc(a.span.start);
                    let name = format!("anonymous@{l}:{c}");
                    members.push(json!({"component": comp.id, "name": name, "kind": "normal", "type": "function", "memberKind": "property-arrow", "isStatic": p.r#static, "loc": {"line": l, "column": c}, "id": did(&[path, &name])}));
                }
            }
        }
    }

    // JSX trees per component.
    let mut comp_json: Vec<Value> = Vec::new();
    for comp in &comps {
        let roots: Vec<usize> = (0..nodes.len())
            .filter(|&i| nodes[i].parent.is_none() && nearest_comp(nodes[i].span, &comps) == Some(comps.iter().position(|c| c.id == comp.id).unwrap()))
            .collect();
        let mut trees = Vec::new();
        for r in roots {
            let l = lines.loc(nodes[r].span.start);
            let mut tree = build_jsx_tree(&nodes, r, &kids, &lines);
            // assign ids recursively with path
            fn assign(v: &mut Value, path: &str) {
                if let Value::Object(m) = v {
                    let tag = m.get("tag").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let loc = m.get("loc").cloned().unwrap_or(json!({}));
                    let l = loc.get("line").and_then(|x| x.as_u64()).unwrap_or(0);
                    let c = loc.get("column").and_then(|x| x.as_u64()).unwrap_or(0);
                    m.insert("id".into(), json!(did(&[&format!("{}-{}-{}-{}", path, tag, l, c)])));
                    if let Some(kids) = m.get_mut("children").and_then(|x| x.as_array_mut()) {
                        for k in kids.iter_mut() {
                            assign(k, path);
                        }
                    }
                }
            }
            assign(&mut tree, path);
            let _ = l;
            trees.push(tree);
        }
        comp_json.push(json!({
            "id": comp.id, "name": comp.name, "kind": "component", "type": comp.kind,
            "loc": {"line": comp.loc.0, "column": comp.loc.1},
            "jsx": trees,
        }));
    }

    let mut by_comp: HashMap<String, Vec<Value>> = HashMap::new();
    for s in states {
        by_comp.entry(s.get("component").and_then(|v| v.as_str()).unwrap_or("").to_string()).or_default().push(s);
    }

    let out = json!({
        "path": path,
        "imports": imports,
        "exports": exports,
        "components": comp_json,
        "vars": vars,
        "members": members,
        "states": by_comp,
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
