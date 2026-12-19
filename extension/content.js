(() => {
  if (globalThis.__gazeInstalled) return;
  globalThis.__gazeInstalled = true;
  // true: 클릭할 때마다 그 요소를 보고 있었다고 보고 시선 오프셋을 고친다(클릭 보정). 효과를 아직 측정하지 않아 기본은 끔
  const CLICK_DRIFT = false;
  // 시연 게임용: 로컬 서버의 /demo 페이지에만 시선 좌표를 넘긴다(다른 사이트는 사용자의 시선 위치를 못 본다)
  const DEMO_PAGE = ['127.0.0.1', 'localhost'].includes(location.hostname) && location.port === '8765' && location.pathname.startsWith('/demo');
  // 맨 위 프레임에는 manifest가 core.js를 먼저 넣고 worker.js가 자세·빠른 보정 모듈을 나중에 넣는다: 늦게 들어온 모듈을 GazeCore에 붙인다
  globalThis.GazeCore.refreshModules?.();
  const {gazeInput, selectGaze, calibrationOrder, predictFrame, POSE_FILTER_NAME, PointCollector, robustPointSummary, cancelLinearDrift, fastCalibrationProgress, FAST_CAL_DEFAULTS,
    fitPoseModel, refitPoseWithClicks, poseSample, PoseStabilizer, adaptiveEyeRange, DebouncedEyeWarning, frameConfidence,
    clickSample, refitWithClicks, predict, Blink, MouthClick, NearestSelector, BayesSelector, MovingAverage, ExponentialSmoothing, FixationFilter, FILTERS, DEFAULT_FILTER, RateMeter, jitter, sameLayout, CALIBRATION_POINTS, CALIBRATION_ORDER, calibrationProgress, gazeRecord, medianGaze, fitPoints, average, correctDrift, eyeRange, eyeSize, suggest, textChange, scrollSpeed, mouthPhase, mouthRing, SETTINGS, SHORTCUTS, MY_WORDS, configure} = globalThis.GazeCore;
  // 조정 값(config.toml → 서버 → settings 메시지). 객체를 잡아 두면 값이 바뀌어도 새 값을 본다
  const CLICK = SETTINGS.click, CAL = SETTINGS.calibration;
  // 클릭 방식: config.toml [click] mode. 'mouth' = 입 벌리기 클릭(기본), 'eyes' = 양눈 감기 클릭
  const usesMouth = () => CLICK.mode !== 'eyes';
  const seconds = ms => (ms / 1000).toFixed(1);
  const clickHint = () => usesMouth() ? `입을 ${seconds(CLICK.mouth_min_ms)}~${seconds(CLICK.mouth_max_ms)}초 벌렸다 다무세요` : `양눈을 ${seconds(CLICK.eyes_min_ms)}~${seconds(CLICK.eyes_max_ms)}초 감았다 뜨세요`;
  // 대상 고르기: config [select] method("nearest" 가까운 순 머무름 / "bayes" 증거 누적). 정보 표시를 켜면 B 키로 바꿔 볼 수 있다
  const selectors = {nearest: {name: '가까운 순', create: () => new NearestSelector()}, bayes: {name: '증거 누적', create: () => new BayesSelector()}};
  let selectMethod = null, nearest = null;
  function useSelector(method) {
    selectMethod = selectors[method] ? method : 'nearest';
    nearest = selectors[selectMethod].create();
  }
  useSelector(SETTINGS.select.method);
  let selectorTouched = false; // 사용자가 B 키로 직접 골랐으면 늦게 온 서버 설정(settings)이 덮어쓰지 않는다
  let selectSwitches = 0, lastSelectedId = null; // 클릭 사이에 선택이 몇 번 바뀌었는지(클릭 기록용: 적을수록 덜 튄다)
  // F 키로 순환하는 떨림 제거 필터(목록과 설명은 core.js FILTERS)
  const filterChoices = FILTERS;
  let filterIndex = DEFAULT_FILTER;
  let filter = filterChoices[filterIndex].create();
  let filterTouched = false; // 사용자가 F 키로 직접 골랐으면 새로 시작해도 그대로 둔다
  // 기본 필터: 자세 모델(gaze_input = "pose")이면 머리 자세·신뢰도를 보는 자세 적응 필터, 아니면 응시 고정(DEFAULT_FILTER)
  // 필터가 실제로 바뀐 경우에만 새로 만든다(같은 필터를 다시 만들면 쌓아 둔 상태가 날아간다). 바꿨으면 true
  function useDefaultFilter() {
    if (filterTouched) return false;
    const pose = filterChoices.findIndex(choice => choice.name === POSE_FILTER_NAME);
    const next = gazeInput() === 'pose' && pose >= 0 ? pose : DEFAULT_FILTER;
    if (next === filterIndex) return false;
    filterIndex = next;
    filter = filterChoices[filterIndex].create();
    return true;
  }
  // 자세가 한 프레임만 튄 것을 붙잡는 안정기와 작은 눈에서 경고가 깜빡이지 않게 하는 디바운서(없는 모듈이면 null)
  const poseStabilizer = PoseStabilizer ? new PoseStabilizer() : null;
  const eyeWarning = DebouncedEyeWarning ? new DebouncedEyeWarning() : null;
  let trail = []; // 최근 3초의 {raw, filtered, time}: 떨림 계산과 그래프용
  let lockGaze = null; // 클릭 대상이 고정되는 순간의 예측 위치(px): 클릭이 끝나면 드리프트 보정에 쓴다
  let lockInput = null; // 같은 순간의 시선 입력(중앙값)과 세 입력·얼굴 위치: 클릭 연속 보정과 클릭 기록에 쓴다
  const GRAPH_MS = 3000;
  const JITTER_MS = 1500;
  // 9점 응시 보정 시간은 config.toml [calibration] (CAL.settle_ms 등). 기본: 점마다 0.8초는 눈이 옮겨 가는 시간이라 버리고, 0.6초 동안 표본을 모은다(0.8초와 정확도가 거의 같았다).
  // 0.8초인 이유: 눈꺼풀은 눈보다 늦게 내려와서, 아래쪽 점에서는 0.5초가 지나도 시선 값이 계속 바뀌었다.
  // 기록 2개에서 0.8~1초 뒤 값만 쓰면 아래 줄 오차가 줄었다(88→57px, 106→80px)
  // 보정을 켜면 첫 점이 (서버·모델 준비와 상관없이) 바로 한 번 작아지며 눈길을 끌고, 그 뒤 CAL.lead_ms 더 기다렸다가 첫 점 시계를 시작한다
  // 저장된 보정이 어떤 시선 모델·방식으로 만들어졌는지 표시: 둘 중 하나라도 바뀌면 예전 보정은 이어 쓰지 않고 다시 보정한다
  // (GazeTR과 UniGaze는 같은 곳을 봐도 출력 각도가 달라서, 예전 보정 계수를 그대로 쓰면 엉뚱한 곳을 가리킨다)
  // 'unigaze-pose-fast-v2': 자세 모델·빠른 보정(점 10개)을 넣으면서 올렸다. 예전 보정은 모델 모양이 달라 버리고 다시 보정한다
  const CALIBRATION_METHOD = 'unigaze-pose-fast-v2';
  // 시선 입력 방식(config.toml [calibration] gaze_input)도 보정 방식에 넣는다: 정규화 각도로 맞춘 계수를 평면 교점에 쓰면 엉뚱한 곳을 가리킨다
  const calibrationMethod = () => `${CALIBRATION_METHOD}-${gazeInput()}`;
  // 빠른 보정: 점 10개를 시선이 안정되면 바로 넘어가며 본다(core.js calibrationOrder, fast_cal.js PointCollector).
  // 시간은 fast_cal.js 기본값을 쓰고, 빠른 보정 전용 키(bottom_settle_ms 등)만 서버 설정을 따른다:
  // settle_ms·collect_ms 같은 공통 이름은 config.toml에서 18단계용 값(0.8초·0.6초)이라 그대로 쓰면 빠른 보정이 느려진다
  // 서버 설정(config.toml)이 아직 안 왔으면(콜드 스타트 직후 약 20ms) core.js 기본값은 18단계용이라 쓰지 않고 fast_cal.js 기본값을 쓴다.
  // 서버 설정이 온 뒤에는 [calibration]의 모든 시간 키를 그대로 따른다(config.toml이 빠른 보정 값을 쓰는 것이 기본이라 사용자가 고친 값이 반영된다)
  const FAST_TIMING_KEYS = ['lead_ms', 'settle_ms', 'bottom_settle_ms', 'collect_ms', 'min_collect_ms', 'min_records', 'lock_records', 'timeout_ms', 'lock_mad_rad', 'lock_mad_mm'];
  const fastTiming = () => hasServerSettings
    ? {...FAST_CAL_DEFAULTS, ...Object.fromEntries(FAST_TIMING_KEYS.filter(key => Number.isFinite(CAL[key])).map(key => [key, CAL[key]]))}
    : {...FAST_CAL_DEFAULTS, bottom_settle_ms: CAL.bottom_settle_ms, min_collect_ms: CAL.min_collect_ms,
      lock_records: CAL.lock_records, lock_mad_rad: CAL.lock_mad_rad, lock_mad_mm: CAL.lock_mad_mm};
  const useFastCalibration = () => CAL.mode === 'fast' && !!PointCollector && !!FAST_CAL_DEFAULTS && calibrationOrder() !== CALIBRATION_ORDER;
  // 안정 판정 단위: 각도(rad)를 쓰는 입력이면 'rad', 평면 점(mm)을 쓰면 'plane'
  const collectorKind = () => ['normalized', 'camera'].includes(gazeInput()) ? 'rad' : 'plane';
  const calibrationTiming = () => calibration?.fast ? fastTiming() : CAL;
  let currentContext;
  let running = false, host, shadow, model, calibration, smooth, clicker;
  // 콜드 스타트: 워커는 서버 인증이 끝나기 전(약 20ms)에 settings 없이 start를 보낼 수 있다. 그때 보정을 성급히 버리지 않으려고 판단을 미룬다
  let hasServerSettings = false; // 서버가 config.toml 값(settings)을 이미 보냈는가
  let pendingCalibration = null; // settings 없이 start로 받아 아직 검증이 끝나지 않은 저장 보정
  let selected = null;
  let lastFrame = 0, timer, layout, lastStatus = '';
  const pageRate = new RateMeter(), perf = {};
  let ids = new WeakMap(), idNumber = 0;
  let frameIds = new Map(), frameItems = [], frameBusy = false; // iframe 속 후보 (askFrames)
  // 팝업의 '화면에 정보 표시'. 사이트를 방해하지 않도록 기본은 꺼짐.
  // 켜야 왼쪽 아래 정보 상자가 보이고 단축키(F 필터, ESC 중지)가 동작한다
  let showInfo = false;
  let autoKeyboard = true; // 팝업의 '입력칸을 누르면 키보드 표시'
  // 메뉴(입을 2초 넘게 벌렸다 다물기)에서 들어가는 화면: null | 'menu' | 'scroll' | 'tabs' | 'keyboard' | 'shortcuts'
  let mode = null;
  let scrollExit = null, scrollVelocity = 0, scrollBox = null, scrollAimed = 0, scrollFrame = 0, scrollTime = 0;
  let tabList = [], tabPage = 0;
  const TABS_PER_PAGE = 8;
  // 가상 키보드 상태. jamo: 지금 조합 중인 단어의 누른 키들, shown: 그 단어로 입력칸에 이미 넣은 글자
  const kb = {lang: 'ko', shift: false, symbols: false, jamo: [], shown: '', suggestions: [], target: null};
  const KEY_ROWS = {
    ko: ['ㅂㅈㄷㄱㅅㅛㅕㅑㅐㅔ', 'ㅁㄴㅇㄹㅎㅗㅓㅏㅣ', 'ㅋㅌㅊㅍㅠㅜㅡ'],
    koShift: ['ㅃㅉㄸㄲㅆㅛㅕㅑㅒㅖ', 'ㅁㄴㅇㄹㅎㅗㅓㅏㅣ', 'ㅋㅌㅊㅍㅠㅜㅡ'],
    en: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
    symbols: ['1234567890', '.,?!@#-_\'', '()/:;~"+'],
  };
  const wordLists = {}; // lang → Promise<[{word, key}]>, 키보드를 처음 열 때 불러온다

  function send(message) { return chrome.runtime.sendMessage({...message, context: currentContext}).catch(() => {}); }
  function status(text) {
    if (!shadow || lastStatus === text) return;
    lastStatus = text;
    shadow.querySelector('#status').textContent = text;
    send({type: 'uiStatus', message: text});
  }
  function identify(element) {
    if (!ids.has(element)) ids.set(element, `e${++idNumber}`);
    return ids.get(element);
  }
  function invalidate() {
    selected = null; resetFilter(); lockGaze = null; lockInput = null;
    poseStabilizer?.reset(); eyeWarning?.reset();
    clicker?.reset();
    nearest.reset(); // 스크롤·탭 이동 뒤에는 머무름을 처음부터 다시 잰다
    if (shadow) { shadow.querySelector('#target').hidden = true; shadow.querySelector('#timer').hidden = true; }
  }
  function end(message) {
    running = false; clearInterval(timer); invalidate(); mode = null; resetComposition();
    if (shadow && message) {
      status(message);
      shadow.querySelector('#veil').hidden = true;
      hideCursor();
      // 중지 이유(서버 끊김 등)는 정보 표시를 꺼 두었어도 8초 동안 보여 준다
      shadow.querySelector('#panel').hidden = false;
      const notice = host;
      setTimeout(() => notice?.remove(), 8000);
      host = null; shadow = null;
      return;
    }
    host?.remove(); host = null; shadow = null;
  }
  function stop(message) { end(message); send({type: 'stop', reason: message}); }
  // 화면 위 실제 크기로 적는다(사이트마다 다른 페이지 확대에 흔들리지 않게). 비교는 core.js sameLayout
  function geometry() { return [Math.round(innerWidth * devicePixelRatio), Math.round(innerHeight * devicePixelRatio), screenX, screenY, visualViewport?.scale || 1].join(','); }
  // 보정 화면 안내 글: 빠른 보정이면 10점 안내, 아니면 18단계 안내
  const guideHtml = fast => fast ? '고개를 편하게 두고 움직이는 초록 점을 따라 보세요 · 약 10~12초<br>점선 화살표가 다음 자리입니다 · 시선이 안정되면 바로 이동합니다'
    : '머리를 고정하고 초록 점을 바라보세요. 점이 작아지면 가운데를 봅니다.<br>점선 화살표가 다음 자리입니다 · 9개 점을 앞으로 한 번, 거꾸로 한 번 · 약 27초';
  // step: 몇 번째 단계인지(빠른 보정 0~9, 18단계 0~17), order: 단계마다 볼 점 번호, records: 지금 점에서 모은 기록, log: 서버에 남길 모든 기록,
  // steps: 단계마다 이상치를 거른 요약(robustPointSummary), collector: 빠른 보정에서 지금 점의 PointCollector
  function newCalibration() {
    const fast = useFastCalibration();
    return {shownAt: null, createdAt: performance.now(), step: 0, records: [], log: [], fast, order: fast ? calibrationOrder() : CALIBRATION_ORDER,
      steps: [], collector: null, points: CALIBRATION_POINTS.map(target => ({target, medians: []}))};
  }
  // 저장된 보정을 지금 설정(방식)으로 이어 써도 되는지: 방식이 같을 때만. 클릭 보정을 껐으면 예전에 저장된 오프셋도 쓰지 않는다
  function usableSavedModel(saved) {
    const usable = saved?.model?.method === calibrationMethod();
    if (usable && !CLICK_DRIFT) delete saved.model.offset;
    return usable;
  }
  function start(message = {}) {
    // 서버 설정은 한 번 받으면 계속 유효하다(창 배치가 바뀌어 settings 없이 다시 시작해도 config.toml 값을 그대로 쓴다)
    hasServerSettings = !!message.settings || hasServerSettings; pendingCalibration = null; selectorTouched = false;
    if (message.settings) { configure(message.settings); useSelector(SETTINGS.select.method); }
    end(); currentContext = message.context; running = true; model = null; useDefaultFilter(); resetFilter(); clicker = usesMouth() ? new MouthClick() : new Blink();
    poseStabilizer?.reset(); eyeWarning?.reset();
    ids = new WeakMap(); idNumber = 0; lastStatus = ''; lastFrame = performance.now();
    layout = geometry();
    const saved = message.calibration;
    // 같은 창 배치에서 지금 방식으로 만든 보정만 이어서 쓴다. 평활(smoothing)은 비교하지 않는다:
    // 확장을 새로고침하기 전부터 열린 탭에는 옛 core.js가 남아 값이 달라서 탭을 오갈 때마다 보정을 다시 했다. 바꾼 평활은 다음 보정부터 쓴다
    if (saved && !sameLayout(saved.layout, layout)) send({type: 'calibrationInvalid'});
    else if (saved && !hasServerSettings) {
      // 서버 설정이 아직 없어 gaze_input이 기본값(plane)이다: 방식이 달라 보여도 저장 보정을 지우지 않고 settings가 올 때(receive) 다시 판단한다
      pendingCalibration = saved;
      if (usableSavedModel(saved)) model = saved.model;
    } else if (saved) {
      if (usableSavedModel(saved)) model = saved.model;
      else send({type: 'calibrationInvalid'});
    }
    calibration = model ? null : newCalibration();
    host = document.createElement('div');
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    shadow = host.attachShadow({mode: 'closed'});
    shadow.innerHTML = `
      <style>
      :host{all:initial}*{box-sizing:border-box}[hidden]{display:none!important}
      /* 보정 화면은 웹페이지처럼 밝게: 어두운 화면에서 보정하고 밝은 페이지에서 쓰면 얼굴 조명·동공 크기가 달라져 시선 값이 통째로 밀린다 */
      #veil{position:fixed;inset:0;background:#f6f7f9;pointer-events:auto}
      #choices{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);display:flex;gap:12px}
      #choices button{padding:12px 22px;font:600 16px system-ui;border-radius:8px}
      #use{background:#21dba0;color:#071b2a}
      #next{position:fixed;width:46px;height:46px;border:3px dashed #9ca3af;border-radius:50%;transform:translate(-50%,-50%)}
      #dot{position:fixed;width:22px;height:22px;border:6px solid #21dba0;border-radius:50%;background:#111827;transform:translate(-50%,-50%)}
      /* 빠른 보정: 시선을 모으는 중이면 또렷한 빛, 시선이 안정되어 잠기려는 순간에는 초록 맥박이 한 번 퍼진다 */
      #dot.collecting{box-shadow:0 0 0 4px #21dba033,0 0 10px 2px #21dba099}
      #dot.locked{box-shadow:0 0 0 5px #21dba066,0 0 16px 4px #21dba0cc;animation:lockPulse .4s ease-out}
      @keyframes lockPulse{from{box-shadow:0 0 0 0 #21dba0cc,0 0 16px 4px #21dba0cc}to{box-shadow:0 0 0 16px #21dba000,0 0 16px 4px #21dba0cc}}
      /* 보정 진행바: 안내(30%) 아래, 점 줄(10·50·90%)과 겹치지 않는 자리 */
      #progress{position:fixed;top:38%;left:50%;transform:translateX(-50%);width:min(480px,60vw);height:8px;border-radius:4px;background:#d1d5db;overflow:hidden}
      #progress>div{height:100%;width:0;background:#21dba0}
      #guide{position:fixed;top:30%;left:50%;transform:translate(-50%,-50%);font:16px/1.5 system-ui;color:#111827;text-align:center}
      /* 정보 상자는 보기만 한다: 마우스가 통과해서 아래 사이트를 그대로 누를 수 있다 */
      /* 크기를 고정한 칸에 줄마다 자리를 정해 두어 글자 길이·숫자가 바뀌어도 상자 크기가 변하지 않는다(넘치면 …) */
      #panel{position:fixed;bottom:14px;left:14px;width:min(640px,calc(100vw - 28px));box-sizing:border-box;border:1px solid #ffffff24;background:#142236;color:#fff;border-radius:9px;padding:10px 14px;font:13px/1.5 system-ui;font-variant-numeric:tabular-nums;display:grid;grid-template-columns:1fr 1fr 200px;column-gap:12px;align-items:center;pointer-events:none}
      #panel>span{min-width:0;height:1.5em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      #head,#perf,#status,#eyesize{grid-column:1/-1}
      #panel>#status{height:3em;white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}
      #graph{grid-column:3;grid-row:1/span 3}
      button{pointer-events:auto;white-space:nowrap;border:0;border-radius:5px;padding:6px 9px;background:#33465e;color:#fff;cursor:pointer}
      /* 보정 중에는 안내(30%)와 정보 상자(70%)를 점 줄(10·50·90%) 사이에 두어 점을 가리지 않게 한다 */
      #panel.calibrating{top:70%;bottom:auto;left:50%;transform:translate(-50%,-50%);width:min(640px,90vw);grid-template-columns:1fr 1fr}
      #panel.calibrating :is(#mouth,#filter,#jitter,#graph){display:none}
      #eyesize{color:#ffcf4d;font-weight:600}
      #raw{position:fixed;width:6px;height:6px;border-radius:50%;background:#ff3b3b;transform:translate(-50%,-50%)}
      #graph{background:#0c1728;border-radius:4px}
      #cursor{position:fixed;width:12px;height:12px;border:2px solid #fff;border-radius:50%;background:#176cff;transform:translate(-50%,-50%)}
      #target{position:fixed;border:3px solid #21dba0;border-radius:5px;background:#21dba01a;box-shadow:0 0 0 2px #071b2a99}
      /* 입을 벌리는 동안은 주황색: 정보 상자를 꺼 두어도 클릭이 진행 중인지 보인다 */
      #target.arming{border-color:#f59e0b;background:#f59e0b2e}
      /* 입을 벌리는 동안 커서 자리에 시계 방향으로 차는 고리. 구간 색(회색 = 아직 짧음, 초록 = 클릭, 빨강 = 대상 없음, 보라 = 메뉴)을 옅게 미리 보여 주고 지난 만큼 진하게 칠한다(showTimer) */
      #timer{position:fixed;width:44px;height:44px;transform:translate(-50%,-50%)}
      #ring{position:absolute;inset:0;border-radius:50%;-webkit-mask:radial-gradient(circle,transparent 13px,#000 14px);mask:radial-gradient(circle,transparent 13px,#000 14px)}
      #timerLabel{position:absolute;top:calc(100% + 4px);left:50%;transform:translateX(-50%);white-space:nowrap;font:700 13px system-ui;color:#fff;background:#0b1220d9;border-radius:5px;padding:1px 7px}
      /* 메뉴·탭·키보드: 시선 오차가 커도 누를 수 있게 버튼을 화면 크기에 맞춰 크게 만든다 */
      #overlay{position:fixed;inset:0;font-family:system-ui;color:#fff}
      #overlay button{pointer-events:auto;font:700 4.4vh/1.15 system-ui;border-radius:2vh;background:#1f3350;border:3px solid #ffffff30;padding:1vh;overflow:hidden}
      .sheet{position:fixed;inset:0;background:#0b1220;display:grid;gap:2.5vh;padding:5vh 5vw;pointer-events:auto}
      /* 메뉴·바로가기 화면: 3칸씩, 맨 아래 낮은 줄은 왼쪽 닫기 + 오른쪽 두 칸(바로가기 / 메뉴로) */
      .menu{grid-template-columns:repeat(3,1fr);grid-auto-rows:1fr}
      .menu .bottom{grid-column:2/4}
      /* 닫기는 살짝 붉게 해서 눈에 띄게 */
      #overlay .close{background:#4a1d28;border-color:#f8717173}
      #overlay .shortcut{background:#173a4a}
      .wide{grid-column:1/-1}
      .tabs{grid-template:repeat(2,1fr) .6fr/repeat(4,1fr)}
      .tabs .nav{grid-row:3}.tabs .middle{grid-column:2/4}
      #overlay .tab{display:flex;flex-direction:column;justify-content:center;gap:1vh;font-size:3.2vh;text-align:left;padding:2vh}
      .tab b{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
      .tab small{font:500 2.4vh system-ui;color:#9fb3c8}
      #overlay .current{border-color:#21dba0}
      .band{position:fixed;left:0;right:0;height:25vh;background:#176cff30;display:flex;align-items:center;justify-content:center;font:700 6vh system-ui;text-shadow:0 2px 6px #000}
      .up{top:0}.down{bottom:0}
      .hint{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:#0b1220cc;border-radius:1.5vh;padding:1.5vh 3vh;font:600 3vh system-ui}
      .keys{position:fixed;left:0;right:0;background:#0b1220f2;display:flex;flex-direction:column;gap:1vh;padding:1.2vh 1vw;pointer-events:auto}
      .keys.bottom{bottom:0}.keys.top{top:0}
      .preview{flex:.55;display:flex;align-items:center;background:#ffffff14;border-radius:1.5vh;padding:0 2vh;font:500 3.2vh system-ui;white-space:nowrap;overflow:hidden}
      .row{flex:1;display:flex;gap:.7vw}
      .row>*{flex:1}
      #overlay .word{font-size:3.6vh;background:#123f36}
      #overlay .space{flex:2}
      #overlay .clear{white-space:normal;word-break:keep-all}
      #overlay .on{background:#176cff}
      .empty{border-radius:2vh;background:#ffffff08}
      </style>
      <div id="veil"><div id="guide">${guideHtml(calibration?.fast)}</div><div id="progress"><div></div></div><svg id="path" style="position:fixed;inset:0;width:100%;height:100%;pointer-events:none" hidden><defs><marker id="arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="#9ca3af"/></marker></defs><line id="pathLine" stroke="#9ca3af" stroke-width="2.5" stroke-dasharray="7 6" stroke-linecap="round" marker-end="url(#arrow)"/></svg><div id="next"></div><div id="dot"></div><div id="choices" hidden><button id="use">그래도 사용</button><button id="retry">다시 보정</button></div></div>
      <div id="overlay" hidden></div>
      <div id="raw" hidden></div><div id="cursor" hidden></div><div id="target" hidden></div><div id="timer" hidden><div id="ring"></div><div id="timerLabel"></div></div>
      <div id="panel"><span id="eyes">눈 상태 준비 중</span><span id="mouth"></span><span id="quality"></span><span id="drift"></span><span id="filter"></span><span id="jitter"></span><span id="head"></span><span id="perf"></span><span id="status"></span><span id="eyesize"></span><canvas id="graph" width="200" height="50"></canvas></div>`;
    document.documentElement.appendChild(host);
    // 진짜 마우스로 키를 눌러도 페이지 입력칸의 초점을 빼앗지 않는다
    shadow.querySelector('#overlay').addEventListener('mousedown', event => event.preventDefault());
    shadow.querySelector('#use').onclick = () => finishCalibration(calibration.result);
    shadow.querySelector('#retry').onclick = () => send({type: 'recalibrate'});
    showFilterName();
    shadow.querySelector('#panel').classList.toggle('calibrating', !!calibration);
    applyInfo();
    if (calibration) { showPoint(null); status('9점 보정 · 카메라 연결 대기 중…'); }
    else { shadow.querySelector('#veil').hidden = true; status('저장된 보정으로 계속합니다 · 어긋나면 확장 아이콘의 다시 보정을 누르세요.'); showDrift(); }
    timer = setInterval(() => {
      if (!running) return;
      if (!sameLayout(geometry(), layout)) { send({type: 'calibrationInvalid'}); start({context: currentContext}); return; }
      if (performance.now() - lastFrame > 500) {
        invalidate(); hideCursor();
      }
    }, 100);
  }
  // 보정 점 하나를 보여 준다. now가 null이면 첫 시선 결과가 올 때 시간을 재기 시작한다
  // 크게 나타나 작아지는 점이 눈을 끌어당긴다. 작아지는 시간이 눈이 옮겨 가는 시간(CAL.settle_ms)이다
  function shrinkDot() {
    shadow.querySelector('#dot').animate([{transform: 'translate(-50%,-50%) scale(3)'}, {transform: 'translate(-50%,-50%) scale(1)'}], calibrationTiming().settle_ms);
  }
  // 이전 점에서 새 점으로 초록 점을 부드럽게 이동시킨다: 시선이 끊기지 않고 다음 자리를 예측해 따라가게 한다.
  // 표본 수집이 시작되는 minSettle보다 조금 먼저 도착해 scale(1)로 가라앉으므로 따라 보기(pursuit) 잔여가 섞이지 않는다
  function glideDot([px, py], [x, y]) {
    const dx = (px - x) * 100, dy = (py - y) * 100;
    const minSettle = calibration.fast && calibration.collector ? calibration.collector.minSettle : calibrationTiming().settle_ms;
    const moveMs = Math.min(340, Math.max(240, minSettle - 40));
    shadow.querySelector('#dot').animate([
      {transform: `translate(calc(-50% + ${dx}vw), calc(-50% + ${dy}vh)) scale(1.2)`},
      {transform: 'translate(-50%, -50%) scale(1.45)', offset: 0.68},
      {transform: 'translate(-50%, -50%) scale(1)'},
    ], {duration: moveMs, easing: 'cubic-bezier(0.16, 1, 0.3, 1)'});
  }
  function showPoint(now) {
    calibration.shownAt = now;
    calibration.records = [];
    const currentIndex = calibration.order[calibration.step];
    const [x, y] = CALIBRATION_POINTS[currentIndex];
    const prevIndex = calibration.step > 0 ? calibration.order[calibration.step - 1] : null;
    const dot = shadow.querySelector('#dot');
    dot.style.left = `${x * 100}vw`; dot.style.top = `${y * 100}vh`;
    dot.classList.remove('collecting', 'locked');
    if (calibration.fast) {
      // 점마다 새 수집기: 눈이 따라붙기 전 기록은 버리고, 최근 기록이 안정되면 바로 잠근다. records는 수집기의 배열을 그대로 쓴다
      calibration.collector = new PointCollector([x, y], fastTiming(), {kind: collectorKind()});
      calibration.records = calibration.collector.records;
    }
    if (prevIndex !== null && prevIndex !== currentIndex) glideDot(CALIBRATION_POINTS[prevIndex], [x, y]);
    else shrinkDot();
    // 다음 점 자리를 회색 점선 원으로, 이동 방향을 점선 화살표로 미리 보여 준다: 처음 쓰는 사용자도 점이 어디로 갈지 안다
    // 같은 점을 한 번 더 볼 때(18단계 바퀴가 바뀔 때)는 원이 지금 점을 둘러싸서 "그대로 보라"는 뜻이 되고 화살표는 숨긴다
    const next = calibration.order[calibration.step + 1];
    const ring = shadow.querySelector('#next');
    const pathEl = shadow.querySelector('#path');
    ring.hidden = next === undefined; // 마지막 점에서는 다음이 없다
    if (next === undefined) { pathEl.hidden = true; return; }
    const [nx, ny] = CALIBRATION_POINTS[next];
    ring.style.left = `${nx * 100}vw`; ring.style.top = `${ny * 100}vh`;
    if (next === currentIndex) { pathEl.hidden = true; return; }
    const x1 = x * innerWidth, y1 = y * innerHeight, x2 = nx * innerWidth, y2 = ny * innerHeight;
    const dist = Math.hypot(x2 - x1, y2 - y1);
    const startPad = 20, endPad = 28;
    if (dist <= startPad + endPad + 4) { pathEl.hidden = true; return; }
    const ux = (x2 - x1) / dist, uy = (y2 - y1) / dist;
    const line = shadow.querySelector('#pathLine');
    line.setAttribute('x1', (x1 + ux * startPad).toFixed(1));
    line.setAttribute('y1', (y1 + uy * startPad).toFixed(1));
    line.setAttribute('x2', (x2 - ux * endPad).toFixed(1));
    line.setAttribute('y2', (y2 - uy * endPad).toFixed(1));
    pathEl.hidden = false;
  }
  function calibrate(frame, now) {
    const timing = calibrationTiming(), order = calibration.order;
    if (calibration.shownAt === null) {
      // 카메라가 늦게 켜져도 첫 점 시간이 먼저 흐르지 않도록 첫 시선 결과에서 시계를 시작한다
      if (!Array.isArray(frame.gaze)) return;
      if (now < calibration.createdAt + timing.settle_ms + timing.lead_ms) { status('곧 보정을 시작합니다 · 초록 점을 바라보세요'); return; }
      calibration.shownAt = now;
      shrinkDot(); // 진짜 시작: 켤 때 한 번 줄어든 첫 점이 여기서 한 번 더 줄어들며 '이제 본다'를 알린다
    }
    // record.time은 점이 나타난 뒤 촬영까지 걸린 시간. 눈이 아직 옮겨 가는 중인 앞부분은 버린다
    const record = gazeRecord(frame, now, calibration.shownAt);
    const collector = calibration.collector;
    if (record && record.time >= (calibration.fast ? collector.minSettle : CAL.settle_ms)) {
      annotate(record, frame);
      if (calibration.fast) collector.add(record); else calibration.records.push(record);
    }
    const elapsed = now - calibration.shownAt;
    const bar = shadow.querySelector('#progress>div');
    if (calibration.fast) {
      const state = collector.status(elapsed);
      const progress = fastCalibrationProgress(calibration.step, elapsed, order.length, timing);
      bar.style.width = `${progress.fraction * 100}%`;
      // 시선을 모으는 중이면 빛, 시선이 안정되면(0.7 넘게) 초록 맥박
      const dot = shadow.querySelector('#dot');
      dot.classList.toggle('collecting', state.phase !== 'settling' && state.count > 0);
      dot.classList.toggle('locked', state.phase !== 'settling' && state.stability > .7);
      status(`시선 보정 중 · ${calibration.step + 1}/${order.length} · 남은 약 ${Math.max(1, Math.ceil(progress.remainingMs / 1000))}초 · 초록 점을 바라보세요`);
      if (!state.done) return;
    } else {
      status(`시선 보정 중 · ${calibration.step + 1}/${order.length} · 점이 작아지면 가운데를 바라보세요`);
      bar.style.width = `${calibrationProgress(calibration.step, elapsed, order.length).fraction * 100}%`;
      // 눈을 감아 표본이 min_records보다 적으면 조금 더 기다리고, timeout_ms가 지나면 그래도 다음 점으로
      const enough = elapsed >= CAL.settle_ms + CAL.collect_ms && calibration.records.length >= CAL.min_records;
      if (!enough && elapsed < CAL.timeout_ms) return;
    }
    finishPoint();
    if (calibration.step < order.length) { showPoint(now); return; }
    learn();
  }
  // 지금 점의 기록을 중앙값 하나로 줄여 그 점에 더하고 다음 점으로 넘어간다
  function finishPoint() {
    const index = calibration.order[calibration.step];
    // 단계 요약: 이상치를 거른 중앙값(자세 필드 포함). 점에 쓸 수 있는 기록이 없으면 null
    const summary = robustPointSummary ? robustPointSummary(calibration.records) : null;
    calibration.steps.push(summary);
    // 점 표본(medians)은 옛 방식·대체 계산이 쓴다: 빠른 보정은 요약의 시선, 18단계는 예전처럼 중앙값
    if (calibration.fast && summary) calibration.points[index].medians.push(summary.gaze);
    else if (!calibration.fast && calibration.records.length) calibration.points[index].medians.push(medianGaze(calibration.records));
    // 기록 분석용: 어느 점(point)의 몇 번째 차례(step)였는지 붙여 모두 남긴다
    for (const record of calibration.records) calibration.log.push({...record, point: index, step: calibration.step});
    calibration.step++;
  }
  // 단계를 모두 보면 회귀로 시선 → 화면 관계를 배운다
  function learn() {
    const missing = calibration.points.filter(p => !p.medians.length).length;
    if (missing) {
      calibrationFailed(`점 ${missing}개에서 시선 표본을 얻지 못했습니다. 얼굴이 카메라에 잘 보이는지 확인하고 다시 보정하세요.`);
      return;
    }
    try {
      // 빠른 보정: 처음과 끝이 같은 가운데 점이라 두 값의 차이로 그동안 쌓인 선형 흐름(drift)을 걷어낸다
      const steps = calibration.fast && cancelLinearDrift ? cancelLinearDrift(calibration.steps, calibration.order) : calibration.steps;
      model = fitPoseFromSteps(steps) || fitPoints(calibration.fast ? pointsFromSteps(steps) : calibration.points);
    } catch (error) { calibrationFailed(error.message); return; }
    model.method = calibrationMethod();
    model.calibratedAt = Date.now(); // 클릭 기록을 어느 보정에서 나왔는지 묶는 번호
    model.calibrationMode = calibration.fast ? 'fast' : 'standard';
    const heads = calibration.log.filter(r => r.head).map(r => r.head);
    if (heads.length) {
      const [roll, distance] = average(heads);
      const [pitch] = average(heads.map(h => [h[2], h[3]]));
      model.head = {roll, distance, pitch};
    }
    const openness = calibration.log.map(r => r.openness).filter(Number.isFinite);
    if (openness.length) model.eyeRange = eyeRange(openness);
    // 작은 눈 대응: 열림 범위와 작은 눈 여부(눈 크기 경고가 깜빡이지 않게 하는 데 쓴다)
    const eyeInfo = adaptiveEyeRange ? adaptiveEyeRange(calibration.log) : null;
    if (eyeInfo) model.eyeInfo = eyeInfo;
    judge();
  }
  // 흐름을 걷어낸 단계 요약 → 점 표본 [{target, medians}] (옛 방식 보정 모델의 입력)
  function pointsFromSteps(steps) {
    const points = CALIBRATION_POINTS.map(target => ({target, medians: []}));
    steps.forEach((summary, i) => { if (summary) points[calibration.order[i]].medians.push(summary.gaze); });
    return points;
  }
  // 자세 모델(gaze_input = "pose"): 단계마다 정규화 시선·회전·눈 중심·머리 각도·눈 열림을 한 표본으로 맞춘다.
  // 3D 정보가 모자라거나 맞추지 못하면 null → 호출한 쪽이 옛 방식(fitPoints)으로 되돌아간다
  function fitPoseFromSteps(steps) {
    if (gazeInput() !== 'pose' || !fitPoseModel || !poseSample) return null;
    const samples = steps.map((summary, i) => summary?.gazeNormalized ? poseSample(summary, CALIBRATION_POINTS[calibration.order[i]]) : null).filter(Boolean);
    if (samples.length < 9) return null;
    try {
      // 'fallback' 모델도 정규화 각도(rad)로만 맞춘 단위가 같은 모델이다. 버리면 옛 방식(fitPoints)이 mm와 rad가 섞인 요약 시선으로 맞춰 엉뚱해진다
      const fitted = fitPoseModel(samples, {smoothing: CAL.smoothing});
      return fitted || null;
    } catch { return null; }
  }
  // 정보 상자를 보일지 정한다. 보정 중에는 안내(진행·얼굴 상태)라서 정보 표시를 꺼 두어도 보인다
  function applyInfo() {
    if (!shadow) return;
    shadow.querySelector('#panel').hidden = !showInfo && !calibration;
  }
  // 기록에 머리 상태 [기울기, 거리, 끄덕임, 돌림]와 홍채 위치를 붙인다: 사용 중 비교와 기록 분석용
  function annotate(record, frame) {
    if (Number.isFinite(frame.headRoll)) record.head = [frame.headRoll, frame.headDistance, frame.headPitch, frame.headYaw];
    if (Array.isArray(frame.iris)) record.iris = frame.iris;
    if (Number.isFinite(frame.openness)) record.openness = frame.openness;
    // 세 가지 시선 입력을 모두 남긴다: scripts/compare_inputs.cjs가 같은 보정 기록으로 방식별 오차를 비교한다
    record.inputs = {normalized: frame.gazeNormalized || frame.gaze, camera: frame.gazeCamera, plane: frame.gazePlane, eyePlane: frame.gazeEyePlane};
    if (Array.isArray(frame.faceCenter)) record.face = frame.faceCenter;
    // 3D 자세 기록: 자세 모델 보정·클릭 보정과 나중에 기록을 다시 돌려 볼 때 쓴다(없는 값은 넣지 않는다)
    const normalized = frame.gazeNormalized || frame.gaze;
    if (Array.isArray(normalized)) record.gazeNormalized = normalized;
    for (const name of ['gazeCamera', 'gazePlane', 'gazeEyePlane', 'normRotation', 'eyeCenter', 'faceCenter']) {
      if (Array.isArray(frame[name])) record[name] = frame[name];
    }
    for (const name of ['ear', 'poseQuality', 'eyeQuality']) {
      if (Number.isFinite(frame[name])) record[name] = frame[name];
    }
    // 눈꺼풀-홍채 거리는 숫자 하나이거나 [왼쪽, 오른쪽] 배열일 수 있다(백엔드가 눈마다 보낼 때)
    const lid = frame.lidToIris;
    if (Number.isFinite(lid)) record.lidToIris = lid;
    else if (Array.isArray(lid) && lid.length > 0 && lid.every(Number.isFinite)) record.lidToIris = [...lid];
    if (typeof frame.smallEye === 'boolean') record.smallEye = frame.smallEye;
  }
  // 오차를 계산하고 기록을 서버에 보낸 뒤, 쓸지 말지 정한다
  function judge() {
    // 교차 검증 오차: 점 하나를 빼고 회귀한 뒤 뺀 점을 맞혀 본 오차. 보정에 쓰지 않은 위치의 오차와 비슷하다
    const rms = model.crossError;
    // 화면 비율 단위 오차를 픽셀로 대략 바꾼다 (가로·세로 오차가 비슷하다고 본다)
    const pixelRms = Math.round(rms * Math.hypot(innerWidth, innerHeight) / Math.SQRT2);
    // 나중에 회귀·입력을 바꿨을 때 같은 자료로 비교할 수 있도록 원래 값을 모두 남긴다
    send({type: 'calibrationLog', screen: [innerWidth, innerHeight], method: calibrationMethod(), gazeInput: gazeInput(), smoothing: CAL.smoothing,
      calibrationMode: calibration.fast ? 'fast' : 'standard', modelKind: model.kind || 'plain', order: calibration.order, steps: calibration.steps,
      crossError: rms, errorPixels: pixelRms, points: calibration.points, records: calibration.log});
    if (!Number.isFinite(rms)) { calibrationFailed('시선 좌표 계산에 실패했습니다. 다시 보정해 주세요.'); return; }
    if (rms > CAL.max_error) {
      // 학습은 끝났으니 버리지 않고, 오차를 보여 준 뒤 사용자가 계속할지 고르게 한다
      calibration.result = {rms, pixelRms};
      const message = `점 오차 약 ${pixelRms}px로 기준보다 큽니다. 그래도 사용하거나 다시 보정하세요.`;
      shadow.querySelector('#guide').textContent = message;
      shadow.querySelector('#dot').hidden = true;
      shadow.querySelector('#next').hidden = true;
      shadow.querySelector('#path').hidden = true;
      shadow.querySelector('#progress').hidden = true;
      shadow.querySelector('#choices').hidden = false;
      status(message);
      return;
    }
    finishCalibration({rms, pixelRms});
  }
  function finishCalibration({rms, pixelRms}) {
    // 검증 오차만큼 후보 탐색 반경도 넓어지도록 모델 오차에 반영한다
    model.error = Math.max(model.error, rms);
    // 팝업에서 보정 결과를 보여 주도록 픽셀 오차를 모델과 함께 저장한다
    model.pixelError = pixelRms;
    calibration = null; shadow.querySelector('#veil').hidden = true;
    shadow.querySelector('#panel').classList.remove('calibrating');
    applyInfo();
    send({type: 'calibrated', model, layout});
    // 상태 줄은 다음 프레임에 바로 바뀌므로 보정 결과는 따로 계속 보여 준다
    shadow.querySelector('#quality').textContent = `보정 결과: 점 오차 약 ${pixelRms}px`;
    status(`준비됨 · ${model.calibrationMode === 'fast' ? '빠른 보정' : '9점 보정'} · 점 오차 약 ${pixelRms}px · ${clickHint()}.`);
  }
  function calibrationFailed(message) {
    running = false; clearInterval(timer); invalidate();
    shadow.querySelector('#guide').textContent = message;
    shadow.querySelector('#dot').hidden = true;
    shadow.querySelector('#next').hidden = true;
    shadow.querySelector('#path').hidden = true;
    shadow.querySelector('#progress').hidden = true;
    // 실패 화면에서 바로 다시 할 수 있게 다시 보정 버튼만 보여 준다
    shadow.querySelector('#choices').hidden = false;
    shadow.querySelector('#use').hidden = true;
    status(message);
    // Keep the session/camera alive so the retry button can start calibration again.
    send({type: 'calibrationInvalid'});
  }
  // 머리 기울기·거리를 보여 주고, 보정할 때와 얼마나 달라졌는지 비교한다
  // 이 값이 많이 바뀔수록 가장자리 오차가 커지는지 확인하려는 측정용 표시
  function showHead(message) {
    let text = `머리 기울기 ${message.headRoll.toFixed(1)}° 끄덕임 ${message.headPitch?.toFixed(1)}° 거리 ${message.headDistance}mm`;
    if (model?.head) {
      const roll = message.headRoll - model.head.roll;
      const pitch = message.headPitch - model.head.pitch;
      const distance = (message.headDistance / model.head.distance - 1) * 100;
      const signed = (value, digits) => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;
      text += ` · 보정 대비 ${signed(roll, 1)}° ${signed(pitch, 1)}° ${signed(distance, 0)}%`;
    }
    // 자세 보정·작은 눈 대응이 켜져 있는지 짧게 알린다
    if (model?.kind === 'pose') text += ' · 자세 보정 활성';
    if (message.smallEye || model?.eyeInfo?.smallEye) text += ' · 작은 눈 적응';
    if (message.poseHeld) text += ' · 자세 튐 보류';
    shadow.querySelector('#head').textContent = text;
  }
  // 속도: 카메라 크기·fps(서버가 새 프레임을 받은 빈도), 시선 fps(시선 결과가 나온 빈도)와 추론 시간·지연,
  // 페이지 fps(이 페이지가 처리한 프레임 수: 페이지가 느리면 워커가 중간 프레임을 버려 카메라보다 낮아진다)
  function showPerf(message, now) {
    pageRate.add(now);
    if (Number.isFinite(message.inferenceMs)) perf.inference = message.inferenceMs;
    if (Number.isFinite(message.captureAgeMs)) perf.age = message.captureAgeMs;
    const fps = value => Number.isFinite(value) ? Math.round(value) : '-';
    const size = message.cameraSize ? `${message.cameraSize[0]}×${message.cameraSize[1]} ` : '';
    shadow.querySelector('#perf').textContent = `카메라 ${size}${fps(message.cameraFps)}fps · 시선 ${fps(message.gazeFps)}fps ` +
      `(추론 ${perf.inference ?? '-'}ms, 지연 ${perf.age ?? '-'}ms) · 페이지 ${fps(pageRate.value(now))}fps`;
  }
  // 보정 때보다 눈을 너무 크게/작게 뜨면 알려 준다 (그때는 예측이 틀어지기 쉽다)
  // 작은 눈은 열림 값이 원래 흔들리므로 넉넉한 여유와 지속 시간(디바운스)을 둬서 경고가 깜빡이지 않게 한다
  function showEyeSize(message, now) {
    const size = eyeWarning ? eyeWarning.update(message.openness, model.eyeInfo || model.eyeRange, now) : eyeSize(message.openness, model.eyeRange);
    shadow.querySelector('#eyesize').textContent =
      size === 'big' ? '눈을 보정 때보다 크게 떴어요 · 평소처럼 뜨세요' :
      size === 'small' ? '눈을 보정 때보다 작게 떴어요 · 평소처럼 뜨세요' : '';
  }
  // 클릭으로 고친 오프셋을 픽셀로 보여 준다
  function showDrift() {
    const drift = shadow.querySelector('#drift');
    if (!model?.offset) { drift.textContent = ''; return; }
    const [x, y] = model.offset.map((v, k) => Math.round(v * [innerWidth, innerHeight][k]));
    drift.textContent = `클릭 보정 (${x >= 0 ? '+' : ''}${x}, ${y >= 0 ? '+' : ''}${y})px`;
  }
  function candidates(x, y) {
    // 띄워 둔 큰 버튼(메뉴·탭·키보드)도 후보. 메뉴·탭 화면은 페이지를 덮으므로 그 버튼만 본다
    const own = [...shadow.querySelectorAll('#overlay button:not([hidden])')].map(element => {
      const r = element.getBoundingClientRect(), rect = [r.x, r.y, r.width, r.height];
      return {id: identify(element), element, rect, name: element.textContent, role: 'button', overlay: true, distance: Math.round(GazeCore.distanceToRect(x, y, rect))};
    }).sort((a, b) => a.distance - b.distance);
    if (mode === 'menu' || mode === 'tabs' || mode === 'shortcuts') return own.slice(0, 8);
    const radius = Math.max(100, Math.min(240, (model.error + .06) * Math.min(innerWidth, innerHeight) * 2));
    askFrames(x, y, radius);
    const local = GazeDOM.collect(x, y, radius, identify);
    // iframe 후보는 한 박자 전에 받은 것이라, 거리는 지금 시선으로 다시 잰다
    const inFrames = frameItems.map(item => ({...item, distance: Math.round(GazeCore.distanceToRect(x, y, item.rect))}))
      .filter(item => item.distance <= radius);
    return [...own, ...local, ...inFrames].sort((a, b) => a.distance - b.distance || a.rect[2] * a.rect[3] - b.rect[2] * b.rect[3]).slice(0, 8);
  }
  // 다른 주소의 iframe(네이버 지도 검색 결과 등) 속 요소는 여기서 볼 수 없어서, 워커를 거쳐 그 프레임의 frame.js에 묻는다.
  // 답은 비동기로 오므로 frameItems에 담아 두고 다음 프레임에 쓴다. 좌표는 iframe 내용의 왼쪽 위만큼 옮겨 이 페이지 기준으로 바꾼다
  // shortcut: iframe 속 iframe, CSS transform으로 돌리거나 키운 iframe은 좌표가 어긋난다. 그런 사이트가 나오면 고친다
  function askFrames(x, y, radius) {
    if (frameBusy) return;
    const frames = [];
    for (const iframe of document.querySelectorAll('iframe')) {
      const r = iframe.getBoundingClientRect();
      if (GazeCore.distanceToRect(x, y, [r.x, r.y, r.width, r.height]) > radius) continue;
      let frameId;
      try { frameId = chrome.runtime.getFrameId(iframe); } catch { continue; }
      if (frameId < 0) continue;
      const style = getComputedStyle(iframe);
      frames.push({iframe, frameId, left: r.x + iframe.clientLeft + parseFloat(style.paddingLeft), top: r.y + iframe.clientTop + parseFloat(style.paddingTop)});
    }
    if (!frames.length) { frameItems = []; return; }
    frameBusy = true;
    const asked = currentContext;
    Promise.all(frames.map(frame => send({type: 'frameRelay', frameId: frame.frameId,
      request: {type: 'frameCollect', x: x - frame.left, y: y - frame.top, radius}}).then(items => (Array.isArray(items) ? items : []).map(item => {
      const key = `${frame.frameId}:${item.id}`;
      // 프레임마다 번호가 1부터라 겹치지 않게 이 페이지의 id 번호를 같이 쓴다
      if (!frameIds.has(key)) frameIds.set(key, `e${++idNumber}`);
      const rect = [item.rect[0] + frame.left, item.rect[1] + frame.top, item.rect[2], item.rect[3]];
      return {...item, id: frameIds.get(key), frameId: frame.frameId, frameItemId: item.id, iframe: frame.iframe, rect};
    })))).then(lists => {
      frameBusy = false;
      // 이 페이지의 다른 요소에 가려진 부분은 뺀다
      if (running && asked === currentContext) frameItems = lists.flat().filter(item => GazeDOM.available(item.iframe, item.rect));
    });
  }
  // 선택된 요소가 그대로인지. iframe 속 요소는 최근에 받은 목록에 같은 자리로 남아 있으면 그대로로 본다(클릭 직전에는 frame.js가 다시 확인)
  function unchanged(item) {
    if (item.overlay) return item.element.isConnected;
    if (item.frameId === undefined) return GazeDOM.unchanged(item);
    return frameItems.some(other => other.id === item.id && other.rect.every((v, k) => Math.abs(v - item.rect[k]) <= 5));
  }
  function showTarget(item) {
    const target = shadow.querySelector('#target');
    if (!item) { target.hidden = true; return; }
    const [x, y, w, h] = item.rect;
    target.classList.toggle('arming', clicker.active);
    Object.assign(target.style, {left: `${x - 3}px`, top: `${y - 3}px`, width: `${w + 6}px`, height: `${h + 6}px`});
    target.hidden = false;
  }
  function click(item) {
    if (!document.hasFocus() || document.hidden || !unchanged(item)) {
      invalidate(); status('대상이 바뀌어 클릭을 취소했습니다.'); return;
    }
    const gaze = lockGaze, input = lockInput;
    invalidate();
    if (item.overlay) { item.element.click(); return; }
    if (mode === 'keyboard') resetComposition(); // 페이지를 누르면(추천 목록 등) 입력칸 내용이 바뀔 수 있어 조합을 새로 시작
    if (item.frameId === undefined) {
      GazeDOM.press(item.element, item.rect); status('클릭 완료');
      // 이미 초점이 있던 칸(구글 검색칸은 페이지가 열릴 때 초점을 넣어 둔다)을 누르면 focusin이 다시 안 나서 여기서 연다
      if (!mode && autoKeyboard && GazeDOM.editable(document.activeElement)) setMode('keyboard');
    }
    else send({type: 'frameRelay', frameId: item.frameId, request: {type: 'frameClick', id: item.frameItemId}})
      .then(ok => status(ok ? '클릭 완료' : '대상이 바뀌어 클릭을 취소했습니다.'));
    learnFromClick(item, gaze, input);
    if (CLICK_DRIFT && gaze) {
      // 방금 클릭한 요소를 보고 있었으므로, 그만큼 예측이 어긋났다고 보고 오프셋을 고친다
      model.offset = correctDrift(model.offset, gaze, item.rect, [innerWidth, innerHeight]);
      send({type: 'calibrated', model, layout}); // 다른 탭·다음 실행에서도 고친 값을 쓴다
      showDrift();
    }
  }
  // 클릭 연속 보정: 작은 요소를 클릭하면 그 순간 시선 입력과 요소 가운데를 보정 표본으로 더해 다시 맞춘다(config [calibration] click_refit).
  // 켜고 끄는 것과 상관없이 모든 클릭을 logs/clicks.jsonl에 남겨 scripts/replay_clicks.cjs로 켰을 때와 껐을 때를 같은 자료로 비교한다
  // 클릭 순간 직전 0.5초의 자세 정보를 하나로 합친다(이상치를 거른 중앙값, 회전은 올바른 회전 행렬로). 합칠 수 없으면 마지막 프레임 값
  function lockPose(recent) {
    const records = recent.map(p => p.pose).filter(Boolean);
    const summary = robustPointSummary ? robustPointSummary(records) : null;
    const source = summary || records.at(-1);
    if (!source) return null;
    const {gazeNormalized, normRotation, eyeCenter, faceCenter, head, openness, lidToIris, smallEye} = source;
    return {gazeNormalized, normRotation, eyeCenter, faceCenter, head, openness, lidToIris, smallEye};
  }
  // 자세 모델의 클릭 표본: 클릭한 요소 가운데가 목표, 자세 정보가 없거나 큰 요소면 null
  function poseClickSample(item, pose, screen) {
    if (!pose?.gazeNormalized || !pose.normRotation || !(pose.eyeCenter || pose.faceCenter)) return null;
    if (item.rect[2] > CAL.click_max_px || item.rect[3] > CAL.click_max_px) return null;
    const sample = {target: [(item.rect[0] + item.rect[2] / 2) / screen[0], (item.rect[1] + item.rect[3] / 2) / screen[1]],
      gazeNormalized: pose.gazeNormalized, normRotation: pose.normRotation, eyeCenter: pose.eyeCenter, faceCenter: pose.faceCenter, head: pose.head, openness: pose.openness};
    for (const key of Object.keys(sample)) { if (sample[key] === undefined) delete sample[key]; }
    return sample;
  }
  // 클릭 연속 보정: 작은 요소를 클릭하면 그 순간 시선 입력과 요소 가운데를 보정 표본으로 더해 다시 맞춘다(config [calibration] click_refit).
  // 켜고 끄는 것과 상관없이 모든 클릭을 logs/clicks.jsonl에 남겨 scripts/replay_clicks.cjs로 켰을 때와 껐을 때를 같은 자료로 비교한다.
  // 자세 모델이면 자세·거리가 다른 클릭일수록 모델의 깊이·기울기·머리 누설 항이 풀리도록 refitPoseWithClicks로 다시 맞춘다
  function learnFromClick(item, gaze, input) {
    if (!model || !input) return;
    const screen = [innerWidth, innerHeight];
    // 'fallback'도 자세 모델과 같은 표본 형식(model.samples = 자세 표본)이라 옛 refitWithClicks(시선 표본 {target, gaze} 전용)로 보내면 안 된다
    const posed = (model.kind === 'pose' || model.kind === 'fallback') && !!refitPoseWithClicks;
    const sample = posed ? poseClickSample(item, input.pose, screen) : clickSample(input.gaze, item.rect, screen);
    const clicks = sample ? [...(model.clicks || []), sample] : (model.clicks || []);
    let result = {accepted: false};
    if (sample && CAL.click_refit) result = posed ? refitPoseWithClicks(model, clicks, CAL) : refitWithClicks(model, clicks);
    if (posed) {
      // refitPoseWithClicks는 거절하면 받은 모델을 그대로 돌려줘서(클릭이 3개 모자랄 때도) 클릭 목록은 여기서 직접 쌓는다
      if (sample) model = {...(result.model || model), clicks: CAL.click_samples > 0 ? clicks.slice(-CAL.click_samples) : []};
    } else if (result.model) model = result.model;
    else if (sample) model.clicks = CAL.click_samples > 0 ? clicks.slice(-CAL.click_samples) : [];
    if (sample) send({type: 'calibrated', model, layout}); // 다른 탭·다음 실행에서도 이어서 쓴다
    // 자세 모델의 기본 표본(model.samples)은 {target, gaze}가 아니라 자세 표본이라 base에 넣지 않는다(replay_clicks.cjs가 옛 모델 기록으로만 읽게)
    send({type: 'clickLog', time: Date.now(), calibratedAt: model.calibratedAt, method: calibrationMethod(), gazeInput: gazeInput(), modelKind: model.kind || 'plain',
      smoothing: CAL.smoothing, refit: CAL.click_refit, screen, rect: item.rect, predicted: gaze, input: input.gaze, inputs: input.inputs,
      face: input.face, normRotation: input.pose?.normRotation, eyeCenter: input.pose?.eyeCenter, pose: input.pose, used: !!sample, accepted: result.accepted,
      baseError: result.before, refitError: result.after, heldOutError: result.held, plainError: result.plain,
      clicks: (model.clicks || []).length, ...(posed ? {poseBase: model.samples} : {base: model.samples}), selectMethod, selectSwitches, filter: filterChoices[filterIndex].name});
    selectSwitches = 0;
    if (sample && CAL.click_refit) status(result.accepted ? `클릭 완료 · 보정에 반영(클릭 ${model.clicks.length}개)` : '클릭 완료 · 이번 클릭은 보정에 넣지 않음');
  }
  function frame(message) {
    if (!running) return;
    // 자세(PnP)가 한 프레임만 튄 것은 마지막으로 믿은 자세로 붙잡는다. 보정 중에는 쓰지 않는다
    if (poseStabilizer && !calibration) message = poseStabilizer.filter(message);
    message = selectGaze(message); // 보정·예측에 쓸 시선 입력으로 바꾼다(config.toml [calibration] gaze_input)
    const now = performance.now(); lastFrame = now;
    shadow.querySelector('#eyes').textContent = !message.valid ? '눈 추적 끊김' : message.eyesReady === false ? '눈 뜬 상태 학습 중' : message.closed ? '양눈 감음' : message.closing ? '눈 감는 중' : '눈 뜸';
    if (Number.isFinite(message.openness)) shadow.querySelector('#eyes').textContent += ` · 눈 열림 ${Math.round(message.openness * 100)}%`;
    // 문턱값(벌림 > 0.20, 다뭄 < 0.12)을 맞출 수 있게 MAR 값을 그대로 보여 준다
    const mar = Number.isFinite(message.mar) ? message.mar.toFixed(2) : '-';
    shadow.querySelector('#mouth').textContent = `입 ${message.mouthOpen ? '벌림' : '다뭄'} · MAR ${mar}`;
    if (Number.isFinite(message.headRoll)) showHead(message);
    showPerf(message, now);
    // 보정 중에는 페이지 초점을 따지지 않는다: 점이 화면에 보이기만 하면 되고,
    // Linux에서는 팝업을 열고 닫는 것만으로 초점이 오락가락해서 표본이 빠졌다
    const unfocused = !calibration && !document.hasFocus();
    if (unfocused || document.hidden || !message.valid) {
      invalidate(); hideCursor();
      status(!message.valid ? (message.error || '얼굴을 찾는 중… 카메라를 바라보세요.') : '페이지로 돌아오면 계속합니다.');
      return;
    }
    if (calibration?.result) return; // '그래도 사용' 버튼을 기다리는 중
    if (calibration) { calibrate(message, now); return; }
    if (!model) return;
    showEyeSize(message, now);
    if (selected && !unchanged(selected)) invalidate();
    const wasActive = clicker.active;
    const clicked = clicker.update(message, mode === 'scroll' ? scrollExit : selected);
    if (!clicker.active) shadow.querySelector('#timer').hidden = true;
    if (clicker.active && !wasActive) {
      // 입을 벌리기 시작한 순간(대상 고정) 직전 0.5초의 예측 위치 평균. 입을 벌리는 동안엔 시선이 흔들릴 수 있다
      const recent = trail.filter(p => now - p.time < 500).map(p => p.raw);
      lockGaze = recent.length ? average(recent) : null;
      const inputs = trail.filter(p => now - p.time < 500 && Array.isArray(p.gaze));
      lockInput = inputs.length ? {gaze: medianGaze(inputs),
        inputs: {normalized: message.gazeNormalized || message.gaze, camera: message.gazeCamera, plane: message.gazePlane, eyePlane: message.gazeEyePlane}, face: message.faceCenter,
        pose: lockPose(inputs)} : null;
    }
    if (clicker.active) {
      scrollVelocity = 0;
      showTarget(mode === 'scroll' ? scrollExit : selected);
      if (usesMouth()) { mouthStatus(message.time); showTimer(message.time - clicker.started); }
      else if (clicker.started === null) status(selected ? '눈 감기 시작 · 클릭 대상 고정' : '선택된 대상 없음 · 먼저 초록 테두리를 확인하세요.');
      else {
        const elapsed = message.time - clicker.started;
        status(elapsed > CLICK.eyes_max_ms ? menuHint() : !clicker.target ? `눈 감기 감지됨 · 대상 없음 · ${seconds(CLICK.eyes_max_ms)}초 넘게 감으면 메뉴` : `대상 고정 · 눈 감기 ${seconds(elapsed)}초 · ${clickHint()}`);
      }
      return;
    }
    if (clicked) { click(clicked); return; }
    // 2초 넘게 벌렸다(감았다) 끝내면 메뉴를 연다. 메뉴가 떠 있으면 닫는다
    if (clicker.result === 'long') setMode(mode === 'menu' ? null : 'menu');
    else if (usesMouth()) mouthResult();
    else if (clicker.result === 'no-target') status('눈 감기는 인식됐지만 선택된 대상이 없습니다.');
    else if (clicker.result === 'short') status(`짧은 깜빡임 · 클릭하려면 ${seconds(CLICK.eyes_min_ms)}초 이상 감아 주세요.`);
    if (!Array.isArray(message.gaze)) return;
    const point = predictFrame(model, message);
    // 계산 실패(자세 모델에서 시선이 화면과 만나지 않는 경우 포함)나 화면 밖 멀리(10% 넘게)는 버린다
    if (!point || point.some(v => !Number.isFinite(v) || v < -.1 || v > 1.1)) { resetFilter(); hideCursor(); return; }
    const xy = [point[0] * innerWidth, point[1] * innerHeight];
    // 필터를 끈 상태면 원본 점을 그대로 쓴다. 대상 선택에는 이 필터 결과(smooth)를 쓴다.
    // 세 번째 인자는 자세 적응 필터가 쓰는 신뢰도·머리 각도(다른 필터는 무시한다)
    const meta = {confidence: frameConfidence ? frameConfidence(message) : 1, headYaw: message.headYaw, headPitch: message.headPitch, headRoll: message.headRoll};
    smooth = filter ? filter.update(xy, now, meta) : xy;
    showDot('#raw', xy);
    showDot('#cursor', smooth);
    if (DEMO_PAGE) window.postMessage({type: 'eye_cur:gaze', x: smooth[0], y: smooth[1]}, location.origin);
    const poseRecord = {gaze: message.gaze};
    annotate(poseRecord, message); // 클릭 순간의 자세 정보(정규화 시선·회전·눈 중심 등)를 최근 0.5초만큼 들고 있는다
    trail.push({raw: xy, filtered: smooth, gaze: message.gaze, pose: poseRecord, time: now});
    trail = trail.filter(p => now - p.time < GRAPH_MS);
    showJitter(now);
    drawGraph(now);
    if (mode === 'scroll') aimScroll(smooth, now);
    else chooseNearest(now);
  }
  function mouthStatus(time) {
    const elapsed = time - clicker.started;
    if (elapsed > CLICK.mouth_max_ms) status(menuHint());
    else if (!clicker.target) status(`입 벌림 감지 · 대상 없음 · ${seconds(CLICK.mouth_max_ms)}초 넘게 벌리면 메뉴`);
    else status(`대상 고정 · 입 벌림 ${seconds(elapsed)}초 · ${clickHint()}`);
  }
  // 입 벌림 진행 고리: 벌린 순간의 커서 자리에 두고, 지금 다물면 무엇이 되는지 색과 글자로 보여 준다
  function showTimer(elapsed) {
    const timer = shadow.querySelector('#timer'), target = clicker.target;
    const [x, y] = smooth || (target ? [target.rect[0] + target.rect[2] / 2, target.rect[1] + target.rect[3] / 2] : [innerWidth / 2, innerHeight / 2]);
    const phase = mouthPhase(elapsed), {fill, click, menu} = mouthRing(elapsed);
    timer.style.left = `${x}px`; timer.style.top = `${y}px`;
    // 지난 구간은 진하게, 남은 구간은 옅게(66 = 40%): 다물면 무엇이 될지 미리 보인다
    const parts = [[0, click, '#9ca3af'], [click, menu, target ? '#21dba0' : '#f87171'], [menu, 360, '#a78bfa']];
    const stops = parts.flatMap(([from, to, color]) => {
      const done = Math.min(Math.max(fill, from), to);
      return [`${color} ${from}deg ${done}deg`, `${color}66 ${done}deg ${to}deg`];
    });
    shadow.querySelector('#ring').style.background = `conic-gradient(${stops.join(',')})`;
    shadow.querySelector('#timerLabel').textContent = phase === 'wait' ? '…' : phase === 'menu' ? (mode === 'menu' ? '메뉴 닫기' : '메뉴') :
      !target ? '대상 없음' : target === scrollExit ? '스크롤 끝' : '클릭';
    timer.hidden = false;
  }
  function menuHint() { return mode === 'menu' ? '지금 끝내면 메뉴를 닫습니다' : '지금 끝내면 메뉴를 엽니다'; }
  function mouthResult() {
    if (clicker.result === 'no-target') status('입 벌림은 인식됐지만 선택된 대상이 없습니다.');
    else if (clicker.result === 'short') status(`짧게 벌림(말하기 등)은 무시합니다 · 클릭하려면 ${seconds(CLICK.mouth_min_ms)}초 이상 벌려 주세요.`);
  }
  function resetFilter() {
    smooth = null; scrollVelocity = 0; // 시선을 잃으면 스크롤도 멈춘다
    filter?.reset();
    trail = [];
  }
  function hideCursor() {
    shadow.querySelector('#cursor').hidden = true;
    shadow.querySelector('#raw').hidden = true;
  }
  function showDot(id, [x, y]) {
    const dot = shadow.querySelector(id);
    dot.hidden = false;
    dot.style.left = `${x}px`;
    dot.style.top = `${y}px`;
  }
  function showFilterName() {
    shadow.querySelector('#filter').textContent = `필터: ${filterChoices[filterIndex].name} · F로 변경 · 선택: ${selectors[selectMethod].name} · B로 변경`;
  }
  function nextFilter() {
    filterIndex = (filterIndex + 1) % filterChoices.length;
    filterTouched = true;
    filter = filterChoices[filterIndex].create();
    resetFilter(); // 이전 필터의 점이 섞이지 않게 떨림 기록도 새로 시작
    showFilterName();
  }
  function nextSelector() {
    selectorTouched = true;
    useSelector(selectMethod === 'bayes' ? 'nearest' : 'bayes');
    invalidate();
    showFilterName();
  }
  function showJitter(now) {
    // 최근 1.5초 점들의 표준편차로 원본과 필터 결과의 떨림을 비교한다
    const recent = trail.filter(p => now - p.time < JITTER_MS);
    const raw = Math.round(jitter(recent.map(p => p.raw)));
    const filtered = Math.round(jitter(recent.map(p => p.filtered)));
    shadow.querySelector('#jitter').textContent = `떨림: 원본 ${raw}px → 필터 ${filtered}px`;
  }
  function drawGraph(now) {
    // 최근 3초의 x좌표: 빨강 = 원본, 파랑 = 필터. 오른쪽 끝이 지금이다
    const canvas = shadow.querySelector('#graph');
    const context = canvas.getContext('2d');
    context.clearRect(0, 0, canvas.width, canvas.height);
    const xs = trail.flatMap(p => [p.raw[0], p.filtered[0]]);
    const low = Math.min(...xs);
    // 세로축을 최근 값 범위에 맞춰야 작은 떨림도 보인다 (최소 40px 범위)
    const high = Math.max(low + 40, ...xs);
    for (const [key, color] of [['raw', '#ff3b3b'], ['filtered', '#4d9bff']]) {
      context.strokeStyle = color;
      context.beginPath();
      for (const p of trail) {
        const gx = canvas.width * (1 - (now - p.time) / GRAPH_MS);
        const gy = canvas.height * (1 - (p[key][0] - low) / (high - low));
        context.lineTo(gx, gy);
      }
      context.stroke();
    }
  }
  function chooseNearest(now) {
    const item = nearest.update(candidates(...smooth), now, smooth);
    if (item && item.id !== lastSelectedId) { selectSwitches++; lastSelectedId = item.id; }
    // 머무름 0.3초가 지나기 전에는 선택이 없으므로 테두리를 그리지 않는다
    if (!item) { status(`${mode ? '버튼' : '대상'}을 ${seconds(SETTINGS.select.dwell_ms)}초 이상 바라보세요.`); return; }
    selected = item;
    showTarget(selected);
    status(`선택: ${item.name || item.role} · ${clickHint()}.`);
  }
  // ── 메뉴·스크롤·탭·키보드 ──
  // 입을 2초 넘게 벌렸다 다물면 메뉴. 띄운 버튼도 페이지 요소처럼 후보가 되어 같은 방법(바라보기 + 입 클릭)으로 누른다.
  // 화면은 상태가 바뀔 때마다 통째로 다시 그린다(render)
  function make(tag, className, text, action) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    if (action) element.onclick = action;
    return element;
  }
  function setMode(next) {
    mode = next; invalidate(); tabPage = 0;
    if (next !== 'keyboard') resetComposition();
    if (next === 'keyboard') { loadWords(kb.lang); kb.target = document.activeElement; }
    if (next === 'scroll' && !scrollFrame) scrollFrame = requestAnimationFrame(scrollStep);
    render();
    status({menu: '메뉴 · 버튼을 바라보고 입을 벌렸다 다무세요', scroll: '스크롤 · 위·아래 띠를 보면 움직이고 가운데를 보면 멈춥니다 · 입을 벌렸다 다물면 끝',
      tabs: '탭 고르기 · 갈 탭을 바라보고 입을 벌렸다 다무세요', shortcuts: '바로가기 · 갈 사이트를 바라보고 입을 벌렸다 다무세요', keyboard: '키보드 · 키를 바라보고 입을 벌렸다 다무세요'}[next] || '메뉴를 닫았습니다');
  }
  function render() {
    const overlay = shadow.querySelector('#overlay');
    overlay.replaceChildren();
    overlay.hidden = !mode;
    if (mode === 'menu') {
      const sheet = make('div', 'sheet menu');
      sheet.style.gridTemplateRows = '1fr 1fr .6fr';
      sheet.append(
        make('button', '', '← 뒤로', () => { setMode(null); history.back(); }),
        make('button', '', '앞으로 →', () => { setMode(null); history.forward(); }),
        make('button', '', '⟳ 새로고침', () => { setMode(null); location.reload(); }),
        make('button', '', '↕ 스크롤', () => setMode('scroll')),
        make('button', '', '▦ 탭', openTabs),
        make('button', '', '⌨ 키보드', () => setMode('keyboard')),
        // 바로가기가 하나도 없으면(config.toml [shortcuts]가 비면) 닫기가 줄 전체를 쓴다
        make('button', SHORTCUTS.length ? 'close' : 'wide close', '✕ 닫기', () => setMode(null)),
        ...SHORTCUTS.length ? [make('button', 'bottom shortcut', '↗ 바로가기', () => setMode('shortcuts'))] : []);
      overlay.append(sheet);
    }
    if (mode === 'shortcuts') {
      const sheet = make('div', 'sheet menu');
      sheet.style.gridTemplateRows = `repeat(${Math.ceil(SHORTCUTS.length / 3)}, 1fr) .6fr`;
      sheet.append(...SHORTCUTS.map(([name, url]) => make('button', 'shortcut', name, () => { setMode(null); location.href = url; })));
      // 마지막 줄이 덜 찼으면 빈칸으로 채워 닫기 줄이 항상 맨 아래 왼쪽에 오게 한다
      for (let i = SHORTCUTS.length; i % 3; i++) sheet.append(make('div'));
      sheet.append(make('button', 'close', '✕ 닫기', () => setMode(null)), make('button', 'bottom', '← 메뉴로', () => setMode('menu')));
      overlay.append(sheet);
    }
    if (mode === 'scroll') {
      const exit = make('button', '', '스크롤 끝내기', () => setMode(null));
      exit.hidden = true; // 보이지 않는 버튼: 화면 어디를 보든 입을 벌렸다 다물면 이것이 눌린다
      overlay.append(make('div', 'band up', '▲ 위로'), make('div', 'band down', '▼ 아래로'), make('div', 'hint', '가운데를 보면 멈춤 · 입을 벌렸다 다물면 끝'), exit);
      scrollExit = {id: 'scroll-exit', element: exit, rect: [0, 0, innerWidth, innerHeight], name: '스크롤 끝내기', role: 'button', overlay: true};
    }
    if (mode === 'tabs') {
      const sheet = make('div', 'sheet tabs');
      const last = Math.max(0, Math.ceil(tabList.length / TABS_PER_PAGE) - 1);
      for (const tab of tabList.slice(tabPage * TABS_PER_PAGE, (tabPage + 1) * TABS_PER_PAGE)) {
        const card = make('button', tab.active ? 'tab current' : 'tab', undefined, () => switchTab(tab));
        card.append(make('b', '', tab.title || tab.url), make('small', '', tab.active ? '지금 탭' : new URL(tab.url).hostname));
        sheet.append(card);
      }
      sheet.append(tabPage > 0 ? make('button', 'nav', '◀ 이전', () => { tabPage--; render(); }) : make('div', 'nav'),
        make('button', 'nav middle close', '✕ 닫기', () => setMode(null)),
        tabPage < last ? make('button', 'nav', '다음 ▶', () => { tabPage++; render(); }) : make('div', 'nav'));
      overlay.append(sheet);
    }
    if (mode === 'keyboard') overlay.append(keyboardView());
  }
  function aimScroll([x, y], now) {
    scrollVelocity = scrollSpeed(y / innerHeight);
    // 띠 위를 보고 있어도 띠는 마우스를 통과시키므로 그 아래 페이지의 스크롤 상자를 찾는다(디스코드 대화 목록 등)
    scrollBox = scrollVelocity ? GazeDOM.scroller(Math.min(innerWidth - 1, Math.max(0, x)), Math.min(innerHeight - 1, Math.max(0, y)), scrollVelocity) : null;
    scrollAimed = now;
  }
  // 시선은 초당 약 9번 오므로 화면 새로 고침마다 조금씩 움직여 부드럽게 스크롤한다
  function scrollStep(time) {
    if (!running || mode !== 'scroll') { scrollFrame = 0; scrollTime = 0; return; }
    if (scrollTime && scrollVelocity && scrollBox && performance.now() - scrollAimed < 400) scrollBox.scrollBy(0, scrollVelocity * Math.min(50, time - scrollTime) / 1000);
    scrollTime = time;
    scrollFrame = requestAnimationFrame(scrollStep);
  }
  function openTabs() {
    send({type: 'listTabs'}).then(list => {
      if (!running || mode !== 'menu') return;
      tabList = Array.isArray(list) ? list : [];
      setMode('tabs');
      // 지금 탭이 있는 쪽을 먼저 보여 준다
      tabPage = Math.max(0, Math.floor(tabList.findIndex(tab => tab.active) / TABS_PER_PAGE));
      render();
    });
  }
  function switchTab(tab) {
    setMode(null);
    if (tab.active) return;
    // 탭이 바뀌면 워커가 이 페이지를 멈추고 새 탭에 붙인다(보정은 그대로)
    send({type: 'switchTab', tabId: tab.id}).then(ok => { if (!ok && running) status('탭을 바꾸지 못했습니다.'); });
  }
  // 가상 키보드: 일반 자판(두벌식/QWERTY). 한글 조합은 es-hangul(assemble)에 맡긴다
  function keyboardView() {
    const target = document.activeElement;
    const ready = GazeDOM.editable(target);
    // 입력칸이 화면 아래쪽에 있으면(디스코드 등) 키보드를 위에 띄워 칸이 가려지지 않게 한다
    const box = ready && target.getBoundingClientRect();
    const board = make('div', `keys ${ready && box.y + box.height / 2 > innerHeight / 2 ? 'top' : 'bottom'}`);
    board.style.height = `${SETTINGS.keyboard.height}vh`; // config.toml [keyboard] height
    board.append(make('div', 'preview', ready ? previewText(target) : '입력칸을 먼저 선택하세요 · 키보드 밖 페이지에서 입력칸을 바라보고 클릭'));
    const words = make('div', 'row');
    for (let i = 0; i < 5; i++) words.append(kb.suggestions[i] ? make('button', 'word', kb.suggestions[i], () => pickWord(kb.suggestions[i])) : make('div', 'empty'));
    board.append(words);
    const rows = kb.symbols ? KEY_ROWS.symbols : kb.lang === 'ko' ? KEY_ROWS[kb.shift ? 'koShift' : 'ko'] : KEY_ROWS.en.map(row => kb.shift ? row.toUpperCase() : row);
    rows.forEach((letters, index) => {
      const row = make('div', 'row');
      if (index === 2 && !kb.symbols) row.append(make('button', kb.shift ? 'on' : '', '⇧', () => { kb.shift = !kb.shift; render(); }));
      for (const letter of letters) row.append(make('button', '', letter, () => typeKey(letter)));
      if (index === 2) row.append(make('button', '', '⌫', backspace));
      board.append(row);
    });
    const controls = make('div', 'row');
    controls.append(
      make('button', '', kb.symbols ? (kb.lang === 'ko' ? '가' : 'abc') : '123', () => { resetComposition(); kb.symbols = !kb.symbols; render(); }),
      make('button', '', kb.lang === 'ko' ? '한→영' : '영→한', () => { resetComposition(); kb.lang = kb.lang === 'ko' ? 'en' : 'ko'; kb.symbols = false; kb.shift = false; loadWords(kb.lang); render(); }),
      make('button', 'space', '스페이스', () => { if (!typingTarget()) return; resetComposition(); GazeDOM.type(0, ' '); render(); }),
      make('button', '', '⏎ 엔터', () => { const target = typingTarget(); if (!target) return; resetComposition(); GazeDOM.enter(target); render(); }),
      make('button', 'close', '✕ 닫기', () => setMode(null)),
      make('button', 'clear', '모두 삭제', () => { if (!typingTarget()) return; resetComposition(); GazeDOM.clear(); render(); }));
    board.append(controls);
    return board;
  }
  // 키보드 위 줄: 입력칸이 가려져도 무엇이 들어갔는지 보이게 끝부분을 보여 준다
  function previewText(target) {
    const text = 'value' in target && target.tagName !== 'BUTTON' ? target.value : target.innerText;
    const shown = target.type === 'password' ? '•'.repeat(text.length) : text.replace(/\s+/g, ' ');
    return (shown.length > 60 ? `…${shown.slice(-60)}` : shown) + '▏';
  }
  // 글자를 넣을 입력칸. 초점이 다른 칸으로 옮겨 갔으면 조합을 새로 시작한다
  function typingTarget() {
    const target = document.activeElement;
    if (!GazeDOM.editable(target)) { status('입력칸을 먼저 선택하세요.'); return null; }
    if (target !== kb.target) { resetComposition(); kb.target = target; }
    return target;
  }
  function resetComposition() { kb.jamo = []; kb.shown = ''; kb.suggestions = []; }
  // 조합 중인 단어를 다시 만들어 입력칸에서 달라진 끝부분만 바꾼다 ('안' + ㅏ → '아나')
  function compose() {
    const next = kb.lang === 'ko' ? globalThis.Hangul.assemble(kb.jamo) : kb.jamo.join('');
    const {remove, insert} = textChange(kb.shown, next);
    GazeDOM.type(remove, insert);
    kb.shown = next;
    refreshWords();
  }
  function typeKey(letter) {
    if (!typingTarget()) return;
    if (kb.symbols) { resetComposition(); GazeDOM.type(0, letter); render(); return; }
    kb.jamo.push(letter); kb.shift = false;
    compose();
  }
  function backspace() {
    if (!typingTarget()) return;
    if (kb.jamo.length) { kb.jamo.pop(); compose(); return; } // 조합 중이면 자모 하나만 지운다
    GazeDOM.type(1, ''); render();
  }
  function pickWord(word) {
    if (!typingTarget()) return;
    // 대문자로 시작했으면 추천 단어도 대문자로 시작
    const text = kb.lang === 'en' && /^[A-Z]/.test(kb.shown) ? word[0].toUpperCase() + word.slice(1) : word;
    const {remove, insert} = textChange(kb.shown, `${text} `);
    GazeDOM.type(remove, insert);
    resetComposition(); render();
  }
  function loadWords(lang) {
    // 단어 목록: FrequencyWords(자막 빈도, CC-BY-SA 4.0)에서 scripts/build_words.py로 만든 2만 개
    wordLists[lang] ??= fetch(chrome.runtime.getURL(`words/${lang}.json`)).then(response => response.json())
      .then(list => list.map(word => ({word, key: lang === 'ko' ? globalThis.Hangul.disassemble(word) : word})))
      .catch(() => []);
    // 내 단어(my_words.txt)는 목록 끝에 붙여 다른 단어와 똑같이 다룬다(따로 앞세우지 않는다). 한글이 들어 있으면 한글 키보드, 아니면 영어 키보드
    const mine = MY_WORDS.filter(word => /[가-힣ㄱ-ㅣ]/.test(word) === (lang === 'ko'))
      .map(word => ({word, key: lang === 'ko' ? globalThis.Hangul.disassemble(word) : word.toLowerCase()}));
    return wordLists[lang].then(list => [...list, ...mine]);
  }
  function refreshWords() {
    const shown = kb.shown, lang = kb.lang;
    render();
    if (!shown) return;
    loadWords(lang).then(entries => {
      if (mode !== 'keyboard' || kb.shown !== shown || kb.lang !== lang) return;
      kb.suggestions = suggest(entries, lang === 'ko' ? globalThis.Hangul.disassemble(shown) : shown.toLowerCase(), lang === 'ko' ? shown : shown.toLowerCase());
      render();
    });
  }
  chrome.runtime.onMessage.addListener((message, sender, reply) => {
    // 오래된 context 메시지까지 항상 답한다(답이 없으면 워커가 페이지가 없어진 줄 안다).
    // 처리한 뒤에 답한다: 워커는 이 답을 받아야 다음 frame을 보내므로, 처리가 느려도 프레임이 쌓이지 않는다
    try { receive(message); } finally { reply?.({ok: true}); }
  });
  // 서버 설정(config.toml)이 start보다 늦게 왔을 때(콜드 스타트) 기본값으로 시작한 것들을 진짜 설정으로 다시 맞춘다:
  // 대상 고르기·필터, 이어 쓸지 미뤄 둔 저장 보정, 아직 시작하지 않은 보정(빠른 보정 여부·점 순서·수집기·안내 글)
  function applyServerSettings(message) {
    hasServerSettings = true;
    configure(message);
    if (clicker && !clicker.active && usesMouth() !== clicker instanceof MouthClick) clicker = usesMouth() ? new MouthClick() : new Blink();
    if (!running || !shadow) return;
    if (!selectorTouched) useSelector(SETTINGS.select.method);
    if (!filterTouched && useDefaultFilter()) resetFilter(); // 사용자가 F로 고른 필터는 그대로 둔다
    showFilterName();
    // 미뤄 둔 저장 보정(또는 임시로 이어 쓰던 모델)을 진짜 방식으로 다시 판단한다
    const saved = pendingCalibration;
    pendingCalibration = null;
    if (saved) {
      if (sameLayout(saved.layout, layout) && usableSavedModel(saved)) {
        if (!model) {
          model = saved.model; calibration = null;
          shadow.querySelector('#veil').hidden = true;
          shadow.querySelector('#panel').classList.remove('calibrating');
          applyInfo(); showDrift();
          if (model.pixelError) shadow.querySelector('#quality').textContent = `보정 결과: 점 오차 약 ${model.pixelError}px`;
          status('저장된 보정으로 계속합니다 · 어긋나면 확장 아이콘의 다시 보정을 누르세요.');
        }
      } else {
        model = null;
        send({type: 'calibrationInvalid'});
        if (!calibration) beginCalibration();
      }
    } else if (model && model.method !== calibrationMethod()) {
      // 저장 보정 없이 이어 쓰던 모델도 settings로 방식이 달라졌으면 쓰지 않는다
      model = null;
      send({type: 'calibrationInvalid'});
      beginCalibration();
    }
    // 아직 한 점도 보지 않은 보정은 진짜 설정으로 새로 맞춘다
    if (calibration && !calibration.result && calibration.step === 0 && !calibration.log.length && !calibration.records.length) {
      calibration.fast = useFastCalibration();
      calibration.order = calibration.fast ? calibrationOrder() : CALIBRATION_ORDER;
      calibration.collector = null;
      shadow.querySelector('#guide').innerHTML = guideHtml(calibration.fast);
      showPoint(calibration.shownAt);
    }
  }
  // 보정 화면을 (다시) 띄운다: 임시로 이어 쓰던 보정이 settings가 오고 나서 쓸 수 없다고 밝혀졌을 때
  function beginCalibration() {
    calibration = newCalibration();
    shadow.querySelector('#veil').hidden = false;
    shadow.querySelector('#guide').innerHTML = guideHtml(calibration.fast);
    shadow.querySelector('#panel').classList.add('calibrating');
    applyInfo(); showDrift();
    showPoint(null); status('9점 보정 · 카메라 연결 대기 중…');
  }
  function receive(message) {
    if (message.type === 'start') { start(message); return; }
    if (message.context !== currentContext) return;
    // 서버가 켜질 때 보내는 config.toml 값. 클릭 방식이 바뀌었으면 클릭 판정기도 바꾼다
    if (message.type === 'settings') { applyServerSettings(message); return; }
    if (message.type === 'suspend') { end(); return; }
    if (message.type === 'stopped') { end(message.message); return; }
    if (!running) return;
    if (message.type === 'status') status(message.message);
    if (message.type === 'frame') frame(message);
  }
  // 단축키는 정보 표시를 켰을 때만: 꺼 두면 사이트의 ESC(창 닫기)·F 키를 가로채지 않는다
  document.addEventListener('keydown', event => { if (host && showInfo && event.key === 'Escape') { event.preventDefault(); stop('ESC로 중지됨'); } }, true);
  document.addEventListener('keydown', event => {
    // F: 필터, B: 대상 고르기 방식. event.code는 한글 입력 상태에서도 'KeyF'. Ctrl+F(찾기) 같은 단축키는 건드리지 않는다
    if (!running || !showInfo || !['KeyF', 'KeyB'].includes(event.code) || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    // 입력칸에 타이핑 중이면 F는 글자로 남겨 둔다
    if (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
    event.preventDefault();
    if (event.code === 'KeyB') nextSelector(); else nextFilter();
  }, true);
  // 팝업에서 스위치를 바꾸면 storage가 바뀌고, 열려 있는 탭에도 바로 적용된다
  chrome.storage.local.get(['showInfo', 'autoKeyboard']).then(data => { showInfo = !!data.showInfo; autoKeyboard = data.autoKeyboard !== false; applyInfo(); });
  chrome.storage.onChanged.addListener(changes => {
    if (changes.autoKeyboard) autoKeyboard = changes.autoKeyboard.newValue !== false;
    if (!changes.showInfo) return;
    showInfo = !!changes.showInfo.newValue;
    applyInfo();
  });
  document.addEventListener('visibilitychange', () => { if (running && document.hidden) { invalidate(); hideCursor(); } });
  // 스크롤 모드에서는 스크롤할 때마다 초기화하면 필터·입 클릭이 끊기므로 그대로 둔다
  window.addEventListener('scroll', () => { if (running && mode !== 'scroll') invalidate(); }, true);
  // 입력칸에 초점이 오면(시선 클릭·마우스 모두) 키보드를 띄운다. 이미 떠 있으면 미리보기·위치를 새로 그린다
  document.addEventListener('focusin', event => {
    if (!running || !model || calibration || !GazeDOM.editable(event.target)) return;
    if (mode === 'keyboard') { resetComposition(); kb.target = event.target; render(); }
    else if (!mode && autoKeyboard) setMode('keyboard');
  }, true);
  window.addEventListener('blur', () => { if (running) invalidate(); });
})();
