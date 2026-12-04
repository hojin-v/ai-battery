import { messageText } from "../core/cli-messages.js";
import { resetEpochSeconds } from "../core/limits.js";
import { duration, stripAnsi, visibleWidth } from "../core/terminal.js";

function paint(text, code, color) {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function truncateCell(text, width) {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  const plain = stripAnsi(text);
  if (width === 1) return "…";
  let out = "";
  let used = 0;
  for (const ch of plain) {
    const w = visibleWidth(ch);
    if (used + w > width - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export function formatAccountReset(windowData, now = Date.now(), language = "en") {
  if (!windowData) return "-";
  if (windowData.resetPassed) {
    return language === "ko" ? "리셋됨" : "reset";
  }
  const sec = resetEpochSeconds(windowData.resetsAt);
  if (!sec) return "-";
  const diffSec = Math.max(0, Math.round(sec - now / 1000));
  const date = new Date(sec * 1000);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  if (diffSec < 24 * 3600) {
    return `${hh}:${mm} (${duration(diffSec)})`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mo}-${dd} ${hh}:${mm}`;
}

export function formatQuotaPercent(windowData, { stale = false, color = true } = {}) {
  if (!windowData || typeof windowData.remainingPercent !== "number") return "-";
  const pct = Math.max(0, Math.min(100, Math.round(windowData.remainingPercent)));
  const raw = `${pct}%${stale ? "*" : ""}`;
  if (!color) return raw;
  if (pct <= 20) return paint(raw, "31", true);
  if (pct <= 50) return paint(raw, "33", true);
  return paint(raw, "32", true);
}

function fitColumns(columns, rows, maxWidth) {
  const natural = columns.map((col, idx) => {
    let w = Math.max(visibleWidth(col.header), col.min);
    for (const row of rows) {
      if (row.groupHeader || row.spacer) continue;
      const cell = row.cells[idx] ?? "";
      w = Math.max(w, visibleWidth(cell));
    }
    return col.max ? Math.min(w, col.max) : w;
  });

  const chosen = columns.map(col => Boolean(col.required));
  const widths = columns.map((col, idx) => (col.required ? (col.flex ? col.min : natural[idx]) : 0));

  const totalOf = (sel, w) => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < sel.length; i += 1) {
      if (!sel[i]) continue;
      if (count > 0) sum += 2;
      sum += w[i];
      count += 1;
    }
    return sum;
  };

  const optional = columns
    .map((col, idx) => ({ idx, priority: col.priority }))
    .filter(item => !columns[item.idx].required)
    .sort((a, b) => a.priority - b.priority);

  for (const { idx } of optional) {
    const trialChosen = [...chosen];
    const trialWidths = [...widths];
    trialChosen[idx] = true;
    trialWidths[idx] = natural[idx];
    if (totalOf(trialChosen, trialWidths) <= maxWidth) {
      chosen[idx] = true;
      widths[idx] = natural[idx];
    }
  }

  const flexIdx = columns.findIndex(col => col.flex);
  if (flexIdx >= 0) {
    const total = totalOf(chosen, widths);
    if (total < maxWidth) {
      const grow = Math.min(maxWidth - total, Math.max(0, natural[flexIdx] - widths[flexIdx]));
      widths[flexIdx] += grow;
    } else if (total > maxWidth) {
      widths[flexIdx] = Math.max(4, widths[flexIdx] - (total - maxWidth));
    }
  }

  const selected = [];
  for (let i = 0; i < chosen.length; i += 1) {
    if (chosen[i]) selected.push(i);
  }
  return { selected, widths };
}

function buildGroupedDisplayRows(accounts) {
  const output = [];
  let i = 0;
  while (i < accounts.length) {
    const email = String(accounts[i].email || "").toLowerCase();
    let end = i + 1;
    if (email) {
      while (end < accounts.length && String(accounts[end].email || "").toLowerCase() === email) {
        end += 1;
      }
    }
    if (end - i > 1) {
      output.push({ groupHeader: accounts[i].email });
      for (let j = i; j < end; j += 1) {
        output.push({ account: accounts[j], index: j, indent: true });
      }
    } else {
      output.push({ account: accounts[i], index: i, indent: false });
    }
    i = end;
  }
  return output;
}

export function formatGroupLabel(groupName) {
  const cleaned = String(groupName || "")
    .replace(/\s+models\b/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "-";
}

export function renderAccountsTable(accounts, {
  now = Date.now(),
  width = 100,
  color = true,
  highlightIndex = -1,
  language = "en"
} = {}) {
  if (!accounts.length) {
    return language === "ko"
      ? "등록된 Gemini 계정이 없습니다. `ai-battery acc add`로 현재 계정을 저장하세요."
      : "No Gemini accounts stored. Run `ai-battery acc add` to save the active account.";
  }

  const hasUsage = accounts.some(acc => acc.plan || acc.fiveHour || acc.weekly);
  const columns = [
    { header: "", min: 2, max: 2, priority: 0, right: true, required: true },
    { header: "", min: 1, max: 1, priority: 0, required: true },
    { header: "ACCOUNT", min: 12, max: 44, priority: 1, required: true, flex: true },
    ...(hasUsage ? [
      { header: "PLAN", min: 4, max: 8, priority: 2 },
      { header: "5H", min: 4, max: 5, priority: 3, right: true },
      { header: "7D", min: 4, max: 5, priority: 4, right: true },
      { header: "GROUP", min: 6, max: 18, priority: 5 },
      { header: "5H RESET", min: 10, max: 16, priority: 6 },
      { header: "7D RESET", min: 10, max: 14, priority: 7 }
    ] : [])
  ];

  const grouped = buildGroupedDisplayRows(accounts);
  const rows = grouped.map(item => {
    if (item.groupHeader) {
      return { groupHeader: paint(item.groupHeader, "2", color) };
    }
    const acc = item.account;
    const num = acc.number > 0 ? String(acc.number) : "-";
    const marker = acc.active ? paint("*", "1;33", color) : " ";
    let label = item.indent
      ? `  ${acc.alias || acc.shortId}${acc.projectId ? ` [${acc.projectId}]` : ""}`
      : acc.label;
    if (!acc.stored) label += language === "ko" ? " (미저장)" : " (not stored)";
    const cells = [num, marker, label];
    if (hasUsage) {
      cells.push(
        acc.plan || "-",
        formatQuotaPercent(acc.fiveHour, { stale: acc.stale, color }),
        formatQuotaPercent(acc.weekly, { stale: acc.stale, color }),
        formatGroupLabel(acc.limitGroup),
        formatAccountReset(acc.fiveHour, now, language),
        formatAccountReset(acc.weekly, now, language)
      );
    }
    return { cells, highlight: item.index === highlightIndex };
  });

  const hasCursor = highlightIndex >= 0;
  const usableWidth = Math.max(24, hasCursor ? width - 2 : width);
  const { selected, widths } = fitColumns(columns, rows, usableWidth);
  const lines = [];

  const headerPrefix = hasCursor ? "  " : "";
  const rawHeaderLine = headerPrefix + selected.map((idx) => {
    const raw = truncateCell(columns[idx].header, widths[idx]);
    const pad = Math.max(0, widths[idx] - visibleWidth(raw));
    return columns[idx].right ? `${" ".repeat(pad)}${raw}` : `${raw}${" ".repeat(pad)}`;
  }).join("  ").trimEnd();
  const headerLine = paint(rawHeaderLine, "94", color);
  const renderedRows = [];
  for (const row of rows) {
    if (row.groupHeader) {
      renderedRows.push(`${hasCursor ? "  " : ""}${row.groupHeader}`);
      continue;
    }
    const prefix = hasCursor ? (row.highlight ? `${paint(">", "32", color)} ` : "  ") : "";
    const line = prefix + selected.map((idx) => {
      let cell = truncateCell(row.cells[idx] ?? "", widths[idx]);
      if (row.highlight) {
        if (columns[idx].header === "ACCOUNT") cell = paint(stripAnsi(cell), "1;94", color);
        else if (stripAnsi(cell).trim()) cell = paint(cell, "1", color);
      }
      const pad = Math.max(0, widths[idx] - visibleWidth(cell));
      return columns[idx].right ? `${" ".repeat(pad)}${cell}` : `${cell}${" ".repeat(pad)}`;
    }).join("  ").trimEnd();
    renderedRows.push(line);
  }
  const maxLineWidth = Math.max(10, visibleWidth(headerLine), ...renderedRows.map(visibleWidth));
  lines.push(headerLine);
  lines.push(paint("-".repeat(Math.min(width, maxLineWidth)), "2", color));
  lines.push(...renderedRows);

  return lines.join("\n");
}

export function renderAccountsUsageGroups(accounts, { now = Date.now(), width = 100, color = true, language = "en" } = {}) {
  if (!accounts.length) {
    return renderAccountsTable(accounts, { now, width, color, language });
  }
  const columns = [
    { header: "", min: 2, max: 2, priority: 0, right: true, required: true },
    { header: "", min: 1, max: 1, priority: 0, required: true },
    { header: "ACCOUNT", min: 14, max: 32, priority: 1, required: true, flex: true },
    { header: "GROUP", min: 10, max: 18, priority: 2, required: true },
    { header: "5H", min: 4, max: 5, priority: 3, right: true },
    { header: "7D", min: 4, max: 5, priority: 4, right: true },
    { header: "5H RESET", min: 10, max: 16, priority: 5 },
    { header: "7D RESET", min: 10, max: 14, priority: 6 }
  ];
  const groupRank = (name) => (/gemini/i.test(String(name || "")) ? 0 : 1);
  const rows = [];
  accounts.forEach((acc, accIdx) => {
    if (accIdx > 0) rows.push({ spacer: true });
    const num = acc.number > 0 ? String(acc.number) : "-";
    const marker = acc.active ? paint("*", "1;33", color) : " ";
    if (!acc.groups?.length) {
      rows.push({
        cells: [num, marker, acc.label, acc.usageError ? `(${messageText(acc.usageError)})` : "-", "-", "-", "-", "-"]
      });
      return;
    }
    const sortedGroups = [...acc.groups].sort((a, b) => groupRank(a.name) - groupRank(b.name));
    sortedGroups.forEach((group, groupIdx) => {
      const five = (group.buckets || []).find(b => b.window === "5h") || null;
      const weekly = (group.buckets || []).find(b => b.window === "weekly") || null;
      rows.push({
        cells: [
          groupIdx === 0 ? num : "",
          groupIdx === 0 ? marker : "",
          groupIdx === 0 ? acc.label : "",
          formatGroupLabel(group.name),
          formatQuotaPercent(five, { stale: acc.stale, color }),
          formatQuotaPercent(weekly, { stale: acc.stale, color }),
          formatAccountReset(five, now, language),
          formatAccountReset(weekly, now, language)
        ]
      });
    });
  });

  const { selected, widths } = fitColumns(columns, rows, Math.max(24, width));
  const lines = [];
  const rawHeaderLine = selected.map((idx) => {
    const raw = truncateCell(columns[idx].header, widths[idx]);
    const pad = Math.max(0, widths[idx] - visibleWidth(raw));
    return columns[idx].right ? `${" ".repeat(pad)}${raw}` : `${raw}${" ".repeat(pad)}`;
  }).join("  ").trimEnd();
  const headerLine = paint(rawHeaderLine, "94", color);
  const renderedRows = [];
  for (const row of rows) {
    if (row.spacer) { renderedRows.push(""); continue; }
    renderedRows.push(selected.map((idx) => {
      const cell = truncateCell(row.cells[idx] ?? "", widths[idx]);
      const pad = Math.max(0, widths[idx] - visibleWidth(cell));
      return columns[idx].right ? `${" ".repeat(pad)}${cell}` : `${cell}${" ".repeat(pad)}`;
    }).join("  ").trimEnd());
  }
  const maxLineWidth = Math.max(10, visibleWidth(headerLine), ...renderedRows.map(visibleWidth));
  lines.push(headerLine);
  lines.push(paint("-".repeat(Math.min(width, maxLineWidth)), "2", color));
  lines.push(...renderedRows);
  return lines.join("\n");
}

export function renderAccountsMarkdown(accounts, { now = Date.now(), language = "en" } = {}) {
  const ko = language === "ko";
  if (!accounts.length) {
    return ko
      ? "**Gemini (agy) 계정**\n\n등록된 계정이 없습니다. 터미널에서 `ai-battery acc add` 또는 `ai-battery acc add --login`으로 계정을 추가하세요."
      : "**Gemini (agy) Accounts**\n\nNo accounts registered. Run `ai-battery acc add` or `ai-battery acc add --login` in your terminal.";
  }
  const header = ko
    ? "|  | 상태 | 계정 | 플랜 | 5h | 5h 리셋 | 7d | 7d 리셋 |\n| -: | :-: | :--- | :--- | -: | :--- | -: | :--- |"
    : "|  | State | Account | Plan | 5h | 5h Reset | 7d | 7d Reset |\n| -: | :-: | :--- | :--- | -: | :--- | -: | :--- |";
  const body = accounts.map(acc => {
    const num = acc.number > 0 ? String(acc.number) : "-";
    const state = acc.active ? "●" : "";
    const fh = formatQuotaPercent(acc.fiveHour, { stale: acc.stale, color: false });
    const wk = formatQuotaPercent(acc.weekly, { stale: acc.stale, color: false });
    const fhReset = formatAccountReset(acc.fiveHour, now, language);
    const wkReset = formatAccountReset(acc.weekly, now, language);
    const name = acc.label.replace(/\|/g, "\\|") + (acc.stored ? "" : (ko ? " (미저장)" : " (not stored)"));
    return `| ${num} | ${state} | ${name} | ${acc.plan || "-"} | ${fh} | ${fhReset} | ${wk} | ${wkReset} |`;
  });
  const hint = ko
    ? "\n전환: `ai-battery acc use <번호|별칭|best|next|->` · 새로고침: `ai-battery acc refresh`"
    : "\nSwitch: `ai-battery acc use <#|alias|best|next|->` · Refresh: `ai-battery acc refresh`";
  return [ko ? "**Gemini (agy) 연결 계정**" : "**Gemini (agy) Connected Accounts**", "", header, ...body, hint].join("\n");
}
