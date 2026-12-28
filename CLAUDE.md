# 프로젝트 메모

## 규칙
- 주석·문서는 한국어.
- AI 모델(MediaPipe, UniGaze)은 입력 처리에만 쓴다. 보정 회귀·떨림 필터·대상 선택·입 벌리기 클릭은 직접 구현한 코드로 유지하고 외부 라이브러리나 API로 바꾸지 않는다.
- 기본적으로 개발은 Arch Linux + Hyprland, 시연은 Windows 학교 PC + Chrome. OS별 차이는 `backend/camera.py`와 setup/start 스크립트에만 둔다. Windows 동작은 깨지 않는다.
- 순수 로직은 `extension/core.js`와 보조 모듈 4개(`extension/pose_model.js`, `fast_cal.js`, `pose_filter.js`, `small_eye.js`)에 두고, 각각 `tests/core.test.cjs`·`pose_model.test.cjs`·`fast_cal.test.cjs`·`pose_filter.test.cjs`·`small_eye.test.cjs`에 테스트를 추가한다. 보조 모듈도 DOM 없이 Node에서 `require`된다.
- 변경 후 두 명령이 통과해야 한다:
  - `node --test tests/core.test.cjs tests/worker.test.cjs` (JS 전체 묶음은 `node --test tests/*.test.cjs`가 보조 모듈 테스트까지 모두 돈다)
  - `.venv/bin/python -m unittest discover -s tests -p 'test_*.py'` (카메라 선택 출력이 섞여 나오는 것은 정상. 마지막 `OK`만 확인)
- 작업이 끝난 후 사용자가 확인할 방법을 알려준 뒤 git 커밋한 후 git 커밋했다고 간단히 명시적으로 사용자에게 알려준다. `git add -A` 대신 바꾼 파일만 add한다(편집기 임시 파일이 섞인 적이 있다).
- 커밋 시에는 사용자가 수정한 config.toml과 CLAUDE.md를 포함한다.
- 사용자가 확인하는 방법을 이미 몇번 알려준 적이 있고, 알려줄 방법이 똑같다면 아주 간략하게 말하도록 한다.
- 파일의 역할, 메시지 형식, 코드만 봐선 모르는 사실(아래 지도·함정)이 바뀌면 이 파일과 문서의 해당 부분도 같이 고친다. 함수 이름·현재 값은 이 파일에 적지 않는다(grep과 config.toml로 본다).
- 문서: `README.md`는 대문(빠른 시작만), `docs/guide.md`는 사용자용 설명서, `docs/agent/*.md`는 분야별 설계 이유·측정 기록(agent용). 사용법이 바뀌면 guide, 방식을 바꾸거나 실험하면 agent 문서에 이유·수치를 남긴다. 설정값은 자주 바뀌므로 문서에 숫자로 적지 않는다(실험 당시 값·측정 결과만 적는다).
- If the docs and the existing code disagree, follow the existing code, and list every mismatch in your final reply

