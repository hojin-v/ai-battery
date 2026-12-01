# Windows Terminal 통합 바 구현

참조 구현: `../ai-battery-shared-bar/docs/WINDOWS-TERMINAL-SHARED-BAR.md` 및 해당 작업본의 네이티브 pane 구현. 현재 통합 버전은 **0.2.1**입니다.

## 화면 구조

Windows Terminal의 기존 분할 트리 전체 아래에 전용 네이티브 pane을 추가합니다. 각 Windows AI pane은 모델·추론·경로·브랜치·context 첫 행을 유지하고, 사용량은 하단 공통 pane에서 표시합니다. 화면 분할과 입력 처리는 Windows Terminal 및 각 CLI가 담당합니다.

기존 분할에는 Ctrl+Shift+P → **AI Battery: Attach shared status bar**를 사용합니다. `ai-battery wt`는 바가 있는 새 탭을 열며, `wt --attach`는 기존 분할에 사용할 팔레트 동작을 안내합니다. 일반 새 창/탭에는 바를 자동 추가하지 않습니다.

## 모듈

| 파일 | 역할 |
| --- | --- |
| `lib/core/shared-bar.js` | window·tab 단위 lease, 중복 실행 방지, heartbeat, 해제 |
| `lib/platforms/windows/shared-bar-platform.js` | helper 준비, 콘솔·탭·폭 탐색과 pane 표시 판단 |
| `vendor/PaneContext.cs` | ConPTY 조상 탐색, STA UI Automation 탭·pane 수, CONOUT$ 폭 조회 |
| `lib/platforms/windows/wt-fragment.js` | 숨김 프로필과 두 팔레트 동작의 설치·복원·진단 |
| `lib/platforms/windows/wt-bar.js` | 사용량 한 행 렌더링, resize, focus 복귀, 종료 |
| `lib/platforms/windows/terminal-compositor.js` | Codex의 사용량 한 행 반환·복구 |

## 전체 너비로 붙이기

팔레트 동작은 `moveFocus(parent)`를 반복해 루트 컨테이너를 선택합니다. `splitPane(down, size: 0.248)`으로 기존 트리 전체를 상단 자식으로 감싸고, `resizePane(down)` 네 번으로 하단 pane을 줄인 뒤 원래 작업 pane으로 돌아갑니다.

작은 비율로 바로 분할하면 Terminal의 최소 크기 검사에 거부될 수 있습니다. `wt.exe`의 CLI에는 `move-focus parent`가 없으므로 기존 분할에 leaf split을 실행하는 대체 처리를 하지 않습니다. 새 탭의 CLI 실행은 분할 전이므로 안전하게 전체 너비로 만듭니다.

프로필은 `%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\ai-battery\bar.json`에 등록합니다. 사용자 `settings.json` 내용·단축키·기본 프로필은 바꾸지 않습니다. 기본 프로필과 `profiles.defaults`의 외형을 읽어 글꼴·색상·투명도를 따릅니다. 실행 중인 Terminal에 반영하려고 설정 파일의 수정 시각만 갱신합니다.

## 표시와 복구

`shared-bars/<window>/tab-<tab hash>/bar.json`에는 PID, 시작 식별자, window, tab, heartbeat 시각만 기록합니다. 전용 바가 같은 탭에서 살아 있고 마지막 heartbeat가 15초 이내일 때만 AI pane의 사용량 행을 접습니다. 실제 pane 폭도 helper로 전달해, JSON hook이 파이프로 호출돼도 80칸으로 잘못 가정하지 않습니다.

바는 2초마다 최신 공통 사용량 경로를 읽습니다. 변경 없는 프레임은 다시 그리지 않고, 변경 시 동기화 출력 안에서 사용량 행과 빈 두 번째 행을 갱신합니다. 닫기·q·Ctrl+C·heartbeat 중단 시 개별 pane은 다음 갱신에 사용량 행을 복구합니다. 두 작업 pane 이상의 분할을 관측한 뒤 작업 pane 하나만 남으면 바도 종료합니다. 다른 탭을 선택한 동안에는 해당 탭의 pane 수로 종료하지 않습니다.

Codex는 현재 compositor의 `setStatusVisible()`로 하단 행을 반납·복구하며, 새 화면 관리자나 PTY 분할 구현을 추가하지 않습니다. Claude·Gemini는 기존 statusline hook을 유지합니다.

## 참조 구현에서 보완한 점

- 탭 식별 실패 시 다른 탭의 유일한 lease를 추측하지 않고 개별 표시를 유지합니다.
- 동시에 바를 열어도 lease claim을 잠금으로 직렬화합니다.
- helper는 로컬 NTFS에서 setup 시 미리 컴파일합니다. hook에서는 컴파일을 기다리지 않습니다.
- 기존 작업본의 fragment는 백업 후 이관하고, 이후 편집된 fragment는 setup/reset이 보존합니다.
- 부모 선택이 없는 CLI attach 대신 팔레트 동작을 명확히 안내합니다.
- 단순 resize 비율 추측보다 같은 탭의 실제 pane 수를 우선합니다.
- 사용량은 tmux·TUI·HUD와 같은 최신 관측값을 읽습니다. Windows·WSL은 Codex·Gemini 사용량 전용 스냅샷을 공유합니다.

## 제약과 검증

Windows Terminal 1.25는 pane 내부를 최소 두 셀 높이로 유지합니다. 사용량은 첫 행에 그리며 두 번째 행은 비웁니다. Terminal의 분리선과 비율 기반 높이는 유지됩니다. 현재 중복 행 조정 대상은 Windows 네이티브 Codex·Claude·Gemini이며 WSL pane은 tmux를 사용합니다.

회귀 테스트는 `test/wt-shared-bar.test.js`, `test/compositor-refresh.test.js`, `test/tmux-status.test.js`, `test/usage-sync.test.js`에 있습니다. 실제 Windows Terminal 검증에서는 전용 테스트 창을 사용하며, 모델 프롬프트를 보내지 않습니다. 참조 작업본의 PNG는 패키지에 포함하지 않습니다.

공식 참고: [Terminal actions](https://learn.microsoft.com/en-us/windows/terminal/customize-settings/actions), [JSON fragment extensions](https://learn.microsoft.com/en-us/windows/terminal/json-fragment-extensions). Fragment의 action 로딩은 [공식 설정 파서](https://github.com/microsoft/terminal/blob/main/src/cascadia/TerminalSettingsModel/CascadiaSettingsSerialization.cpp)의 `LayerActionsFrom(..., OriginTag::Fragment, false)`도 확인했습니다.
