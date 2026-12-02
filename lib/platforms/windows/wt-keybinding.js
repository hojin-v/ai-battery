import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicRename } from "../../core/atomic-rename.js";

export const TRIGGER_KEY_CANDIDATES = [24, 23, 22, 21].map(number => ({ key: `f${number}`, vk: 0x6f + number }));
const digest = text => crypto.createHash("sha256").update(text).digest("hex");

// Keep JSONC offsets so installing one key does not reformat profiles or comments.
function parseSettings(text) {
  let position = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const skip = () => {
    for (;;) {
      while (/\s/.test(text[position] || "") && position < text.length) position += 1;
      if (text.slice(position, position + 2) === "//") {
        while (position < text.length && text[position] !== "\n") position += 1;
      } else if (text.slice(position, position + 2) === "/*") {
        const end = text.indexOf("*/", position + 2);
        if (end < 0) throw new Error("Unclosed settings comment");
        position = end + 2;
      } else return;
    }
  };
  const value = (depth = 0) => {
    if (depth > 100) throw new Error("Settings nesting limit");
    skip();
    const start = position;
    const first = text[position++];
    if (first === "{" || first === "[") {
      const object = first === "{";
      const closeChar = object ? "}" : "]";
      const items = [];
      const result = object ? {} : [];
      skip();
      while (text[position] !== closeChar) {
        const key = object ? value(depth + 1) : null;
        if (object) { skip(); if (typeof key.value !== "string" || text[position++] !== ":") throw new Error("Invalid settings property"); }
        const node = value(depth + 1);
        const item = object ? { ...node, start: key.start, key: key.value, node } : node;
        items.push(item);
        if (object) Object.defineProperty(result, key.value, { value: node.value, enumerable: true, configurable: true, writable: true });
        else result.push(node.value);
        skip();
        if (text[position] !== ",") break;
        item.comma = position++;
        skip();
      }
      const close = position;
      if (text[position++] !== closeChar) throw new Error("Invalid settings container");
      return { start, end: position, close, items, value: result, type: object ? "object" : "array" };
    }
    if (first === '"') {
      while (position < text.length) {
        const ch = text[position++];
        if (ch === "\\") position += 1;
        else if (ch === '"') return { start, end: position, value: JSON.parse(text.slice(start, position)) };
      }
      throw new Error("Unclosed settings string");
    }
    while (position < text.length && !/[\s,\]}\/]/.test(text[position])) position += 1;
    return { start, end: position, value: JSON.parse(text.slice(start, position)) };
  };
  const root = value();
  skip();
  if (root.type !== "object" || position !== text.length) throw new Error("Invalid Terminal settings");
  return root;
}

function load(file) {
  if (!file) return null;
  try { const raw = fs.readFileSync(file, "utf8"); return { raw, root: parseSettings(raw) }; } catch { return null; }
}
function recordPath(file) { return file + ".ai-battery-trigger.json"; }
function readRecord(file) { try { return JSON.parse(fs.readFileSync(recordPath(file), "utf8")); } catch { return null; } }
function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try { fs.writeFileSync(temp, text, { mode: 0o600 }); atomicRename(temp, file); }
  finally { try { fs.unlinkSync(temp); } catch {} }
}
function keys(entry) { return (Array.isArray(entry?.keys) ? entry.keys : [entry?.keys]).filter(value => typeof value === "string").map(value => value.trim().toLowerCase()); }
function allBindings(value) { return [value.keybindings, value.actions].flatMap(list => Array.isArray(list) ? list : []); }
function sameValue(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => sameValue(item, right[index]));
  }
  const leftKeys = Object.keys(left).sort();
  const rightKeys = Object.keys(right).sort();
  return leftKeys.length === rightKeys.length
    && leftKeys.every((key, index) => key === rightKeys[index] && sameValue(left[key], right[key]));
}
function sameEntry(left, right) { return sameValue(left, right); }

