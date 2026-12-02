# 상세 설정·플랫폼별 참고

설치와 기본 사용법은 [README](../README.md)를 참고하세요. 명령별 전체 옵션은 `ai-battery <명령> --help`에서 확인할 수 있습니다.

## 안내 언어

`LANGUAGE` → `LC_ALL` → `LC_MESSAGES` → `LANG` 순서로 언어 설정을 확인합니다. `C.UTF-8`·`POSIX`처럼 언어가 지정되지 않은 값은 시스템 표시 언어를 따릅니다. WSL에서는 Windows 표시 언어를, macOS에서는 선호 언어를, Linux에서는 시스템 locale을 확인합니다. 한국어와 영어를 지원하며, 다른 언어는 영어로 표시합니다. 직접 지정하려면 `LANGUAGE=ko ai-battery -h` 또는 `LANGUAGE=en ai-battery -h`를 사용하세요. JSON의 필드와 값은 언어에 따라 바뀌지 않습니다.

## 공통 statusline

`ai-battery setup`은 Codex·Claude·Gemini를 모두 설정하며, Codex 내장 첫 행도 다음과 같이 설정합니다. `setup codex`, `setup claude`, `setup gemini`는 해당 도구만 설정합니다. Gemini는 `antigravity`·`agy`도 호환 대상 이름으로 받습니다. Claude와 Gemini(agy CLI) hook도 같은 항목 순서를 사용합니다.

```toml
[tui]
status_line = ["model-with-reasoning", "current-dir", "git-branch", "branch-changes", "context-remaining"]
status_line_use_colors = false
```

이전 Codex 첫 행은 복구용으로 저장합니다. 기존 `--configure-codex-statusline` 옵션은 호환되지만 기본 동작에 이미 포함됩니다. `--no-wrap-codex`는 wrapper 설치만 생략하며 첫 행은 설정합니다.

Claude 설정은 `~/.claude/settings.json`, agy 설정은 `~/.gemini/antigravity-cli/settings.json`의 `statusLine`에 저장합니다. 다른 도구의 명령을 교체하려면 `ai-battery setup claude --force` 또는 `ai-battery setup gemini --force`를 사용하세요. 기존 설정은 복구 기록에 먼저 저장합니다.

`--usage-row`는 배터리 행을 켜고, `--no-usage-row`는 헤더만 남깁니다. 두 옵션 없이 setup을 다시 실행하면 자동 표시 방식으로 돌아갑니다. Windows Terminal 자체의 분할에서는 각 pane에 독립적으로 표시합니다. `AI_BATTERY_TMUX=row`는 tmux에서도 pane별 배터리 행을 유지합니다.

## 표시 순서 설정

`ai-battery config`는 터미널 안에서 설정창을 엽니다. `↑↓`로 도구 선택, `←→`로 순서 이동, Space로 표시/숨김, Enter로 저장, Esc로 취소합니다. 취소 시 순서와 표시 여부를 모두 보존합니다. 저장한 설정은 TUI·tmux·HUD에 공통 적용됩니다.

스크립트에서는 `ai-battery config --provider-order gemini,codex,claude`로 순서를 직접 지정하고, `ai-battery config --json`으로 현재 순서와 도구별 표시 여부를 읽습니다. 이 두 방식은 대화형 입력을 요구하지 않습니다. 저장된 설정과 JSON의 내부 키 `antigravity`는 이전 버전과 호환됩니다.

## 데이터와 표시