## 전체 흐름
```
웹캠 ─ backend/camera.py (LatestCamera: 별도 스레드, 최신 프레임만)
     → backend/tracker.py Tracker.read()
         MediaPipe FaceMesh(478점) → 3쌍 다점 눈꺼풀·홍채·요(yaw) 가시성 전처리  [backend/eye_preprocess.py]
         → 눈 열림(EyeState)·입 벌림(MouthState)  [backend/gestures.py]
         → 12점 강건 PnP + 개인 얼굴 비율 적응 + 스무더  [backend/head_pose.py]
         → 얼굴 정규화(224×224) → UniGaze-B ONNX (별도 스레드, int8 기본) → gaze [yaw, pitch] rad
         → 안구 중심 기반 시선 기하(카메라 각도·평면 교점)  [backend/gaze_geometry.py]
     → backend/server.py  WebSocket /ws  (127.0.0.1:8765, 새 카메라 프레임마다 frame 전송, 크기는 config.toml `camera_size`를 MJPG로 요청)
     → extension/worker.js (서비스 워커: 소켓 1개, 현재 탭 하나에만 붙임, 보정 저장)
     → extension/content.js (페이지에 주입: 보정 화면, 커서, 대상 선택, 클릭)
         순수 계산은 extension/core.js (GazeCore), DOM 후보 수집은 extension/dom.js (GazeDOM)
         맨 위 프레임에는 보조 모듈 4개(pose_model·small_eye·fast_cal·pose_filter)가 core.js·content.js보다 먼저 주입되고, core.js·content.js가 이를 연결한다(`GazeCore.refreshModules()`)
```
- 시스템 마우스는 움직이지 않는다. 클릭은 `GazeDOM.press`: pointerdown·mousedown → `focus()` → pointerup·mouseup → `click()`.
- iframe 속 요소: 모든 프레임에 manifest `content_scripts`로 core·dom·`frame.js`가 들어간다. content.js `askFrames`가 `frameRelay`로 워커에 부탁 → 워커가 `chrome.tabs.sendMessage(..., {frameId})`로 frame.js에 `frameCollect`/`frameClick` 전달. 좌표는 iframe 내용 왼쪽 위만큼 옮기고, id는 content.js가 `e`+번호로 다시 붙인다(맨 위 페이지 요소 id와 겹치지 않게).
- 입을 `[click]` 최대 시간보다 오래 벌렸다 다물면(`MouthClick`/`Blink`의 `result === 'long'`) content.js `setMode('menu')`. 메뉴·탭·키보드 버튼은 shadow DOM `#overlay`의 `<button>`이고 `candidates()`가 페이지 요소와 같은 후보로 넣는다(`overlay: true`, 누르면 `element.click()`). 메뉴·탭 화면이면 그 버튼만 후보. 스크롤 모드는 대상 선택 대신 보이지 않는 끝내기 버튼(`scrollExit`)이 입 클릭 대상.
- 가상 키보드: 조합 중인 단어의 누른 키(`kb.jamo`)를 es-hangul `assemble`로 글자로 만들고, `textChange`로 바뀐 끝부분만 `GazeDOM.type`(execCommand delete/insertText)으로 고친다. 추천은 `words/*.json`을 `disassemble`한 자모 앞부분으로 찾는다(`suggest`).
- 대상 선택은 `NearestSelector`(기본)와 `BayesSelector`(`B` 키 또는 config `[select] method`). 둘 다 로컬이고 외부 API는 쓰지 않는다(예전 Jev API 연동은 삭제).
- 클릭 기본은 입 벌리기(`MouthClick`). config.toml `[click] enabled = false`면 클릭·메뉴를 아예 끄고(`NoClick`, 입을 벌려도 시선이 멈추지 않는다), `mode = "eyes"`면 양눈 감기(`Blink`).

