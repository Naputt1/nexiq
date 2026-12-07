// Diff the Rust partial extract against the JS analyser's persisted fileData blob.
import fs from "node:fs";

const root = "/tmp/oxc-spike";
const files = [
  ["card", "card_body"],
  ["accordion", "accordion"],
  ["sidebar", "sidebar_header"],
];

const eqLoc = (a, b) => a && b && a.line === b.line && a.column === b.column;
const flatRenders = (children) => {
  const out = [];
  const walk = (o, depth = 0) => {
    for (const v of Object.values(o || {})) {
      out.push({ ...v, depth });
      walk(v.children, depth + 1);
    }
  };
  walk(children);
  return out;
};

const report = {};
for (const [name, jsName] of files) {
  const rust = JSON.parse(fs.readFileSync(`${root}/out/${name}_rust.json`, "utf8"));
  const js = JSON.parse(fs.readFileSync(`${root}/out/${jsName}.json`, "utf8"));
  const jsComps = Object.values(js.var).filter((v) => v.kind === "component");
  const jsComp = jsComps[0];
  const rComp = rust.components[0];

  const compMatch =
    !!rComp &&
    rComp.id === jsComp.id &&
    rComp.name === jsComp.name.name &&
    rComp.type === jsComp.type &&
    eqLoc(rComp.loc, jsComp.loc);

  // top-level non-component vars
  const jsVars = Object.values(js.var).filter((v) => v.kind !== "component");
  const rVars = rust.vars;
  const varRows = rVars.map((r) => {
    const j = jsVars.find((x) => x.id === r.id);
    return { name: r.name, id: r.id, found: !!j, nameOk: j?.name?.name === r.name, kindOk: j?.kind === r.kind, typeOk: j?.type === r.type, locOk: eqLoc(r.loc, j?.loc) };
  });
  const varMissing = jsVars.filter((j) => !rVars.find((r) => r.id === j.id)).map((j) => ({ name: j.name?.name, kind: j.kind, type: j.type, loc: j.loc }));

  // class members (JS component.var), excluding state (compared separately)
  const jsMembers = Object.values(jsComp.var || {});
  const rMembers = rust.members;
  const memberRows = rMembers.map((r) => {
    const j = jsMembers.find((x) => x.id === r.id);
    return { name: r.name, id: r.id, found: !!j, kindOk: j?.kind === r.kind, typeOk: j?.type === r.type, memberKindOk: j?.memberKind === r.memberKind || !r.memberKind, locOk: eqLoc(r.loc, j?.loc) };
  });
  const memberMissing = jsMembers.filter((j) => !rMembers.find((r) => r.id === j.id)).map((j) => ({ name: j.name?.name, kind: j.kind, type: j.type, loc: j.loc }));

  // states
  const jsStates = jsComps.flatMap((c) => (c.states || []).map((id) => c.var[id]).filter(Boolean));
  const rStates = Object.values(rust.states || {}).flat();
  const stateRows = rStates.map((r) => {
    const j = jsStates.find((x) => x.id === r.id);
    return { name: r.name, id: r.id, found: !!j, kindOk: j?.kind === r.kind, typeOk: j?.type === r.type, locOk: eqLoc(r.loc, j?.loc), setterOk: r.setter ? j?.setter === r.setter : true };
  });
  const stateMissing = jsStates.filter((j) => !rStates.find((r) => r.id === j.id)).map((j) => ({ name: j.name?.raw || j.name?.name, id: j.id, loc: j.loc }));

  // JSX tree
  const jsRenders = flatRenders(jsComp.children);
  const jsById = new Map(jsRenders.map((v) => [v.id, v]));
  const rJsx = [];
  const walkRust = (n, depth = 0) => {
    rJsx.push({ ...n, depth });
    for (const k of n.children || []) walkRust(k, depth + 1);
  };
  rust.components.forEach((c) => c.jsx.forEach((t) => walkRust(t)));
  const jsxRows = rJsx.map((r) => {
    const j = jsById.get(r.id);
    return { tag: r.tag, id: r.id, depth: r.depth, found: !!j, tagOk: j?.tag === r.tag, locOk: eqLoc(r.loc, j?.loc), kidCountOk: j ? Object.keys(j.children || {}).length === (r.children || []).length : false };
  });
  const jsxMissing = jsRenders.filter((j) => !rJsx.find((r) => r.id === j.id)).map((j) => ({ tag: j.tag, kind: j.kind, loc: j.loc }));

  // exports
  const rExports = rust.exports;
  const exportRows = Object.entries(js.export || {}).map(([n, e]) => ({ name: n, idOk: rExports[n]?.id === e.id, typeOk: rExports[n]?.type === e.type, exportKind: { js: e.exportKind, rust: rExports[n]?.exportKind } }));

  report[name] = {
    components: { match: compMatch, js: { id: jsComp.id, name: jsComp.name.name, type: jsComp.type, loc: jsComp.loc }, rust: rComp && { id: rComp.id, name: rComp.name, type: rComp.type, loc: rComp.loc } },
    vars: { emitted: varRows.length, matched: varRows.filter((r) => r.found && r.nameOk && r.kindOk && r.typeOk && r.locOk).length, rows: varRows, jsOnly: varMissing },
    members: { emitted: memberRows.length, matched: memberRows.filter((r) => r.found && r.kindOk && r.typeOk && r.locOk).length, rows: memberRows, jsOnly: memberMissing },
    states: { emitted: stateRows.length, matched: stateRows.filter((r) => r.found && r.kindOk && r.typeOk && r.locOk && r.setterOk).length, rows: stateRows, jsOnly: stateMissing },
    jsx: { emitted: jsxRows.length, matched: jsxRows.filter((r) => r.found && r.tagOk && r.locOk).length, rows: jsxRows, jsOnly: jsxMissing },
    exports: exportRows,
  };
}

fs.writeFileSync(`${root}/out/diff.json`, JSON.stringify(report, null, 2));
for (const [k, v] of Object.entries(report)) {
  console.log(`== ${k} ==`);
  console.log(` component ${v.components.match ? "MATCH" : "DIFF"}`);
  console.log(` vars ${v.vars.matched}/${v.vars.emitted} (JS-only ${v.vars.jsOnly.length}: ${v.vars.jsOnly.map((x) => x.name).join(", ") || "none"})`);
  console.log(` members ${v.members.matched}/${v.members.emitted} (JS-only ${v.members.jsOnly.length}: ${v.members.jsOnly.map((x) => x.name).join(", ") || "none"})`);
  console.log(` states ${v.states.matched}/${v.states.emitted} (JS-only ${v.states.jsOnly.length})`);
  console.log(` jsx nodes ${v.jsx.matched}/${v.jsx.emitted} (JS-only ${v.jsx.jsOnly.length}: ${v.jsx.jsOnly.map((x) => `${x.tag}@${x.loc.line}:${x.loc.column}`).join(", ") || "none"})`);
  console.log(` exports ${v.exports.map((e) => `${e.name}:${e.idOk ? "id" : "ID!"}/${e.typeOk ? "type" : "TYPE!"}/${e.exportKind.js}->${e.exportKind.rust}`).join(" ")}`);
  const badKids = v.jsx.rows.filter((r) => r.found && !r.kidCountOk);
  if (badKids.length) console.log(` child-count diffs: ${badKids.map((r) => `${r.tag}@${r.loc?.line}:${r.loc?.column}`).join(", ")}`);
}
