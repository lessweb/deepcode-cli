// Test runner for @vegamo/deepcode-core
import { globSync } from "glob";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import * as path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Start the Git-heavy session suite first so one worker can run the smaller files alongside it.
const testFiles = ["session.test.ts", ...globSync("*.test.ts", { cwd: __dirname, ignore: "session.test.ts" })];

const result = spawnSync(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=2", ...testFiles], {
  stdio: "inherit",
  cwd: __dirname,
  // Shell startup files can take longer than the deadlines under test.
  env: { ...process.env, BASH_ENV: "/dev/null", ZDOTDIR: __dirname },
});

process.exit(result.status ?? 1);