## 파일 지도
| 파일 | 역할 · 코드만 봐선 모르는 것 |
|---|---|
| `backend/server.py` | FastAPI 서버(`/health`, `/demo/`(`demo/` 폴더 그대로), `/ws`). 세션은 동시에 1개만. 인증(origin + `runtime.json` 토큰) 뒤 맨 먼저 `settings`를 보낸다. 보정 기록은 `logs/pursuit.jsonl`, 클릭 기록은 `logs/clicks.jsonl`에 한 줄씩 쌓인다(config.toml `save_calibration_log = false`면 둘 다 저장 안 함) |
| `backend/tracker.py` | 카메라 프레임 → `frame` 메시지. 시선 모델은 별도 스레드라 느려도 눈·입 판정 프레임은 막히지 않는다. 얼굴 잃음·사람 바뀜 직후 250ms와 500ms 넘게 늦은 시선 결과는 버린다. 눈 감는 중·준비 전 시선 차단은 config `[eyes] gaze_unblock_ms`를 쓰고, 이미 걸린 250ms 차단보다 짧은 값으로 덮어쓰지 않는다. 얼굴을 여러 개 찾고 `FaceLock`이 사용자 얼굴을 고른다(처음엔 가장 큰 얼굴, 이후 같은 자리 얼굴, 훨씬 작은 뒷사람은 무시). 얼굴을 잃으면 입·눈 상태와 함께 자세 스무더·머리 이력을 초기화하고, 사람이 바뀌면 개인 얼굴 비율과 `EyeState` 기준선까지 초기화한다 |
| `backend/head_pose.py` | 12점 확장 강체 Huber/IRLS PnP(6점만 들어오면 자동 폴백). 고개를 좌우로 돌리면 먼 쪽 눈의 가중치를 줄이고, 정면 프레임에서 개인 얼굴 비율을 적응하며, SO(3)/이동 One-Euro 스무더로 자세를 다듬는다. 안구 중심(`eyeCenter`)도 여기서 추정한다 |
| `backend/eye_preprocess.py` | 3쌍 다점 EAR, 홍채 지름 대비 눈꺼풀 개구율(`lidToIris`), 고개 좌우 돌림 원근 보정·눈별 가시성 가중치, 작은 눈에 불리하지 않은 품질 지표(`eyeQuality`) |
| `backend/gaze_geometry.py` | 정규화 공간 시선 → 카메라 기준 각도(`gazeCamera`)·얼굴 중심 평면 점(`gazePlane`)·`eyeCenter` 기반 평면 점(`gazeEyePlane`). 정규화 공간 카파·이득 보정과 기울어진 화면 평면 교점도 있다. 순수 numpy. 정규화 회전·벡터 부호 규약은 UniGaze 공식 코드와 같다 |
| `backend/intrinsics.py` | 카메라 내부 파라미터 파일 읽기(저장소 기준 경로), 영상 크기에 맞추기, 크기마다 한 번 만든 표로 왜곡 펴기, 체스판 재기 계산. `"auto"` 모드는 저장소 루트의 `camera_intrinsics.json`을 자동으로 읽고 없거나 깨졌으면 조용히 추정값으로 넘어간다. 추정 초점거리 계수도 이 파일에 있다 |
| `backend/gestures.py` | 눈·입 판정. 눈은 사람마다 평소 뜬 눈(80분위)을 기준으로 삼고, 눈·입 모두 문턱값 두 개로 상태가 깜빡이지 않게 한다. 작은 눈 하한선 완화, 양방향 기준선 적응(크게 뜬 뒤 위로만 고착되던 문제 해소), 폐안 하한 대비 보정(아래 보기 감쇠), 고개 좌우 돌림 원거리 눈 보호, 홍채 개구율 융합, 깜빡임 속도 게이트, 사람 바뀜용 `reset()` |
| `backend/camera.py` | OS별 카메라 열기(Windows DSHOW / Linux V4L2)와 최신 프레임만 남기는 읽기 스레드. 큰 크기는 MJPG를 요청하지 않으면 YUYV로 10fps가 되는 웹캠이 있다. Windows DSHOW는 크기를 바꾸면 형식이 되돌아가 MJPG를 크기 뒤에 다시 요청해야 한다. 시작 때 고른 카메라 번호는 `CONFIG`에만 넣고 config.toml 파일은 바꾸지 않는다. 카메라 이름은 OpenCV가 주지 않아 Linux는 `/sys/class/video4linux`, Windows는 DirectShow 장치 목록(OpenCV DSHOW 번호와 같은 순서)을 ctypes COM 호출로 읽는다. 오래 켜 두면 DSHOW 연결만 초당 1장꼴로 느려지는 일이 있어 `StallWatch`가 멈춤을 판정해 스스로 다시 연다 |
| `backend/config.py`, `config.toml` | 모든 사용자 설정. config.toml은 git에 포함되고 사용자가 직접 고친다(BOM 있어도 읽음) |
| `extension/manifest.json` | MV3. 모든 프레임에는 최소 스크립트(core·dom·frame.js)만 자동으로 들어가고, 보조 모듈 4개와 content.js는 워커가 지금 탭에만 주입한다. `words/*.json`은 web_accessible_resources |
| `extension/worker.js` | 서비스 워커: 서버 소켓 1개, 지금 보는 탭 하나에만 붙인다. 활성 탭에 보조 모듈 4개를 `core.js`·`content.js` 앞에 주입한다. 보정·서버 `settings`를 기억했다가 새로 붙는 탭에 넘긴다. iframe 중계, 탭 목록·전환, 실행 중 화면 꺼짐 방지 |
| `extension/content.js` | 페이지 쪽 전부(보정 화면, 커서, 대상 선택, 클릭, 메뉴·스크롤·탭·키보드 화면). UI는 닫힌 shadow DOM. 화면에 띄운 버튼도 페이지 요소와 같은 후보로 골라 입 클릭으로 누른다. 이미 초점이 있는 입력칸은 focusin이 다시 안 나서 시선 클릭 뒤에도 키보드를 연다 |
| `extension/core.js` | DOM 없는 순수 계산(보정 회귀, 클릭 판정, 필터, 대상 선택, 추천 등)과 보조 모듈 연결. Node 테스트도 같은 파일을 `require`한다. `SETTINGS`는 서버 값이 오기 전·테스트용 기본값 |
| `extension/pose_model.js` | 3D 물리 자세 불변 보정 모델: 정규화 공간 카파·이득·기울어진 화면 평면·깊이 배율·머리 누설·눈꺼풀 보정을 변수 투영 LM과 표본 분산에 연동된 사전분포로 맞춘다. 클릭으로 전체 밀림을 빼고(첫 클릭부터) 자세까지 다시 맞추는 온라인 적응과 PnP 단일 프레임 튐을 누르는 안정기도 있다 |
| `extension/fast_cal.js` | 한 바퀴 보정(`mode = "fast"`): 점 순서, 점마다 표본 수집·잠금 판정(시간은 점이 도착한 때부터, 표본이 거의 없으면 시간이 지나도 기다린다), MAD 이상치 제거, SO(3) 회전 요약, 많이 안 맞은 점만 다시 보게 고르기와 두 번 본 값 합치기 |
| `extension/pose_filter.js` | 시선 고정·보류·데드존 없는 연속 One Euro 커서 필터(신뢰도 완화·머리 회전 속도에 따른 차단주파수 부스트) |
| `extension/small_eye.js` | 작은 눈 적응 범위 판별, 지연(디바운스) 경고, 프레임 신뢰도, 눈꺼풀 피치 보정 도우미 |
| `extension/dom.js` | DOM 도우미(후보 수집, 가려짐 검사, 클릭 이벤트, 글자 입력, 스크롤 상자 찾기). 글자는 execCommand로 넣어야 React·contenteditable 편집기도 받아들인다. 후보 영역은 블록 상자 전체, 인라인 링크만 글자 줄(링크를 글자 줄로만 재면 카드·목차가 빠졌다). 선택자 밖의 JS 전용 버튼은 시선 주변 `cursor: pointer`로 찾는다 |
| `extension/frame.js` | 맨 위가 아닌 프레임에서만 동작. 워커가 중계한 `frameCollect`/`frameClick`에만 답한다 |
| `extension/vendor/es-hangul.js` | es-hangul의 `assemble`·`disassemble`만 묶은 파일(전역 `Hangul`). 다시 만드는 명령은 `docs/agent/keyboard.md` |
| `extension/words/ko.json`, `en.json` | 추천 단어(빈도순). `scripts/build_words.py`로 생성, CC-BY-SA 4.0 |
| `my_words.txt` | 사용자가 직접 넣는 추천 단어(한 줄에 하나, `#` 뒤 무시). 서버가 `settings.words`로 보내고 content.js가 빈도 목록 끝에 붙인다(우선순위 없이 같은 단어 취급, 사용자 요청). 한글이 있으면 한글 키보드용. ANSI로 저장돼 못 읽으면 연결은 유지하고 빈 목록 |
| `extension/popup.html`, `popup.js` | 토큰 입력, 시작/다시 보정/중지, 상태, 스위치 두 개(정보 표시, 키보드 자동 표시) |
| `demo/` | 시연 페이지(`/demo`). `index.html` 첫 화면(테스트 \| 게임), `test.html` 기능 점검(예전 demo.html), `games.html` 목록, `ghost`·`ship`·`mole`·`math.html` 게임. `gaze.js`가 content.js가 보내는 시선 좌표(없으면 마우스)를 받고, `kit.js`는 게임 공용(캔버스·입자·효과음·최고 점수), `style.css`는 공용 모양. 바라보거나 누를 것은 화면 양옆과 아래 끝을 조금 뺀 '무대' 안에만 두고(카메라에서 먼 쪽은 시선 오차가 크다), 배경은 창 전체(`view.full`)에 그린다. 빼는 크기는 `config.toml` `[game]`이고, 서버가 `/demo/settings.js`로 요청마다 다시 읽어 넘기므로 새로고침만 하면 된다. 그래서 게임 코드는 `innerWidth`가 아니라 `view.w/h`를, 시선은 무대 좌표인 `gaze.x/y`를 쓴다. 유령·운석·셈 게임 장면은 캔버스로 그리고, 두더지는 Blender로 미리 구운 그림(`img/mole/`, 작은 화면용·큰 화면용 중 한 벌만 읽음)과 `mole_fx.js`(흙·먼지·고리·점수 글자)를 쓴다. 모두 인터넷 없이 동작한다. `img/*.jpg`는 게임 목록용 실제 게임 화면 캡처. 게임은 모두 클릭 없이 좌표만 쓴다(두더지·덧셈 곱셈은 응시, 시작 버튼만 클릭) |
| `vendor/unigaze.py` | UniGaze-B를 torch만으로 다시 쓴 것. 설치 때 ONNX 변환에만 쓴다 |
| `scripts/` | `download_models.py`(가중치 → ONNX), `build_words.py`(추천 단어), `check_cpu.py`(카메라 없이 모델 점검, setup.ps1 마지막에 실행), `check_camera.py`(카메라·얼굴·시선 확인), `compare_inputs.cjs`(보정 기록으로 시선 입력 방식별 오차 비교), `replay_clicks.cjs`(클릭 기록으로 클릭 연속 보정 켬/끔 비교), `compare_selectors.cjs`(보정 기록의 떨림으로 대상 고르기 방식 비교), `compare_filters.cjs`(보정 기록으로 떨림 필터의 떨림·따라감 비교), `calibrate_camera.py`(휴대폰·태블릿 화면 체스판으로 카메라 내부 파라미터 재기), `bench_mega_cook.cjs`(가상 사용자로 빠른 보정·자세 모델·자세 필터 비교), `bench_backend_pose.py`(가상 얼굴로 머리 자세·시선 평면 교점 오차, 눈 판정 오탐 측정), `mole_bake/`(두더지 게임 그림을 굽는 Blender 스크립트. 카메라·구멍 위치는 `base.py` 한 곳), `pack_mole.py`(구운 그림 → `demo/img/mole/`, 메모리 상한을 넘으면 실패) |
| `setup.*`, `start.*` | uv로 Python 3.11 venv·CPU torch·requirements·모델 변환 / 서버 실행 |

