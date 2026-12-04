import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { BAR_POSITIONS, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, PROVIDERS, normalizeBarPosition, normalizeOrder, normalizeSidebarWidth, providerLabel } from "./display-config.js";
import { cliLanguage } from "./cli-help.js";
import { truncateMiddleVisible, visibleWidth } from "./terminal.js";

export function canEditConfig(input = process.stdin, output = process.stdout) {
  return Boolean(input.isTTY && output.isTTY && typeof input.setRawMode === "function");
}

export function editDisplayConfig(initialConfig, { input = process.stdin, output = process.stdout, language = cliLanguage(), color = !Object.hasOwn(process.env, "NO_COLOR") } = {}) {
  const order = normalizeOrder(initialConfig.providerOrder, PROVIDERS);
  const initialOrder = [...order];
  const providers = Object.fromEntries(PROVIDERS.map(provider => [provider, initialConfig.providers?.[provider] !== false]));
  const changedProviders = new Set();
  const initialBarPosition = normalizeBarPosition(initialConfig.barPosition, "bottom");
  let barPosition = initialBarPosition;
  const initialSidebarWidth = normalizeSidebarWidth(initialConfig.sidebarWidth, DEFAULT_SIDEBAR_WIDTH);
  let sidebarWidth = initialSidebarWidth;
  let positionSelected = Math.max(0, BAR_POSITIONS.indexOf(barPosition));
  let activeTab = "providers";
  let positionTabVisited = false;
  const t = (english, korean) => language === "ko" ? korean : english;
  const positionLabel = pos => ({
    off: t("Off", "표시 안 함 (off)"),
    bottom: t("Bottom", "하단 (bottom)"),
    top: t("Top", "상단 (top)"),
    left: t("Left", "좌측 (left)"),
    right: t("Right", "우측 (right)")
  })[pos] || pos;
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing;
  let selected = 0;
  let drawnWidths = [];
  let finished = false;

  return new Promise((resolve, reject) => {
    const erase = () => {
      if (!drawnWidths.length) return;
      // Resizing reflows the previous frame before Node receives `resize`.
      // The cursor stays at column zero of its last logical line, so count
      // every physical row above it using the terminal's current width.
      const columns = Math.max(1, Number(output.columns) || 80);
      const rowsAbove = drawnWidths.slice(0, -1).reduce((rows, width) => rows + Math.max(1, Math.ceil(width / columns)), 0);
      cursorTo(output, 0);
      moveCursor(output, 0, -rowsAbove);
      clearScreenDown(output);
      drawnWidths = [];
    };

    const draw = () => {
      const availableWidth = Math.max(1, (Number(output.columns) || 80) - 1);
      const width = Math.min(64, availableWidth);
      const height = Number(output.rows) || 24;
      const fit = text => truncateMiddleVisible(text, width);
      const toolsTitle = t("Tools & display order", "표시 도구·순서");
      const posTitle = t("Bar position", "상태바 위치");
      const formatTabHeader = () => {
        const activeFirst = activeTab === "providers";
        const activeText = activeFirst ? toolsTitle : posTitle;
        const inactiveText = activeFirst ? posTitle : toolsTitle;
        const activeBadge = color ? `\x1b[1m▸ ${activeText}\x1b[0m` : `▸ ${activeText}`;
        const inactiveLabel = color ? `\x1b[2m${inactiveText}\x1b[0m` : inactiveText;
        const sep = color ? "\x1b[2m │ \x1b[0m" : " │ ";
        const tabbedTitle = activeFirst
          ? ` ${activeBadge}${sep}${inactiveLabel} `
          : ` ${inactiveLabel}${sep}${activeBadge} `;
        if (visibleWidth(tabbedTitle) <= width - 3) return tabbedTitle;
        const compactActive = truncateMiddleVisible(`▸ ${activeText}`, width - 5);
        return color ? ` \x1b[1m${compactActive}\x1b[0m ` : ` ${compactActive} `;
      };
      let lines;

      if (activeTab === "providers") {
        const arrows = t("↑↓ select · ←→ move", "↑↓ 선택 · ←→ 순서 이동");
        const toggle = t("Space show/hide", "Space 표시/숨김");
        const confirm = t("Enter save · Esc cancel", "Enter 저장 · Esc 취소");
        const tabHint = t("Tab switch", "Tab 전환");
        const fullHelp = `${arrows} · ${toggle} · ${confirm} · ${tabHint}`;
        const baseHelp = `${arrows} · ${toggle} · ${confirm}`;
        const compactHelp = t("↑↓ select · ←→ move · Space toggle · Enter save · Esc cancel · Tab", "↑↓ 선택 · ←→ 순서 · Space 표시 · Enter 저장 · Esc 취소 · Tab");
        const help = [fullHelp, baseHelp, compactHelp, "↑↓ · ←→ · Space · Enter · Esc · Tab"].find(text => visibleWidth(text) <= availableWidth)
          || truncateMiddleVisible("↑↓ ←→ Space Enter Esc Tab", availableWidth);
        const items = order.map((provider, index) => {
          const enabled = providers[provider];
          const text = `${index === selected ? "›" : " "} ${index + 1}. [${enabled ? "x" : " "}] ${providerLabel(provider)}`;
          const inside = truncateMiddleVisible(text, Math.max(1, width - 4));
          const pad = " ".repeat(Math.max(0, width - 4 - visibleWidth(inside)));
          const boxed = width >= 24 && height >= 10;
          if (!color) return boxed ? `│ ${inside}${pad} │` : text;
          const styled = index === selected
            ? (enabled ? `\x1b[1;94m${inside}\x1b[0m` : `\x1b[2;94m${inside}\x1b[0m`)
            : (enabled ? inside : `\x1b[2m${inside}\x1b[0m`);
          return boxed ? `│ ${styled}${pad} │` : styled;
        });
        const preview = order.filter(provider => providers[provider]).map(providerLabel).join(" → ") || t("All hidden", "모두 숨김");
        if (width >= 24 && height >= 10) {
          const title = formatTabHeader();
          lines = [
            `╭─${title}${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`,
            ...items,
            `╰${"─".repeat(width - 2)}╯`,
            fit(`${t("Preview", "미리보기")}: ${preview}`),
            help
          ];
        } else if (height >= 8) {
          lines = [fit(toolsTitle), ...items.map(fit), help];
        } else {
          lines = [fit(`${selected + 1}/${order.length} [${providers[order[selected]] ? "x" : " "}] ${providerLabel(order[selected])}`), help].slice(0, Math.max(1, height));
        }
      } else {
        const fullHelp = t("↑↓ select · Enter save · Esc cancel · Tab switch", "↑↓ 선택 · Enter 저장 · Esc 취소 · Tab 전환");
        const compactHelp = t("↑↓ select · Enter save · Esc cancel · Tab", "↑↓ 선택 · Enter 저장 · Esc 취소 · Tab");
        const help = [fullHelp, compactHelp, "↑↓ · Enter · Esc · Tab"].find(text => visibleWidth(text) <= availableWidth)
          || truncateMiddleVisible("↑↓ Enter Esc Tab", availableWidth);
        const items = BAR_POSITIONS.map((pos, index) => {
          const text = `${index === positionSelected ? "›" : " "} [${pos === barPosition ? "x" : " "}] ${positionLabel(pos)}`;
          const inside = truncateMiddleVisible(text, Math.max(1, width - 4));
          const pad = " ".repeat(Math.max(0, width - 4 - visibleWidth(inside)));
          const styled = index === positionSelected && color ? `\x1b[1;94m${inside}\x1b[0m` : inside;
          return width >= 24 && height >= 10 ? `│ ${styled}${pad} │` : styled;
        });
        const buildPositionMockup = () => {
          if (width < 28 || height < 16) return [];
          const frameW = Math.min(availableWidth, width);
          const padCell = (raw, w) => {
            const clipped = truncateMiddleVisible(raw, w);
            return clipped + " ".repeat(Math.max(0, w - visibleWidth(clipped)));
          };
          const border = s => color ? `\x1b[2m${s}\x1b[0m` : s;
          const v = border("│");
          if (barPosition === "off") {
            const innerW = Math.max(12, frameW - 2);
            const centerRow = (raw) => {
              const clipped = truncateMiddleVisible(raw, innerW);
              const len = visibleWidth(clipped);
              const l = Math.floor(Math.max(0, innerW - len) / 2);
              const r = Math.max(0, innerW - len - l);
              return `${v}${" ".repeat(l)}${clipped}${" ".repeat(r)}${v}`;
            };
            const hiddenNote = t("Status bar hidden", "상태바 표시 안 함");
            const top = border(`┌${"─".repeat(innerW)}┐`);
            const bottom = border(`└${"─".repeat(innerW)}┘`);
            return [
              top,
              `${v}${padCell(color ? "\x1b[2m $ codex\x1b[0m" : " $ codex", innerW)}${v}`,
              `${v}${" ".repeat(innerW)}${v}`,
              centerRow(color ? `\x1b[2m${hiddenNote}\x1b[0m` : hiddenNote),
              `${v}${" ".repeat(innerW)}${v}`,
              `${v}${" ".repeat(innerW)}${v}`,
              bottom
            ];
          }
          if (barPosition === "top" || barPosition === "bottom") {
            const innerW = Math.max(12, frameW - 2);
            const barRaw = color
              ? " \x1b[32mGemini 50%\x1b[0m \x1b[2m│\x1b[0m 5h 18:34 \x1b[2m│\x1b[0m 7d 74%"
              : " Gemini 50% │ 5h 18:34 │ 7d 74%";
            const barRow = `${v}${padCell(barRaw, innerW)}${v}`;
            const workRows = [
              `${v}${padCell(color ? "\x1b[2m $ codex\x1b[0m" : " $ codex", innerW)}${v}`,
              `${v}${" ".repeat(innerW)}${v}`,
              `${v}${" ".repeat(innerW)}${v}`
            ];
            const top = border(`┌${"─".repeat(innerW)}┐`);
            const mid = border(`├${"─".repeat(innerW)}┤`);
            const bottom = border(`└${"─".repeat(innerW)}┘`);
            return barPosition === "top"
              ? [top, barRow, mid, ...workRows, bottom]
              : [top, ...workRows, mid, barRow, bottom];
          }
          const sideW = 5;
          const workW = Math.max(8, frameW - sideW - 3);
          const centerCell = (raw, w) => {
            const clipped = truncateMiddleVisible(raw, w);
            const len = visibleWidth(clipped);
            const l = Math.floor(Math.max(0, w - len) / 2);
            const r = Math.max(0, w - len - l);
            return `${" ".repeat(l)}${clipped}${" ".repeat(r)}`;
          };
          const gRail = color ? "\x1b[90m│\x1b[0m" : "│";
          const gPart = color ? "\x1b[32m▄\x1b[0m" : "▄";
          const gFull = color ? "\x1b[32m█\x1b[0m" : "█";
          const mockSideRows = [
            centerCell(color ? "\x1b[1;38;2;96;165;250mAGY\x1b[0m" : "AGY", sideW),
            centerCell(gRail, sideW),
            centerCell(gPart, sideW),
            centerCell(gFull, sideW),
            centerCell(color ? "\x1b[1;32m50%\x1b[0m" : "50%", sideW),
            centerCell(color ? "\x1b[90m5h\x1b[0m" : "5h", sideW),
            centerCell(color ? "\x1b[37m18:34\x1b[0m" : "18:34", sideW),
            centerCell(color ? "\x1b[90m7d\x1b[0m" : "7d", sideW),
            centerCell(color ? "\x1b[37m74%\x1b[0m" : "74%", sideW)
          ];
          const mockWorkRows = mockSideRows.map((_, idx) => (
            idx === 0
              ? padCell(color ? "\x1b[2m $ codex\x1b[0m" : " $ codex", workW)
              : " ".repeat(workW)
          ));
          const isLeft = barPosition === "left";
          const top = isLeft
            ? border(`┌${"─".repeat(sideW)}┬${"─".repeat(workW)}┐`)
            : border(`┌${"─".repeat(workW)}┬${"─".repeat(sideW)}┐`);
          const bottom = isLeft
            ? border(`└${"─".repeat(sideW)}┴${"─".repeat(workW)}┘`)
            : border(`└${"─".repeat(workW)}┴${"─".repeat(sideW)}┘`);
          const body = mockSideRows.map((sideCell, idx) => (
            isLeft
              ? `${v}${sideCell}${v}${mockWorkRows[idx]}${v}`
              : `${v}${mockWorkRows[idx]}${v}${sideCell}${v}`
          ));
          return [top, ...body, bottom];
        };
        if (width >= 24 && height >= 10) {
          const title = formatTabHeader();
          lines = [
            `╭─${title}${"─".repeat(Math.max(0, width - 3 - visibleWidth(title)))}╮`,
            ...items,
            `╰${"─".repeat(width - 2)}╯`,
            ...buildPositionMockup(),
            help
          ];
        } else if (height >= 8) {
          lines = [fit(posTitle), ...items.map(fit), help];
        } else {
          lines = [fit(`${positionSelected + 1}/${BAR_POSITIONS.length} [${barPosition}] ${positionLabel(barPosition)}`), help].slice(0, Math.max(1, height));
        }
      }
      const columns = Math.max(1, Number(output.columns) || 80);
      const rowsAbove = drawnWidths.length
        ? drawnWidths.slice(0, -1).reduce((rows, w) => rows + Math.max(1, Math.ceil(w / columns)), 0)
        : 0;
      const moveUp = drawnWidths.length ? `\r${rowsAbove > 0 ? `\x1b[${rowsAbove}A` : ""}` : "";
      const body = lines.map(line => `${line}\x1b[K`).join("\r\n");
      output.write(`\x1b[?2026h${moveUp}${body}\x1b[J\r\x1b[?2026l`);
      drawnWidths = lines.map(visibleWidth);
    };

    const finish = (value, error) => {
      if (finished) return;
      finished = true;
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      output.removeListener("resize", onResize);
      process.removeListener("SIGINT", onInterrupt);
      process.removeListener("SIGTERM", onTerminate);
      process.removeListener("SIGHUP", onHangup);
      try { input.setRawMode(wasRaw); } catch { /* The terminal may have closed. */ }
      if (!wasFlowing) input.pause();
      try { erase(); output.write("\x1b[?25h"); } catch { /* Restore input even after output failure. */ }
      if (error) reject(error);
      else resolve(value);
    };
    const onEnd = () => finish(null);
    const onError = error => finish(null, error);
    const onResize = () => { try { draw(); } catch (error) { finish(null, error); } };
    const onInterrupt = () => { process.exitCode = 130; finish(null); };
    const onTerminate = () => { process.exitCode = 143; finish(null); };
    const onHangup = () => { process.exitCode = 129; finish(null); };
    const onKey = (_text, key = {}) => {
      if (key.name === "escape") return finish(null);
      if (key.ctrl && key.name === "c") return onInterrupt();
      if (key.name === "return" || key.name === "enter") return finish({
        providerOrder: [...order],
        orderChanged: !isDeepStrictEqual(order, initialOrder),
        providerChanges: Object.fromEntries([...changedProviders].map(provider => [provider, providers[provider]])),
        barPosition,
        barPositionChanged: barPosition !== initialBarPosition,
        positionTabVisited,
        sidebarWidth,
        sidebarWidthChanged: sidebarWidth !== initialSidebarWidth
      });
      if (key.name === "tab" || _text === "\t") {
        activeTab = activeTab === "providers" ? "position" : "providers";
        if (activeTab === "position") positionTabVisited = true;
        onResize();
        return;
      }
      if (activeTab === "position") {
        if (key.name === "up" || key.name === "left") {
          positionSelected = (positionSelected - 1 + BAR_POSITIONS.length) % BAR_POSITIONS.length;
          barPosition = BAR_POSITIONS[positionSelected];
        } else if (key.name === "down" || key.name === "right") {
          positionSelected = (positionSelected + 1) % BAR_POSITIONS.length;
          barPosition = BAR_POSITIONS[positionSelected];
        } else if ((key.name === "space" || _text === " ") && !key.ctrl && !key.meta) {
          barPosition = BAR_POSITIONS[positionSelected];
        } else return;
        onResize();
        return;
      }
      if ((key.name === "space" || _text === " ") && !key.ctrl && !key.meta) {
        const provider = order[selected];
        providers[provider] = !providers[provider];
        changedProviders.add(provider);
      }
      else if (key.name === "up") selected = Math.max(0, selected - 1);
      else if (key.name === "down") selected = Math.min(order.length - 1, selected + 1);
      else if (key.name === "left" || key.name === "right") {
        const target = selected + (key.name === "left" ? -1 : 1);
        if (target < 0 || target >= order.length) return;
        [order[selected], order[target]] = [order[target], order[selected]];
        selected = target;
      } else return;
      onResize();
    };

    try {
      emitKeypressEvents(input);
      input.on("keypress", onKey);
      input.once("end", onEnd);
      input.once("error", onError);
      output.on("resize", onResize);
      process.on("SIGINT", onInterrupt);
      process.on("SIGTERM", onTerminate);
      process.on("SIGHUP", onHangup);
      input.setRawMode(true);
      input.resume();
      output.write("\x1b[?25l");
      draw();
    } catch (error) { finish(null, error); }
  });
}
