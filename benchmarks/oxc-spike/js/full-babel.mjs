import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire("/path/to/nexiq/packages/analyser/package.json");
const parser = require("@babel/parser");

const spec = JSON.parse(fs.readFileSync(process.env.BENCH_SPEC || "/tmp/oxc-spike/allfiles.json","utf8"));
const sources = spec.files.map(f => ({...f, code: fs.readFileSync(path.join(spec.root, f.rel), "utf8")}));
console.log(`loaded ${sources.length} files, ${sources.reduce((s,f)=>s+f.size,0)} bytes`);

function parseOne(code) {
  return parser.parse(code, {
    sourceType: "module",
    plugins: ["jsx", "typescript", "classProperties", "decorators", "importAttributes"],
  });
}
for (const f of sources.slice(0,15)) { try { parseOne(f.code); } catch {} }

const failures = [];
for (const f of sources) { try { parseOne(f.code); } catch (e) { failures.push({rel:f.rel, error:String(e.message).slice(0,200)}); } }
const passes = [];
for (let p=0;p<5;p++) {
  const t0 = process.hrtime.bigint();
  for (const f of sources) { try { parseOne(f.code); } catch {} }
  const t1 = process.hrtime.bigint();
  passes.push(Number(t1-t0)/1e6);
}
passes.sort((a,b)=>a-b);
const result = {
  impl: `@babel/parser ${JSON.parse(fs.readFileSync("/path/to/nexiq/node_modules/.pnpm/@babel+parser@7.29.7/node_modules/@babel/parser/package.json","utf8")).version}`,
  options: {sourceType:"module", plugins:["jsx","typescript","classProperties","decorators","importAttributes"]},
  n: sources.length, failures, totalBytes: sources.reduce((s,f)=>s+f.size,0),
  setPassesMs: passes, setMedianMs: passes[2],
};
fs.writeFileSync(process.env.BENCH_OUT || "/tmp/oxc-spike/out/babel-full.json", JSON.stringify(result,null,2));
console.log(JSON.stringify({impl:result.impl, n:result.n, failures:failures.length, setPassesMs:passes.map(x=>+x.toFixed(1)), setMedianMs:+passes[2].toFixed(1), totalBytes:result.totalBytes},null,2));
