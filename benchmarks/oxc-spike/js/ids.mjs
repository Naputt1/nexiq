import fs from "node:fs";
import { getDeterministicId } from "/path/to/nexiq/packages/analyser/src/utils/hash.ts";

const S = (x) => x;
const B = (x) => Buffer.from(x, "utf8");
const cases = [
  ["single-name", ["Accordion"]],
  ["path+name", ["/components/accordion.tsx", "Accordion"]],
  ["path+state-key", ["/components/accordion.tsx", "expandedKey", "state"]],
  ["path+loc", ["/components/accordion.tsx", "Accordion", "15:21"]],
  ["four-parts", ["/components/accordion.tsx", "Accordion", "state", "15:21"]],
  ["concat-equivalence-a", ["ab", "c"]],
  ["concat-equivalence-b", ["a", "bc"]],
  ["leading-zero-nibble", ["probe-11"]],
  ["unicode-path", ["/components/ünïcode/路径/コンポーネント.tsx", "Café"]],
  ["emoji-path", ["/components/🎉/emoji.tsx", "Hello🎉"]],
  ["mixed-case", ["/components/Accordion.tsx", "Accordion"]],
  ["lowercase", ["/components/Accordion.tsx", "accordion"]],
  ["empty-string", [""]],
  ["empty-two", ["", ""]],
  ["nul-and-u0001", ["a\u0000b", "c\u0001d"]],
  ["separator-lookalike", ["a\u0001b"]],
  ["nfd-combining", ["/cafe\u0301.tsx", "e\u0301"]],
  ["nfc-precomposed", ["/café.tsx", "é"]],
  ["astral", ["/src/𝕏.tsx", "𝕏"]],
  ["whitespace", ["  a  ", "\nb\n"]],
  ["colon-digits", ["/x.tsx", "jsx@12:34"]],
  ["buffer-utf8", [B("buffer-value-🎉")]],
  ["buffer+string", [B("/path/ünïcode.tsx"), S("Name")]],
  ["exactly-129", ["x".repeat(129)]],
  ["long-10k", ["y".repeat(10000)]],
  ["many-args", Array.from({length:20}, (_,i)=>`part${i}`)],
  ["numeric-strings", ["1", "2", "3"]],
  ["quote-and-slash", ["/a/b/c.tsx", "\"quoted\"/name"]],
];
const out = cases.map(([label, inputs]) => ({
  label,
  inputs: inputs.map(x => ({kind: Buffer.isBuffer(x)?"buffer":"string", value: Buffer.isBuffer(x)?x.toString("utf8"):x, b64: Buffer.isBuffer(x)?x.toString("base64"):undefined})),
  id: getDeterministicId(...inputs),
  // second call proves the memo cache returns identical output
  id2: getDeterministicId(...inputs),
}));
fs.writeFileSync("/tmp/oxc-spike/out/ids.json", JSON.stringify(out,null,2));
for (const o of out) console.log(o.label.padEnd(20), o.id, o.id===o.id2?"":"CACHE-MISMATCH");
