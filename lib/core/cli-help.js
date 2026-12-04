import { systemUiLocale } from "../platforms/ui-language.js";
import { normalizeLanguage, readConfiguredLanguage } from "./display-config.js";
import { visibleWidth } from "./terminal.js";

// Honor language preferences: explicit env override > saved `ai-battery lang` > locale/OS UI.
export function cliLanguage(env = process.env, defaultLocale) {
  const envLang = normalizeLanguage(env.AI_BATTERY_LANG, null);
  if (envLang === "ko" || envLang === "en") return envLang;
  const explicitLanguage = Boolean(env.LANGUAGE?.trim());
  if (!explicitLanguage) {
    const configured = readConfiguredLanguage(env);
    if (configured === "ko" || configured === "en") return configured;
  }
  const languages = explicitLanguage
    ? env.LANGUAGE.split(":")
    : [env.LC_ALL || env.LC_MESSAGES || env.LANG || defaultLocale || systemUiLocale()];
  for (const language of languages) {
    const base = language.trim().toLowerCase().split(/[_@.\-]/)[0];
    if (base === "ko") return "ko";
    if (base === "en") return "en";
    if (["c", "posix"].includes(base)) {
      const locale = explicitLanguage ? "en" : defaultLocale || systemUiLocale();
      return /^ko(?:[_@.\-]|$)/i.test(locale) ? "ko" : "en";
    }
  }
  return "en";
}

export function cliText(english, korean) {
  return cliLanguage() === "ko" ? korean : english;
}

export function cliError(english, korean, command = "") {
  const help = `ai-battery${command ? ` ${command}` : ""} --help`;
  return new Error(`${cliText(english, korean)} ${cliText(`Run ${help}.`, `${help}를 실행하세요.`)}`);
}

export function invalidChoice(option, choices, command = "") {
  const label = option === "target" ? "대상" : option === "subcommand" ? "하위 명령" : option;
  return cliError(`${option} must be one of: ${choices}.`, `${label} 값은 ${choices} 중에서 선택하세요.`, command);
}

export function requiredValue(argv, index, command = "") {
  const value = argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw cliError(`${argv[index]} requires a value.`, `${argv[index]} 뒤에 값을 입력하세요.`, command);
  }
  return value;
}

