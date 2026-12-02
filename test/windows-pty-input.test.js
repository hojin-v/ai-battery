import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { configureWindowsPtyInput } from "../lib/platforms/windows/codex-runner.js";

test("ConPTY input uses blocking writes, guards shutdown EPIPE errors, and rejects unsafe transport", () => {
  let mode;
  const inSocket = new EventEmitter();
  inSocket._handle = { setBlocking(value) { mode = value; return 0; } };
  const outSocket = new EventEmitter();
  const term = new EventEmitter();
  term._agent = { inSocket, outSocket };

  configureWindowsPtyInput(term);
  assert.equal(mode, true);

  // Emitting write EPIPE on inSocket/outSocket during child exit must not crash Node.
  const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE", syscall: "write" });
  assert.doesNotThrow(() => inSocket.emit("error", epipe));
  assert.doesNotThrow(() => outSocket.emit("error", epipe));
  assert.doesNotThrow(() => term.emit("error", epipe));

  assert.throws(() => configureWindowsPtyInput({}), /cannot be configured safely/);
  assert.throws(() => configureWindowsPtyInput({ _agent: { inSocket: { _handle: { setBlocking() { return -1; } } } } }), /configuration failed/);
});
