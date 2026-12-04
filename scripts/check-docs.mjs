#!/usr/bin/env node
// Checks every link between the Markdown docs (README.md, docs/*.md): the file
// exists and, for #anchors, the heading does too (GitHub's heading slugs).
//   node scripts/check-docs.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "README.md",
  ...fs
    .readdirSync(path.join(root, "docs"))
    .filter((f) => f.endsWith(".md"))
    .map((f) => `docs/${f}`),
];

/** GitHub's slug for a heading: lowercase, punctuation dropped, spaces to hyphens. */
const slug = (h) =>
  h
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

const anchors = new Map();
for (const f of files) {
  const text = fs.readFileSync(path.join(root, f), "utf8").replace(/```[\s\S]*?```/g, "");
  const seen = new Map();
  const list = new Set();
  for (const m of text.matchAll(/^#{1,6} (.+)$/gm)) {
    const base = slug(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    list.add(n ? `${base}-${n}` : base);
  }
  anchors.set(f, list);
}

const problems = [];
for (const f of files) {
  const text = fs.readFileSync(path.join(root, f), "utf8").replace(/```[\s\S]*?```/g, "");
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const link = m[1];
    if (/^(https?:|mailto:)/.test(link)) continue;
    const [target, anchor] = link.split("#");
    const file = target ? path.normalize(path.join(path.dirname(f), target)) : f;
    if (!fs.existsSync(path.join(root, file))) {
      problems.push(`${f}: ${link} → no such file`);
      continue;
    }
    if (anchor && file.endsWith(".md") && !anchors.get(file)?.has(anchor)) problems.push(`${f}: ${link} → no heading #${anchor} in ${file}`);
  }
}
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log(`Docs links are fine (${files.length} files).`);