## 테스트 파일
| 파일 | 대상 |
|---|---|
| `tests/core.test.cjs` | core.js 전부(클릭 판정·메뉴용 long, 회귀, 필터, 선택기, 보정 순서·중앙값, 드리프트, 눈 크기, 추천, 조합 글자 바꾸기, 스크롤 속도) |
| `tests/worker.test.cjs` | worker.js를 가짜 `chrome`·WebSocket·타이머로 `vm`에서 실행(`harness()`). 탭 전환, 재연결, 보정 저장/폐기, 초점 처리, iframe 중계, 탭 고르기(`listTabs`/`switchTab`) |
| `tests/test_backend.py` | `/health`, `/demo` 페이지들, 소켓 인증·정리·처음 `settings`, 보정·클릭 기록 저장 |
| `tests/test_gaze_geometry.py`, `test_intrinsics.py` | 시선 되돌리기(머리 자세가 달라도 같은 평면 점), 카메라 파라미터(체스판 찾기, 알려진 카메라 되찾기, 크기 맞추기, 표 다시 쓰기) |
| `tests/pose_model.test.cjs`, `fast_cal.test.cjs`, `pose_filter.test.cjs`, `small_eye.test.cjs` | 각 보조 모듈(자세 모델·빠른 보정·자세 필터·작은 눈 도우미) |
| `tests/test_head_pose.py`, `test_eye_preprocess.py` | 12점 강건 PnP·개인 얼굴 비율·스무더, 다점 EAR·`lidToIris`·요 가시성 가중치 |
| `tests/test_face_lock.py` | 여러 얼굴 중 사용자 얼굴 고르기(가장 큰 얼굴, 따라가기, 뒷사람 무시, 잊기) |
| `tests/test_gestures.py`, `test_normalization.py`, `test_tracker_async.py`, `test_camera.py` | 눈·입 판정, 얼굴 정규화·머리 각도·텐서, 느린 모델이 눈 프레임을 막지 않는지, 카메라 선택·멈춤 판정·다시 열기(가짜 카메라) |

