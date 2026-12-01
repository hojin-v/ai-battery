import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";

test("concurrent account publishers cannot replace a newer observation with an older one", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ai-battery-publish-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "usage.json");
  const ready = path.join(root, "ready");
  const module = new URL("../lib/core/usage-store.js", import.meta.url).href;
  const child = (timestamp, delay) => new Promise((resolve, reject) => {
    const program = [
      "import fs from 'node:fs';import {publishNewest} from " + JSON.stringify(module) + ";",
      "const read=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch{return null}};",
      "publishNewest(" + JSON.stringify(file) + ",{timestamp:" + JSON.stringify(timestamp) + "},{read,timestamp:x=>x?.timestamp,write:(file,value)=>{",
      "fs.writeFileSync(" + JSON.stringify(ready) + ",'ready');",
      "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0," + delay + ");fs.writeFileSync(file,JSON.stringify(value));}});"
    ].join("\n");
    const process = spawn(globalThis.process.execPath, ["--input-type=module", "-e", program], { stdio: ["ignore", "ignore", "pipe"] });
    let error = "";
    process.stderr.on("data", data => error += data);
    process.on("error", reject);
    process.on("exit", code => code === 0 ? resolve() : reject(new Error(error)));
  });
  const older = child("2026-12-01T01:00:00Z", 120);
  const deadline = Date.now() + 5000;
  while (!fs.existsSync(ready)) {
    assert.ok(Date.now() < deadline, "publisher did not start");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  await Promise.all([older, child("2026-12-01T02:00:00Z", 0)]);
  await child("2026-12-01T00:00:00Z", 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).timestamp, "2026-12-01T02:00:00Z");
  assert.equal(fs.existsSync(file + ".lock"), false);
});