function isOwnedBackupPath(file, backupPath) {
  if (typeof backupPath !== "string" || !backupPath) return false;
  const resolvedFile = path.resolve(file);
  const resolvedBackup = path.resolve(backupPath);
  if (path.dirname(resolvedBackup) !== path.dirname(resolvedFile)) return false;
  const prefix = `${path.basename(resolvedFile)}.ai-battery-backup-`;
  const name = path.basename(resolvedBackup);
  if (!name.startsWith(prefix)) return false;
  const suffix = name.slice(prefix.length);
  if (!/^\d+-\d+(?:-[a-f0-9]+)?$/.test(suffix)) return false;
  try {
    const stat = fs.lstatSync(resolvedBackup);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function readVerifiedBackup(file, record) {
  if (!record?.backupPath || !record?.originalHash) return null;
  if (!isOwnedBackupPath(file, record.backupPath)) return null;
  try {
    const content = fs.readFileSync(record.backupPath, "utf8");
    return digest(content) === record.originalHash ? content : null;
  } catch {
    return null;
  }
}

function cleanupVerifiedBackup(file, record) {
  if (readVerifiedBackup(file, record) === null) return false;
  try {
    fs.unlinkSync(record.backupPath);
    return true;
  } catch {
    return false;
  }
}

function findTriggerBinding(rootValue, actionId, file) {
  const bindings = allBindings(rootValue);
  for (const entry of bindings.filter(item => item?.id === actionId)) {
    const chosen = TRIGGER_KEY_CANDIDATES.find(candidate => keys(entry).includes(candidate.key));
    if (chosen && !bindings.some(other => other?.id !== actionId && keys(other).includes(chosen.key))) return { ...chosen, settingsPath: file };
  }
  return null;
}

export function readTriggerBinding(file, actionId) {
  const loaded = load(file);
  if (!loaded) return null;
  return findTriggerBinding(loaded.root.value, actionId, file);
}

function arrayProperty(root) {
  const properties = root.items.filter(item => item.key === "keybindings");
  if (properties.length > 1 || (properties.length && properties[0].type !== "array")) throw new Error("Ambiguous Terminal keybindings; preserved");
  return properties[0]?.node;
}
function applyEdits(raw, edits) {
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) raw = raw.slice(0, edit.start) + edit.text + raw.slice(edit.end ?? edit.start);
  parseSettings(raw);
  return raw;
}
function appendBinding(loaded, binding) {
  const { raw, root } = loaded;
  const array = arrayProperty(root);
  const container = array || root;
  const last = container.items.at(-1);
  const addedComma = Boolean(last && last.comma === undefined);
  const createdKeybindings = !array;
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const indent = raw.slice(0, container.close).match(/(?:^|\n)([ \t]*)[^\n]*$/)?.[1] || "";
  const content = array ? JSON.stringify(binding) : `"keybindings": [${JSON.stringify(binding)}]`;
  const edits = [{ start: container.close, text: `  ${content}${newline}${indent}` }];
  if (addedComma) edits.push({ start: last.end, text: "," });
  return { next: applyEdits(raw, edits), addedComma, createdKeybindings };
}

function removeContainerItem(container, index, { removePrevCommaIfLast = false } = {}) {
  const item = container.items[index];
  const edits = [{ start: item.start, end: item.end, text: "" }];
  if (item.comma !== undefined) {
    edits.push({ start: item.comma, end: item.comma + 1, text: "" });
  } else if (index > 0 && removePrevCommaIfLast) {
    const previous = container.items[index - 1];
    if (previous.comma !== undefined) {
      edits.push({ start: previous.comma, end: previous.comma + 1, text: "" });
    }
  }
  return edits;
}

function inferRecordOrigin(file, record) {
  if (typeof record.addedComma === "boolean") {
    return { addedComma: record.addedComma, createdKeybindings: Boolean(record.createdKeybindings) };
  }
  const original = readVerifiedBackup(file, record);
  if (original !== null) {
    try {
      const backupRoot = parseSettings(original);
      const backupArray = arrayProperty(backupRoot);
      const container = backupArray || backupRoot;
      const last = container.items.at(-1);
      return {
        addedComma: Boolean(last && last.comma === undefined),
        createdKeybindings: !backupArray
      };
    } catch { /* Fall through to conservative default. */ }
  }
  return { addedComma: false, createdKeybindings: false };
}

export function ensureTriggerBinding(file, actionId) {
  const loaded = load(file);
  if (!loaded) return { ok: false, skipped: true, reason: "Terminal settings unavailable; manual shared bar remains available." };
  let backupPath = null;
  let backupCreated = false;
  let recordWritten = false;
  let settingsWritten = false;
  try {
    const { raw, root } = loaded;
    arrayProperty(root);
    const record = readRecord(file);
    const existing = allBindings(root.value).filter(entry => entry?.id === actionId);
    if (record && !existing.some(entry => sameEntry(entry, record.binding)) && digest(raw) !== record.originalHash) {
      return { ok: false, skipped: true, reason: "Edited shared-bar keybinding preserved; automatic attachment disabled." };
    }
    const binding = findTriggerBinding(root.value, actionId, file);
    if (binding) return { ok: true, changed: false, ...binding };
    if (existing.length) return { ok: false, skipped: true, reason: "Existing shared-bar shortcut preserved; no unused automatic trigger." };
    const used = new Set(allBindings(root.value).flatMap(keys));
    const chosen = TRIGGER_KEY_CANDIDATES.find(candidate => !used.has(candidate.key));
    if (!chosen) return { ok: false, skipped: true, reason: "F21–F24 already bound; manual shared bar remains available." };
    const entry = { id: actionId, keys: chosen.key };
    const { next, addedComma, createdKeybindings } = appendBinding(loaded, entry);
    backupPath = `${file}.ai-battery-backup-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
    fs.copyFileSync(file, backupPath, fs.constants.COPYFILE_EXCL);
    backupCreated = true;
    if (fs.readFileSync(file, "utf8") !== raw) throw new Error("Terminal settings changed during setup; preserved");
    writeAtomic(recordPath(file), JSON.stringify({
      version: 1,
      binding: entry,
      backupPath,
      originalHash: digest(raw),
      installedHash: digest(next),
      addedComma,
      createdKeybindings
    }));
    recordWritten = true;
    if (fs.readFileSync(file, "utf8") !== raw) throw new Error("Terminal settings changed during setup; preserved");
    writeAtomic(file, next);
    settingsWritten = true;
    return { ok: true, changed: true, ...chosen };
  } catch (error) {
    if (!settingsWritten) {
      if (recordWritten) { try { fs.unlinkSync(recordPath(file)); } catch {} }
      if (backupCreated && backupPath) { try { fs.unlinkSync(backupPath); } catch {} }
    }
    return { ok: false, skipped: true, reason: error.message };
  }
}

export function removeTriggerBinding(file, actionId) {
  if (!file) return { ok: true, removed: false };
  const record = readRecord(file);
  if (!record || record.version !== 1 || record.binding?.id !== actionId) return { ok: true, removed: false };
  const loaded = load(file);
  if (!loaded) return { ok: false, retained: true, reason: "Terminal settings unavailable; shared-bar recovery record preserved." };
  try {
    const { raw, root } = loaded;
    let next;
    if (digest(raw) === record.installedHash) {
      if (!isOwnedBackupPath(file, record.backupPath)) throw new Error("Shared-bar settings backup invalid; preserved");
      const original = fs.readFileSync(record.backupPath, "utf8");
      if (digest(original) !== record.originalHash) throw new Error("Shared-bar settings backup changed; preserved");
      next = original;
    } else {
      const array = arrayProperty(root);
      const ownedIndex = array ? array.items.findIndex(item => sameEntry(item.value, record.binding)) : -1;
      if (ownedIndex < 0) {
        if (allBindings(root.value).some(entry => entry?.id === actionId)) return { ok: false, retained: true, reason: "Edited shared-bar shortcut preserved." };
        cleanupVerifiedBackup(file, record);
        fs.unlinkSync(recordPath(file));
        return { ok: true, removed: false };
      }
      const origin = inferRecordOrigin(file, record);
      let edits;
      if (origin.createdKeybindings && array.items.length === 1 && !/\/[/*]/.test(raw.slice(array.start, array.end))) {
        const propIndex = root.items.findIndex(item => item.key === "keybindings");
        edits = removeContainerItem(root, propIndex, { removePrevCommaIfLast: origin.addedComma });
      } else {
        const removePrevCommaIfLast = origin.createdKeybindings ? true : origin.addedComma;
        edits = removeContainerItem(array, ownedIndex, { removePrevCommaIfLast });
      }
      next = applyEdits(raw, edits);
    }
    if (fs.readFileSync(file, "utf8") !== raw) throw new Error("Terminal settings changed during reset; preserved");
    writeAtomic(file, next);
    cleanupVerifiedBackup(file, record);
    fs.unlinkSync(recordPath(file));
    return { ok: true, removed: true };
  } catch (error) { return { ok: false, retained: true, reason: error.message }; }
}
