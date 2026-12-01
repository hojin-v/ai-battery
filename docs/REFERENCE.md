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

`--usage-row`는 배터리 행을 켜고, `--no-usage-row`는 헤더만 남깁니다. 두 옵션 없이 setup을 다시 실행하면 자동 표시 방식으로 돌아갑니다. Windows Terminal에서는 켜진 행도 같은 탭의 대표 pane에만 표시합니다. `AI_BATTERY_PANE_SHARING=0`으로 pane별 표시를 유지할 수 있습니다. `AI_BATTERY_TMUX=row`는 tmux에서도 pane별 배터리 행을 유지합니다.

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

## Windows·WSL

Windows Codex는 기본적으로 터미널 화면과 배터리 행을 합성합니다. 대체 레이아웃은 `AI_BATTERY_WIN_LAYOUT=fullscreen`, `hud`, `plain`, `tui` 등으로 선택할 수 있습니다. 의존성이 준비되지 않으면 native HUD로 전환합니다.

기본 `auto`·`composite`는 Codex에 터미널 높이에서 한 행을 뺀 PTY를 제공하고 마지막 행에 배터리를 합성합니다. Codex의 내장 첫 행은 `status_line` 설정으로 별도 표시합니다. 기존 AI Battery의 `--layout fullscreen` 이름은 native HUD 경로를 가리키며 Codex 자체의 전체 화면 기능과는 별개입니다.

Windows HUD는 PowerShell/WinForms를 사용합니다. `-Mode floating`, `-Mode statusline`, `-Mode tray`를 지원하고, `--dock-console --dock-position bottom` 또는 `tabs`로 터미널에 붙일 수 있습니다. 위치는 드래그 후 저장됩니다. `--backdrop`은 글자 뒤 배경을 켭니다.

Gemini(agy)는 [자체 statusline hook](https://antigravity.google/docs/cli/statusline)으로 입력창 아래에 첫 행과 사용량 행을 표시합니다. [Rendering Mode](https://antigravity.google/docs/settings?tab=cli)의 `altScreenMode: "default"`는 대화를 인라인으로, `"always"`는 전체 TUI를 대체 화면에 표시하며 두 모드에서 같은 hook을 사용합니다. setup은 이 설정을 변경하지 않습니다. Gemini에는 터미널 합성 wrapper나 연동 HUD를 추가하지 않습니다.

Windows Terminal의 native CLI는 같은 탭에서 사용량을 표시할 대표 프로세스를 선정합니다. 같은 도구의 여러 인스턴스도 PID와 생성 시각으로 구분하며, 첫 행은 각 CLI에 남깁니다. 창 식별은 ConPTY 콘솔의 실제 소유 HWND, 탭 식별은 세션 시작 시 읽은 UI Automation 탭 ID를 사용합니다. 입력 전송·분할 생성·렌더링 모드 변경은 하지 않습니다. Codex의 기존 pane 렌더러는 중복 사용량 행의 공간만 반환합니다.

대표가 닫히면 다음 hook 실행(또는 Codex의 주기 갱신)에서 전환합니다. 외부에서 강제로 재출력을 요청하지 않으므로, 유휴 상태에서는 CLI의 다음 화면 갱신까지 기다릴 수 있습니다. 실행 중인 pane을 같은 창의 다른 탭으로 옮겼다면 해당 CLI를 다시 실행해 탭 연결을 갱신하세요. 창·탭을 확인할 수 없는 터미널과 WSL·다른 OS에서는 각 세션 표시를 유지합니다.

Windows Gemini hook의 경로 오류는 수정된 설치본에서 `ai-battery setup gemini`로 다시 등록하면 해결됩니다. 공백·한글이 있는 설치 경로도 지원합니다. agy가 연속 오류로 hook을 비활성화했다면 재시작하거나 `/statusline enable`을 실행하세요.

WSL의 터미널 연동은 Python 3를 사용하고 HUD는 `powershell.exe`로 Windows 데스크톱에 표시합니다. Windows와 WSL의 Codex 세션과 `/resume` 저장소는 서로 독립적입니다. 계정 공통 사용량만 공유하므로 경로를 합치기 위해 `CODEX_HOME`을 변경할 필요가 없습니다.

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