## 메시지
서버 ↔ 워커 (`/ws`, JSON)
- 워커 → 서버: 처음 `{type:'auth', token}` (5초 안). 이후 `calibrationLog`, `clickLog`, `stop`. 두 기록에는 `calibrationMode`(`fast`/`standard`), `modelKind`, `order`(본 점 순서, 다시 본 점 포함), `steps`(단계별 요약), `pose`, `poseBase`(자세 모델이 쓴 표본), `normRotation`, `eyeCenter`가 들어간다.
- 서버 → 워커: `settings {click, select, calibration, scroll, keyboard, shortcuts, eyes, words}`(인증 직후 한 번. `words`는 `my_words.txt`를 연결마다 다시 읽은 단어 배열), `status {message}`, `frame {...}`, `error {error, recoverable?}`. 토큰·origin이 틀리면 close 1008.
- `frame` 필드: `valid, time(ms, 촬영 시각), eyesReady, closing, closed, openness, smallEye, blinkTransient, mouthOpen, mar, ear, eyeQuality, cameraFps, gazeFps, cameraSize [w, h]`(fps는 최근 2초 기준, 정보 상자 표시용)와 선택적으로 `lidToIris`, `iris3dOffset`. 시선이 나온 프레임에만 `gaze [yaw, pitch], gazeTime, captureAgeMs, inferenceMs, headRoll, headDistance(mm), headPitch, headYaw, iris, normRotation(정규화 회전 3×3 행 순서), faceCenter(mm, 카메라 좌표), eyeCenter, leftEyeCenter, rightEyeCenter, headRotation, poseQuality, faceAngle, faceBrightness(얼굴 조각 평균 밝기 0~255), frameBrightness(화면 전체 평균 밝기, 어두움 알림용)`, 모든 프레임에 `intrinsics`(`measured` = config `camera_intrinsics` 파일을 씀, `estimated` = 추정값), 그리고 `gazeCamera`(카메라 기준으로 되돌린 [yaw, pitch])·`gazePlane`(얼굴 중심에서 나간 시선이 카메라 평면에 닿는 점 [x, y] mm, 화면 반대쪽을 보면 없음)·`gazeEyePlane`(안구 중심에서 나간 시선의 평면 점). `gaze`는 정규화 공간 값 그대로다. content.js는 config `gaze_input`(`pose`, `eye_plane`, `plane`, `camera`, `normalized` 5종)에 따라 `gaze`를 바꿔 쓰고 원래 값은 `gazeNormalized`에 둔다(`selectGaze`). `pose`는 `gaze`를 `gazeEyePlane`(없으면 `gazePlane`, 그것도 없으면 정규화 원본)으로 두고, 정규화 시선·`normRotation`·`eyeCenter`는 프레임에 그대로 남겨 자세 모델이 직접 쓴다. 실패 시 `error`/`gazeError`.

