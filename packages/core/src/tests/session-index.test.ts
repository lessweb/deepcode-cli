import { test } from "node:test";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getProjectCode, type SessionsIndex } from "../session";

test("separate hosts can update sessions in one project without losing other entries", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "deepcode-index-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const dir = path.join(cwd, ".deepcode", "projects", getProjectCode(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "sessions-index.json");
  const entries = Array.from({ length: 3 }, () => ({ id: randomUUID(), summary: "before" }));
  fs.writeFileSync(file, JSON.stringify({ version: 1, originalPath: cwd, entries }));
  const source = new URL("../session.ts", import.meta.url).href;
  await Promise.all(
    entries.map(({ id }) => {
      const code = `
 import {SessionManager} from ${JSON.stringify(source)};
 const manager = new SessionManager({projectRoot:process.env.HOME,getResolvedSettings:()=>({})});
 for(let i=0;i<30;i++) {
   if(!manager.renameSession(process.argv[1], "title-"+i))throw Error("Session lost");
 }
 manager.dispose();`;
      return promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, id], {
        env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
      });
    })
  );
  const data: SessionsIndex = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    data.entries.map((e) => e.summary),
    ["title-29", "title-29", "title-29"]
  );
});
