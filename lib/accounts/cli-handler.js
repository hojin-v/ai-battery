import { spawn } from "node:child_process";
import { cliError, cliLanguage, cliText } from "../core/cli-help.js";
import { messageText } from "../core/cli-messages.js";
import { normalizeAccountProvider } from "./service.js";
import { canPickAccount, pickAccountInteractive } from "./picker.js";
import { renderAccountsTable, renderAccountsUsageGroups } from "./render.js";

function parseAccountArgs(command, argv) {
  const opts = {
    provider: "antigravity",
    subcommand: "",
    positionals: [],
    json: false,
    login: false,
    activate: null,
    refresh: false,
    all: false,
    reload: true,
    best: false,
    next: false,
    clear: false,
    color: Boolean(process.stdout.isTTY) && !Object.hasOwn(process.env, "NO_COLOR")
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      opts.json = true;
      opts.color = false;
    } else if (arg === "--login") {
      opts.login = true;
    } else if (arg === "--activate") {
      opts.activate = true;
    } else if (arg === "--no-activate") {
      opts.activate = false;
    } else if (arg === "--refresh") {
      opts.refresh = true;
    } else if (arg === "--all") {
      opts.all = true;
    } else if (arg === "--no-reload") {
      opts.reload = false;
    } else if (arg === "--reload") {
      opts.reload = true;
    } else if (arg === "--best") {
      opts.best = true;
    } else if (arg === "--next") {
      opts.next = true;
    } else if (arg === "--clear") {
      opts.clear = true;
    } else if (arg === "--no-color") {
      opts.color = false;
    } else if (arg === "--ansi") {
      opts.color = true;
    } else if (arg === "-p" || arg === "--provider") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw cliError(`${arg} requires a value.`, `${arg} 뒤에 값을 입력하세요.`, "acc");
      }
      opts.provider = normalizeAccountProvider(value);
      i += 1;
    } else if (arg.startsWith("-") && arg !== "-") {
      throw cliError(`Unknown option: ${arg}.`, `알 수 없는 옵션: ${arg}.`, "acc");
    } else if (!opts.subcommand) {
      opts.subcommand = arg;
    } else {
      opts.positionals.push(arg);
    }
  }

  return opts;
}

function scheduleDelayedSigterm(pid, delayMs = 200) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return;
  try {
    const child = spawn(process.execPath, ["-e", `setTimeout(()=>{try{process.kill(${num},"SIGTERM")}catch{}},${Math.max(50, delayMs)});`], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.unref();
  } catch {}
}

function executeSwitch(accountService, target, opts) {
  const inSession = String(process.env.AI_BATTERY_AGY_SESSION || "").trim();
  if (inSession && opts.reload) {
    const result = accountService.switchAccount(target, {
      provider: opts.provider,
      reload: true,
      allSessions: true,
      deferSessionId: inSession,
      signalNow: true
    });
    const deferred = (result.reload?.sessions || []).find(item => item.deferred && item.childPid > 0);
    if (deferred) {
      scheduleDelayedSigterm(deferred.childPid, 200);
      result.reload.signaled = (result.reload.signaled || 0) + 1;
    }
    return result;
  }
  return accountService.switchAccount(target, { provider: opts.provider, reload: opts.reload });
}

function formatSwitchMessage(result, language) {
  const ko = language === "ko";
  const base = ko
    ? `Gemini 계정을 전환했습니다: ${result.account.label}`
    : `Switched Gemini account to ${result.account.label}`;
  const signaled = Number(result.reload?.signaled) || 0;
  if (signaled > 1) {
    return ko
      ? `${base}\n실행 중인 agy 세션 ${signaled}개에 자동 재연결을 요청했습니다.`
      : `${base}\nSignaled ${signaled} active agy sessions to reconnect.`;
  }
  if (signaled === 1) {
    return ko
      ? `${base}\n실행 중인 agy 세션에 자동 재연결을 요청했습니다.`
      : `${base}\nSignaled active agy session to reconnect.`;
  }
  return base;
}

