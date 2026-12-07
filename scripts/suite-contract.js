// Mutator-side strict suite validation layered over the verbatim skill-eval loader. Keeping this
// outside scripts/eval/ preserves re-sync parity while enforcing the stronger Windows-only contract
// required by artifact names, cache identities, and dashboard routing.

import path from "node:path";

const RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function safeId(value, label) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} must be a non-empty string`);
  const id = value.trim();
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id.includes("__") || id === "." || id === ".."
      || /[. ]$/.test(id) || RESERVED.test(id) || id === "undefined") {
    throw new Error(`${label} "${id}" is not a Windows-safe identifier (use letters, digits, '.', '_' or '-', no '__' or reserved device names)`);
  }
  return id;
}

function stringList(value, label, { paths = false } = {}) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  for (const item of value) {
    if (typeof item !== "string" || !item.trim()) throw new Error(`${label} entries must be non-empty strings`);
    if (paths) {
      const rel = item.trim();
      // ':' too: on Windows "C:x" is drive-RELATIVE (path.isAbsolute says false) and "a:b" names an
      // NTFS alternate data stream — neither is a plain file inside the cell.
      if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.includes(":") || rel.split(/[\\/]+/).some((p) => p === "..")) {
        throw new Error(`${label} entry "${item}" must be a relative path within the cell`);
      }
    }
  }
}

export function validateLoadedSuite(suite, suiteDir) {
  if (!suite || typeof suite !== "object") throw new Error(`invalid suite loaded from ${suiteDir}`);
  if (!suite.legacy) {
    suite.suiteId = safeId(suite.suiteId, "suite.md name");
    if (!suite.split) throw new Error(`suite.md split is required in ${suiteDir} (train, val, or test)`);
  }
  const seen = new Set();
  for (const task of suite.tasks ?? []) {
    task.id = safeId(task.id, "task id");
    const folded = task.id.toLowerCase();
    if (seen.has(folded)) throw new Error(`duplicate task id on Windows (case-insensitive): "${task.id}"`);
    seen.add(folded);
    stringList(task.inputs, `task ${task.id} inputs`, { paths: true });
    stringList(task.required, `task ${task.id} required`, { paths: true });
    stringList(task.elements, `task ${task.id} elements`);
  }
  return suite;
}
