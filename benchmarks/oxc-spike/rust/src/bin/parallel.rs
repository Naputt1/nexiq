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
        Some("ts") => SourceType::ts(),
        Some("jsx") => SourceType::jsx(),
        _ => SourceType::jsx().with_typescript(false),
    }.with_module(true)
}

fn main() {
    let spec: Spec = serde_json::from_str(&fs::read_to_string("/tmp/oxc-spike/allfiles.json").unwrap()).unwrap();
    let sources: Vec<(String, String)> = spec.files.iter().map(|f| {
        (f.rel.clone(), fs::read_to_string(Path::new(&spec.root).join(&f.rel)).unwrap())
    }).collect();
    println!("loaded {} files, {} bytes", sources.len(), sources.iter().map(|x| x.1.len()).sum::<usize>());
    let n = sources.len();
    let mut results = Vec::new();
    for threads in [1usize, 2, 4, 8, 10] {
        let mut passes = Vec::new();
        for _ in 0..3 {
            let t0 = Instant::now();
            let chunk = (n + threads - 1) / threads;
            std::thread::scope(|s| {
                for t in 0..threads {
                    let lo = t * chunk;
                    let hi = ((t + 1) * chunk).min(n);
                    if lo >= hi { continue; }
                    let src = &sources;
                    s.spawn(move || {
                        let mut errs = 0usize;
                        for (rel, code) in &src[lo..hi] {
                            let alloc = Allocator::new();
                            let ret = Parser::new(&alloc, code, source_type(rel)).parse();
                            errs += ret.diagnostics.len();
                            let sem = SemanticBuilder::new_linter().build(&ret.program);
                            errs += sem.diagnostics.len();
                            std::hint::black_box(&sem.semantic);
                        }
                        errs
                    });
                }
            });
            passes.push(t0.elapsed().as_secs_f64() * 1000.0);
        }
        passes.sort_by(|a, b| a.partial_cmp(b).unwrap());
        results.push(serde_json::json!({"threads": threads, "passesMs": passes, "medianMs": passes[1]}));
        println!("threads={threads} median={:.1}ms passes={:?}", passes[1], passes.iter().map(|x| (x*10.0).round()/10.0).collect::<Vec<_>>());
    }
    fs::write("/tmp/oxc-spike/out/parallel.json", serde_json::to_string_pretty(&serde_json::json!({
        "impl": "oxc_parser+oxc_semantic 0.158.0, SemanticBuilder::new_linter(), std::thread::scope",
        "files": n, "totalBytes": sources.iter().map(|x| x.1.len()).sum::<usize>(),
        "results": results
    })).unwrap()).unwrap();
}
