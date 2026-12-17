// Compile the logic and data-layer tests with the repo-local TypeScript and run
// them through `node --test` on the emitted JavaScript.
import { spawnSync } from "node:child_process"
import { readdirSync } from "node:fs"
import path from "node:path"
import { compileFiles, projectRoot } from "./compile.mjs"

const out = compileFiles(["src/data.ts", "src/logic.ts", "tests/logic.test.ts", "tests/data.test.ts"])
const testDir = path.join(out, "tests")
const files = readdirSync(testDir)
  .filter((file) => file.endsWith(".test.js"))
  .sort()
  .map((file) => path.join(testDir, file))

if (files.length === 0) {
  console.error("No compiled test files found under", testDir)
  process.exit(1)
}

const result = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit", cwd: projectRoot })
process.exit(result.status ?? 1)
