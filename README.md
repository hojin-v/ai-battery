# AI Battery

**Codex · Claude · Gemini의 상태와 남은 사용량을 터미널과 데스크톱에서 한눈에.**

모델·추론 수준·작업 디렉터리·브랜치·context 잔량을 같은 순서로 표시하고, 배터리 행에서 5h 잔량과 리셋 시각, 7d 잔량을 함께 확인합니다.

![npm](https://img.shields.io/npm/v/ai-battery)
![Node](https://img.shields.io/badge/node-%3E%3D18-339933)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20WSL%20%7C%20Linux%20%7C%20macOS-blue)
![License](https://img.shields.io/badge/license-MIT-green)

[설치·시작](#설치시작) · [터미널 표시](#터미널-표시) · [운영체제별 UI](#운영체제별-ui) · [HUD](#hud) · [다중 계정 관리](#다중-계정-관리) · [표시 설정](#표시-설정) · [설정 복원·삭제](#설정-복원--삭제)

[한국어](README.md) · [English](docs/i18n/en/) · [日本語](docs/i18n/ja/) · [Español](docs/i18n/es/)

## 설치·시작

Node.js 18 이상이 필요합니다. macOS·Linux·WSL에서 Codex 터미널 연동을 사용하려면 Python 3도 설치되어 있어야 합니다.

```bash
npm install -g ai-battery
ai-battery setup
```

이후 새 터미널에서 기존 명령을 그대로 실행하세요. 현재 터미널에 적용할 때는 setup이 안내하는 `source` 명령을 사용합니다.

```bash
codex
claude
agy
```

`ai-battery setup`은 세 도구를 모두 설정합니다. Codex의 첫 행과 배터리 행, Claude·Gemini의 statusline hook을 함께 연결합니다. 특정 도구만 설정하려면 아래 명령을 사용하세요. 데스크톱에도 표시하려면 `ai-battery hud`를 실행하세요.

| 표시 이름 | 실행 명령 | 개별 설정 |
| --- | --- | --- |
| Codex | `codex` | `ai-battery setup codex` |
| Claude | `claude` | `ai-battery setup claude` |
| Gemini | `agy` | `ai-battery setup gemini` |

`gemini`가 기본 대상 이름이며 `antigravity`·`agy`도 호환됩니다.

## 터미널 표시

각 도구의 첫 행은 **모델·추론 수준 → 현재 디렉터리 → 브랜치 → 변경량 → context 잔량** 순서입니다. 그 아래 사용량 행에서는 세 도구를 함께 확인할 수 있습니다.

<img src="docs/terminal-preview.svg" alt="Codex, Claude, Gemini의 공통 모델·추론·디렉터리·브랜치·변경량·context 행과 배터리 사용량 행 예시" width="1100">

| 표시 | 의미 |
| --- | --- |
| `high` | 추론 수준 |
| `main · +12 -3` | 현재 브랜치와 기본 브랜치 대비 커밋된 변경량 |
| `83% context left` | 해당 대화의 context 잔량 |
| 배터리 · `71%` | 5h 사용량 한도의 잔량 |
| `5h 18:34` | 5h 한도의 리셋 시각 |
| `7d 82%` | 주간 사용량 한도의 잔량 |

도구가 제공하는 값만 표시합니다. 배터리는 잔량에 따라 초록·주황·빨강으로 바뀌고, 사용 중인 도구는 밝게, 나머지는 회색으로 표시합니다. Gemini의 5h 버킷이 없는 경우에는 주간 잔량을 표시합니다.

창을 좁히면 **10칸·전체 정보 → 5칸·전체 정보 → 5칸·5h 리셋 시각 → 10칸·잔량만 → 5칸·잔량만 → 4칸·잔량만** 순서로 줄어듭니다. 한 칸은 각각 10%·20%·25%이며, 숫자 퍼센트는 그대로 표시합니다.

Codex는 내장 statusline, Claude·Gemini는 hook으로 첫 행을 그립니다. `setup`만 실행해도 공통 첫 행이 설정되며, 이전 설정은 `reset`으로 복원할 수 있도록 저장합니다. Windows의 Claude도 기본적으로 터미널 안에 두 행을 표시합니다.

Gemini(agy)는 기본 인라인 모드와 `/config`의 전체 화면 모드 모두 자체 statusline에 첫 행과 사용량 행을 표시합니다. `setup gemini`는 렌더링 모드를 유지하며 터미널 연동 HUD를 추가하지 않습니다. [agy 렌더링 모드](https://antigravity.google/docs/settings?tab=cli)

### 상태바 위치 · 분할 화면 통합 바

터미널 상태바는 **`bottom` · `top`**(가로 1줄)과 **`left` · `right`**(세로 배터리 레일) 4방향을 모두 지원합니다.

<img src="docs/terminal-vertical-preview.svg" alt="세로 TUI 상태바(left/right) 및 Windows Terminal 분할 화면 창 전체 통합 바 예시" width="1100">

Windows Terminal에서는 Windows·WSL에서 `ai-battery setup` 후 **분할 화면에서 AI(`codex`·`claude`·`agy`)가 하나라도 실행 중이면 창 전체 가장자리에 통합 바가 자동으로 표시**됩니다. 반대쪽 분할 pane이 일반 셸이거나 Windows와 WSL을 함께 사용해도 창 전체 기준으로 깔끔하게 통합되며, 실행 중인 AI를 모두 종료하거나 분할을 닫아 단일 화면으로 돌아가면 통합 바가 자동으로 닫히고 입력 포커스와 개별 표시를 복원합니다.

```bash
ai-battery config --position right  # 상태바 위치: off / bottom / top / left / right
ai-battery split                    # 분할 화면 통합 바 상태 확인
ai-battery split top                # 통합 바 위치만 별도 지정
ai-battery split manual             # 자동 표시 끄기 (수동 전환)
ai-battery split off                # 통합 바 끄기 (각 pane 개별 표시)
```

위치 변경은 새 AI 세션부터 적용됩니다(실행 중인 통합 바는 자동으로 새 위치에 다시 표시됩니다). Linux·macOS·WSL의 tmux 공통 행은 상·하단 위치를 지원합니다.

## 운영체제별 UI

| 환경 | 터미널 안 | 데스크톱 HUD |
| --- | --- | --- |
| Windows | 4방향 상태바(가로·세로 레일) · Windows Terminal 분할 통합 바 | 투명 **icon HUD**(기본) · 세로 **rail** · 상세 **stack** · 작업 표시줄 **tray** |
| WSL | 4방향 상태바(가로·세로 레일) · Windows Terminal 통합 바 · tmux 공통 행 | Windows 데스크톱에 같은 icon / rail / stack HUD |
| Linux | 4방향 상태바 · tmux 공통 행 | GNOME 상단 패널과 상세 메뉴. 다른 데스크톱은 StatusNotifier 패널 |
| macOS | 4방향 상태바 · tmux 공통 행 | 상단 메뉴바에 로고·짧은 배터리·퍼센트, 클릭하면 상세 메뉴 |

## HUD

```bash
ai-battery hud
```

<img src="docs/hud-preview.svg" alt="macOS와 Linux의 로고·배터리 패널 및 상세 메뉴, Windows와 WSL의 기본 icon HUD와 stack·rail 모드 예시" width="1100">

macOS·Linux는 Codex·Claude·Gemini 로고와 잔량을 패널에 표시하고, 클릭 시 상세 메뉴를 엽니다. Windows·WSL은 기본 **icon HUD**(로고·배터리·잔량)와 함께 세로 **rail**, 상세 **stack**, 작업 표시줄 **tray** 모드를 지원하며 드래그한 위치를 기억합니다.

그림은 표시 예시입니다. 글꼴과 배치는 터미널·데스크톱 환경에 따라 달라질 수 있습니다.

| 작업 | 명령 |
| --- | --- |
| HUD 시작·상태 확인·종료 | `ai-battery hud` · `ai-battery hud status` · `ai-battery hud stop` |
| Windows HUD 레이아웃 | `ai-battery hud icon` · `ai-battery hud rail` · `ai-battery hud stack` |
| Windows tray 모드 | `ai-battery hud -Mode tray` |
| 로그인 시 자동 실행 | `ai-battery hud autostart on` · `ai-battery hud autostart off` |
| Windows 밝은·어두운 작업 표시줄 | `ai-battery hud light` · `ai-battery hud dark` |

Linux에서 패널 구성 요소가 없다면 `sudo apt install gjs gir1.2-dbusmenu-glib-0.4`로 설치하세요. GNOME 표시 확장을 처음 설치한 뒤에는 로그아웃·로그인이 필요할 수 있습니다.

## 다중 계정 관리

> 현재 다중 계정 관리는 **Gemini (`agy`)만 지원**합니다. Codex와 Claude 다중 계정은 아직 지원하지 않습니다.

여러 Gemini (`agy`) 계정을 로컬 암호화 저장소(`AES-256-GCM`)에 보관하고, 터미널이나 HUD에서 사용량을 비교하며 바로 전환할 수 있습니다.

```bash
ai-battery acc                       # 계정 목록·전환·순서 이동 TUI (↑↓ 선택 · ←→ 순서 · Enter 전환 · r 새로고침)
ai-battery acc add [별칭]            # 현재 로그인된 agy 계정 저장
ai-battery acc add --login [별칭]    # 새 agy 계정 로그인 후 자동 저장
ai-battery acc use 1                 # 번호·별칭·이메일·best·next·- 로 계정 전환
```

실행 중인 `agy` 대화 안에서 `!ai-battery acc use 2` 또는 `!ai-battery acc use best`를 실행하면 계정을 바꾼 뒤 현재 대화를 `--resume`으로 자동 이어갑니다(`ai-battery setup`으로 `agy` 래퍼가 적용된 세션 기준). 데스크톱 HUD의 Gemini 행에서도 계정을 펼쳐 **전환 · + 계정 추가 · ↻ 새로고침**을 바로 실행할 수 있습니다.

| 작업 | 명령 |
| --- | --- |
| 인터랙티브 계정 선택·순서 조정 | `ai-battery acc` |
| 계정 목록·잔량 표 출력 | `ai-battery acc list` |
| 모델 그룹별 사용량 상세 확인 | `ai-battery acc usage` |
| 현재 로그인 계정 저장 / 새 로그인 추가 | `ai-battery acc add [별칭]` · `ai-battery acc add --login [별칭]` |
| 계정 전환 (번호·별칭·최다 잔량·다음·이전) | `ai-battery acc use <번호\|별칭\|이메일\|best\|next\|->` |
| 전체 또는 특정 계정 사용량 새로고침 | `ai-battery acc refresh [--all]` |
| 별칭 변경·제거 / 목록 순서 변경 / 삭제 | `ai-battery acc rename <계정> <별칭\|--clear>` · `ai-battery acc move <계정> <up\|down\|번호>` · `ai-battery acc remove <계정>` |

## 표시 설정

TUI·tmux·HUD에 **같은 도구 순서와 표시 여부**를 적용합니다. 기본 순서는 Codex → Claude → Gemini입니다.

```bash
ai-battery config
```

터미널 안에 설정창이 열립니다. **↑↓ 선택 · ←→ 순서 이동 · Space 표시/숨김 · Enter 저장 · Esc 취소**로 조작합니다. 체크된 도구만 표시되며, 미리보기에 선택한 순서와 표시 여부가 바로 반영됩니다. Enter를 누르면 TUI와 HUD에 함께 적용됩니다.

Linux·macOS·WSL에서 분할창의 공통 행을 사용하려면 tmux를 설정하세요. 각 pane에는 모델·추론 수준 등의 첫 행이 남습니다. Windows Terminal 기본 분할은 AI가 하나 이상 실행 중이면 창 전체 통합 바가 자동 표시됩니다.

tmux는 기존 상태줄을 유지하고 **해당 세션에서 AI가 실행 중일 때만 두 번째 행에 배터리**를 표시합니다. AI가 모두 종료되면 추가 행을 접습니다. 다른 tmux 세션이나 터미널에서 실행 중인 AI는 표시 조건에 포함하지 않습니다.

```bash
ai-battery setup tmux
ai-battery setup claude gemini
tmux
```

터미널 배터리 상태바를 끄고 HUD만 함께 사용할 수도 있습니다. `ai-battery config`의 상태바 위치에서 `표시 안 함 (off)`을 선택하거나 아래 명령을 실행하세요.

```bash
ai-battery config --position off
ai-battery hud
```

| 작업 | 명령 |
| --- | --- |
| 사용량을 터미널에서 계속 확인 | `ai-battery --watch 2` |
| 특정 도구만 확인 | `ai-battery --watch --provider gemini` |
| 멀티 계정 관리·전환 (Gemini/agy) | `ai-battery acc` · `ai-battery acc add --login` · `ai-battery acc use 1` |
| 표시 언어 수동 설정 | `ai-battery lang ko` · `ai-battery lang en` · `ai-battery lang auto` |
| JSON 출력 | `ai-battery --json` |
| 설치·연동 진단 | `ai-battery doctor` |
| 도움말·상세 옵션 | `ai-battery -h` · `ai-battery acc --help` · `ai-battery hud --help` |

안내는 한국어·영어를 지원하고 기본적으로 시스템 표시 언어를 따릅니다. CLI·TUI·HUD 언어를 직접 지정하려면 `ai-battery lang ko` / `ai-battery lang en` / `ai-battery lang auto`를 사용하세요.

## 업데이트

```bash
npm install -g ai-battery@latest
ai-battery setup
```

새 세션에서 적용됩니다. 실행 중인 HUD도 다시 시작하세요. 로그인 자동 실행을 사용 중이면 `ai-battery hud autostart on`으로 등록 경로를 갱신합니다.

## 설정 복원 · 삭제

```bash
ai-battery reset
```

AI Battery가 추가한 연동을 복원하고 임시 캐시를 정리합니다. 잠깐 설정을 초기화하거나 재설정할 때 저장된 계정이 날아가지 않도록 **다중 계정 저장소(백업)는 유지**합니다. 일부만 해제하려면 `reset claude`, `reset gemini`, `reset codex`, `reset hud`, `reset tmux`, `reset split`처럼 대상을 지정합니다. 사용자가 수정한 설정과 관련 없는 파일은 보존합니다.

패키지까지 완전히 삭제할 때는 먼저 `ai-battery reset --force`를 실행하세요. **마지막으로 사용 중이던 `agy` 로그인 1개는 그대로 유지(바닐라 `agy` 상태)**하면서, 저장된 다중 계정 볼트·백업·암호화 키와 캐시를 모두 깨끗하게 정리합니다.

```bash
ai-battery reset --force
npm uninstall -g ai-battery
```

이미 `npm uninstall -g ai-battery`를 먼저 실행한 경우에는 `npx ai-battery reset --force`로 남아 있는 연동 설정과 저장소를 언제든 정리할 수 있습니다.

각 TUI·HUD는 갱신 시 같은 최신 수신 사용량을 사용하며, Windows·WSL도 사용량 데이터를 공유합니다. HUD의 기본 갱신 간격은 2초입니다. Codex는 로그의 사용량 이벤트 시각, Claude·Gemini는 전달받은 hook 정보를 기준으로 합니다. 첫 수신 전이나 리셋 후 새 데이터가 없으면 `--%`로 표시됩니다. 도구가 새 정보를 보내기 전에는 공식 사용량 화면보다 갱신이 늦을 수 있습니다.

[상세 설정·플랫폼별 참고](docs/REFERENCE.md) · [릴리스·검증](docs/RELEASING.md) · [문제 제보](https://github.com/hojin-v/ai-battery/issues)
