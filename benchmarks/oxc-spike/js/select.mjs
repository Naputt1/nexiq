import fs from "node:fs";
import path from "node:path";

const ROOT = "/path/to/nexiq/benchmarks/projects/large";
const IGNORE = ["/node_modules/","/dist/","/build/",".next/","/out/","/coverage/","/public/"];

function walk(dir, out=[]) {
  for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
    const p = path.join(dir, e.name);
    const rel = path.relative(ROOT, p);
    if (e.isDirectory()) { if (!IGNORE.some(x=>("/"+rel+"/").includes(x))) walk(p,out); continue; }
    if (!/\.(js|jsx|ts|tsx)$/.test(e.name)) continue;
    if (e.name.endsWith(".d.ts")) continue;
    if (e.name === "vite.config.ts") continue;
    out.push(rel);
  }
  return out;
}

const all = walk(ROOT);
const meta = all.map(rel => {
  const full = path.join(ROOT, rel);
  const src = fs.readFileSync(full, "utf8");
  const size = Buffer.byteLength(src);
  const ext = path.extname(rel);
  const isTsx = ext === ".tsx", isJsx = ext === ".jsx", isTs = ext === ".ts", isJs = ext === ".js";
  const hooks = /use(State|Effect|Reducer|Callback|Memo|Ref|Context|LayoutEffect)\s*\(/.test(src);
  const cls = /extends\s+(React\.)?(Pure)?Component\b/.test(src) || /extends\s+React\.Component\b/.test(src);
  const barrel = /(^|\n)\s*export\s+(\*|\{)/.test(src) && /(^|\n)\s*(import|export)/.test(src) && size < 20000;
  return { rel, size, ext, hooks, cls, barrel };
});

const used = new Set();
const pick = [];
function take(pred, n, tag) {
  const cands = meta.filter(m => !used.has(m.rel) && pred(m)).sort((a,b)=>a.rel.localeCompare(b.rel));
  // deterministic stride so we spread across directories, not just alphabetically first
  const stride = Math.max(1, Math.floor(cands.length / Math.max(1,n)));
  for (let i=0, k=0; i<cands.length && k<n; i+=stride, k++) {
    const m = cands[i]; used.add(m.rel); pick.push({...m, tag});
  }
}

// 1. the known 1MB outlier first
const outlier = "components/common/svg_images_components/access_denied_svg.tsx";
if (meta.some(m=>m.rel===outlier)) { used.add(outlier); pick.push({...meta.find(m=>m.rel===outlier), tag:"outlier"}); }
// 2. 14 more large files
take(m => m.size > 40000, 14, "large");
// 3. hooks components
take(m => m.hooks && (m.ext===".tsx"||m.ext===".jsx"), 34, "hooks");
// 4. class components
take(m => m.cls, 12, "class");
// 5. barrels/index
take(m => m.barrel && /(^|\/)index\.(ts|tsx|js|jsx)$/.test(m.rel), 8, "barrel");
// 6. plain TS non-test
take(m => m.ext===".ts" && !m.rel.includes(".test.") && !m.hooks && !m.cls, 12, "plain-ts");
// 7. JS/JSX
take(m => m.ext===".js"||m.ext===".jsx", 10, "js");
// 8. remaining sizeable files to fill to 100
take(m => m.size > 8000, 100 - pick.length, "mid");
// 9. fill any remainder deterministically
take(() => true, 100 - pick.length, "other");

const out = { root: ROOT, totalCandidates: all.length, files: pick };
fs.writeFileSync("/tmp/oxc-spike/files.json", JSON.stringify(out, null, 2));
console.log(`candidates=${all.length} selected=${pick.length}`);
const byTag = {};
for (const p of pick) byTag[p.tag] = (byTag[p.tag]||0)+1;
console.log(byTag);
console.log("bytes total", pick.reduce((s,p)=>s+p.size,0));
