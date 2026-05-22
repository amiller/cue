import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { spawn } from "node:child_process";

const roots = ["packages", "examples"];
const testFiles = [];

for (const root of roots) {
  await collectTests(root, testFiles);
}

testFiles.sort();

if (testFiles.length === 0) {
  console.log("No test files found.");
  process.exit(0);
}

const child = spawn(process.execPath, ["--import", "tsx", "--test", ...testFiles], {
  stdio: "inherit",
  shell: false
});

child.on("exit", (code, signal) => {
  if (signal) {
    console.error(`Test runner terminated by ${signal}.`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});

async function collectTests(dir, out) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === "ENOENT") return;
    throw error;
  }

  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectTests(path, out);
    } else if (entry.isFile() && entry.name.endsWith(".test.ts")) {
      out.push(path);
    }
  }
}
