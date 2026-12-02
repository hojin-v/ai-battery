# Windows Terminal 통합 바 구현

통합 바는 외부 HUD 오버레이 없이 **Windows Terminal 네이티브 루트 분할(`wt-pane`, `AiBattery.AttachBar`)**을 기본으로 사용하여, `bottom`/`top`/`left`/`right` 모든 위치에서 개별 AI pane 바깥의 **창 전체 가장자리**에 통합 상태바를 표시합니다. (WT fragment/단축키가 없는 환경이나 `AI_BATTERY_SPLIT_BACKEND=in-terminal`에서는 터미널 내부 가장자리 슬라이싱으로 자동 대체됩니다.)

## 화면 구조

기본 방식은 별도 탭이나 pane, 외부 HUD 오버레이를 만들지 않습니다. 같은 탭의 두 pane 이상에서 AI를 실행하면(Windows·WSL·혼합 모두 지원) 설정된 가장자리(`left`→맨 왼쪽, `right`→맨 오른쪽, `top`→맨 위, `bottom`→맨 아래)의 **Leader pane 1곳만 터미널 내부에 통합 상태바를 표시**하고, 나머지 AI pane은 개별 사용량 바를 숨깁니다.

터미널 자체 버퍼 안에서 렌더링되므로 기존 배경색·투명도·글꼴과 100% 일치하며, 별도 pane을 만들지 않아 포커스를 가져가지 않고 `left`/`right`에서도 정확히 5칸 세로 레일 너비를 유지합니다. Leader pane이 종료되면 남은 AI pane이 자동으로 상태바를 이어받아 복구합니다.

`ai-battery split on|manual|off|status`로 모드를 제어할 수 있으며, 위치는 `ai-battery config --position bottom|top|left|right` 또는 `ai-battery split top|bottom|left|right`로 바꿉니다. AI를 실행하지 않은 일반 새 창/탭에는 영향을 주지 않습니다.

## 모듈

| 파일 | 역할 |
| --- | --- |
| `lib/core/shared-bar.js` | window·tab 단위 세션 등록, Leader pane 선출, lease 관리 |
| `lib/platforms/windows/shared-bar-platform.js` | helper 준비, 콘솔·탭·pane 좌표 탐색과 Leader/숨김 판단 |
| `vendor/PaneContext.cs` | ConPTY 조상 탐색, STA UI Automation 탭·pane 좌표·수, CONOUT$ 폭 조회 |
| `lib/platforms/windows/wt-fragment.js` | 선택적 WT 네이티브 pane 프로필·팔레트 동작 설치/복원 |
| `lib/platforms/windows/wt-bar.js` | 선택적 WT 네이티브 pane 렌더러 및 수직 5칸 레일 포매터 |
| `lib/platforms/windows/terminal-compositor.js` | Codex·Claude·Gemini의 터미널 내부 상/하/좌/우 상태바 합성 및 숨김/복구 |

## 기본 터미널 내부 Leader-Pane 동작과 복구

세션에는 provider, 터미널 프로필 ID, pane 상대 좌표(`paneLeft`, `paneTop`), Windows 또는 WSL 소유 PID와 시작 식별자를 저장합니다. 같은 탭의 서로 다른 console이 둘 이상 활성 상태면 `selectSharedBarLeader()`가 모든 pane에서 동일한 Leader 1곳을 결정적으로 선출합니다. Leader pane은 `showUsage: true`로 터미널 내부 통합 바를 유지하고, 나머지 AI pane은 `showUsage: false`로 개별 바를 접습니다.

WSL은 shell/Windows 호스트 생존만으로 AI가 실행 중이라고 판단하지 않고 실제 Linux 소유 PID와 시작 시각을 확인합니다. AI가 종료되거나 `split off`로 전환하면 남은 pane이 즉시 개별 상태바를 복구합니다. Windows와 WSL의 `setup split` 모두 `PaneContext` helper를 준비하며 상태 hook에서는 컴파일하지 않습니다.

## 기존 전용 pane 방식: 전체 너비로 붙이기

팔레트 동작은 `moveFocus(parent)`를 반복해 루트 컨테이너를 선택합니다. `splitPane(down, size: 0.248)`으로 기존 트리 전체를 상단 자식으로 감싸고, `resizePane(down)` 네 번으로 하단 pane을 줄인 뒤 원래 작업 pane으로 돌아갑니다.

작은 비율로 바로 분할하면 Terminal의 최소 크기 검사에 거부될 수 있습니다. `wt.exe`의 CLI에는 `move-focus parent`가 없으므로 기존 분할에 leaf split을 실행하는 대체 처리를 하지 않습니다. 새 탭의 CLI 실행은 분할 전이므로 안전하게 전체 너비로 만듭니다.

프로필은 `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\ai-battery\bar.json`에 등록합니다. 자동 트리거용으로 사용하지 않는 F24~F21 키 하나를 `settings.json`에 추가합니다. JSONC 주석·다른 단축키·기본 프로필을 유지하며 원본을 백업합니다. 기본 프로필과 `profiles.defaults`의 외형을 읽어 글꼴·색상·투명도를 따릅니다. 키바인딩이 바뀌지 않은 상태에서 fragment만 갱신할 때는 설정 파일의 수정 시각으로 Terminal 다시 읽기를 유도합니다.

## 기존 전용 pane 방식: 표시와 복구

