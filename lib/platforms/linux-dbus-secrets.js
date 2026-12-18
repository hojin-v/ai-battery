import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DBUS_BUS_NAME = "org.freedesktop.DBus";
const DBUS_BUS_PATH = "/org/freedesktop/DBus";
const DBUS_BUS_IFACE = "org.freedesktop.DBus";
const DBUS_PROPS_IFACE = "org.freedesktop.DBus.Properties";

const SECRETS_NAME = "org.freedesktop.secrets";
const SECRETS_PATH = "/org/freedesktop/secrets";
const SECRETS_SERVICE_IFACE = "org.freedesktop.Secret.Service";
const SECRETS_COLLECTION_IFACE = "org.freedesktop.Secret.Collection";
const SECRETS_ITEM_IFACE = "org.freedesktop.Secret.Item";
const SECRETS_SESSION_IFACE = "org.freedesktop.Secret.Session";
const SECRETS_PROMPT_IFACE = "org.freedesktop.Secret.Prompt";

const MSG_METHOD_CALL = 1;
const MSG_METHOD_RETURN = 2;
const MSG_ERROR = 3;
const MSG_SIGNAL = 4;

function decodePercent(text) {
  return String(text || "").replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

export function resolveSessionBusAddress(env = process.env, uid = typeof process.getuid === "function" ? process.getuid() : -1) {
  const raw = String(env.DBUS_SESSION_BUS_ADDRESS ?? "").trim();
  if (raw) {
    if (raw === "disabled:" || raw.toLowerCase().startsWith("disabled:")) {
      return { ok: false, disabled: true, unsupported: false, connectTarget: null };
    }
    for (const part of raw.split(";")) {
      const entry = part.trim();
      if (!entry.startsWith("unix:")) continue;
      const params = Object.create(null);
      for (const pair of entry.slice(5).split(",")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        params[pair.slice(0, eq)] = decodePercent(pair.slice(eq + 1));
      }
      if (params.path) {
        return { ok: true, disabled: false, unsupported: false, connectTarget: params.path };
      }
      if (params.abstract) {
        return { ok: true, disabled: false, unsupported: false, connectTarget: `\0${params.abstract}` };
      }
      if (params.runtime === "yes" && env.XDG_RUNTIME_DIR) {
        const sock = path.join(env.XDG_RUNTIME_DIR, "bus");
        if (fs.existsSync(sock)) {
          return { ok: true, disabled: false, unsupported: false, connectTarget: sock };
        }
      }
    }
    return { ok: false, disabled: false, unsupported: true, connectTarget: null };
  }

  const runtimeDir = String(env.XDG_RUNTIME_DIR || "").trim();
  if (runtimeDir) {
    const sock = path.join(runtimeDir, "bus");
    if (fs.existsSync(sock)) {
      return { ok: true, disabled: false, unsupported: false, connectTarget: sock };
    }
  }
  if (Number.isInteger(uid) && uid >= 0) {
    const sock = `/run/user/${uid}/bus`;
    if (fs.existsSync(sock)) {
      return { ok: true, disabled: false, unsupported: false, connectTarget: sock };
    }
  }
  return { ok: false, disabled: false, unsupported: false, connectTarget: null };
}

function alignOf(sig) {
  const ch = sig[0];
  if (ch === "y" || ch === "g" || ch === "v") return 1;
  if (ch === "n" || ch === "q") return 2;
  if (ch === "b" || ch === "i" || ch === "u" || ch === "h" || ch === "s" || ch === "o" || ch === "a") return 4;
  if (ch === "x" || ch === "t" || ch === "d" || ch === "(" || ch === "{") return 8;
  throw new Error(`Unsupported D-Bus type: ${sig}`);
}

function splitSignature(sig) {
  const types = [];
  let i = 0;
  while (i < sig.length) {
    const start = i;
    const ch = sig[i];
    if (ch === "a") {
      i += 1;
      const [inner] = splitSignature(sig.slice(i));
      i += inner.length;
      types.push(sig.slice(start, i));
    } else if (ch === "(" || ch === "{") {
      const close = ch === "(" ? ")" : "}";
      let depth = 1;
      i += 1;
      while (i < sig.length && depth > 0) {
        if (sig[i] === ch) depth += 1;
        else if (sig[i] === close) depth -= 1;
        i += 1;
      }
      types.push(sig.slice(start, i));
    } else {
      i += 1;
      types.push(ch);
    }
  }
  return types;
}

class DbusWriter {
  constructor() {
    this.chunks = [];
    this.offset = 0;
  }

  pad(alignment) {
    const rem = this.offset % alignment;
    if (rem === 0) return;
    const n = alignment - rem;
    this.chunks.push(Buffer.alloc(n));
    this.offset += n;
  }

  push(buf) {
    this.chunks.push(buf);
    this.offset += buf.length;
  }

  writeByte(val) {
    this.push(Buffer.from([val & 0xff]));
  }

  writeUint32(val) {
    this.pad(4);
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32LE(val >>> 0, 0);
    this.push(b);
  }

  writeString(str) {
    const raw = Buffer.from(String(str ?? ""), "utf8");
    this.writeUint32(raw.length);
    this.push(raw);
    this.writeByte(0);
  }

  writeSignature(sig) {
    const raw = Buffer.from(String(sig ?? ""), "ascii");
    this.writeByte(raw.length);
    this.push(raw);
    this.writeByte(0);
  }

  writeType(sig, value) {
    const ch = sig[0];
    if (ch === "y") {
      this.writeByte(Number(value));
      return;
    }
    if (ch === "b") {
      this.writeUint32(value ? 1 : 0);
      return;
    }
    if (ch === "u") {
      this.writeUint32(Number(value));
      return;
    }
    if (ch === "i") {
      this.pad(4);
      const b = Buffer.allocUnsafe(4);
      b.writeInt32LE(Number(value), 0);
      this.push(b);
      return;
    }
    if (ch === "s" || ch === "o") {
      this.writeString(value);
      return;
    }
    if (ch === "g") {
      this.writeSignature(value);
      return;
    }
    if (ch === "v") {
      this.writeSignature(value.sig);
      this.writeType(value.sig, value.value);
      return;
    }
    if (ch === "a") {
      const elemSig = sig.slice(1);
      if (elemSig === "y") {
        const raw = Buffer.isBuffer(value) ? value : Buffer.from(value || []);
        this.writeUint32(raw.length);
        this.push(raw);
        return;
      }
      const elemAlign = alignOf(elemSig);
      this.pad(4);
      const lenBuf = Buffer.alloc(4);
      this.push(lenBuf);
      this.pad(elemAlign);
      const bodyStart = this.offset;
      if (elemSig.startsWith("{")) {
        const inner = splitSignature(elemSig.slice(1, -1));
        const entries = value instanceof Map ? [...value.entries()] : Object.entries(value || {});
        for (const [k, v] of entries) {
          this.pad(8);
          this.writeType(inner[0], k);
          this.writeType(inner[1], v);
        }
      } else {
        for (const item of value || []) {
          this.writeType(elemSig, item);
        }
      }
      lenBuf.writeUInt32LE(this.offset - bodyStart, 0);
      return;
    }
    if (ch === "(") {
      const fields = splitSignature(sig.slice(1, -1));
      this.pad(8);
      for (let i = 0; i < fields.length; i += 1) {
        this.writeType(fields[i], value[i]);
      }
      return;
    }
    throw new Error(`Unsupported D-Bus write type: ${sig}`);
  }

  toBuffer() {
    return Buffer.concat(this.chunks, this.offset);
  }
}

class DbusReader {
  constructor(buf, littleEndian = true) {
    this.buf = buf;
    this.le = littleEndian;
    this.offset = 0;
  }

  pad(alignment) {
    const rem = this.offset % alignment;
    if (rem !== 0) this.offset += alignment - rem;
  }

  readByte() {
    const v = this.buf[this.offset];
    this.offset += 1;
    return v;
  }

  readUint16() {
    this.pad(2);
    const v = this.le ? this.buf.readUInt16LE(this.offset) : this.buf.readUInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16() {
    this.pad(2);
    const v = this.le ? this.buf.readInt16LE(this.offset) : this.buf.readInt16BE(this.offset);
    this.offset += 2;
    return v;
  }

  readUint32() {
    this.pad(4);
    const v = this.le ? this.buf.readUInt32LE(this.offset) : this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readInt32() {
    this.pad(4);
    const v = this.le ? this.buf.readInt32LE(this.offset) : this.buf.readInt32BE(this.offset);
    this.offset += 4;
    return v;
  }

  readBigUint64() {
    this.pad(8);
    const v = this.le ? this.buf.readBigUInt64LE(this.offset) : this.buf.readBigUInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  readBigInt64() {
    this.pad(8);
    const v = this.le ? this.buf.readBigInt64LE(this.offset) : this.buf.readBigInt64BE(this.offset);
    this.offset += 8;
    return v;
  }

  readDouble() {
    this.pad(8);
    const v = this.le ? this.buf.readDoubleLE(this.offset) : this.buf.readDoubleBE(this.offset);
    this.offset += 8;
    return v;
  }

  readString() {
    const len = this.readUint32();
    const s = this.buf.subarray(this.offset, this.offset + len).toString("utf8");
    this.offset += len + 1;
    return s;
  }

  readSignature() {
    const len = this.readByte();
    const s = this.buf.subarray(this.offset, this.offset + len).toString("ascii");
    this.offset += len + 1;
    return s;
  }

  readType(sig) {
    const ch = sig[0];
    if (ch === "y") return this.readByte();
    if (ch === "b") return this.readUint32() !== 0;
    if (ch === "n") return this.readInt16();
    if (ch === "q") return this.readUint16();
    if (ch === "i") return this.readInt32();
    if (ch === "u" || ch === "h") return this.readUint32();
    if (ch === "x") return this.readBigInt64();
    if (ch === "t") return this.readBigUint64();
    if (ch === "d") return this.readDouble();
    if (ch === "s" || ch === "o") return this.readString();
    if (ch === "g") return this.readSignature();
    if (ch === "v") {
      const innerSig = this.readSignature();
      return this.readType(innerSig);
    }
    if (ch === "a") {
      const elemSig = sig.slice(1);
      const byteLen = this.readUint32();
      if (elemSig === "y") {
        const slice = Buffer.from(this.buf.subarray(this.offset, this.offset + byteLen));
        this.offset += byteLen;
        return slice;
      }
      this.pad(alignOf(elemSig));
      const end = this.offset + byteLen;
      if (elemSig.startsWith("{")) {
        const inner = splitSignature(elemSig.slice(1, -1));
        const map = Object.create(null);
        while (this.offset < end) {
          this.pad(8);
          const k = this.readType(inner[0]);
          const v = this.readType(inner[1]);
          map[String(k)] = v;
        }
        return map;
      }
      const list = [];
      while (this.offset < end) {
        list.push(this.readType(elemSig));
      }
      return list;
    }
    if (ch === "(") {
      const fields = splitSignature(sig.slice(1, -1));
      this.pad(8);
      return fields.map(f => this.readType(f));
    }
    throw new Error(`Unsupported D-Bus read type: ${sig}`);
  }

  readTuple(sig) {
    if (!sig) return [];
    return splitSignature(sig).map(f => this.readType(f));
  }
}

function buildMethodCall({ serial, destination, objectPath, iface, member, signature = "", args = [] }) {
  const body = new DbusWriter();
  if (signature) {
    const types = splitSignature(signature);
    for (let i = 0; i < types.length; i += 1) {
      body.writeType(types[i], args[i]);
    }
  }
  const bodyBuf = body.toBuffer();

  const headerFields = [
    [1, { sig: "o", value: objectPath }],
    [2, { sig: "s", value: iface }],
    [3, { sig: "s", value: member }],
    [6, { sig: "s", value: destination }]
  ];
  if (signature) {
    headerFields.push([8, { sig: "g", value: signature }]);
  }

  const hdr = new DbusWriter();
  hdr.writeByte(0x6c); // 'l' little-endian
  hdr.writeByte(MSG_METHOD_CALL);
  hdr.writeByte(0);
  hdr.writeByte(1);
  hdr.writeUint32(bodyBuf.length);
  hdr.writeUint32(serial);
  hdr.writeType("a(yv)", headerFields);
  hdr.pad(8);
  return Buffer.concat([hdr.toBuffer(), bodyBuf]);
}

function tryParseMessage(buffer) {
  if (buffer.length < 16) return null;
  const endian = buffer[0];
  if (endian !== 0x6c && endian !== 0x42) {
    throw new Error(`Invalid D-Bus message endianness: 0x${endian.toString(16)}`);
  }
  const le = endian === 0x6c;
  const type = buffer[1];
  const bodyLen = le ? buffer.readUInt32LE(4) : buffer.readUInt32BE(4);
  const serial = le ? buffer.readUInt32LE(8) : buffer.readUInt32BE(8);
  const fieldsLen = le ? buffer.readUInt32LE(12) : buffer.readUInt32BE(12);
  const headerUnpadded = 16 + fieldsLen;
  const headerPadded = Math.ceil(headerUnpadded / 8) * 8;
  const totalLen = headerPadded + bodyLen;
  if (buffer.length < totalLen) return null;

  const reader = new DbusReader(buffer.subarray(0, totalLen), le);
  reader.offset = 12;
  const fieldsArr = reader.readType("a(yv)");
  const fields = Object.create(null);
  for (const [code, val] of fieldsArr) {
    fields[code] = val;
  }
  reader.offset = headerPadded;
  const sig = fields[8] || "";
  const body = bodyLen > 0 && sig ? reader.readTuple(sig) : [];
  return {
    message: {
      type,
      serial,
      replySerial: fields[5] || 0,
      errorName: fields[4] || "",
      objectPath: fields[1] || "",
      iface: fields[2] || "",
      member: fields[3] || "",
      body
    },
    consumed: totalLen
  };
}

class DbusClient {
  constructor(connectTarget, { timeoutMs = 5000, uid = typeof process.getuid === "function" ? process.getuid() : 0 } = {}) {
    this.connectTarget = connectTarget;
    this.timeoutMs = timeoutMs;
    this.uid = uid;
    this.socket = null;
    this.serial = 0;
    this.pending = new Map();
    this.signalListeners = new Set();
    this.buffer = Buffer.alloc(0);
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      let settled = false;
      let authBuf = "";
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.close();
          reject(new Error("D-Bus connection timed out"));
        }
      }, this.timeoutMs);

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          this.close();
          reject(err);
        } else {
          resolve();
        }
      };

      const socket = net.createConnection({ path: this.connectTarget });
      this.socket = socket;

      const onAuthData = (chunk) => {
        authBuf += chunk.toString("ascii");
        const crlf = authBuf.indexOf("\r\n");
        if (crlf < 0) return;
        const line = authBuf.slice(0, crlf);
        const remainder = Buffer.from(authBuf.slice(crlf + 2), "binary");
        socket.off("data", onAuthData);
        if (!line.startsWith("OK ")) {
          finish(new Error(`D-Bus SASL authentication failed: ${line}`));
          return;
        }
        socket.write("BEGIN\r\n");
        socket.on("data", (data) => this._onData(data));
        if (remainder.length) this._onData(remainder);
        finish(null);
      };

      socket.on("connect", () => {
        const uidHex = Buffer.from(String(this.uid), "ascii").toString("hex");
        socket.write(`\0AUTH EXTERNAL ${uidHex}\r\n`);
      });
      socket.on("data", onAuthData);
      socket.on("error", (err) => {
        if (!settled) finish(err);
        else this._failAll(err);
      });
      socket.on("close", () => {
        this.closed = true;
        if (!settled) finish(new Error("D-Bus socket closed during authentication"));
        else this._failAll(new Error("D-Bus socket closed"));
      });
    });
  }

  _onData(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    for (;;) {
      let parsed;
      try {
        parsed = tryParseMessage(this.buffer);
      } catch (err) {
        this._failAll(err);
        this.close();
        return;
      }
      if (!parsed) break;
      this.buffer = this.buffer.subarray(parsed.consumed);
      const msg = parsed.message;
      if (msg.type === MSG_METHOD_RETURN || msg.type === MSG_ERROR) {
        const entry = this.pending.get(msg.replySerial);
        if (entry) {
          this.pending.delete(msg.replySerial);
          clearTimeout(entry.timer);
          if (msg.type === MSG_ERROR) {
            const detail = msg.body?.[0] ? String(msg.body[0]) : msg.errorName || "D-Bus error";
            const err = new Error(detail);
            err.dbusError = msg.errorName;
            entry.reject(err);
          } else {
            entry.resolve(msg.body);
          }
        }
      } else if (msg.type === MSG_SIGNAL) {
        for (const fn of this.signalListeners) {
          try { fn(msg); } catch {}
        }
      }
    }
  }

  _failAll(err) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  call(destination, objectPath, iface, member, signature = "", args = [], timeoutMs = this.timeoutMs) {
    if (this.closed || !this.socket) {
      return Promise.reject(new Error("D-Bus client is not connected"));
    }
    this.serial += 1;
    const serial = this.serial;
    const frame = buildMethodCall({ serial, destination, objectPath, iface, member, signature, args });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(serial);
        reject(new Error(`D-Bus call timed out: ${iface}.${member}`));
      }, timeoutMs);
      this.pending.set(serial, { resolve, reject, timer });
      this.socket.write(frame);
    });
  }

  waitSignal(predicate, timeoutMs = this.timeoutMs) {
    return new Promise((resolve, reject) => {
      const listener = (msg) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        this.signalListeners.delete(listener);
        resolve(msg);
      };
      const timer = setTimeout(() => {
        this.signalListeners.delete(listener);
        reject(new Error("Timed out waiting for D-Bus signal"));
      }, timeoutMs);
      this.signalListeners.add(listener);
    });
  }

  close() {
    this.closed = true;
    this._failAll(new Error("D-Bus connection closed"));
    if (this.socket) {
      try { this.socket.destroy(); } catch {}
      this.socket = null;
    }
  }
}

