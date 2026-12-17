// Shared test build helper: compiles a subset of the project's TypeScript files
// into a temporary directory with the repo-local TypeScript compiler (installed
// by `npm install` devDependencies) so the pure logic/data tests can run with
// plain `node --test`. Nothing is written inside the repository.
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const nodeModules = process.env.WATERLINE_NODE_MODULES ?? path.join(projectRoot, "node_modules")
export const tscBin = process.env.WATERLINE_TSC ?? path.join(nodeModules, ".bin", "tsc")
export const buildRoot = process.env.WATERLINE_TEST_BUILD ?? path.join(os.tmpdir(), "waterline-test-build")

/**
 * Compile the given project-relative TS files to `<buildRoot>/out` and return the output directory.
 * @param {string[]} files
 * @returns {string}
 */
export function compileFiles(files) {
  rmSync(buildRoot, { recursive: true, force: true })
  mkdirSync(buildRoot, { recursive: true })
  const tsconfigPath = path.join(buildRoot, "tsconfig.json")
  const config = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2023"],
      module: "ESNext",
      moduleResolution: "Bundler",
      moduleDetection: "force",
      strict: true,
      skipLibCheck: true,
      verbatimModuleSyntax: true,
      isolatedModules: true,
      types: ["node"],
      typeRoots: [path.join(nodeModules, "@types")],
      rootDir: projectRoot,
      outDir: path.join(buildRoot, "out"),
      noEmit: false,
    },
    files: files.map((file) => path.join(projectRoot, file)),
  }
  writeFileSync(tsconfigPath, JSON.stringify(config, null, 2))
  execFileSync(tscBin, ["-p", tsconfigPath], { stdio: "inherit", cwd: projectRoot })
  const outDir = path.join(buildRoot, "out")
  addJsExtensions(outDir)
  return outDir
}

/** Node ESM requires explicit extensions; Bundler-style TS emits extensionless relative imports. */
function addJsExtensions(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) {
      addJsExtensions(full)
      continue
    }
    if (!entry.endsWith(".js")) continue
    const source = readFileSync(full, "utf8")
    const rewritten = source.replace(
      /(from\s+["'])(\.[^"']*?)(["'])/g,
      (match, prefix, specifier, suffix) => (/\.[a-z]+$/i.test(specifier) ? match : `${prefix}${specifier}.js${suffix}`),
    )
    if (rewritten !== source) writeFileSync(full, rewritten)
  }
}

export function outputPath(relative) {
  return path.join(buildRoot, "out", relative)
}

export function outputURL(relative) {
  return pathToFileURL(outputPath(relative)).href
}
