import fs from "node:fs";
import path from "node:path";

const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      walk(p);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      files.push(p);
    }
  }
}
walk("packages");

const src = new Map(files.map((f) => [f, fs.readFileSync(f, "utf8")]));
const exps = [];
for (const [f, t] of src) {
  const re = /^export (?:async )?(?:function|const|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/gm;
  let m;
  while ((m = re.exec(t))) exps.push({ file: f, name: m[1] });
}

const unused = [];
for (const ex of exps) {
  let count = 0;
  for (const [f, t] of src) {
    const re = new RegExp(`\\b${ex.name.replace(/\$/g, "\\$")}\\b`, "g");
    const hits = (t.match(re) || []).length;
    if (f === ex.file) count += Math.max(0, hits - 1);
    else count += hits;
  }
  if (count === 0) unused.push(ex);
}

const nonIndex = unused.filter((u) => !/[/\\]index\.ts$/.test(u.file));
console.log(`total exports: ${exps.length}, unused: ${nonIndex.length}`);
for (const u of nonIndex) console.log(`${u.file.replace(/\\/g, "/")} :: ${u.name}`);