워커 ↔ 페이지 (`chrome.tabs.sendMessage` / `runtime.sendMessage`, 모두 `context`(UUID)로 오래된 페이지 메시지를 거른다)
- 워커 → 페이지: `start {context, calibration, settings}`(워커가 기억한 마지막 `settings`), `suspend`, 그리고 서버 메시지(`settings`, `status`, `frame`)를 맨 위 프레임(`frameId: 0`)에만 그대로 전달. `frame`은 페이지가 처리를 마치고 답해야 다음 것을 보내고, 그 사이 온 것은 최신 하나만 남긴다(느린 페이지에서 몇 초 전 시선이 쌓였다). 그래서 content.js는 처리한 **뒤에** 답한다.
- 페이지 → 워커: `calibrated {model, layout}`, `calibrationInvalid`, `recalibrate`, `calibrationLog`, `clickLog`(클릭마다; 워커가 서버로 넘긴다), `uiStatus`, `stop {reason}`, `listTabs`(→ 이 창의 http/https 탭 `[{id, title, url, active}]`), `switchTab {tabId}`(→ true/false), `frameRelay {frameId, request}`(request는 `frameCollect {x, y, radius}` → 후보 배열, `frameClick {id}` → true/false만 허용).
- content.js → 페이지: `127.0.0.1`·`localhost`의 8765 포트 `/demo…` 페이지에만 필터를 거친 시선 좌표를 `window.postMessage({type:'eye_cur:gaze', x, y})`로 보낸다(다른 사이트는 시선 위치를 못 보게). 입을 벌리는 동안·시선을 잃었을 때는 보내지 않는다.
- 워커 → frame.js: `frameRelay`의 request를 그대로 해당 `frameId`에만 보낸다. 워커가 탭 전체로 보내는 다른 메시지에는 frame.js가 답하지 않는다.
- 팝업 → 워커(sender.tab 없음): `getStatus`, `start {tabId, token}`, `stop`, `recalibrate {tabId}`.

