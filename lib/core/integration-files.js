import fs from "node:fs";

export function createIntegrationFiles({ readConfig, writeConfig, writeTextAtomic }) {
  const key = file => file;
  const recordFor = file => readConfig({ strict: true }).integrationFiles?.[key(file)];
  const read = file => {
    try { return fs.readFileSync(file, "utf8"); } catch (error) { if (error.code === "ENOENT") return null; throw error; }
  };
  function checkTarget(file, record) {
    let stat;
    try { stat = fs.lstatSync(file); } catch (error) { if (error.code === "ENOENT") return; throw error; }
    let resolved = null;
    if (record?.target) {
      try { resolved = fs.realpathSync(file); } catch {
        throw new Error(`Integration symlink target changed; left untouched: ${file}`);
      }
    }
    if ((record?.target && resolved !== record.target) || (!record?.target && stat.isSymbolicLink())) {
      throw new Error(`Integration symlink target changed; left untouched: ${file}`);
    }
  }
  function stripRecorded(text, record, file) {
    if (text === record.beforeText) return text;
    const index = text.indexOf(record.block);
    if (index < 0) throw new Error(`AI Battery integration block was edited; kept the file and recovery record: ${file}`);
    const before = text.slice(0, index);
    const after = text.slice(index + record.block.length);
    const separator = before && after && !before.endsWith("\n") && !after.startsWith("\n") ? "\n" : "";
    return before + separator + after;
  }
  function setupBase(text, record, file) {
    // An explicitly removed block can be installed again, preserving the whole
    // current file. A partial or edited block still requires manual recovery.
    const markers = record.block.match(/^# (?:>>>|<<<) ai-battery [^\r\n]+$/gm);
    if (markers?.length === 2 && markers.every(marker => !text.includes(marker))) return text;
    return stripRecorded(text, record, file);
  }
  function stripOwnedBlock(file, text, fallback) {
    const record = recordFor(file);
    if (!record) return fallback(text);
    checkTarget(file, record);
    return setupBase(text, record, file);
  }
  function installManagedText(file, next, block) {
    const config = readConfig({ strict: true });
    const previous = config.integrationFiles?.[key(file)];
    if (previous) checkTarget(file, previous);
    else {
      let stat = null;
      try { stat = fs.lstatSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
      if (stat?.isSymbolicLink()) {
        try { fs.realpathSync(file); } catch {
          throw new Error(`Refusing to replace dangling symlink: ${file}`);
        }
      }
    }
    const current = read(file);
    if (previous && current !== null) {
      checkTarget(file, previous);
      setupBase(current, previous, file);
    }
    if (!block) throw new Error(`Cannot record an empty integration block: ${file}`);
    const mode = current === null ? 0o600 : fs.statSync(file).mode & 0o777;
    const record = {
      beforeText: previous && current !== null
        ? current === previous.installedText ? previous.beforeText : setupBase(current, previous, file)
        : current,
      target: previous?.target || (current === null ? null : fs.realpathSync(file)),
      installedText: next,
      block
    };
    const previousFiles = config.integrationFiles;
    config.integrationFiles = { ...previousFiles, [key(file)]: record };
    writeConfig(config);
    try {
      writeTextAtomic(file, next, mode);
    } catch (error) {
      try {
        if (previous) config.integrationFiles = { ...previousFiles, [key(file)]: previous };
        else if (previousFiles) {
          const restored = { ...previousFiles };
          delete restored[key(file)];
          config.integrationFiles = restored;
        } else delete config.integrationFiles;
        writeConfig(config);
      } catch { /* Preserve the original write error. */ }
      throw error;
    }
  }
  function removeManagedText(file, fallback) {
    const config = readConfig({ strict: true });
    const record = config.integrationFiles?.[key(file)];
    if (record) checkTarget(file, record);
    const current = read(file);
    if (current === null) {
      if (record) { delete config.integrationFiles[key(file)]; writeConfig(config); }
      return false;
    }
    const next = record
      ? current === record.installedText ? record.beforeText : stripRecorded(current, record, file)
      : fallback(current);
    const changed = next !== current;
    if (changed) {
      if (next === null) fs.unlinkSync(file);
      else writeTextAtomic(file, next, fs.statSync(file).mode & 0o777);
    }
    if (record) { delete config.integrationFiles[key(file)]; writeConfig(config); }
    return changed;
  }
  return { installManagedText, removeManagedText, stripOwnedBlock };
}
