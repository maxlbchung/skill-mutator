// One-time generator for the clean-train / clean-test fixtures. Produces a deterministic messy
// original.csv per task that violates all four normalization invariants (whitespace, case, blank
// rows, duplicate rows), so there is room for the skill to improve over control. Run from the repo:
//   node demo/make-fixtures.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "suites");
const NAMES = ["alice", "bob", "carol", "dave", "erin", "frank", "grace", "heidi", "ivan", "judy", "mallory", "olivia", "peggy", "trent", "victor", "walter"];
const CITIES = ["new york", "los angeles", "chicago", "houston", "phoenix", "seattle", "boston", "denver", "miami", "austin"];

function makeOriginal(taskIndex) {
  const n = 4 + (taskIndex % 3); // 4-6 data rows
  const base = [];
  for (let j = 0; j < n; j++) {
    const name = NAMES[(taskIndex * 3 + j) % NAMES.length];
    const city = CITIES[(taskIndex * 2 + j) % CITIES.length];
    const amount = String(100 + ((taskIndex * 7 + j * 11) % 90));
    base.push([name, city, amount]);
  }
  const messy = (row, salt) => {
    const pad = " ".repeat(1 + (salt % 2));
    return [pad + row[0].toUpperCase() + pad, pad + row[1].toUpperCase(), row[2] + (salt % 2 ? " " : "")];
  };
  const lines = ["Name,City,Amount"];
  base.forEach((row, j) => lines.push(messy(row, taskIndex + j).join(",")));
  lines.splice(2, 0, messy(base[0], taskIndex + 99).join(",")); // a duplicate (after normalization)
  lines.splice(3, 0, ",,"); // a fully-blank row
  return lines.join("\n") + "\n";
}

function write(suite, id, taskIndex) {
  const dir = path.join(ROOT, suite, "fixtures", id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "original.csv"), makeOriginal(taskIndex));
}

["t1", "t2", "t3", "t4", "t5", "t6"].forEach((id, i) => write("clean-train", id, i));
["t7", "t8", "t9", "t10"].forEach((id, i) => write("clean-test", id, 100 + i));
console.log("fixtures written for clean-train (t1-t6) and clean-test (t7-t10)");
