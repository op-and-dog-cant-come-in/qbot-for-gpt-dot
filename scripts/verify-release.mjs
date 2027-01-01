import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import pkg from "../package.json" with { type: "json" };

const name = pkg.name + "-" + pkg.version + ".tgz";
const file = "release/" + name;
const files = execFileSync("tar", ["-tf", file], { encoding: "utf8" })
  .trim()
  .split(/\r?\n/);
const expected = [
  "README.md",
  "package.json",
  "allowlist.example.json",
  "skills/qbot/SKILL.md",
  "skills/qbot/agents/openai.yaml",
  ...readdirSync("src")
    .filter((x) => x.endsWith(".ts"))
    .map((x) => "dist/" + x.replace(/\.ts$/, ".js")),
];
assert.deepEqual(
  files.sort(),
  expected.map((x) => "package/" + x).sort(),
  "Unexpected release contents",
);
const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
writeFileSync(file + ".sha256", sha + "  " + name + "\n");
console.log("Verified", files.length, "files", sha);
