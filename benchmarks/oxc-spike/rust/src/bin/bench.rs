use oxc_allocator::Allocator;
use oxc_parser::Parser;
use oxc_semantic::SemanticBuilder;
use oxc_span::SourceType;
use serde::Deserialize;
use std::fs;
use std::path::Path;
use std::time::Instant;

#[derive(Deserialize)]
struct Spec { root: String, files: Vec<F> }
#[derive(Deserialize)]
struct F { rel: String, size: usize }

fn source_type(rel: &str) -> SourceType {
    match Path::new(rel).extension().and_then(|e| e.to_str()) {
        Some("tsx") => SourceType::tsx(),
        Some("ts") => SourceType::ts(), // note: analyser also enables JSX for .ts
        Some("jsx") => SourceType::jsx(),
        _ => SourceType::jsx().with_typescript(false),
    }.with_module(true)
}

fn main() {
    let spec_path = std::env::var("BENCH_SPEC").unwrap_or_else(|_| "/tmp/oxc-spike/files.json".into());
    let out_path = std::env::var("BENCH_OUT").unwrap_or_else(|_| "/tmp/oxc-spike/out/oxc.json".into());
    let spec: Spec = serde_json::from_str(&fs::read_to_string(spec_path).unwrap()).unwrap();
    let sources: Vec<(String, usize, String)> = spec.files.iter().map(|f| {
        (f.rel.clone(), f.size, fs::read_to_string(Path::new(&spec.root).join(&f.rel)).unwrap())
    }).collect();
    println!("loaded {} files, {} bytes", sources.len(), sources.iter().map(|x| x.2.len()).sum::<usize>());

    // warmup
    for (rel, _, code) in sources.iter().take(15) {
        let alloc = Allocator::new();
        let st = source_type(rel);
        let _ = Parser::new(&alloc, code, st).parse();
    }

    let rep: usize = std::env::var("BENCH_REP").ok().and_then(|v| v.parse().ok()).unwrap_or(5);
    let mut rows = Vec::new();
    for (rel, size, code) in &sources {
        let st = source_type(rel);
        let mut pt = Vec::new();
        let mut sidx: Option<usize> = None;
        let mut errs = 0usize;
        let mut parse_err = String::new();
        for _ in 0..rep {
            let alloc = Allocator::new();
            let t0 = Instant::now();
            let ret = Parser::new(&alloc, code, st).parse();
            pt.push(t0.elapsed().as_secs_f64() * 1000.0);
            if !ret.diagnostics.is_empty() && errs == 0 {
                errs = ret.diagnostics.len();
                parse_err = ret.diagnostics.iter().take(1).map(|d| format!("{:?}", d)).collect::<Vec<_>>().join("; ");
            }
            if sidx.is_none() { sidx = Some(pt.len()-1); }
        }
        // semantic modes: scoping-only, full node store, linter preset (nodes+cfg+class table+checks)
        let mut st_ms = Vec::new();
        let mut sn_ms = Vec::new();
        let mut sl_ms = Vec::new();
        for _ in 0..rep {
            let alloc = Allocator::new();
            let ret = Parser::new(&alloc, code, st).parse();
            let t0 = Instant::now();
            let sem = SemanticBuilder::new().build(&ret.program);
            st_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(&sem.semantic);

            let t0 = Instant::now();
            let sem = SemanticBuilder::new().with_build_nodes(true).build(&ret.program);
            sn_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(&sem.semantic);

            let t0 = Instant::now();
            let sem = SemanticBuilder::new_linter().build(&ret.program);
            sl_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
            std::hint::black_box(&sem.semantic);
        }
        pt.sort_by(|a,b| a.partial_cmp(b).unwrap());
        st_ms.sort_by(|a,b| a.partial_cmp(b).unwrap());
        sn_ms.sort_by(|a,b| a.partial_cmp(b).unwrap());
        sl_ms.sort_by(|a,b| a.partial_cmp(b).unwrap());
        rows.push(serde_json::json!({
            "rel": rel, "size": size,
            "parseMedianMs": pt[rep/2],
            "semanticScopingMedianMs": st_ms[rep/2],
            "semanticNodesMedianMs": sn_ms[rep/2],
            "semanticLinterMedianMs": sl_ms[rep/2],
            "diagnostics": errs, "firstError": parse_err
        }));
    }

    // whole-set passes: parse only, then parse+semantic
    let mut parse_passes = Vec::new();
    let mut full_passes = Vec::new();
    for _ in 0..5 {
        let t0 = Instant::now();
        for (rel, _, code) in &sources {
            let alloc = Allocator::new();
            let ret = Parser::new(&alloc, code, source_type(rel)).parse();
            std::hint::black_box(&ret.program);
        }
        parse_passes.push(t0.elapsed().as_secs_f64() * 1000.0);

        let t0 = Instant::now();
        for (rel, _, code) in &sources {
            let alloc = Allocator::new();
            let ret = Parser::new(&alloc, code, source_type(rel)).parse();
            let sem = SemanticBuilder::new_linter().build(&ret.program);
            std::hint::black_box(&sem.semantic);
        }
        full_passes.push(t0.elapsed().as_secs_f64() * 1000.0);
    }
    parse_passes.sort_by(|a,b| a.partial_cmp(b).unwrap());
    full_passes.sort_by(|a,b| a.partial_cmp(b).unwrap());

    let sum_parse: f64 = rows.iter().map(|r| r["parseMedianMs"].as_f64().unwrap()).sum();
    let sum_sem: f64 = rows.iter().map(|r| r["semanticScopingMedianMs"].as_f64().unwrap()).sum();
    let sum_nodes: f64 = rows.iter().map(|r| r["semanticNodesMedianMs"].as_f64().unwrap()).sum();
    let sum_lint: f64 = rows.iter().map(|r| r["semanticLinterMedianMs"].as_f64().unwrap()).sum();
    let out = serde_json::json!({
        "impl": "oxc_parser/oxc_semantic 0.158.0",
        "repPerFile": rep,
        "files": rows,
        "sumOfPerFileParseMediansMs": sum_parse,
        "sumOfPerFileSemanticScopingMediansMs": sum_sem,
        "sumOfPerFileSemanticNodesMediansMs": sum_nodes,
        "sumOfPerFileSemanticLinterMediansMs": sum_lint,
        "parseSetPassesMs": parse_passes,
        "parseSetMedianMs": parse_passes[2],
        "parsePlusSemanticSetPassesMs": full_passes,
        "parsePlusSemanticSetMedianMs": full_passes[2],
        "totalBytes": sources.iter().map(|x| x.2.len()).sum::<usize>(),
    });
    fs::write(out_path, serde_json::to_string_pretty(&out).unwrap()).unwrap();
    println!("{}", serde_json::json!({
        "n": rows.len(),
        "sumParseMs": sum_parse, "sumSemScopingMs": sum_sem, "sumSemNodesMs": sum_nodes, "sumSemLinterMs": sum_lint,
        "parseSetMs": parse_passes, "fullSetMs": full_passes,
        "diagnosticFiles": rows.iter().filter(|r| r["diagnostics"].as_u64().unwrap()>0).count()
    }));
}