저장소(`chrome.storage.local`): `pairingToken`, `showInfo`, `autoKeyboard`, `calibration {model, layout}`.
- 저장된 보정은 `layout`(content.js `geometry()` = 창의 실제 픽셀 크기(inner × devicePixelRatio)·위치·핀치 확대, 비교는 core.js `sameLayout`)과 `model.method`(`CALIBRATION_METHOD`)가 같을 때만 다시 쓴다. 사이트마다 다른 페이지 확대는 실제 크기를 바꾸지 않으므로 보정을 유지한다(예전엔 탭을 바꿀 때마다 다시 보정했다). `smoothing`은 비교하지 않는다(확장 새로고침 전부터 열린 탭의 옛 core.js와 값이 달라 탭을 오갈 때마다 다시 보정했다). 시선 모델·보정 방식·기본 카메라 크기(초점거리 추정이 바뀜)를 바꾸면 `CALIBRATION_METHOD` 문자열을 바꿔 예전 보정을 버리게 한다.

## 조정 값 위치
사용자가 바꿀 값은 모두 `config.toml`에 있다(뜻은 그 파일 주석). `[mouth]`·`[eyes]`는 `backend/gestures.py`·`backend/tracker.py`, `[face]`는 `backend/tracker.py`가 읽고, `[click]`·`[select]`·`[calibration]`·`[scroll]`·`[keyboard]`·`[shortcuts]`·`[eyes]`는 서버가 `settings` 메시지로 확장에 보내 `core.js` `configure()`가 덮어쓴다(`[eyes]`는 작은 눈 적응 판정에 확장도 쓴다). `core.js` `SETTINGS`의 숫자는 서버 값이 오기 전·테스트용 기본값이라 config.toml과 달라도 된다(빠른 보정의 시간 값은 서버 `settings`가 온 뒤 config.toml 값이 쓰인다). 값을 하나 더 늘릴 때는 config.toml, `SETTINGS`, 쓰는 곳을 같이 고친다. `[game]`(게임 여백)은 확장을 거치지 않고 `/demo/settings.js`로 `demo/gaze.js`에 간다. 바로가기는 `SETTINGS`가 아니라 `SHORTCUTS` 배열(http/https만, 최대 9개), 내 추천 단어는 `MY_WORDS` 배열(`my_words.txt`).

config.toml 밖에 있는 값:
| 값 | 위치 |
|---|---|
| 메뉴 버튼 글자 크기 | `extension/content.js` 스타일 `#overlay button{font}` |
| 탭 카드 수, 추천 수 | `extension/content.js` `TABS_PER_PAGE`, `core.js` `suggest`의 `count` |
| 보정 점·순서 | `extension/core.js` `CALIBRATION_POINTS`/`CALIBRATION_ORDER`(standard 18단계), `extension/fast_cal.js` 순서와 기본값(fast 9단계 + 다시 볼 점) |
| 후보 탐색 반경 | `extension/content.js` `candidates()` |
| 떨림 필터 목록·기본 | `extension/core.js` `FILTERS`, `DEFAULT_FILTER`(F 키로 순환). 목록 맨 끝의 `자세 적응(Pose)`(`pose_filter.js`)는 `gaze_input = "pose"`일 때 기본으로 고른다(F 키로 직접 고르면 그대로 둔다) |
| 드리프트 보정 | `extension/core.js` `DRIFT_GAIN`/`DRIFT_MAX_SIZE_PX`, 켜기는 content.js `CLICK_DRIFT` |
| 눈 크기 경고 여유 | `extension/core.js` `EYE_MARGIN` |
| 카메라 멈춤 판정·다시 열기 간격 | `backend/camera.py` `StallWatch` |

