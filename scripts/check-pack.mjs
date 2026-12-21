import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const npmCommand = resolveNpmCli();
const expectedPackageFiles = [
  "CHANGELOG.md",
  "LICENSE",
  "README.md",
  "dist/index.d.ts",
  "dist/index.js",
  "package.json",
];

/**
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileSyncOptionsWithStringEncoding} options
 * @returns {string}
 */
function runNpm(args, options) {
  return execFileSync(process.execPath, [npmCommand, ...args], options);
}

function resolveNpmCli() {
  const candidates = [
    process.env.npm_execpath,
    join(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const npmCli = candidates.find(
    (candidate) => candidate && basename(candidate) === "npm-cli.js" && existsSync(candidate),
  );
  if (npmCli) {
    return npmCli;
  }
  if (process.platform !== "win32") {
    const result = spawnSync("which", ["npm"], { encoding: "utf8" });
    if (result.status === 0) {
      const resolved = realpathSync(result.stdout.trim());
      if (basename(resolved) === "npm-cli.js") {
        return resolved;
      }
    }
  }
  throw new Error("could not resolve npm-cli.js from the current Node installation");
}

const workdir = mkdtempSync(join(tmpdir(), "uirouter-pack-"));
try {
  const output = runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", workdir], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  /** @type {Array<{ filename: string; files: Array<{ path: string }> }>} */
  const pack = Object.values(JSON.parse(output));
  const [{ filename, files }] = pack;
  const paths = files.map((file) => file.path);
  const missing = expectedPackageFiles.filter((path) => !paths.includes(path));
  const unexpected = paths.filter((path) => !expectedPackageFiles.includes(path));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      [
        "packed package file list mismatch",
        missing.length > 0 ? `missing: ${missing.join(", ")}` : "",
        unexpected.length > 0 ? `unexpected: ${unexpected.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  const archive = join(workdir, filename);
  writeFileSync(join(workdir, "package.json"), '{"private":true,"type":"module"}\n');
  runNpm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", archive], {
    cwd: workdir,
    encoding: "utf8",
    stdio: "pipe",
  });
  const consumer = join(workdir, "consumer.mjs");
  copyFileSync(new URL("../test/packed-consumer.mjs", import.meta.url), consumer);
  execFileSync(process.execPath, [consumer], { cwd: workdir, stdio: "inherit" });
} finally {
  rmSync(workdir, { force: true, recursive: true });
}
