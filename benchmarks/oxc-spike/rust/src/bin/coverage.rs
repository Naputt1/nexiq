use oxc_allocator::Allocator;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use std::collections::BTreeSet;

struct Case { name: &'static str, file: &'static str, src: &'static str }

fn main() {
    let cases: Vec<Case> = vec![
        Case{name:"jsx-member", file:"a.tsx", src:"const A = () => <Foo.Bar baz={1} />;"},
        Case{name:"jsx-namespaced", file:"a.tsx", src:"const A = () => <svg:path xlink:href='#x' />;"},
        Case{name:"jsx-fragment-spread", file:"a.tsx", src:"const A = (p:any) => <><div {...p}/>{/*c*/}</>;"},
        Case{name:"ts-as-satisfies", file:"a.ts", src:"type T={a:number}; const x = {a:1} as const; const y = {a:2} satisfies T;"},
        Case{name:"ts-type-alias-conditional-mapped", file:"a.ts", src:"type A<T> = T extends string ? { [K in keyof T]: T[K] } : never; type B = A<{x:1}>;"},
        Case{name:"ts-generics-arrow", file:"a.tsx", src:"const id = <T,>(x: T): T => x; const C = <T extends object>(p: T) => <div>{String(p)}</div>;"},
        Case{name:"ts-class-fields-private", file:"a.ts", src:"class C { #x=1; static y=2; declare z:number; accessor w=3; static { console.log('s'); } #m(){return this.#x;} get g(){return 1;} set g(v:number){} constructor(public a:number, private b=2){} }"},
        Case{name:"ts-abstract-implements", file:"a.ts", src:"abstract class A<T> implements I<T> { abstract f(): void; protected readonly x!: T; } interface I<T>{f():void}"},
        Case{name:"decorators-stage3", file:"a.ts", src:"function dec(v:any){return v} @dec class C { @dec m(){} @dec p=1; }"},
        Case{name:"decorators-params", file:"a.ts", src:"function dec(...a:any[]){} class C { m(@dec x:number){} }"},
        Case{name:"import-attributes-with", file:"a.ts", src:"import data from './d.json' with { type: 'json' }; const d2 = import('./d.json', { with: { type: 'json' } });"},
        Case{name:"import-attributes-assert", file:"a.ts", src:"import data from './d.json' assert { type: 'json' }; const d2 = import('./d.json', { assert: { type: 'json' } });"},
        Case{name:"dynamic-import", file:"a.ts", src:"async function f(){ const m = await import('./x'); return m.default; }"},
        Case{name:"export-star", file:"a.ts", src:"export * from './x'; export * as ns from './y'; export type * from './z';"},
        Case{name:"ts-enum-namespace", file:"a.ts", src:"const enum E { A=1, B='b' } namespace N { export const x=1; } declare module 'm' { const y: number; }"},
        Case{name:"ts-import-equals-export-assign", file:"a.ts", src:"import fs = require('fs'); export = fs;"},
        Case{name:"ts-import-type-export-type", file:"a.ts", src:"import type { A } from './a'; export type { A as B }; import { type C } from './c';"},
        Case{name:"ts-declare-function", file:"a.ts", src:"declare function f(x: number): string; declare class D { m(): void; }"},
        Case{name:"using-await-using", file:"a.ts", src:"using a = f(); await using b = g();"},
        Case{name:"top-level-await", file:"a.ts", src:"const r = await fetch('x');"},
        Case{name:"regexp-flags", file:"a.ts", src:"const r = /(?<name>a)\\p{L}+/dgiv; const q = /a/v; const s = 'x'.replaceAll(r, 'y');"},
        Case{name:"optional-chaining-nullish", file:"a.ts", src:"const x = a?.b?.[0] ?? c!; const y = a?.();"},
        Case{name:"ts-nonnull-typeof-keyof-infer", file:"a.ts", src:"type X = typeof import('./x'); type Y<U> = U extends Array<infer V> ? V : keyof U; const z = <number>(1 as unknown as number)!;"},
        Case{name:"jsx-generic-component", file:"a.tsx", src:"type P={x:number}; const C = <T,>(p: P & {v:T}) => <div>{p.x}</div>; const el = <C<number> x={1} v={2} />;"},
        Case{name:"ts-enum-member-jsx-attr", file:"a.tsx", src:"enum E{A}; const C=()=> <div data-x={E.A} aria-label='x' />;"},
        Case{name:"js-flow-none", file:"a.js", src:"const f = (x) => x?.y ?? 1; export default f;"},
    ];
    let mut out = Vec::new();
    for c in &cases {
        let st = SourceType::from_path(c.file).unwrap().with_module(true);
        let alloc = Allocator::new();
        let ret = Parser::new(&alloc, c.src, st).parse();
        let errs: Vec<String> = ret.diagnostics.iter().map(|d| format!("{:?}", d)).collect();
        let sem = SemanticBuilder::new().with_build_nodes(true).with_check_syntax_error(true).build(&ret.program);
        let kinds: BTreeSet<String> = sem.semantic.nodes().iter().map(|n| format!("{:?}", n.kind()).split('(').next().unwrap().to_string()).collect();
        let sem_errs: Vec<String> = sem.diagnostics.iter().map(|d| format!("{:?}", d)).collect();
        out.push(serde_json::json!({
            "feature": c.name, "parseOk": errs.is_empty(), "parseErrors": errs,
            "semanticOk": sem_errs.is_empty(), "semanticErrors": sem_errs, "kinds": kinds
        }));
    }
    std::fs::write("/tmp/oxc-spike/out/coverage.json", serde_json::to_string_pretty(&out).unwrap()).unwrap();
    for o in &out {
        println!("{:<38} parse={} sem={} kinds={}", o["feature"].as_str().unwrap(), o["parseOk"], o["semanticOk"], o["kinds"].as_array().unwrap().len());
        if !o["parseErrors"].as_array().unwrap().is_empty() { println!("   ERR {}", o["parseErrors"]); }
        if !o["semanticErrors"].as_array().unwrap().is_empty() { println!("   SERR {}", o["semanticErrors"]); }
    }
}