`shared-bars/<window>/tab-<tab hash>/bar.json`에는 PID, 시작 식별자, window, tab, heartbeat 시각만 기록합니다. 전용 바가 같은 탭에서 살아 있고 마지막 heartbeat가 15초 이내일 때만 AI pane의 사용량 행을 접습니다. 실제 pane 폭도 helper로 전달해, JSON hook이 파이프로 호출돼도 80칸으로 잘못 가정하지 않습니다.

바는 2초마다 최신 공통 사용량 경로를 읽습니다. 변경 없는 프레임은 다시 그리지 않고, 변경 시 동기화 출력 안에서 사용량 행과 빈 두 번째 행을 갱신합니다. 닫기·q·Ctrl+C·heartbeat 중단 시 개별 pane은 다음 갱신에 사용량 행을 복구합니다. 1초 주기 생명주기 검사에서 작업 pane 하나만 남거나 활성 AI 세션이 하나 이하로 줄면 바도 종료합니다. 다른 탭을 선택한 동안에는 해당 탭의 pane 수로 종료하지 않습니다.

Codex는 현재 compositor의 `setStatusVisible()`로 하단 행을 반납·복구하며, 새 화면 관리자나 PTY 분할 구현을 추가하지 않습니다. Claude·Gemini는 기존 statusline hook을 유지합니다.

## 참조 구현에서 보완한 점

- 탭 식별 실패 시 다른 탭의 유일한 lease를 추측하지 않고 개별 표시를 유지합니다.
- 동시에 바를 열어도 lease claim을 잠금으로 직렬화합니다.
- helper는 로컬 NTFS에서 setup 시 미리 컴파일합니다. hook에서는 컴파일을 기다리지 않습니다.
- 기존 작업본의 fragment는 백업 후 이관하고, 이후 편집된 fragment는 setup/reset이 보존합니다.
- 부모 선택이 없는 CLI leaf split을 피하고 자동 트리거와 수동 팔레트가 같은 루트 동작을 실행하도록 합니다.
- 단순 resize 비율 추측보다 같은 탭의 실제 pane 수를 우선합니다.
- 사용량은 tmux·TUI·HUD와 같은 최신 관측값을 읽습니다. Windows·WSL은 Codex·Gemini 사용량 전용 스냅샷을 공유합니다.

## 제약과 검증

기본 오버레이는 pane 최소 너비·높이의 영향을 받지 않습니다. 기존 전용 pane 방식에서는 Terminal의 최소 크기와 분리선이 유지됩니다. Windows·WSL의 Codex·Claude·Gemini가 동일한 세션 등록과 lease를 사용하며, tmux 안에서는 tmux 공통 행을 사용합니다.

회귀 테스트는 `test/wt-shared-bar.test.js`, `test/compositor-refresh.test.js`, `test/tmux-status.test.js`, `test/usage-sync.test.js`에 있습니다. 실제 Windows Terminal 검증에서는 전용 테스트 창을 사용하며, 모델 프롬프트를 보내지 않습니다. 참조 작업본의 PNG는 패키지에 포함하지 않습니다.

공식 참고: [Terminal actions](https://learn.microsoft.com/en-us/windows/terminal/customize-settings/actions), [JSON fragment extensions](https://learn.microsoft.com/en-us/windows/terminal/json-fragment-extensions). Fragment의 action 로딩은 [공식 설정 파서](https://github.com/microsoft/terminal/blob/main/src/cascadia/TerminalSettingsModel/CascadiaSettingsSerialization.cpp)의 `LayerActionsFrom(..., OriginTag::Fragment, false)`도 확인했습니다.


## 기존 전용 pane 방식: 자동 부착 구현

각 AI는 `sessions/console-<ConPTY HWND>.json`에 장기 CLI 소유 PID와 시작 식별자를 등록합니다. 같은 탭의 서로 다른 console이 두 개 이상 활성 상태면 `trigger.lock`과 4초 쿨다운으로 동시 호출을 막습니다. helper는 대상 창·선택 탭·분할 수·수정키를 확인하고, 수정키 해제 대기 후에도 다시 확인해 등록된 bare F24~F21 키를 호출합니다. 화면 입력이나 포커스를 강제로 다른 앱으로 옮기지 않습니다.

`wt-keybinding.js`는 JSONC의 위치 정보를 이용해 키 한 항목만 수정합니다. 다른 설정을 편집하지 않았다면 reset에서 원본 바이트를 복원하고, 이후 사용자가 다른 설정을 편집했다면 소유한 항목만 제거합니다. 기존 사용자 단축키나 편집한 소유 항목은 덮어쓰지 않습니다.

`q`/Ctrl+C 종료는 `dismissed.json`에 현재 AI 세션 구성을 기록합니다. 새 AI가 추가되기 전까지 같은 구성에서 자동 재부착하지 않습니다. 분할 종료 때는 해당 탭의 세션 기록을 정리해 재부착 경합을 방지합니다. `AI_BATTERY_WT_AUTO_ATTACH=0`으로 자동 생성만 해제할 수 있습니다.


hook의 사용량 수집 도중 바가 준비될 수 있으므로 출력 직전에 표시 여부를 다시 확인합니다. 동시 hook의 Windows 파일 교체 오류는 원자성을 유지하면서 최대 115ms 동안 짧게 재시도합니다. 실제 검증에서는 agy 두 개의 인라인·전체 화면 조합으로 자동 부착, AI만 종료하고 shell 유지 시 해제, 상하 분할 종료 시 복귀, 유휴 상태 유지를 확인했습니다.