export async function runAccountCli({ command, rest, accountService }) {
  const language = cliLanguage();
  const opts = parseAccountArgs(command, rest);
  const envCols = Number(process.env.AI_BATTERY_COLUMNS || process.env.COLUMNS) || 0;
  const ttyCols = Number(process.stdout.columns || process.stderr.columns) || 0;
  const defaultCols = process.stdout.isTTY ? 100 : 88;
  const width = Math.max(40, Math.min(120, ttyCols || envCols || defaultCols));
  const sub = String(opts.subcommand || "").toLowerCase();

  // Default interactive picker (or list when non-TTY / --json)
  if (!sub) {
    if (opts.refresh) {
      await accountService.refreshAccountsAsync({ provider: opts.provider, force: true });
    }
    if (opts.json || !canPickAccount()) {
      const listing = accountService.listAccounts({ provider: opts.provider, refresh: false });
      if (opts.json) {
        console.log(JSON.stringify({ ...listing, language }, null, 2));
      } else {
        console.log(renderAccountsTable(listing.accounts, { width, color: opts.color, language }));
      }
      return;
    }
    const picked = await pickAccountInteractive({
      loadAccounts: () => accountService.listAccounts({ provider: opts.provider, refresh: false }),
      onRefresh: () => accountService.refreshAccountsAsync({ provider: opts.provider, force: true }),
      onMove: (account, dir) => accountService.moveAccount(account.id, dir, { provider: opts.provider }),
      onSwitch: (account) => executeSwitch(accountService, account.id, opts),
      language,
      color: opts.color
    });
    if (picked?.action === "switch" && picked.result) {
      console.log(formatSwitchMessage(picked.result, language));
    }
    return;
  }

  if (sub === "list" || sub === "ls") {
    if (opts.refresh) {
      await accountService.refreshAccountsAsync({ provider: opts.provider, force: true });
    }
    const listing = accountService.listAccounts({ provider: opts.provider, refresh: false });
    if (opts.json) {
      console.log(JSON.stringify({ ...listing, language }, null, 2));
    } else {
      console.log(renderAccountsTable(listing.accounts, { width, color: opts.color, language }));
    }
    return;
  }

  if (sub === "usage") {
    if (opts.refresh) {
      await accountService.refreshAccountsAsync({ provider: opts.provider, force: true });
    }
    const listing = accountService.listAccounts({ provider: opts.provider, refresh: false });
    const rows = opts.all || !opts.positionals.length
      ? listing.accounts
      : listing.accounts.filter(item =>
        String(item.number) === opts.positionals[0]
        || item.id === opts.positionals[0]
        || item.alias.toLowerCase() === opts.positionals[0].toLowerCase()
        || item.email.toLowerCase() === opts.positionals[0].toLowerCase()
      );
    if (opts.json) {
      console.log(JSON.stringify({ provider: listing.provider, accounts: rows }, null, 2));
    } else {
      console.log(renderAccountsUsageGroups(rows, { width, color: opts.color, language }));
    }
    return;
  }

  if (sub === "add") {
    const alias = opts.positionals[0] || "";
    const useLogin = opts.login;
    if (useLogin && !opts.json) {
      console.log(language === "ko"
        ? "새 Gemini 계정 로그인 화면을 준비 중입니다. 잠시만 기다려 주세요...\n(agy 로그인 화면이 열리면 안내에 따라 브라우저에서 로그인을 완료하세요. 완료 시 자동 저장됩니다.)"
        : "Preparing Gemini account sign-in... Please wait a moment.\n(Follow the prompt once agy opens to sign in via your browser; it will save automatically.)");
    }
    const result = useLogin
      ? await accountService.loginNewAccount({ provider: opts.provider, alias, activate: opts.activate, refresh: true })
      : accountService.addCurrentAccount({ provider: opts.provider, alias, refresh: opts.refresh });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const verb = result.updated
        ? cliText("Updated", "업데이트했습니다")
        : cliText("Saved", "저장했습니다");
      console.log(language === "ko"
        ? `Gemini 계정을 ${verb}: ${result.account.label}`
        : `${verb} Gemini account: ${result.account.label}`);
    }
    return;
  }

  if (sub === "use") {
    const target = opts.best ? "best" : opts.next ? "next" : (opts.positionals[0] || "");
    if (!target) {
      if (!opts.json && canPickAccount()) {
        if (opts.refresh) await accountService.refreshAccountsAsync({ provider: opts.provider, force: true });
        const picked = await pickAccountInteractive({
          loadAccounts: () => accountService.listAccounts({ provider: opts.provider, refresh: false }),
          onRefresh: () => accountService.refreshAccountsAsync({ provider: opts.provider, force: true }),
          onMove: (account, dir) => accountService.moveAccount(account.id, dir, { provider: opts.provider }),
          onSwitch: (account) => executeSwitch(accountService, account.id, opts),
          language,
          color: opts.color
        });
        if (picked?.action === "switch" && picked.result) {
          console.log(formatSwitchMessage(picked.result, language));
        }
        return;
      }
      throw cliError("Specify an account (#, alias, email, best, next, or -).", "전환할 계정(번호, 별칭, 이메일, best, next, -)을 입력하세요.", "acc");
    }
    const result = executeSwitch(accountService, target, opts);
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(formatSwitchMessage(result, language));
    }
    return;
  }

  if (sub === "refresh") {
    const query = opts.all ? "" : (opts.positionals[0] || "");
    const refreshed = await accountService.refreshAccountsAsync({ provider: opts.provider, query, force: true });
    if (opts.json) {
      console.log(JSON.stringify(refreshed, null, 2));
    } else {
      console.log(renderAccountsTable(refreshed.accounts, { width, color: opts.color, language }));
      const failed = refreshed.results.filter(item => !item.ok);
      if (failed.length) {
        console.error(language === "ko"
          ? `일부 계정(${failed.length}개) 사용량 조회 실패: ${failed.map(f => `${f.label} (${messageText(f.error)})`).join(", ")}`
          : `Failed to refresh ${failed.length} account(s): ${failed.map(f => `${f.label} (${messageText(f.error)})`).join(", ")}`);
      }
    }
    return;
  }

  if (sub === "move") {
    const [query, pos] = opts.positionals;
    if (!query || !pos) {
      throw cliError("Usage: ai-battery acc move <query> <up|down|position>", "사용법: ai-battery acc move <계정> <up|down|번호>", "acc");
    }
    const moved = accountService.moveAccount(query, pos, { provider: opts.provider });
    if (opts.json) {
      console.log(JSON.stringify(moved, null, 2));
    } else {
      console.log(renderAccountsTable(moved.accounts, { width, color: opts.color, language }));
    }
    return;
  }

  if (sub === "rename") {
    const [query, rawAlias] = opts.positionals;
    const nextAlias = opts.clear ? "" : rawAlias;
    if (!query || nextAlias === undefined) {
      throw cliError("Usage: ai-battery acc rename <account> <alias|--clear>", "사용법: ai-battery acc rename <계정> <별칭|--clear>", "acc");
    }
    const result = accountService.renameAccount(query, nextAlias, { provider: opts.provider });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(result.alias
        ? (language === "ko" ? `계정 별칭을 변경했습니다: ${result.label}` : `Renamed account to ${result.label}`)
        : (language === "ko" ? `계정 별칭을 제거했습니다: ${result.label}` : `Cleared account alias: ${result.label}`));
    }
    return;
  }

  if (sub === "remove" || sub === "rm") {
    const query = opts.positionals[0];
    if (!query) {
      throw cliError("Usage: ai-battery acc remove <query>", "사용법: ai-battery acc remove <계정>", "acc");
    }
    const result = accountService.removeAccount(query, { provider: opts.provider });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(language === "ko"
        ? `저장된 계정을 삭제했습니다: ${result.removed.label}`
        : `Removed stored account: ${result.removed.label}`);
    }
    return;
  }

  throw cliError(`Unknown acc subcommand: ${sub}.`, `알 수 없는 계정 하위 명령: ${sub}.`, "acc");
}