async function runPrompt(client, promptPath, timeoutMs = 15000) {
  if (!promptPath || promptPath === "/") return { dismissed: false, result: null };
  const sigPromise = client.waitSignal(
    (msg) => msg.objectPath === promptPath && msg.iface === SECRETS_PROMPT_IFACE && msg.member === "Completed",
    timeoutMs
  );
  await client.call(SECRETS_NAME, promptPath, SECRETS_PROMPT_IFACE, "Prompt", "s", [""]);
  const msg = await sigPromise;
  return { dismissed: Boolean(msg.body?.[0]), result: msg.body?.[1] ?? null };
}

async function unlockObjects(client, objectPaths, timeoutMs) {
  if (!objectPaths.length) return [];
  const [unlocked, promptPath] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "Unlock", "ao", [objectPaths]);
  if (promptPath && promptPath !== "/") {
    const res = await runPrompt(client, promptPath, Math.max(timeoutMs, 15000));
    if (res.dismissed) throw new Error("Keyring unlock prompt dismissed");
    if (Array.isArray(res.result)) return [...(unlocked || []), ...res.result];
  }
  return unlocked || [];
}

async function resolveDefaultCollection(client) {
  try {
    const [aliasPath] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "ReadAlias", "s", ["default"]);
    if (aliasPath && aliasPath !== "/") return aliasPath;
  } catch {}
  try {
    const [collections] = await client.call(SECRETS_NAME, SECRETS_PATH, DBUS_PROPS_IFACE, "Get", "ss", [SECRETS_SERVICE_IFACE, "Collections"]);
    if (Array.isArray(collections) && collections.length) {
      const login = collections.find(p => String(p).endsWith("/login"));
      return login || collections[0];
    }
  } catch {}
  return "/org/freedesktop/secrets/collection/login";
}