export function helpText(command = "", { env = process.env, platform = process.platform } = {}) {
  const language = cliLanguage(env);
  const t = (english, korean) => language === "ko" ? korean : english;
  const rows = (items) => {
    const width = Math.max(...items.map(([label]) => visibleWidth(label))) + 2;
    return items.map(([label, english, korean]) => `  ${label}${" ".repeat(Math.max(1, width - visibleWidth(label)))}${t(english, korean)}`).join("\n");
  };
  const usage = (syntax) => `${t("Usage", "사용법")}: ai-battery ${syntax.replace("[command]", t("[command]", "[명령]")).replace("[options]", t("[options]", "[옵션]"))}`;
  const options = (items) => `${t("Options", "옵션")}:\n${rows(items)}`;
  const examples = (lines) => `${t("Examples", "예시")}:\n${lines.map((line) => `  ${line}`).join("\n")}`;
  const json = ["--json", "Print JSON", "JSON으로 출력"];
  const providers = ["-p, --provider all|codex|claude|gemini", "Provider to show (default: all)", "표시할 도구 (기본: all)"];
  const colorOptions = [
    ["--ansi", "Use ANSI colors", "ANSI 색상 사용"],
    ["--muted", "Use muted colors", "차분한 색상 사용"],
    ["--no-color", "Disable colors", "색상 끄기"]
  ];
  const barWidth = ["--bar-width N", "Battery bar width (default: 10)", "배터리 바 너비 (기본: 10)"];
  const leftPadding = ["--left-padding N", "Add N spaces on the left", "왼쪽 여백 N칸"];
  const showPaths = ["--show-paths", "Include source log paths", "원본 로그 경로 표시"];
  const displayOptions = [
    providers,
    ["-w, --watch [seconds]", "Refresh periodically (default: 10s)", "주기적으로 갱신 (기본: 10초)"],
    json,
    ...colorOptions,
    barWidth,
    ["--max-width N", "Limit output width to N columns", "출력 너비를 N칸으로 제한"],
    leftPadding,
    ["--active-provider codex|claude|gemini", "Highlight the active tool", "사용 중인 도구 강조"],
    showPaths,
    ["--tmux", "Use tmux status bar colors", "tmux 상태 표시줄 색상 사용"]
  ];
  const headerOptions = [
    ["--no-header", "Hide the statusline header", "상태 표시줄 헤더 숨기기"],
    ["--usage-row", "Always show the usage row", "사용량 행 항상 표시"],
    ["--no-usage-row", "Hide the duplicate usage row", "중복 사용량 행 숨기기"]
  ];
  const resetNote = t(
    "Restores integrations and cleans generated files. The npm package stays installed.\nRemove the package: npm uninstall -g ai-battery",
    "연동 설정을 복원하고 생성 파일을 정리합니다. npm 패키지는 유지됩니다.\n패키지 삭제: npm uninstall -g ai-battery"
  );
  if (command === "watch") {
    return [usage("--watch [seconds] [options]"), t("Keep Codex and Claude Code usage visible in the terminal.", "터미널에서 Codex와 Claude Code 사용량을 계속 표시합니다."), options(displayOptions), examples(["ai-battery -w", "ai-battery -p codex -w 5"])].join("\n\n");
  }
  if (command === "setup" || command === "install-claude-statusline") {
    const legacy = command === "install-claude-statusline";
    return [
      usage(legacy ? `${command} [--force]` : "setup [codex|claude|gemini|tmux|split|all] [options]"),
      legacy ? t("Configure Claude Code's usage status line.", "Claude Code 상태 표시줄에 사용량을 연결합니다.")
        : t("Configure all tools, including Codex's built-in first row. Specify a tool for individual setup; tmux is separate.", "기본적으로 모든 도구와 Codex 내장 첫 행을 설정합니다. 도구를 지정하면 해당 도구만 설정하며 tmux는 별도로 지정합니다."),
      options([
        ["--force", "Replace an existing hook with a restorable backup", "기존 상태 표시줄을 백업 후 교체"],
        ...(!legacy ? [
          ["--wrap-codex", "Enable Codex terminal display (default)", "Codex 터미널 표시 연결 (기본)"],
          ["--no-wrap-codex", "Skip only the Codex wrapper, keeping first-row setup", "Codex wrapper만 생략 (첫 행은 설정)"]
        ] : []),
        ...headerOptions,
        ["--provider-order LIST", "Tool order, comma separated", "도구 표시 순서 (쉼표로 구분)"],
        json
      ]),
      legacy ? t("Restore settings: ai-battery reset claude", "설정 복원: ai-battery reset claude")
        : t("Previous settings are saved for restore. Gemini aliases: antigravity, agy.\nRestore settings: ai-battery reset", "이전 설정은 복구용으로 저장합니다. gemini 호환 이름: antigravity, agy.\n설정 복원: ai-battery reset"),
      examples(legacy ? [`ai-battery ${command}`] : ["ai-battery setup", "ai-battery setup gemini", "ai-battery setup tmux"])
    ].join("\n\n");
  }
  if (command === "uninstall-claude-statusline") {
    return [usage(`${command} [--json]`), t("Remove AI Battery's Claude status line and restore the previous one.", "AI Battery의 Claude 상태 표시줄을 해제하고 이전 설정을 복원합니다."),
      options([json]), t("Also available as: ai-battery reset claude", "같은 작업: ai-battery reset claude")].join("\n\n");
  }
  if (["reset", "teardown", "uninstall"].includes(command)) {
    const syntax = `${command} [codex|claude|gemini|hud|tmux|split|all]`;
    const body = command === "uninstall"
      ? t(
        "Restores integrations, purges saved multi-account data while keeping your active agy login intact, and cleans generated files.\nRemove the package: npm uninstall -g ai-battery",
        "연동 설정을 복원하고 생성 파일과 다중 계정 저장소를 모두 정리합니다. 현재 활성 agy 로그인은 그대로 유지됩니다.\n패키지 삭제: npm uninstall -g ai-battery"
      )
      : t(
        "Restores integrations and cleans caches while preserving saved multi-account backups (pass --force or run `ai-battery uninstall` to purge accounts). The npm package stays installed.\nRemove the package: npm uninstall -g ai-battery",
        "연동 설정을 복원하고 캐시를 정리합니다. 저장된 다중 계정 백업은 유지됩니다(계정까지 정리하려면 --force 또는 `ai-battery uninstall`). npm 패키지는 유지됩니다.\n패키지 삭제: npm uninstall -g ai-battery"
      );
    return [usage(syntax), body, options([
      json,
      ["--force", "Also purge saved multi-account vault (keeps active agy login)", "저장된 다중 계정 볼트도 함께 삭제 (현재 활성 agy 로그인 유지)"],
      ["--silent", "Hide completion messages", "완료 메시지 숨기기"]
    ]),
      t("Also accepts target `acc` (accounts). Compatibility aliases: reset settings, reset config, teardown", "대상으로 `acc`(계정)도 지정할 수 있습니다. 호환 명령: reset settings, reset config, teardown"),
      examples(["ai-battery reset", "ai-battery reset claude", "ai-battery uninstall"])].join("\n\n");
  }
  if (command === "on" || command === "off") {
    return [usage(`${command} [codex|claude|gemini|all]`), command === "on"
      ? t("Show the selected tools (default: all).", "선택한 도구의 사용량을 표시합니다. 기본 대상은 all입니다.")
      : t("Hide the selected tools (default: all).", "선택한 도구의 사용량을 숨깁니다. 기본 대상은 all입니다."),
    options([json]), t("Changes visibility only. Configure terminal integration with ai-battery setup.", "표시 설정만 변경합니다. 터미널 연결: ai-battery setup"), examples([`ai-battery ${command} codex`])].join("\n\n");
  }
  if (command === "config") {
    return [usage("config [options]"), t("Choose visible tools and their order in the inline editor shared by TUI and HUD.", "인라인 설정창에서 TUI와 HUD에 표시할 도구와 순서를 함께 설정합니다."),
      t("↑↓ select · ←→ reorder · Space show/hide · Enter save · Esc cancel", "↑↓ 선택 · ←→ 순서 이동 · Space 표시/숨김 · Enter 저장 · Esc 취소"),
      options([
        ["--provider-order LIST", "Set order directly, comma separated", "순서를 명령으로 지정 (쉼표로 구분)"],
        ["--position EDGE", "Set bar placement: off, bottom, top, left, right", "상태바 위치 설정: off, bottom, top, left, right"],
        json
      ]),
      examples(["ai-battery config", "ai-battery config --provider-order antigravity,codex,claude"])].join("\n\n");
  }
  if (command === "doctor") {
    return [usage("doctor [--json]"), t("Check installation, integrations and available updates.", "설치 상태, 연동 설정, 업데이트를 확인합니다."), options([json])].join("\n\n");
  }
  if (command === "capture-claude" || command === "capture-antigravity") {
    return [usage(`${command} [options]`), t("Read statusLine JSON from stdin and update the usage cache.", "표준 입력으로 상태 표시줄 JSON을 받아 사용량 캐시를 갱신합니다."),
      options([providers, ...colorOptions, barWidth, leftPadding, showPaths, ...headerOptions,
        ...(platform === "win32" && command === "capture-claude" ? [["--attach-hud", "Attach the Windows terminal HUD", "Windows 터미널에 HUD 연결"]] : []),
        ["--silent", "Update the cache without output", "출력 없이 캐시 갱신"]])].join("\n\n");
  }
  if (command === "split" || command === "bar") {
    if (command === "bar") {
      return [
        usage("bar [--interval seconds]"),
        t("Internal Windows Terminal profile entry for the shared bottom bar.", "Windows Terminal 하단 통합 바 전용 프로필 내부 명령입니다."),
        t("Manage mode with: ai-battery split --help", "모드 변경 및 확인: ai-battery split --help")
      ].join("\n\n");
    }
    return [
      usage("split [status|on|manual|off|bottom|top|left|right] [options]"),
      t("Manage the Windows Terminal split-pane shared usage bar. Automatic after setup.", "Windows Terminal 분할 화면 통합 바를 관리합니다. setup 후 기본 자동 동작합니다."),
      `${t("Commands", "명령")}:\n${rows([
        ["status", "Show current mode, position and readiness (default)", "현재 모드·위치·준비 상태 확인 (기본)"],
        ["on, auto", "Auto-attach with 2+ AI panes (default)", "AI pane 2개 이상일 때 자동 표시 (기본)"],
        ["manual", "Disable auto-attach; attach via Ctrl+Shift+P", "자동 표시 끄기 · Ctrl+Shift+P로 수동 표시"],
        ["off", "Disable shared bar; each pane keeps its own row", "통합 바 끄기 · 각 pane 개별 표시"],
        ["bottom|top|left|right", "Choose shared bar placement edge", "통합 바 배치 위치 설정 (하·상·좌·우)"]
      ])}`,
      options([json]),
      examples(["ai-battery split", "ai-battery split top", "ai-battery split right", "ai-battery split manual"])
    ].join("\n\n");
  }
  if (command === "lang") {
    return [
      usage("lang [auto|ko|en] [options]"),
      t("Show or set the display language shared by CLI, TUI, and HUD.", "CLI·TUI·HUD에서 공통으로 사용할 표시 언어를 확인하거나 설정합니다."),
      `${t("Values", "설정 값")}:\n${rows([
        ["auto", "Follow system/terminal locale (default)", "시스템·터미널 언어 자동 감지 (기본)"],
        ["ko", "Always use Korean", "항상 한국어 사용"],
        ["en", "Always use English", "항상 영어 사용"]
      ])}`,
      options([json]),
      examples(["ai-battery lang", "ai-battery lang ko", "ai-battery lang en", "ai-battery lang auto"])
    ].join("\n\n");
  }
  if (["acc", "account", "accounts"].includes(command)) {
    return [
      usage("acc [list|add|use|refresh|usage|move|rename|remove] [options]"),
      t("Manage multiple accounts, compare 5h/weekly quotas and reset times, and switch active sessions.", "여러 계정을 미리 등록해 5h·주간 잔량과 리셋 시각을 비교하고 즉시 전환합니다."),
      `${t("Commands", "명령")}:\n${rows([
        [t("(default)", "(생략)"), "Open interactive account picker", "대화형 계정 선택기 열기"],
        ["list", "Show registered accounts with quota and reset times", "등록된 계정과 5h·주간 잔량·리셋 시각 표시"],
        [t("add [alias]", "add [별칭]"), "Save active login or sign in to a new account (--login)", "현재 로그인 저장 또는 새 계정 로그인 추가 (--login)"],
        [t("use <account>", "use <계정>"), "Switch account by #, alias, email, best, next, or -", "번호·별칭·이메일·best·next·-로 계정 전환"],
        [t("refresh [account]", "refresh [계정]"), "Refresh official quota usage (all if omitted)", "공식 사용량 새로고침 (대상 생략 시 전체)"],
        [t("usage [account]", "usage [계정]"), "Show grouped model quotas per account", "계정별 모델 그룹 사용량 상세 표시"],
        [t("move <account> <up|down|N>", "move <계정> <up|down|번호>"), "Reorder accounts for TUI and HUD", "TUI·HUD 표시 순서 변경"],
        [t("rename <account> <alias>", "rename <계정> <별칭>"), "Set or clear (--clear) an account alias", "계정 별칭 설정·변경 (--clear로 제거)"],
        [t("remove <account>", "remove <계정>"), "Remove a saved account snapshot", "저장된 계정 스냅샷 삭제"]
      ])}`,
      options([
        ["-p, --provider gemini", "Target provider (currently gemini/agy)", "대상 도구 (현재 gemini/agy 지원)"],
        ["--login", "Sign in to a new account via official agy login (add)", "공식 agy 로그인으로 새 계정 추가 (add 전용)"],
        ["--activate / --no-activate", "Control active switch after add --login", "새 계정 추가 직후 활성 계정 전환 여부 지정 (add --login)"],
        ["--refresh", "Fetch fresh quota before displaying", "표시 전 최신 사용량 조회"],
        ["--best / --next", "Pick healthiest or next account (use)", "잔량 최적 / 다음 계정 선택 (use 전용)"],
        ["--clear", "Remove an account alias (rename)", "계정 별칭 제거 (rename 전용)"],
        ["--no-reload", "Switch credentials without reloading active agy session", "실행 중인 agy 세션을 재연결하지 않고 자격증명만 교체"],
        ["--all", "Include all accounts (for usage/refresh)", "전체 계정 대상 (usage/refresh)"],
        json
      ]),
      t(
        "Inside agy: prefix the same command with `!` (e.g. `!ai-battery acc`, `!ai-battery acc use 2`).",
        "agy 내부: 동일한 명령 앞에 `!`만 붙여 실행 (예: `!ai-battery acc`, `!ai-battery acc use 2`)"
      ),
      examples(["ai-battery acc", "ai-battery acc list", "ai-battery acc add main", "ai-battery acc add sub1 --login", "ai-battery acc use 2", "ai-battery acc use best"])
    ].join("\n\n");
  }
  if (command === "hud") {
    const isDesktop = ["darwin", "linux"].includes(platform);
    return [usage(isDesktop ? "hud [start|stop|status|rail] [options]" : "hud [start|stop|status|icon|rail|stack] [options]"),
      t("Desktop usage display for Linux, macOS, Windows and WSL.", "Linux·macOS·Windows·WSL용 데스크톱 사용량 표시입니다."),
      `${t("Commands", "명령")}:\n${rows([
        ["start", "Start the display (default)", "사용량 표시 시작 (기본)"],
        ["stop", "Stop the display", "사용량 표시 종료"],
        ["status", "Show display status", "실행 상태 확인"],
        ["autostart on|off|status", "Manage login startup", "로그인 시 자동 실행 관리"],
        ...(isDesktop
          ? [["rail", "Show the floating vertical rail panel", "세로 레일 패널 표시"]]
          : [
            ["icon", "Show the horizontal icon panel (default)", "가로 아이콘 패널 표시 (기본)"],
            ["rail", "Show the floating vertical rail panel", "세로 레일 패널 표시"],
            ["stack", "Show the stacked detail panel", "스택 상세 패널 표시"]
          ])
      ])}`,
      options(isDesktop ? [
        ["light|dark, black|white", "Panel/rail text color (default: white)", "패널·레일 글자색 선택 (기본: white)"],
        ["--scale factor", "Rail size scale (0.5..3.0, small|large|xl)", "레일 크기 배율 (0.5..3.0, small|large|xl)"],
        ["--codex-icon white|black", "Codex panel icon color (default: white)", "Codex 패널 아이콘 색상 (기본: white)"],
        ["--interval seconds", "Refresh interval (default: 2s)", "갱신 간격 (기본: 2초)"], providers,
        ["--once", "Print panel text once", "패널 텍스트 한 번 출력"],
        ["--foreground", "Run in the foreground", "포그라운드에서 실행"]
      ] : [
        ["light|dark, black|white", "Switch black/white text for light or dark backgrounds", "밝은·어두운 배경에 맞춰 흑백 글자 전환"],
        ["--scale factor", "HUD size scale (0.5..3.0, small|large|xl)", "HUD 크기 배율 (0.5..3.0, small|large|xl)"],
        ["--codex-icon white|black", "Codex icon color (auto|white|black)", "Codex 아이콘 색상 (자동|white|black)"],
        ["--backdrop [on|off]", "Toggle the background", "배경 표시 설정"],
        ["--interval seconds", "Refresh interval (default: 2s)", "갱신 간격 (기본: 2초)"],
        providers,
        ["--once", "Print panel text once", "패널 텍스트 한 번 출력"],
        ["--foreground", "Run in the foreground", "포그라운드에서 실행"],
        ["--dock-console", "Attach to the current terminal", "현재 터미널에 연결"],
        ["--dock-window HWND", "Attach to a specific window", "지정한 창에 연결"],
        ["--dock-position bottom|tabs", "Choose the docking position", "표시 위치 선택"]
      ]),
      examples(isDesktop
        ? ["ai-battery hud", "ai-battery hud rail", "ai-battery hud rail --scale 1.25", "ai-battery hud autostart on"]
        : ["ai-battery hud", "ai-battery hud rail", "ai-battery hud stack", "ai-battery hud autostart on"])
    ].join("\n\n");
  }
  return [
    t("AI Battery · Codex, Claude Code and Gemini usage", "AI Battery · Codex·Claude Code·Gemini 사용량"),
    usage("[command] [options]"),
    `${t("Commands", "명령")}:\n${rows([
      ["setup", "Configure all tools", "모든 도구 설정"],
      ["acc", "Manage and switch multi-accounts", "멀티계정 관리 및 전환"],
      ["hud", "Manage the desktop usage display", "데스크톱 사용량 표시 관리"],
      ["split", "Manage the split-pane shared bar", "분할 화면 통합 바 관리"],
      ["config", "Choose visible tools and display order", "표시할 도구와 순서 설정"],
      ["lang", "Set CLI and HUD display language", "CLI·HUD 표시 언어 설정"],
      ["reset", "Restore settings and clean generated files", "설정 복원 및 생성 파일 정리"],
      ["doctor", "Check installation and integrations", "설치 및 연동 상태 진단"]
    ])}`,
    options([["-w, --watch [seconds]", "Refresh periodically (default: 10s)", "주기적으로 갱신 (기본: 10초)"],
      ["-v, --version", "Show version", "버전 확인"], ["-h, --help", "Show help", "도움말 보기"]]),
    examples(["ai-battery setup", "ai-battery setup tmux", "ai-battery hud", "ai-battery config"]),
    t("More help: ai-battery <command> --help", "상세 도움말: ai-battery <명령> --help")
  ].join("\n\n");
}
