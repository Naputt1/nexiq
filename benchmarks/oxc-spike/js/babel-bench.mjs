import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire("/path/to/nexiq/packages/analyser/package.json");
const parser = require("@babel/parser");

const spec = JSON.parse(fs.readFileSync("/tmp/oxc-spike/files.json","utf8"));
const REP = 5;
const sources = spec.files.map(f => ({...f, full: path.join(spec.root, f.rel), code: fs.readFileSync(path.join(spec.root, f.rel), "utf8")}));
console.log(`loaded ${sources.length} files, ${sources.reduce((s,f)=>s+f.size,0)} bytes`);

function parseOne(code) {
  return parser.parse(code, {
    sourceType: "module",
    plugins: ["jsx", "typescript", "classProperties", "decorators", "importAttributes"],
  });
}
// warmup (JIT + module init)
for (const f of sources.slice(0,15)) { try { parseOne(f.code); } catch {} }

const per = [];
const failures = [];
for (const f of sources) {
  const times = [];
  for (let r=0;r<REP;r++) {
    const t0 = process.hrtime.bigint();
    try { const ast = parseOne(f.code); if (ast.program.body.length===0 && f.size>10) throw new Error("empty AST"); }
    catch (e) { failures.push({rel:f.rel, error:String(e.message).slice(0,200)}); break; }
    const t1 = process.hrtime.bigint();
    times.push(Number(t1-t0)/1e6);
  }
  if (times.length) { times.sort((a,b)=>a-b); per.push({rel:f.rel, size:f.size, medianMs:times[Math.floor(times.length/2)], all:times}); }
}

// whole-set passes (cold-ish JIT already warm)
const passes = [];
for (let p=0;p<5;p++) {
  const t0 = process.hrtime.bigint();
  for (const f of sources) { try { parseOne(f.code); } catch {} }
  const t1 = process.hrtime.bigint();
  passes.push(Number(t1-t0)/1e6);
}
passes.sort((a,b)=>a-b);
const sumMedian = per.reduce((s,f)=>s+f.medianMs,0);
const result = {
  impl: `@babel/parser ${JSON.parse(fs.readFileSync("/path/to/nexiq/node_modules/.pnpm/@babel+parser@7.29.7/node_modules/@babel/parser/package.json","utf8")).version}`,
  options: {sourceType:"module", plugins:["jsx","typescript","classProperties","decorators","importAttributes"]},
  repPerFile: REP,
  files: per, failures,
  sumOfPerFileMediansMs: sumMedian,
  setPassesMs: passes,
  setMedianMs: passes[2],
  totalBytes: sources.reduce((s,f)=>s+f.size,0),
};
fs.writeFileSync("/tmp/oxc-spike/out/babel.json", JSON.stringify(result,null,2));
console.log(JSON.stringify({impl:result.impl, n:per.length, failures:failures.length, sumOfPerFileMediansMs:+sumMedian.toFixed(1), setPassesMs:passes.map(x=>+x.toFixed(1)), setMedianMs:+passes[2].toFixed(1), totalBytes:result.totalBytes},null,2));
