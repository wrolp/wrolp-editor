#!/usr/bin/env node
// Every tracked text file ends with exactly one newline: a missing one glues the last
// line to whatever the next reader prints, and extra blank lines are noise. EditorConfig
// can ask editors for the missing newline but cannot drop the blanks, so this checks both.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const LF = Buffer.from("\n");
const CRLF = Buffer.from("\r\n");

const files = execSync("git ls-files -z", { encoding: "utf8" })
  .split("\0")
  .filter(Boolean);

const problems = [];
for (const path of files) {
  let data;
  try {
    data = readFileSync(path);
  } catch {
    continue;
  }
  if (data.length === 0 || data.includes(0)) continue; // binary or empty

  let end = data.length;
  while (end > 0 && (data[end - 1] === 0x0a || data[end - 1] === 0x0d)) end -= 1;
  const tail = data.subarray(end);
  if (!tail.equals(LF) && !tail.equals(CRLF)) {
    problems.push(`${path}: ${tail.length} trailing newline byte(s)`);
  }
}

if (problems.length > 0) {
  console.error("Files must end with exactly one newline:\n" + problems.join("\n"));
  process.exit(1);
}
console.log(`eof ok (${files.length} tracked files)`);
