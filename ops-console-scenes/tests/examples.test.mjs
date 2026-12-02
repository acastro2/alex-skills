// The examples must audit clean, and the audit must catch the faults it exists for.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const Scene = new Function(read("assets/scene-kit.js") + ";return Scene")();
const GL = new Proxy({}, { get: () => '<path d="M4 4h16v16H4z"/>' });
const { SCENES } = new Function("Scene", read("assets/recipes.js") + "\n" + read("references/examples.js") + "\n;return {SCENES:SCENES}")(Scene);

test("every example audits clean at three widths", () => {
  for (const [id, sc] of Object.entries(SCENES)) {
    for (const w of [1100, 620, 361]) {
      const s = new Scene();
      sc.build(s, GL);
      const a = s.audit(w, { maxUnit: sc.opt && sc.opt.maxUnit, compact: w < 540 ? true : undefined });
      assert.deepEqual(a.problems, [], `${id} at ${w}px`);
    }
  }
});

test("the audit catches overlap, parts in mid-air, loose path ends and paths through blocks", () => {
  const s = new Scene();
  s.tile(0, 0, 0, 2, 2, 1).tile(1, 1, 0, 2, 2, 1); // overlap
  s.tile(6, 0, 2, 1, 1, 0.3); // mid-air
  s.path([[8, 8, 0], [9, 8, 0]], "wire"); // both ends on nothing
  s.tile(4, 4, 0, 1, 1, 1).path([[3.9, 4.5, 0.5], [5.1, 4.5, 0.5]], "sync", { free: true }); // through a block
  const kinds = new Set(s.audit(900).problems.map((p) => p.split(":")[0]));
  for (const k of ["overlap", "unsupported", "loose end", "path through solid"]) assert.ok(kinds.has(k), k);
});
