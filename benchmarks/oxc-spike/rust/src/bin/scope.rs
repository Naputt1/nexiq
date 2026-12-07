// Proof that oxc_semantic exposes the scope tree / binding lookup / reference
// resolution needed to replace Babel's path.scope.getBinding.
use oxc_allocator::Allocator;
use oxc_ast::AstKind;
use oxc_parser::Parser;
use oxc_semantic::{ScopeId, SemanticBuilder, SymbolId};
use oxc_span::{GetSpan, SourceType};

const SRC: &str = r#"
import React from "react";
const outer = 1;
function f(param: number) {
  const inner = outer + param;
  {
    const inner = 2;
    console.log(inner);
  }
  if (true) { let blocky = inner; }
  return inner;
}
var hoisted = 1;
function g() { return hoisted; }
class C { #p = 1; m() { return this.#p + outer; } }
const arrow = () => outer + hoisted;
function h() { console.log(lifted); var lifted = 2; }
type Alias = { a: number };
interface Iface { b: Alias }
const typed: Iface = { b: { a: 1 } };
"#;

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
    fn loc(&self, off: u32) -> String {
        let line = self.starts.partition_point(|s| *s <= off) - 1;
        let start = self.starts[line] as usize;
        let col = self.src[start..off as usize].encode_utf16().count();
        format!("{}:{}", line + 1, col)
    }
}

fn main() {
    let lines = Lines::new(SRC);
    let allocator = Allocator::default();
    let ret = Parser::new(&allocator, SRC, SourceType::ts()).parse();
    assert!(ret.diagnostics.is_empty());
    let sem_ret = SemanticBuilder::new().with_build_nodes(true).build(&ret.program);
    assert!(sem_ret.diagnostics.is_empty());
    let semantic = sem_ret.semantic;
    let scoping = semantic.scoping();

    println!("symbols={} references={}", scoping.symbols_len(), scoping.references_len());

    // Build scope tree from the flat binding table.
    let mut parents: Vec<Option<ScopeId>> = Vec::new();
    let mut flags: Vec<String> = Vec::new();
    let mut bindings: Vec<Vec<(String, SymbolId)>> = Vec::new();
    for (scope_id, map) in scoping.iter_bindings() {
        let idx = scope_id.index();
        if parents.len() <= idx {
            parents.resize(idx + 1, None);
            flags.resize(idx + 1, String::new());
            bindings.resize_with(idx + 1, Vec::new);
        }
        parents[idx] = scoping.scope_parent_id(scope_id);
        flags[idx] = format!("{:?}", scoping.scope_flags(scope_id));
        bindings[idx] = map
            .iter()
            .map(|(name, sid)| (name.as_str().to_string(), *sid))
            .collect();
    }
    println!("\nSCOPE TREE");
    for i in 0..bindings.len() {
        let sid = ScopeId::new(i);
        let node = semantic.nodes().get_node(scoping.get_node_id(sid));
        let span = node.kind().span();
        println!(
            "scope#{i} {} parent={:?} at {} bindings=[{}]",
            flags[i],
            parents[i].map(|p| p.index()),
            lines.loc(span.start),
            bindings[i].iter().map(|(n, s)| format!("{n}#{}", s.index())).collect::<Vec<_>>().join(", ")
        );
    }

    let scope_of = |name: &str, sid: SymbolId| scoping.symbol_scope_id(sid);
    println!("\nSYMBOLS & REFERENCES");
    for i in 0..scoping.symbols_len() {
        let sid = SymbolId::new(i);
        let name = scoping.symbol_name(sid);
        let decl = semantic.symbol_declaration(sid);
        let refs: Vec<String> = semantic
            .symbol_references(sid)
            .map(|r| {
                let n = semantic.nodes().get_node(r.node_id());
                format!("{}@{}", semantic.reference_name(r), lines.loc(n.kind().span().start))
            })
            .collect();
        println!(
            "symbol#{i} {name} decl@{}{} scope=#{:?} refs={:?}",
            lines.loc(decl.kind().span().start),
            match decl.kind() {
                AstKind::IdentifierReference(_) => " (ref-decl?)",
                _ => "",
            },
            scope_of(name, sid).index(),
            refs
        );
    }

    // path.scope.getBinding equivalent: walk up from a concrete scope.
    let mut block_scope = None;
    let mut func_scope = None;
    for i in 0..scoping.symbols_len() {
        let sid = SymbolId::new(i);
        if scoping.symbol_name(sid) == "inner" {
            let d = semantic.symbol_declaration(sid);
            let l = lines.loc(d.kind().span().start);
            if l.starts_with('7') {
                block_scope = Some(scoping.symbol_scope_id(sid));
            } else {
                func_scope = Some(scoping.symbol_scope_id(sid));
            }
        }
    }
    let block_scope = block_scope.expect("shadowing scope");
    let func_scope = func_scope.expect("function scope");
    println!("\nGETBINDING EQUIVALENT (from shadowing block scope #{})", block_scope.index());
    for name in ["inner", "outer", "param", "React", "hoisted", "notThere"] {
        let found = scoping.find_binding(block_scope, name.into());
        println!(
            "  find_binding({name:?}) = {}",
            found.map(|s| format!("{}#{} scope#{}", scoping.symbol_name(s), s.index(), scoping.symbol_scope_id(s).index())).unwrap_or("None".into())
        );
    }
    println!("  [from function scope #{}] find_binding(\"hoisted\") = {}", func_scope.index(), scoping.find_binding(func_scope, "hoisted".into()).map(|s| format!("{}#{}", scoping.symbol_name(s), s.index())).unwrap_or("None".into()));
    // Hoisting is visible because `var` binding is entered into the module/function scope,
    // not at the declaration node.
    let g_scope = scoping.find_binding(block_scope, "g".into()).map(|s| scoping.symbol_scope_id(s));
    println!("  [from block] g declared in scope #{:?}", g_scope.map(|s| s.index()));
    // function-scoped `var` hoisting: a reference textually precedes its declaration
    let h_sym = (0..scoping.symbols_len()).map(SymbolId::new).find(|s| scoping.symbol_name(*s) == "h").unwrap();
    let h_binding_scope = scoping.symbol_scope_id(h_sym);
    println!("  [module scope] h is bound before its declaration? declared@{} scope=#{}", lines.loc(semantic.symbol_declaration(h_sym).kind().span().start), h_binding_scope.index());
    let lifted = (0..scoping.symbols_len()).map(SymbolId::new).find(|s| scoping.symbol_name(*s) == "lifted").unwrap();
    let lifted_scope = scoping.symbol_scope_id(lifted);
    println!("  [h scope #{}] find_binding(\"lifted\") = {}#{}", lifted_scope.index(), scoping.symbol_name(lifted), lifted.index());
    let decl = semantic.symbol_declaration(lifted);
    let refs: Vec<(String, u32)> = semantic.symbol_references(lifted).map(|r| {
        let n = semantic.nodes().get_node(r.node_id());
        (lines.loc(n.kind().span().start), n.kind().span().start)
    }).collect();
    let before = refs.iter().filter(|(_, off)| *off < decl.kind().span().start).count();
    println!("  lifted declared@{} refs={:?}; refs_before_declaration={}", lines.loc(decl.kind().span().start), refs.iter().map(|(l, _)| l.clone()).collect::<Vec<_>>(), before);
}