export async function dbusSecretAction({
  action,
  service = "gemini",
  user = "antigravity",
  secret = "",
  label = "",
  env = process.env,
  timeoutMs = 5000
}) {
  const addr = resolveSessionBusAddress(env);
  if (!addr.ok) {
    return {
      ok: false,
      unavailable: true,
      unsupportedAddress: addr.unsupported,
      notFound: true,
      value: null,
      error: addr.unsupported ? "Unsupported DBUS_SESSION_BUS_ADDRESS transport" : "D-Bus session bus unavailable"
    };
  }

  const client = new DbusClient(addr.connectTarget, { timeoutMs });
  let sessionPath = null;
  try {
    await client.connect();
    await client.call(DBUS_BUS_NAME, DBUS_BUS_PATH, DBUS_BUS_IFACE, "Hello");

    if (action === "probe") {
      const [hasOwner] = await client.call(DBUS_BUS_NAME, DBUS_BUS_PATH, DBUS_BUS_IFACE, "NameHasOwner", "s", [SECRETS_NAME]);
      if (hasOwner) return { ok: true, available: true, active: true };
      const [activatable] = await client.call(DBUS_BUS_NAME, DBUS_BUS_PATH, DBUS_BUS_IFACE, "ListActivatableNames");
      const canActivate = Array.isArray(activatable) && activatable.includes(SECRETS_NAME);
      return { ok: true, available: canActivate, active: false };
    }

    if (action === "read") {
      const [, opened] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "OpenSession", "sv", [
        "plain",
        { sig: "s", value: "" }
      ]);
      sessionPath = opened;
      const [unlocked, locked] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "SearchItems", "a{ss}", [
        { service, username: user }
      ]);
      let targets = Array.isArray(unlocked) ? [...unlocked] : [];
      if (!targets.length && Array.isArray(locked) && locked.length) {
        targets = await unlockObjects(client, locked, timeoutMs);
      }
      if (!targets.length) {
        return { ok: false, notFound: true, value: null, error: null };
      }
      const [secretsMap] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "GetSecrets", "aoo", [
        [targets[0]],
        sessionPath
      ]);
      const entry = secretsMap?.[targets[0]];
      const valueBuf = entry?.[2];
      const text = Buffer.isBuffer(valueBuf) ? valueBuf.toString("utf8") : "";
      if (!text.trim()) return { ok: false, notFound: true, value: null, error: null };
      return { ok: true, notFound: false, value: text, error: null };
    }

    if (action === "write") {
      const [, opened] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "OpenSession", "sv", [
        "plain",
        { sig: "s", value: "" }
      ]);
      sessionPath = opened;
      const collectionPath = await resolveDefaultCollection(client);
      await unlockObjects(client, [collectionPath], timeoutMs);
      const itemLabel = label || `Password for '${user}' on '${service}'`;
      const props = {
        "org.freedesktop.Secret.Item.Label": { sig: "s", value: itemLabel },
        "org.freedesktop.Secret.Item.Attributes": {
          sig: "a{ss}",
          value: {
            "xdg:schema": "org.freedesktop.Secret.Generic",
            service,
            username: user
          }
        }
      };
      const secretStruct = [sessionPath, Buffer.alloc(0), Buffer.from(String(secret ?? ""), "utf8"), "text/plain"];
      const [, promptPath] = await client.call(
        SECRETS_NAME,
        collectionPath,
        SECRETS_COLLECTION_IFACE,
        "CreateItem",
        "a{sv}(oayays)b",
        [props, secretStruct, true]
      );
      if (promptPath && promptPath !== "/") {
        const res = await runPrompt(client, promptPath, Math.max(timeoutMs, 15000));
        if (res.dismissed) throw new Error("Keyring store prompt dismissed");
      }
      return { ok: true, error: null };
    }

    if (action === "delete") {
      const [unlocked, locked] = await client.call(SECRETS_NAME, SECRETS_PATH, SECRETS_SERVICE_IFACE, "SearchItems", "a{ss}", [
        { service, username: user }
      ]);
      const all = [...(Array.isArray(unlocked) ? unlocked : []), ...(Array.isArray(locked) ? locked : [])];
      if (!all.length) {
        return { ok: true, notFound: true, error: null };
      }
      if (Array.isArray(locked) && locked.length) {
        await unlockObjects(client, locked, timeoutMs);
      }
      for (const itemPath of all) {
        const [promptPath] = await client.call(SECRETS_NAME, itemPath, SECRETS_ITEM_IFACE, "Delete");
        if (promptPath && promptPath !== "/") {
          const res = await runPrompt(client, promptPath, Math.max(timeoutMs, 15000));
          if (res.dismissed) throw new Error("Keyring delete prompt dismissed");
        }
      }
      return { ok: true, notFound: false, error: null };
    }

    throw new Error(`Unsupported D-Bus secret action: ${action}`);
  } catch (error) {
    return {
      ok: false,
      notFound: false,
      unavailable: /ENOENT|ECONNREFUSED|ServiceUnknown|NameHasNoOwner/i.test(String(error?.dbusError || error?.message || "")),
      value: null,
      error: error?.message || String(error)
    };
  } finally {
    if (sessionPath && sessionPath !== "/") {
      try { await client.call(SECRETS_NAME, sessionPath, SECRETS_SESSION_IFACE, "Close", "", [], 1000); } catch {}
    }
    client.close();
  }
}

async function runCli() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) raw += chunk;
  const req = raw.trim() ? JSON.parse(raw) : {};
  const result = await dbusSecretAction({
    action: req.action,
    service: req.service,
    user: req.user,
    secret: req.secret,
    label: req.label,
    env: process.env,
    timeoutMs: Number(req.timeoutMs) || 5000
  });
  process.stdout.write(JSON.stringify(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli().catch((error) => {
    process.stdout.write(JSON.stringify({ ok: false, notFound: false, value: null, error: error?.message || String(error) }));
  });
}