## 함정
- content.js는 탭마다 `executeScript`로 주입되고 `__gazeInstalled`로 한 번만 설치된다. 확장을 새로고침해도 이미 열린 탭에는 옛 스크립트가 남으므로 페이지도 새로고침해야 한다.
- Linux(Hyprland)에서는 팝업을 여는 것만으로 창 초점이 `WINDOW_ID_NONE`이 된다. 그래서 보정 중에는 초점을 따지지 않고(worker `calibrating()`, content `unfocused`), 팝업의 다시 보정은 `tabId`를 직접 받는다.
- 보정·클릭 기록은 거의 다 사용자 한 사람 것이다. 이 기록에서 고른 고정 보정값(사전값)은 다른 사람에게 맞지 않는다: 휨 사전값은 EOTT 38명 중 32명에게 더 나빴다(`docs/agent/calibration.md` "여러 사람 자료로 확인"). 그런 값은 저장소 밖 `~/atelier/datasets/eott`(51명 자료와 분석 스크립트)로 먼저 확인한다.
- UniGaze 출력은 [pitch, yaw]지만 tracker가 [yaw, pitch]로 바꿔 보낸다. 보정·기록은 모두 [좌우, 위아래] 기준. pitch는 **위가 +**(아래를 보면 음수)이고, `EyeState.update`의 `gaze_pitch`만 아래가 +라 tracker가 뒤집어 넘긴다.
- 클릭 등으로 보정 모델을 새로 만들 때는 받은 모델의 `method`·`calibratedAt` 등을 반드시 이어받는다. `method`가 빠지면 페이지를 옮길 때 저장된 보정이 버려진다.
- 예전 2D 회귀(`fitPoints`, `gaze_input`이 `pose`가 아닐 때)는 시선 값 2개만 쓴다. 홍채·머리 값은 기록과 패널 표시용이다(그냥 입력으로 넣으면 9점에서 과적합했다). 기본 `gaze_input = "pose"`는 3D 광선-평면 물리 모델로 `gazeNormalized`, `normRotation`, `eyeCenter`, 머리 각도, 눈 열림을 함께 쓰되, 표본 분산에 연동된 사전분포로 정적 9점 보정의 과적합을 막는다.
- MV3에서 manifest가 `core.js`를 먼저 주입한 뒤 워커가 보조 모듈을 넣으면, `core.js`의 중복 실행 가드 때문에 보조 모듈 참조가 비어 있을 수 있다. 그래서 `content.js`가 시작할 때 `GazeCore.refreshModules()`를 부른다.
- 콜드 스타트에서는 `settings`가 WebSocket 인증 뒤에 도착한다. 그 전에는 `gaze_input`이 기본값이라 저장된 보정이 달라 보이므로, 저장 보정을 버릴지는 `settings`를 받을 때까지 미룬다.
- 서버는 동시에 세션 1개만 받는다. 이전 연결 정리 중이면 `recoverable` 오류를 보내고 워커가 다시 시도한다.
- 스크롤 모드에서는 `scroll` 이벤트가 `invalidate()`를 부르지 않는다(부르면 필터·입 클릭이 매번 끊긴다).
- content.js의 `stopped` 메시지 처리는 워커가 보내지 않아 쓰이지 않는다. 워커 `stop()`은 `suspend`를 보내는데 content.js가 그 `message`를 표시하지 않는다.
- `models/`에 옛 `GazeTR-H-ETH.pt`가 남아 있지만 코드는 쓰지 않는다(git 제외 폴더).
- 한 프로세스에서 같은 카메라를 두 번 열어 두고 하나를 닫으면 남은 쪽도 다시는 프레임을 못 받는다(DSHOW). 카메라를 다시 열 때는 옛 연결을 먼저 닫는다.
- Windows 경로에 한글이 있으면 MediaPipe가 모델 파일을 못 연다(setup/start가 검사).