| 표시 이름 | 명령 대상 | 사용량 출처 |
| --- | --- | --- |
| Codex | `codex` | `CODEX_HOME` 아래의 로컬 세션 `rate_limits` 이벤트 |
| Claude | `claude` | statusline payload와 실제 429 제한 기록 |
| Gemini | `gemini` (`antigravity`·`agy` 호환) | [agy 공식 statusline hook](https://antigravity.google/docs/cli/statusline)의 `quota` |

배터리와 퍼센트는 5h 잔량, `5h HH:MM`은 해당 제한의 리셋 시각, `7d N%`는 주간 잔량입니다. Gemini는 현재 모델 계열의 버킷을 사용하며, 5h 정보 없이 주간 정보만 있으면 주간 잔량을 표시합니다. 수량만 제공되는 `remaining_amount`는 임의의 퍼센트로 바꾸지 않습니다.

`branch-changes`는 로컬 remote HEAD 또는 main/master의 merge base와 현재 HEAD 사이의 커밋된 변경량입니다. 미커밋 변경은 포함하지 않습니다. context 잔량은 대화별 값이며 사용량 한도와 구분됩니다.

`ai-battery --watch --show-paths`는 데이터 출처와 관측 시각을 보여줍니다. 계정 이메일과 transcript 내용은 Gemini 캐시에 저장하지 않습니다.

Windows·WSL은 Codex와 Gemini의 사용량 전용 스냅샷을 공유합니다. 최신 사용량 이벤트 시각을 비교하고, 오래된 프로세스의 쓰기가 최신 값을 되돌리지 않도록 기록을 직렬화합니다. Gemini의 동일한 quota가 반복 전달될 때는 관측 시각을 갱신하지 않습니다. 대화별 context·작업 폴더는 이 사용량 스냅샷에 포함하지 않습니다. 테스트·휴대용 환경에서는 `AI_BATTERY_SHARED_USAGE_STATE_DIR`로 공유 위치를 지정합니다.

HUD는 기본 2초 주기로 갱신하며 `--interval`로 지정한 간격을 따릅니다. agy의 statusline은 CLI 자체가 hook을 실행할 때 갱신됩니다. 새 공식 사용량이 아직 payload나 로그에 전달되지 않은 상태에서 서버의 현재 사용량을 추정하지 않습니다. 리셋 후 미수신 데이터와 오래 지속된 HUD 조회 실패는 이전 퍼센트를 새 값처럼 표시하지 않습니다.

tmux 3.2 이상에서는 기존 상태줄 아래에 사용량 행을 추가하고, 해당 세션의 pane 안에서 Codex·Claude·Gemini가 모두 종료되면 원래 높이로 복원합니다. 기존 여러 상태 행도 보존합니다. tmux의 최대 5행을 이미 사용하는 세션에는 행을 추가하지 않고 pane별 표시를 유지합니다. `status-right`, 시계, 상태줄 갱신 주기를 배터리 설정으로 덮어쓰지 않습니다.

Claude npm 설치 후 `claude native binary not installed`가 나오면 tmux 밖에서도 `claude --version`을 확인하세요. 설치 스크립트가 실행되지 않은 경우 설치된 패키지의 스크립트를 수동 실행할 수 있습니다: `node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs"`. optional 패키지까지 누락됐다면 같은 Claude 버전을 optional 의존성과 함께 다시 설치해야 합니다.

## Windows·WSL

Windows Codex는 기본적으로 터미널 화면과 배터리 행을 합성합니다. 대체 레이아웃은 `AI_BATTERY_WIN_LAYOUT=fullscreen`, `hud`, `plain`, `tui` 등으로 선택할 수 있습니다. 의존성이 준비되지 않으면 native HUD로 전환합니다.

기본 `auto`·`composite`는 Codex에 터미널 높이에서 한 행을 뺀 PTY를 제공하고 마지막 행에 배터리를 합성합니다. Codex의 내장 첫 행은 `status_line` 설정으로 별도 표시합니다. 기존 AI Battery의 `--layout fullscreen` 이름은 native HUD 경로를 가리키며 Codex 자체의 전체 화면 기능과는 별개입니다.

Windows HUD는 PowerShell/WinForms를 사용합니다. `-Mode floating`, `-Mode statusline`, `-Mode tray`를 지원하고, `--dock-console --dock-position bottom` 또는 `tabs`로 터미널에 붙일 수 있습니다. 위치는 드래그 후 저장됩니다. `--backdrop`은 글자 뒤 배경을 켭니다.

Gemini(agy)는 [자체 statusline hook](https://antigravity.google/docs/cli/statusline)으로 입력창 아래에 첫 행과 사용량 행을 표시합니다. [Rendering Mode](https://antigravity.google/docs/settings?tab=cli)의 `altScreenMode: "default"`는 대화를 인라인으로, `"always"`는 전체 TUI를 대체 화면에 표시하며 두 모드에서 같은 hook을 사용합니다. setup은 이 설정을 변경하지 않습니다. Gemini에는 터미널 합성 wrapper나 연동 HUD를 추가하지 않습니다.

Windows Terminal은 기본 pane을 이용한 통합 바를 제공합니다. 설치와 사용법은 아래 **Windows Terminal 통합 바** 항목을 참조하세요. 기본 pane의 최소 높이는 두 셀이며 Windows 네이티브 AI pane의 중복 사용량만 접습니다. WSL의 공통 행은 tmux를 사용합니다.

Windows Gemini hook의 경로 오류는 `ai-battery setup gemini`로 다시 등록하면 해결됩니다. 공백·한글이 있는 설치 경로도 지원합니다. agy가 연속 오류로 hook을 비활성화했다면 재시작하거나 `/statusline enable`을 실행하세요.

WSL의 터미널 연동은 Python 3를 사용하고 HUD는 `powershell.exe`로 Windows 데스크톱에 표시합니다. Windows와 WSL의 Codex 세션과 `/resume` 저장소는 서로 독립적입니다. 계정 공통 사용량만 공유하므로 `CODEX_HOME`을 변경할 필요가 없습니다.

## Linux·macOS

Linux 패널에는 GJS와 libdbusmenu, StatusNotifier 호스트가 필요합니다.

```bash
sudo apt install gjs gir1.2-dbusmenu-glib-0.4
ai-battery hud
```

GNOME에서는 관리형 `ai-battery@hnode` 확장을 설치합니다. 새 확장을 인식하려면 최초 한 번 로그아웃·로그인이 필요할 수 있습니다. 다른 데스크톱이나 확장이 준비되기 전에는 StatusNotifier 표시를 사용합니다.

macOS는 시스템 메뉴바에 로고·배터리·퍼센트를 표시하고, 클릭 메뉴에 상세 정보를 표시합니다. Linux GNOME도 같은 패널·상세 SVG를 사용합니다. Gemini 표시용 투명 SVG의 출처는 [agy 공식 Press Assets](https://antigravity.google/press)이며 원본은 [여기](https://antigravity.google/assets/image/brand/antigravity-icon__full-color.svg)에 있습니다.

로그인 자동 실행은 Linux의 XDG autostart, macOS의 LaunchAgent, Windows의 사용자 Run 항목을 사용합니다. `ai-battery hud autostart on|off|status`로 관리합니다.

## 복원과 진단

`ai-battery reset`은 관리형 연동을 복원하고 전용 생성 파일을 정리합니다. 사용자가 관리 항목을 수정했다면 파일과 복구 기록을 보존하며 종료 코드 1로 알립니다. 일부 대상만 지정하면 다른 연동과 공통 캐시는 유지합니다.

설치·연동 상태는 `ai-battery doctor`, 전체 경로와 복구 기록은 `ai-battery doctor --json`에서 확인하세요. 삭제 후 현재 Bash가 이전 wrapper 경로를 기억한다면 `hash -r`을 실행합니다. zsh에서는 `rehash`, 또는 새 터미널을 사용합니다.

## Windows Terminal 통합 바

`ai-battery setup` 후 같은 Windows Terminal 탭의 두 pane 이상에서 Codex·Claude·Gemini를 실행하면 통합 바가 자동으로 붙습니다. 한 pane만 AI를 실행하면 개별 두 행을 유지합니다. 각 네이티브 AI pane에는 첫 행이 남고 전체 너비 하단에 사용량을 함께 표시합니다. WSL pane의 행 통합은 tmux를 사용합니다.

분할을 닫아 작업 pane이 하나만 남거나, shell pane을 유지한 채 AI를 종료해 실행 중인 AI가 하나 이하로 줄면 바가 자동 종료됩니다. 남은 CLI는 다음 갱신에 개별 표시로 복귀합니다. CLI가 유휴 상태여도 실행 중이면 유지합니다. 바에서 q/Ctrl+C로 직접 닫은 경우 같은 AI 세션 구성에서는 자동으로 다시 띄우지 않습니다.

자동 트리거는 사용하지 않는 F24~F21 키 하나를 Terminal 설정에 연결하고, 포그라운드 창·현재 탭·분할 수·수정키 상태를 재확인한 뒤 호출합니다. setup은 JSONC 주석·다른 설정을 보존하고 복구 기록을 저장합니다. reset은 추가한 키만 제거하며 사용자가 편집한 항목은 보존합니다. 모든 후보 키가 사용 중이면 기존 키를 덮어쓰지 않고 자동 설정 미적용을 안내합니다.

수동 표시도 가능합니다: Ctrl+Shift+P → **AI Battery: Attach shared status bar**. `ai-battery split on|manual|off|status`로 자동/수동/해제 모드를 제어하며, `AI_BATTERY_WT_AUTO_ATTACH=0`은 자동 생성만 해제하고 `AI_BATTERY_WT_BAR=0`은 pane 통합을 해제합니다. `ai-battery reset split`로 등록을 복원합니다. Terminal 최소 pane 높이에 따라 사용량 한 행 아래에 빈 한 행이 남습니다.
