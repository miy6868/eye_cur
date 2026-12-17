(() => {
  if (globalThis.GazeCore) return;
  // 조정 값. 실제 값은 config.toml에 있고, 서버가 켜질 때 settings 메시지로 보내면 configure()가 덮어쓴다.
  // 여기 숫자는 서버 값이 오기 전·테스트에서 쓰는 기본값이다(config.toml과 같게 둔다). 각 값의 뜻은 config.toml 주석
  const SETTINGS = {
    click: {mode: 'mouth', mouth_min_ms: 500, mouth_max_ms: 2000, mouth_cooldown_ms: 800, eyes_min_ms: 600, eyes_max_ms: 2000, eyes_cooldown_ms: 800},
    select: {dwell_ms: 300, switch_margin_px: 30, method: 'nearest', bayes_half_life_ms: 400, bayes_dwell_ms: 150, bayes_share: .35, bayes_sigma_px: 25, bayes_none_sigmas: 2},
    calibration: {lead_ms: 500, settle_ms: 800, collect_ms: 600, min_records: 3, timeout_ms: 2100, max_error: .15, smoothing: 3, gaze_input: 'plane', model: 'pose', pose_round: true, pose_ms: 4500, intro_ms: 3500, preview_ms: 2600, camera: 'estimated'},
    scroll: {band: .25, min_px: 150, max_px: 1200},
    keyboard: {height: 75},
  };
  // 바로가기 화면의 사이트 [[이름, 주소]]: config.toml [shortcuts]. 버튼이 작아지지 않게 최대 9개(3개씩 세 줄)
  const SHORTCUTS = [];
  const MAX_SHORTCUTS = 9;
  // 사용자가 넣은 추천 단어(my_words.txt). 빈도 목록 뒤에 붙여 다른 단어와 똑같이 추천한다
  const MY_WORDS = [];
  // 서버가 보낸 값 중 기본값과 같은 종류(숫자·글자)인 것만 받는다. 객체는 그대로 두고 값만 바꿔서 다른 곳이 잡아 둔 참조도 새 값을 본다
  function configure(values) {
    // 바로가기는 http/https 주소만 받는다(javascript: 같은 주소로 페이지에서 코드가 돌지 않게)
    if (values?.shortcuts && typeof values.shortcuts === 'object') {
      SHORTCUTS.splice(0, SHORTCUTS.length, ...Object.entries(values.shortcuts)
        .filter(([name, url]) => name && typeof url === 'string' && /^https?:\/\//i.test(url)).slice(0, MAX_SHORTCUTS));
    }
    if (Array.isArray(values?.words)) {
      MY_WORDS.splice(0, MY_WORDS.length, ...values.words.filter(word => typeof word === 'string' && word.trim()).map(word => word.trim()));
    }
    for (const [section, keys] of Object.entries(SETTINGS)) {
      for (const key of Object.keys(keys)) {
        const value = values?.[section]?.[key];
        if (typeof value === typeof keys[key] && (typeof value !== 'number' || Number.isFinite(value))) keys[key] = value;
      }
    }
  }
  const CLICK = SETTINGS.click;
  // 저장된 보정을 이 창에 써도 되는지. layout: content.js geometry() = '실제 가로 px,실제 세로 px,screenX,screenY,핀치 확대'.
  // 페이지 확대는 사이트마다 달라서 탭을 바꾸면 devicePixelRatio·innerWidth가 함께 바뀌지만, 보정은 화면 비율이라 실제 크기가 같으면 그대로 맞다.
  // 확대하면 innerWidth가 반올림돼 실제 크기가 몇 px 달라질 수 있어서 여유를 둔다
  function sameLayout(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const x = a.split(',').map(Number), y = b.split(',').map(Number);
    return x.length === 5 && y.length === 5 && x.every((v, i) => Math.abs(v - y[i]) <= (i < 2 ? 3 : 0));
  }
  // 9점 응시 보정 설정
  // 3×3 점을 ㄹ자 순서로 본다. 가장자리 10%: 버튼이 놓이는 곳을 모두 덮으면서 화면 끝에 너무 붙지 않게
  const CALIBRATION_POINTS = [[.1, .1], [.5, .1], [.9, .1], [.9, .5], [.5, .5], [.1, .5], [.1, .9], [.5, .9], [.9, .9]];
  // 앞으로 한 바퀴 + 거꾸로 한 바퀴. 점마다 두 번 본 시각의 평균이 같아져서,
  // 시간이 지나며 천천히 밀리는 시선 값(드리프트)이 모든 점에 똑같이 더해진다 → 점 사이 관계가 틀어지지 않는다
  const CALIBRATION_ORDER = [0, 1, 2, 3, 4, 5, 6, 7, 8, 8, 7, 6, 5, 4, 3, 2, 1, 0];
  // 9점 뒤 '자세 바꾸기' 단계: 점 하나를 계속 보면서 시킨 대로 움직인다. 목표 점을 알기 때문에
  // 고개 돌림·끄덕임·거리·기울임·눈 크기·자리 이동이 시선 값을 어떻게 비트는지 배울 수 있다(fitPose).
  // 차례마다 다른 점: 화면 여러 곳에서 배우고, 효과 비교가 한 차례씩 빼고 맞혀 볼 때 다른 자리도 시험한다
  const POSE_STEPS = [
    {point: [.5, .5], move: 'turn', text: '점을 보면서 고개를 천천히 왼쪽·오른쪽으로 돌리세요'},
    {point: [.1, .1], move: 'near', text: '점을 보면서 화면에 가까이 다가갔다가 뒤로 물러나세요'},
    {point: [.9, .1], move: 'nod', text: '점을 보면서 고개를 천천히 위·아래로 끄덕이세요'},
    {point: [.9, .9], move: 'squint', text: '점을 보면서 눈을 가늘게 떴다가 크게 떴다가 하세요'},
    {point: [.1, .9], move: 'shift', text: '점을 보면서 몸을 왼쪽·오른쪽으로 옮겨 앉으세요'},
    {point: [.5, .1], move: 'tilt', text: '점을 보면서 고개를 왼쪽·오른쪽으로 갸웃하세요'},
  ];
  // 보정 안내 그림: 검은 선만 쓴 얼굴 하나로 할 일을 보여 준다(채움·색 없음). 'look'은 보정 시작 전, 나머지는 POSE_STEPS의 move
  // 위쪽 작은 원이 초록 점 자리다. 'look'에서는 점이 움직이고 눈동자만 따라가고, 자세 그림에서는 점이 그대로고 눈동자가 점을 계속 본다
  const GUIDE_MOVES = ['look', 'turn', 'near', 'nod', 'squint', 'shift', 'tilt'];
  function guideArt(move) {
    if (!GUIDE_MOVES.includes(move)) return '';
    const eye = x => `<g class="eye"><path d="M${x - 10} 70 Q${x} 61 ${x + 10} 70 Q${x} 79 ${x - 10} 70"/><circle class="pupil" cx="${x}" cy="69" r="2.6"/></g>`;
    return `<svg class="guide-art ${move}" viewBox="0 0 200 150" fill="none" stroke="#111" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
      `<circle class="dot" cx="100" cy="12" r="4"/>` +
      `<g class="head"><circle cx="100" cy="78" r="42"/><g class="face">${eye(84)}${eye(116)}<path d="M93 100 L107 100"/></g></g></svg>`;
  }
  // 그림 움직임. 한 번 왕복이 2.4초라 미리 보기(preview_ms) 동안 한 번은 다 보인다
  const GUIDE_ART_CSS = `
    .guide-art *{transform-box:fill-box;transform-origin:center;vector-effect:non-scaling-stroke}
    .guide-art .head{transform-box:view-box;transform-origin:100px 78px}
    .guide-art.look .dot{animation:art-x 2.4s ease-in-out infinite alternate;--a:-56px;--b:56px}
    .guide-art.look .pupil{animation:art-x 2.4s ease-in-out infinite alternate;--a:-5px;--b:5px}
    .guide-art.turn .face{animation:art-x 2.4s ease-in-out infinite alternate;--a:-11px;--b:11px}
    .guide-art.turn .pupil{animation:art-x 2.4s ease-in-out infinite alternate;--a:4px;--b:-4px}
    .guide-art.near .head{animation:art-scale 2.4s ease-in-out infinite alternate}
    .guide-art.nod .face{animation:art-y 2.4s ease-in-out infinite alternate;--a:-11px;--b:11px}
    .guide-art.nod .pupil{animation:art-y 2.4s ease-in-out infinite alternate;--a:3px;--b:-3px}
    .guide-art.squint .eye{animation:art-squint 2.4s ease-in-out infinite alternate}
    .guide-art.shift .head{animation:art-x 2.4s ease-in-out infinite alternate;--a:-38px;--b:38px}
    .guide-art.shift .pupil{animation:art-x 2.4s ease-in-out infinite alternate;--a:3px;--b:-3px}
    .guide-art.tilt .head{animation:art-tilt 2.4s ease-in-out infinite alternate}
    @keyframes art-x{from{transform:translateX(var(--a))}to{transform:translateX(var(--b))}}
    @keyframes art-y{from{transform:translateY(var(--a))}to{transform:translateY(var(--b))}}
    @keyframes art-scale{from{transform:scale(.72)}to{transform:scale(1.12)}}
    @keyframes art-squint{from{transform:scaleY(1)}to{transform:scaleY(.22)}}
    @keyframes art-tilt{from{transform:rotate(-16deg)}to{transform:rotate(16deg)}}
    @media (prefers-reduced-motion:reduce){.guide-art *{animation:none!important}}`;
  function solve(matrix, vector) {
    const a = matrix.map((row, i) => [...row, vector[i]]);
    for (let i = 0; i < a.length; i++) {
      let pivot = i;
      for (let j = i + 1; j < a.length; j++) if (Math.abs(a[j][i]) > Math.abs(a[pivot][i])) pivot = j;
      [a[i], a[pivot]] = [a[pivot], a[i]];
      if (Math.abs(a[i][i]) < 1e-10) throw new Error('시선 변화가 너무 작습니다. 머리를 고정하고 다시 보정하세요.');
      const divisor = a[i][i];
      for (let k = i; k <= a.length; k++) a[i][k] /= divisor;
      for (let j = 0; j < a.length; j++) {
        if (j === i) continue;
        const factor = a[j][i];
        for (let k = i; k <= a.length; k++) a[j][k] -= factor * a[i][k];
      }
    }
    return a.map(row => row[a.length]);
  }
  // 보정 회귀에 넣을 시선 값(config.toml [calibration] gaze_input) → 서버 frame 필드.
  // normalized: UniGaze 출력 그대로(정규화 공간 각도, 예전 방식), camera: 카메라 기준으로 되돌린 각도,
  // plane: 얼굴 중심에서 나간 시선이 카메라 평면과 만나는 점(mm). 머리가 옮겨 가도 같은 화면 점이면 같은 값이다
  const GAZE_INPUTS = {normalized: 'gaze', camera: 'gazeCamera', plane: 'gazePlane'};
  function gazeInput() { return GAZE_INPUTS[SETTINGS.calibration.gaze_input] ? SETTINGS.calibration.gaze_input : 'normalized'; }
  // 프레임의 gaze를 고른 입력으로 바꾼다. 원래 값은 gazeNormalized에 남긴다.
  // 고른 값이 없는 프레임(옛 서버, 교점 없음)은 시선이 없는 프레임으로 다룬다: 방식이 섞이면 보정이 틀어진다
  function selectGaze(frame, kind = gazeInput()) {
    if (!Array.isArray(frame?.gaze) || kind === 'normalized') return frame;
    const value = frame[GAZE_INPUTS[kind]];
    const chosen = {...frame, gazeNormalized: frame.gaze};
    if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) chosen.gaze = value;
    else delete chosen.gaze;
    return chosen;
  }
  // 프레임 하나를 기록 {gaze, time}으로 바꾼다. gaze는 시선 모델(UniGaze)의 [좌우, 위아래] 각도 2개, time은 점이 나타난 뒤 촬영까지(ms). 쓸 수 없으면 null
  function gazeRecord(frame, now, shownAt) {
    if (!frame.valid || frame.closed || frame.closing || frame.eyesReady === false) return null;
    if (!Array.isArray(frame.gaze) || frame.gaze.length !== 2 || !frame.gaze.every(Number.isFinite)) return null;
    const age = frame.captureAgeMs ?? frame.inferenceMs ?? 0;
    if (!Number.isFinite(age) || age < 0 || age > 500) return null;
    // 결과가 도착한 때가 아니라 촬영한 때를 쓴다: 그사이 점이 이미 옮겨 갔을 수 있다
    return {gaze: frame.gaze, time: now - age - shownAt};
  }
  // 보정 진행바: 지금까지 본 점 수(step)와 지금 점에서 지난 시간(elapsed, ms)으로 전체 중 얼마나 했는지(0~1)와 남은 시간(ms)을 낸다.
  // 점 하나는 settle_ms + collect_ms로 친다(눈을 감아 더 기다리는 점은 그 시간만큼 진행이 멈춘다)
  function calibrationProgress(step, elapsed, count = CALIBRATION_ORDER.length, cal = SETTINGS.calibration) {
    const pointMs = cal.settle_ms + cal.collect_ms;
    const done = Math.min(count, Math.max(0, step) + Math.min(1, Math.max(0, elapsed) / pointMs));
    return {fraction: done / count, remainingMs: (count - done) * pointMs};
  }
  function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  // 점 하나에서 모은 기록들 → 입력별 중앙값. 평균 대신 중앙값: 잠깐 딴 데를 본 프레임에 덜 흔들린다
  function medianGaze(records) {
    return records[0].gaze.map((_, k) => median(records.map(r => r.gaze[k])));
  }
  // points: [{target, medians: 바퀴마다 medianGaze}] → 보정 모델
  // 점 9개에 입력 4개(홍채 포함)를 쓰면 잡음까지 외웠다: 예전 GazeTR 기록 4개 모두 시선 각도 2개만 쓴 쪽이 더 정확했다
  function fitPoints(points) {
    // 두 바퀴 값을 평균한다. 한 바퀴에서만 표본을 얻은 점은 그 값만 쓴다
    const samples = points.filter(p => p.medians.length).map(p => ({target: p.target, gaze: average(p.medians)}));
    // 표본이 점 9개뿐이라 fit은 1차 회귀(+ smoothing이면 얇은 판 스플라인)를 쓰고, 점 하나씩 빼고 맞혀 보는 교차 검증 오차를 붙인다
    const model = fit(samples);
    return model;
  }
  // 입력마다 평균 0, 표준편차 1로 맞춘 뒤 회귀 항을 만든다. 1차: 1, 각 입력. 2차: 거기에 두 입력의 곱을 모두 더한다
  function features(input, mean, scale, degree) {
    const z = mean.map((m, k) => (input[k] - m) / scale[k]);
    const row = [1, ...z];
    if (degree === 2) {
      for (let i = 0; i < z.length; i++) for (let j = i; j < z.length; j++) row.push(z[i] * z[j]);
    }
    return row;
  }
  function regression(samples, degree, penalty = 0) {
    const inputs = samples[0].gaze.map((_, k) => k);
    const mean = inputs.map(k => samples.reduce((sum, s) => sum + s.gaze[k], 0) / samples.length);
    const scale = inputs.map(k => Math.sqrt(samples.reduce((sum, s) => sum + (s.gaze[k] - mean[k]) ** 2, 0) / samples.length) || 1);
    // 시선 각도(앞 2개)가 거의 안 변했으면 점을 따라 보지 않은 것이다. 홍채 값은 원래 변화가 작아서 검사하지 않는다
    if (scale.slice(0, 2).some(x => x < 0.003)) throw new Error('시선 변화가 부족합니다. 조명과 카메라 위치를 확인하세요.');
    const rows = samples.map(s => features(s.gaze, mean, scale, degree));
    const columns = Array.from({length: rows[0].length}, (_, i) => i);
    const gram = columns.map(i => columns.map(j => rows.reduce((sum, r) => sum + r[i] * r[j], 0) + (i === j && i > 0 ? penalty : 0)));
    const coefficients = [0, 1].map(k => solve(gram, columns.map(j => rows.reduce((sum, r, i) => sum + r[j] * samples[i].target[k], 0))));
    const model = {mean, scale, coefficients, degree, penalty};
    model.error = rms(model, samples);
    return model;
  }
  function rms(model, samples) {
    return Math.sqrt(samples.reduce((sum, s) => sum + predict(model, s.gaze).reduce((e, v, k) => e + (v - s.target[k]) ** 2, 0), 0) / samples.length);
  }
  // 얇은 판 스플라인의 휘는 항 r² log r (표준화한 시선 좌표 사이 거리 r)
  function bend(a, b) {
    const r2 = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
    return r2 > 0 ? r2 * Math.log(r2) / 2 : 0;
  }
  // 1차 회귀 + 점마다 휘는 항. smoothing이 클수록 1차에 가깝다. 9점 기록 43개에서 1차보다 약 3px 나았다(docs/agent/calibration.md)
  function spline(samples, smoothing) {
    const model = regression(samples, 1); // 같은 표준화·시선 변화 검사를 쓰고, 1차 계수는 아래에서 휘는 항과 함께 다시 푼다
    const z = samples.map(s => s.gaze.map((v, k) => (v - model.mean[k]) / model.scale[k]));
    const n = z.length;
    // [K + λI, P; Pᵀ, 0]: 휘는 항이 1차로 설명되는 부분을 가져가지 못하게 한다
    const matrix = [
      ...z.map((a, i) => [...z.map((b, j) => bend(a, b) + (i === j ? smoothing : 0)), 1, ...a]),
      ...[0, 1, 2].map(r => [...z.map(a => (r ? a[r - 1] : 1)), 0, 0, 0]),
    ];
    const solutions = [0, 1].map(k => solve(matrix, [...samples.map(s => s.target[k]), 0, 0, 0]));
    model.centers = z;
    model.weights = solutions.map(x => x.slice(0, n));
    model.coefficients = solutions.map(x => x.slice(n));
    model.smoothing = smoothing;
    model.error = rms(model, samples);
    return model;
  }
  function crossError(samples, train) {
    try {
      return Math.sqrt(samples.reduce((sum, s, i) => sum + rms(train(samples.filter((_, j) => j !== i)), [s]) ** 2, 0) / samples.length);
    } catch { return Infinity; }
  }
  function fit(samples) {
    if (samples.length < 9) throw new Error('보정 자료가 부족합니다.');
    // 표본이 적으면 2차 항(계수 6개)이 잡음까지 외우므로 1차(+ 휘는 항)만 쓴다. 9점 보정은 항상 여기서 끝난다
    const smoothing = SETTINGS.calibration.smoothing;
    if (samples.length < 16 && smoothing > 0) {
      const model = spline(samples, smoothing);
      model.crossError = crossError(samples, s => spline(s, smoothing));
      return model;
    }
    const linear = regression(samples, 1);
    linear.crossError = crossError(samples, s => regression(s, 1));
    if (samples.length < 16) return linear;
    const options = [.01, .1, 1].map(penalty => ({penalty, error: crossError(samples, s => regression(s, 2, penalty))})).sort((a, b) => a.error - b.error);
    // 교차 검증에서 2차가 5% 이상 나을 때만 2차를 쓴다
    if (options[0].error < linear.crossError * .95) {
      const quadratic = regression(samples, 2, options[0].penalty);
      quadratic.crossError = options[0].error;
      return quadratic;
    }
    return linear;
  }
  function predict(model, gaze) {
    const row = features(gaze, model.mean, model.scale, model.degree || 1);
    const z = row.slice(1, 3);
    return model.coefficients.map((c, axis) => c.reduce((sum, v, k) => sum + v * row[k], 0)
      + (model.weights?.[axis].reduce((sum, w, i) => sum + w * bend(z, model.centers[i]), 0) || 0));
  }
  // 프레임 하나 → 화면 비율 [x, y]. 자세 보정 모델은 프레임의 정규화 시선·머리 값을 쓰고, 기존 모델은 고른 시선 입력(frame.gaze)만 쓴다.
  // 쓸 값이 없으면 null
  function predictFrame(model, frame) {
    if (model?.kind === 'pose') {
      const sample = poseInput(frame);
      return sample ? posePredictWith(model, model.params, sample) : null;
    }
    return Array.isArray(frame?.gaze) ? predict(model, frame.gaze) : null;
  }
  // ── 자세 보정 모델 ──
  // 시선 모델(UniGaze)의 정규화 각도를 직접 고쳐서 기하로 화면까지 간다. 9점 보정만 하면 머리를 고정한 채 배우므로
  // 고개를 돌리거나 자리를 옮기거나 눈을 가늘게 뜨면 어긋난다. 그래서 '자세 바꾸기' 단계(점을 보며 고개·거리·눈 크기를 바꾼다)의 표본으로
  // 그런 변화가 시선 값을 어떻게 비트는지 함께 배운다. 클릭 위치는 쓰지 않는다(보정은 보정 화면의 점으로만 한다).
  //   1. 정규화 각도 고치기: 각도' = (1 + 기울기)·각도 + 치우침 + Σ 계수·자세 특징(눈 뜬 정도, 고개 좌우·위아래 각도)
  //   2. 카메라 기준으로 되돌리기: 정규화 회전의 전치를 곱한다(backend/gaze_geometry.py와 같은 계산)
  //   3. 눈(두 눈 가운데)에서 나간 시선이 카메라 평면(z = 0)과 만나는 점. 깊이는 κ배로 고친다:
  //      카메라 초점거리 추정이나 얼굴 크기가 평균과 다르면 거리가 통째로 몇 % 틀리고, 그러면 가까이·멀리 앉을 때 교점이 밀린다
  //   4. 교점(mm) → 화면 비율: 1차(어파인)
  // 맞추기는 레벤버그-마콰르트(수치 미분) + 능형 벌점. 자세가 안 변한 표본만 있으면 벌점 때문에 고치는 항이 0 근처에 남아 평면 교점 1차 회귀와 같아진다
  // 특징: 눈 뜬 정도, 고개 좌우·위아래 각도(°), 카메라에서 본 얼굴 위치 각도(°, 좌우·위아래).
  // 시선 모델이 비뚤어지는 건 '카메라에서 본 고개 각도'에 달렸는데, 고개는 그대로 두고 자리만 옮겨도 그 각도가 바뀐다. 두 각도의 1차 조합이 그걸 나타낸다
  const POSE_FEATURES = ['openness', 'yaw', 'pitch', 'side', 'height'];
  // 특징이 이보다 덜 변했으면 표준화할 때 이 값으로 나눈다: 거의 안 변한 특징의 계수가 커지지 않게
  const POSE_FEATURE_FLOOR = {openness: .05, yaw: 3, pitch: 3, side: 3, height: 3};
  // 능형 벌점(값이 클수록 0으로 붙잡는다). 단위: 화면 비율 오차² 하나와 계수² 하나를 같은 무게로 본다
  const POSE_PENALTY = {bias: 2, gain: 4, feature: 2, depth: 4, origin: 20};
  const POSE_HUBER = .04; // 오차가 이 화면 비율보다 큰 표본은 무게를 줄인다(그 순간 딴 데를 봤을 수 있다)
  function poseFeature(sample, name) {
    if (name === 'openness') return sample.openness;
    if (name === 'yaw') return sample.head?.[3];
    if (name === 'pitch') return sample.head?.[2];
    const o = sample.origin;
    return Math.atan2(name === 'side' ? o[0] : o[1], o[2]) * 180 / Math.PI;
  }
  // 보정 기록 하나 → 자세 보정 표본. 필요한 값(정규화 시선, 정규화 회전, 눈 위치)이 없으면 null
  function poseSample(record, target) {
    const gaze = record.inputs?.normalized || record.gazeNormalized;
    const rotation = record.rotation, origin = record.eye || record.face;
    if (!Array.isArray(gaze) || gaze.length !== 2 || !gaze.every(Number.isFinite)) return null;
    if (!Array.isArray(rotation) || rotation.length !== 9 || !rotation.every(Number.isFinite)) return null;
    if (!Array.isArray(origin) || origin.length !== 3 || !origin.every(Number.isFinite) || origin[2] <= 0) return null;
    return {target, gaze, rotation, origin, openness: Number.isFinite(record.openness) ? record.openness : null, head: Array.isArray(record.head) ? record.head : null};
  }
  // 프레임(서버가 보낸 값) → 자세 보정 표본 모양. 예측할 때 쓴다
  function poseInput(frame) {
    return poseSample({inputs: {normalized: frame.gazeNormalized || frame.gaze}, rotation: frame.normRotation, eye: frame.eyeCenter, face: frame.faceCenter,
      openness: frame.openness, head: Number.isFinite(frame.headPitch) ? [frame.headRoll, frame.headDistance, frame.headPitch, frame.headYaw] : null}, null);
  }
  // 기록들(같은 점, 같은 차례) → 중앙값 표본 하나. 정규화 회전·눈 위치는 가운데 기록 것을 쓴다
  function poseMedian(records, target) {
    const samples = records.map(r => poseSample(r, target)).filter(Boolean);
    if (!samples.length) return null;
    const middle = samples[Math.floor(samples.length / 2)];
    const pick = values => values.length ? median(values) : null;
    // 기존 방식과 같은 기록으로 비교하도록 세 시선 입력의 중앙값도 남긴다
    const inputs = {};
    for (const kind of Object.keys(GAZE_INPUTS)) {
      const values = records.map(r => r.inputs?.[kind]).filter(v => Array.isArray(v) && v.length === 2 && v.every(Number.isFinite));
      if (values.length) inputs[kind] = [0, 1].map(k => median(values.map(v => v[k])));
    }
    return {...middle, inputs, gaze: [0, 1].map(k => median(samples.map(s => s.gaze[k]))),
      openness: pick(samples.map(s => s.openness).filter(Number.isFinite)),
      head: middle.head && samples.every(s => s.head) ? middle.head.map((_, k) => median(samples.map(s => s.head[k]))) : middle.head};
  }
  // 보정 기록(content.js calibration.log, 효과 비교의 calibrations 기록) → 자세 보정 표본들.
  // 9점: 차례(step)마다 중앙값 하나(group = 'p' + 점 번호). 자세 바꾸기: 차례마다 POSE_CHUNK개씩 묶어 중앙값(group = 'm' + 차례)
  const POSE_CHUNK = 6, POSE_BLOCK = 3;
  function poseSamples(records, points = CALIBRATION_POINTS, poseTargets = POSE_STEPS.map(s => s.point)) {
    const groups = new Map();
    for (const r of records) {
      const key = Number.isInteger(r.pose) ? `m${r.pose}` : Number.isInteger(r.point) ? `s${r.step}` : null;
      if (key === null) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const samples = [];
    for (const [key, list] of groups) {
      if (key[0] === 's') {
        const point = list[0].point, sample = poseMedian(list, points[point]);
        if (sample) samples.push({...sample, group: `p${point}`});
        continue;
      }
      const step = Number(key.slice(1)), target = poseTargets[step];
      if (!target) continue;
      const chunks = Math.floor(list.length / POSE_CHUNK);
      for (let c = 0; c < chunks; c++) {
        const sample = poseMedian(list.slice(c * POSE_CHUNK, (c + 1) * POSE_CHUNK), target);
        // half: 0.5초쯤(POSE_BLOCK 묶음) 조각마다 번갈아 0·1. 효과 비교가 한쪽 조각들로 맞추고 다른 쪽을 맞혀 본다.
        // 앞뒤 절반으로 나누면 한쪽 방향(왼쪽으로만 돌림 등)만 보고 반대쪽을 맞히게 돼서, 실제로 쓸 때(양쪽 다 배운 상태)보다 훨씬 나쁘게 나온다
        if (sample) samples.push({...sample, group: `m${step}`, half: Math.floor(c / POSE_BLOCK) % 2});
      }
    }
    return samples;
  }
  function pitchYawVector(pitch, yaw) { return [Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), Math.cos(pitch) * Math.cos(yaw)]; }
  // 매개변수 배열의 자리
  const POSE_LAYOUT = (() => {
    const at = {bias: 0, gain: 2, feature: 4};
    at.depth = at.feature + 2 * POSE_FEATURES.length;
    at.origin = at.depth + 1;
    at.affine = at.origin + 1;
    at.size = at.affine + 6;
    return at;
  })();
  // 표본 하나의 카메라 평면 교점(100mm 단위). 시선이 평면과 거의 나란하면 null
  function posePlane(model, params, sample) {
    const at = POSE_LAYOUT;
    let [yaw, pitch] = sample.gaze;
    // 보정 때 본 범위 밖으로는 늘려 쓰지 않는다(본 적 없는 자세에서 고치는 항이 커지지 않게): 범위 끝 값으로 자른다
    const z = POSE_FEATURES.map((name, k) => {
      const v = poseFeature(sample, name);
      if (!Number.isFinite(v)) return 0;
      const [low, high] = model.featureRange[k];
      return (Math.min(high, Math.max(low, v)) - model.featureMean[k]) / model.featureScale[k];
    });
    yaw = (1 + params[at.gain]) * yaw + params[at.bias] + z.reduce((sum, v, k) => sum + v * params[at.feature + k], 0);
    pitch = (1 + params[at.gain + 1]) * pitch + params[at.bias + 1] + z.reduce((sum, v, k) => sum + v * params[at.feature + POSE_FEATURES.length + k], 0);
    const n = pitchYawVector(pitch, yaw), R = sample.rotation;
    // 정규화 회전(행 = right, down, forward)의 전치를 곱한다
    const v = [0, 1, 2].map(i => R[i] * n[0] + R[3 + i] * n[1] + R[6 + i] * n[2]);
    if (v[2] < .2) return null;
    // 눈 위치: 정규화 'down' 축으로 origin 매개변수(10mm 단위)만큼 옮길 수 있다(얼굴 중심을 받았을 때 눈까지의 차이를 배운다)
    const shift = params[at.origin] * 10;
    const o = [0, 1, 2].map(i => sample.origin[i] + R[3 + i] * shift);
    const depth = Math.exp(params[at.depth]) * o[2];
    return [(o[0] - depth * v[0] / v[2]) / 100, (o[1] - depth * v[1] / v[2]) / 100];
  }
  function posePredictWith(model, params, sample) {
    const p = posePlane(model, params, sample);
    if (!p) return null;
    const a = params.slice(POSE_LAYOUT.affine);
    return [a[0] + a[1] * p[0] + a[2] * p[1], a[3] + a[4] * p[0] + a[5] * p[1]];
  }
  function posePredict(model, sample) { return posePredictWith(model, model.params, sample); }
  function poseResiduals(model, params, samples, weights) {
    const out = [];
    samples.forEach((s, i) => {
      const p = posePredictWith(model, params, s);
      const w = Math.sqrt(weights[i]);
      if (!p) { out.push(w * 1, w * 1); return; } // 교점이 없으면 큰 오차로 친다
      out.push(w * (p[0] - s.target[0]), w * (p[1] - s.target[1]));
    });
    const at = POSE_LAYOUT, P = POSE_PENALTY;
    const ridge = (k, penalty) => out.push(Math.sqrt(penalty) * params[k]);
    ridge(at.bias, P.bias); ridge(at.bias + 1, P.bias);
    ridge(at.gain, P.gain); ridge(at.gain + 1, P.gain);
    for (let k = 0; k < 2 * POSE_FEATURES.length; k++) ridge(at.feature + k, P.feature);
    ridge(at.depth, P.depth); ridge(at.origin, P.origin);
    return out;
  }
  // 레벤버그-마콰르트. 미분은 앞뒤 차분으로 구한다(매개변수 16개, 표본 수백 개라 충분히 빠르다)
  function poseSolve(model, params, samples, weights, iterations = 40) {
    let r = poseResiduals(model, params, samples, weights);
    let cost = r.reduce((sum, v) => sum + v * v, 0), lambda = 1e-3;
    for (let iteration = 0; iteration < iterations; iteration++) {
      const J = params.map((_, k) => {
        const h = 1e-5, up = [...params], down = [...params];
        up[k] += h; down[k] -= h;
        const a = poseResiduals(model, up, samples, weights), b = poseResiduals(model, down, samples, weights);
        return a.map((v, i) => (v - b[i]) / (2 * h));
      });
      const g = J.map(col => col.reduce((sum, v, i) => sum + v * r[i], 0));
      const H = J.map(a => J.map(b => a.reduce((sum, v, i) => sum + v * b[i], 0)));
      let improved = false;
      for (let tries = 0; tries < 8 && !improved; tries++) {
        let step;
        try { step = solve(H.map((row, i) => row.map((v, j) => v + (i === j ? lambda * (H[i][i] + 1e-9) : 0))), g.map(v => -v)); }
        catch { lambda *= 10; continue; }
        const next = params.map((v, k) => v + step[k]);
        const nr = poseResiduals(model, next, samples, weights);
        const nc = nr.reduce((sum, v) => sum + v * v, 0);
        if (nc < cost) { improved = cost - nc > 1e-12 * cost; params = next; r = nr; cost = nc; lambda = Math.max(lambda / 3, 1e-7); if (!improved) return params; }
        else lambda *= 10;
      }
      if (!improved) break;
    }
    return params;
  }
  // 자세 보정 표본들 → 모델. 9점 보정 표본만 있어도 된다(자세 항은 벌점 때문에 0 근처)
  // start: 이미 맞춘 모델을 주면 그 표준화와 매개변수에서 시작한다(교차 검증이 빨라진다)
  function fitPose(samples, start = null) {
    if (samples.length < 9) throw new Error('보정 자료가 부족합니다.');
    if (start) return finishPose({kind: 'pose', featureMean: start.featureMean, featureScale: start.featureScale, featureRange: start.featureRange}, [...start.params], samples);
    const featureMean = [], featureScale = [], featureRange = [];
    for (const name of POSE_FEATURES) {
      const values = samples.map(s => poseFeature(s, name)).filter(Number.isFinite);
      const mean = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
      const spread = values.length ? Math.sqrt(values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length) : 0;
      featureMean.push(mean); featureScale.push(Math.max(spread, POSE_FEATURE_FLOOR[name]));
      featureRange.push(values.length ? [Math.min(...values), Math.max(...values)] : [mean, mean]);
    }
    const model = {kind: 'pose', featureMean, featureScale, featureRange};
    let params = new Array(POSE_LAYOUT.size).fill(0);
    // 시작값: 고치는 항 0에서 교점 → 화면 1차 회귀
    const planes = samples.map(s => posePlane(model, params, s));
    const usable = samples.filter((_, i) => planes[i]);
    if (usable.length < 9) throw new Error('시선 좌표 계산에 실패했습니다. 다시 보정해 주세요.');
    const rows = usable.map(s => [1, ...posePlane(model, params, s)]);
    const spread = [1, 2].map(k => { const values = rows.map(r => r[k]); const m = values.reduce((a, b) => a + b, 0) / values.length; return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / values.length); });
    if (spread.some(x => x < .05)) throw new Error('시선 변화가 부족합니다. 조명과 카메라 위치를 확인하세요.');
    const gram = [0, 1, 2].map(i => [0, 1, 2].map(j => rows.reduce((sum, r) => sum + r[i] * r[j], 0)));
    const affine = [0, 1].map(k => solve(gram, [0, 1, 2].map(j => rows.reduce((sum, r, i) => sum + r[j] * usable[i].target[k], 0))));
    params.splice(POSE_LAYOUT.affine, 6, ...affine[0], ...affine[1]);
    return finishPose(model, params, samples);
  }
  function finishPose(model, params, samples) {
    // 9점 표본과 자세 바꾸기 표본이 같은 무게가 되게 한다(자세 바꾸기 표본이 훨씬 많다)
    const nine = samples.filter(s => s.group?.[0] !== 'm').length, moved = samples.length - nine;
    let weights = samples.map(s => s.group?.[0] === 'm' ? nine / Math.max(moved, 1) : 1);
    const base = [...weights];
    for (let round = 0; round < 3; round++) {
      params = poseSolve(model, params, samples, weights);
      // 후버 무게: 크게 빗나간 표본은 덜 믿는다
      weights = samples.map((s, i) => {
        const p = posePredictWith(model, params, s);
        const e = p ? Math.hypot(p[0] - s.target[0], p[1] - s.target[1]) : 1;
        return base[i] * (e <= POSE_HUBER ? 1 : POSE_HUBER / e);
      });
    }
    model.params = params;
    model.degree = 1;
    model.error = poseRms(model, samples.filter(s => s.group?.[0] !== 'm'));
    return model;
  }
  function poseRms(model, samples) {
    if (!samples.length) return NaN;
    return Math.sqrt(samples.reduce((sum, s) => {
      const p = posePredictWith(model, model.params, s);
      return sum + (p ? (p[0] - s.target[0]) ** 2 + (p[1] - s.target[1]) ** 2 : 1);
    }, 0) / samples.length);
  }
  // 한 묶음씩 빼고 맞춘 뒤 뺀 묶음을 맞혀 본 오차(RMS, 화면 비율). folds: [[시험 표본들], ...], 나머지로 맞춘다
  function poseHeldOut(samples, folds, start = null) {
    if (!folds.length) return NaN;
    let sum = 0, count = 0;
    for (const test of folds) {
      const held = new Set(test);
      let model;
      try { model = fitPose(samples.filter(s => !held.has(s)), start); } catch { return Infinity; }
      sum += poseRms(model, test) ** 2 * test.length; count += test.length;
    }
    return Math.sqrt(sum / count);
  }
  // 9점은 점 하나씩(두 바퀴 함께) 뺀다
  function pointFolds(samples) {
    const groups = [...new Set(samples.filter(s => s.group?.[0] === 'p').map(s => s.group))];
    return groups.map(group => samples.filter(s => s.group === group));
  }
  // 자세 바꾸기는 모든 차례의 앞 절반으로 맞추고 뒤 절반을 맞혀 보고, 그 반대도 한다
  function halfFolds(samples) {
    const moved = samples.filter(s => s.group?.[0] === 'm');
    return [0, 1].map(half => moved.filter(s => s.half === half)).filter(fold => fold.length);
  }
  function fitPoseRecords(records) {
    const samples = poseSamples(records);
    const model = fitPose(samples);
    model.crossError = poseHeldOut(samples, pointFolds(samples), model);
    return model;
  }
  class Blink {
    constructor() { this.reset(); this.cooldown = 0; }
    reset() { this.started = null; this.armedAt = null; this.target = null; this.previousTime = null; this.result = null; }
    get active() { return this.armedAt !== null; }
    update({valid, closed, closing, eyesReady, time}, target) {
      this.result = null;
      if (!valid || eyesReady === false || !Number.isFinite(time) || (this.previousTime !== null && (time - this.previousTime > 400 || time <= this.previousTime))) {
        this.reset(); return null;
      }
      this.previousTime = time;
      if (closed || closing) {
        if (this.armedAt === null) { this.armedAt = time; this.target = target; }
        if (this.started === null && time - this.armedAt > 500) this.target = null;
        if (closed && this.started === null) this.started = time;
        return null;
      }
      const elapsed = this.started === null ? 0 : time - this.started;
      const click = elapsed >= CLICK.eyes_min_ms && elapsed <= CLICK.eyes_max_ms && time >= this.cooldown ? this.target : null;
      // 'long'(2초 넘게 감음)은 대상이 없어도 알린다: content.js가 메뉴를 연다
      if (this.started !== null) this.result = click ? 'clicked' : elapsed > CLICK.eyes_max_ms ? 'long' : !this.target ? 'no-target' : elapsed < CLICK.eyes_min_ms ? 'short' : 'cooldown';
      this.started = null; this.armedAt = null; this.target = null;
      if (click) this.cooldown = time + CLICK.eyes_cooldown_ms;
      return click;
    }
  }
  // 입 벌리기 클릭: Blink와 같은 구조. 벌렸다가 다무는 순간 클릭한다
  class MouthClick {
    constructor() { this.reset(); this.cooldown = 0; }
    reset() { this.started = null; this.target = null; this.previousTime = null; this.result = null; }
    get active() { return this.started !== null; }
    update({valid, mouthOpen, time}, target) {
      this.result = null;
      // 얼굴을 놓치거나 프레임이 0.4초 넘게 끊기면 진행 중이던 클릭을 취소한다
      if (!valid || !Number.isFinite(time) || (this.previousTime !== null && (time - this.previousTime > 400 || time <= this.previousTime))) {
        this.reset(); return null;
      }
      this.previousTime = time;
      if (mouthOpen) {
        // 벌리는 순간의 대상을 고정: 입을 벌리는 동안 시선이 흔들려도 대상이 바뀌지 않는다
        if (this.started === null) { this.started = time; this.target = target; }
        return null;
      }
      if (this.started === null) return null;
      const elapsed = time - this.started;
      const click = elapsed >= CLICK.mouth_min_ms && elapsed <= CLICK.mouth_max_ms && time >= this.cooldown ? this.target : null;
      this.result = click ? 'clicked' : elapsed > CLICK.mouth_max_ms ? 'long' : !this.target ? 'no-target' : elapsed < CLICK.mouth_min_ms ? 'short' : 'cooldown';
      this.started = null; this.target = null;
      if (click) this.cooldown = time + CLICK.mouth_cooldown_ms;
      return click;
    }
  }
  // 입을 벌리고 있는 동안 '지금 다물면 무엇이 되는지': 'wait'(너무 짧음) | 'click' | 'menu'. 화면의 진행 고리가 쓴다
  function mouthPhase(elapsed) {
    return elapsed > CLICK.mouth_max_ms ? 'menu' : elapsed >= CLICK.mouth_min_ms ? 'click' : 'wait';
  }
  // 입 벌림 진행 고리의 각도(도). 한 바퀴 = mouth_max_ms × 1.25라서 고리에 세 구간이 다 보인다:
  // 0~click 회색(아직 짧음), click~menu 초록(클릭), menu~360 보라(메뉴). fill = 지금까지 찬 각도
  function mouthRing(elapsed) {
    const total = CLICK.mouth_max_ms * 1.25;
    const degrees = ms => Math.min(360, Math.max(0, ms / total * 360));
    return {fill: degrees(elapsed), click: degrees(CLICK.mouth_min_ms), menu: degrees(CLICK.mouth_max_ms)};
  }
  // 떨림 제거 필터 1: 최근 size개 점의 평균
  class MovingAverage {
    constructor(size) { this.size = size; this.reset(); }
    reset() { this.points = []; }
    update(point) {
      this.points.push(point);
      // 창 크기를 넘으면 가장 오래된 점을 버린다
      if (this.points.length > this.size) this.points.shift();
      return [0, 1].map(k => this.points.reduce((sum, p) => sum + p[k], 0) / this.points.length);
    }
  }
  // 떨림 제거 필터 2: 새값×alpha + 이전값×(1-alpha). 최근 값일수록 더 크게 반영된다
  class ExponentialSmoothing {
    constructor(alpha) { this.alpha = alpha; this.reset(); }
    reset() { this.value = null; }
    update(point) {
      // 첫 점은 비교할 이전값이 없으므로 그대로 쓴다
      if (!this.value) this.value = point;
      else this.value = this.value.map((old, k) => point[k] * this.alpha + old * (1 - this.alpha));
      return this.value;
    }
  }
  function average(points) {
    return [0, 1].map(k => points.reduce((sum, p) => sum + p[k], 0) / points.length);
  }
  // 떨림 제거 필터 3: 응시 고정. 눈은 한 곳을 응시하다가 순간적으로 다른 곳으로 뛴다(사카드).
  // 그래서 응시 중에는 많이 평균해 멈춰 있고, 시선이 뛰면 평균을 버리고 바로 따라간다
  class FixationFilter {
    constructor(radius, jumpCount, maxPoints, weighted = false) {
      this.radius = radius;       // 응시 중심에서 이 거리(px) 안의 점은 같은 응시로 본다
      // true면 최근 점일수록 크게(삼각 가중: 가장 최근 n, 가장 오래된 1) 평균한다. Špakov(ETRA 2012) 비교에서
      // 삼각 가중 평균이 단순 평균보다 지연이 작으면서 떨림은 비슷했다. 천천히 옮겨 간 시선을 더 빨리 따라간다
      this.weighted = weighted;
      this.jumpCount = jumpCount; // 멀리 있는 점이 이만큼 연속으로 와야 시선이 옮겨 갔다고 본다
      this.maxPoints = maxPoints; // 응시 하나에서 평균할 최대 점 수
      this.reset();
    }
    reset() { this.points = []; this.away = []; }
    update(point) {
      const near = this.points.length === 0 || Math.hypot(...point.map((v, k) => v - average(this.points)[k])) <= this.radius;
      if (near) {
        this.points.push(point);
        this.away = [];
      } else {
        // 멀리 있는 점들끼리도 서로 가까워야 한다: 사방으로 튄 잡음이면 처음부터 다시 센다
        const together = this.away.length === 0 || Math.hypot(...point.map((v, k) => v - average(this.away)[k])) <= this.radius;
        this.away = together ? [...this.away, point] : [point];
        // 한두 번 튄 값은 무시하고, 연속으로 멀리 있어야 새 응시로 옮긴다
        if (this.away.length >= this.jumpCount) {
          this.points = this.away;
          this.away = [];
        }
      }
      // 오래된 점은 버린다: 천천히 움직이는 시선도 결국 따라가게 한다
      if (this.points.length > this.maxPoints) this.points.shift();
      if (!this.weighted) return average(this.points);
      const total = this.points.length * (this.points.length + 1) / 2;
      return [0, 1].map(k => this.points.reduce((sum, p, i) => sum + p[k] * (i + 1), 0) / total);
    }
  }
  // 떨림 제거 필터 4: One Euro(Casiez 2012). 느리게 움직일 때는 많이 거르고(떨림↓), 빨리 움직이면 덜 거른다(지연↓).
  // 차단 주파수 = minCutoff + beta × 속도(px/s). 시선 값은 초당 약 9번이라 차단 주파수는 4.5Hz보다 낮아야 뜻이 있다.
  // 조정법(원 저자): beta 0에서 minCutoff를 떨림이 참을 만할 때까지 낮추고, 그다음 빠르게 옮길 때 늦지 않을 만큼 beta를 올린다.
  // 기본값 0.2Hz, 0.002는 합성 떨림(x 약 38px·y 27px)으로 같은 필터 비교(measure.js compareFilters)로 고른 것: beta 0.005는 떨림이 거의 그대로 지나갔다(23px)
  class OneEuroFilter {
    constructor(minCutoff = .2, beta = .002, dCutoff = 1) {
      this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
      this.reset();
    }
    reset() { this.value = null; this.speed = [0, 0]; this.time = null; }
    // time: ms. 없으면 시선 간격(약 110ms)으로 본다
    update(point, time) {
      const dt = this.time === null || !Number.isFinite(time) ? .11 : Math.max((time - this.time) / 1000, .001);
      this.time = Number.isFinite(time) ? time : null;
      if (this.value === null) { this.value = [...point]; return [...this.value]; }
      const alpha = cutoff => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
      const raw = point.map((v, k) => (v - this.value[k]) / dt);
      const a = alpha(this.dCutoff);
      this.speed = raw.map((v, k) => a * v + (1 - a) * this.speed[k]);
      const cutoff = this.minCutoff + this.beta * Math.hypot(...this.speed);
      const b = alpha(cutoff);
      this.value = point.map((v, k) => b * v + (1 - b) * this.value[k]);
      return [...this.value];
    }
  }
  // F 키로 순환하는 떨림 제거 필터. '끔'이면 원본 점을 그대로 쓴다. content.js와 measure.js(효과 비교)가 같이 쓴다
  const FILTERS = [
    {name: '끔', create: () => null},
    // 시선 값은 초당 약 9번 온다. 약한 필터(5개, 0.45)는 떨림이 남아서 쓰기 어려워 '강'부터 둔다
    // 이동평균 N개의 지연 ≈ (N-1)/2개, 지수평균 a의 지연 ≈ (1-a)/a개라서 같은 단계끼리 지연이 비슷하다
    {name: '이동평균 강(10)', create: () => new MovingAverage(10)},
    {name: '지수평균 강(0.2)', create: () => new ExponentialSmoothing(0.2)},
    {name: '이동평균 최강(20)', create: () => new MovingAverage(20)},
    {name: '지수평균 최강(0.1)', create: () => new ExponentialSmoothing(0.1)},
    // 응시 중에는 최근 15개(약 1.3초)를 평균하고, 120px 넘게 뛰면 3개(약 0.3초) 만에 따라간다.
    // 30개였을 때는 덜 떨렸지만(보정 기록의 실제 잡음으로 재 보니 14px) 120px보다 작게 옮긴 시선을 2초 가까이 못 따라갔다.
    // 15개: 떨림 20px, 작은 이동 1초. 개수가 적을수록 빨리 따라가고 더 떨린다
    {name: '응시 고정(120px)', create: () => new FixationFilter(120, 3, 15)},
    {name: '응시 고정 가중(120px)', create: () => new FixationFilter(120, 3, 15, true)},
    {name: 'One Euro', create: () => new OneEuroFilter()},
  ];
  const DEFAULT_FILTER = 5; // 응시 고정으로 시작
  // 점들이 평균 위치에서 얼마나 흩어져 있는지(표준편차, px). 필터 전/후 떨림 비교에 쓴다
  function jitter(points) {
    if (points.length < 2) return 0;
    const mean = [0, 1].map(k => points.reduce((sum, p) => sum + p[k], 0) / points.length);
    const variance = points.reduce((sum, p) => sum + (p[0] - mean[0]) ** 2 + (p[1] - mean[1]) ** 2, 0) / points.length;
    return Math.sqrt(variance);
  }
  // 대상 선택: 시선에서 가장 가까운 요소를 고른다.
  class NearestSelector {
    constructor() { this.reset(); }
    reset() {
      this.leader = null;   // 지금 1등인 요소
      this.since = 0;       // 그 요소가 1등이 된 시각
      this.selected = null; // 최종 선택된 요소
    }
    // items: GazeDOM.collect 결과 (거리순 정렬), now: 밀리초 시각
    update(items, now) {
      const best = items[0];
      if (!best) return this.selected;
      // 1등이 바뀌면 머무름 시간을 처음부터 다시 잰다
      if (best.id !== this.leader?.id) this.since = now;
      this.leader = best;
      // 0.3초 동안 계속 1등이 아니면 아직 선택하지 않는다 (시선 떨림으로 깜빡이는 것 방지)
      if (now - this.since < SETTINGS.select.dwell_ms) return this.selected;
      const current = this.selected && items.find(item => item.id === this.selected.id);
      // 끈적임: 기존 선택이 아직 후보에 있으면 새 1등이 30px 이상 더 가까울 때만 바꾼다
      if (current && best.distance + SETTINGS.select.switch_margin_px > current.distance) {
        this.selected = current; // 같은 요소라도 최신 위치 정보로 갱신
        return this.selected;
      }
      this.selected = best;
      return this.selected;
    }
  }
  // 증거 누적 선택(BayesGaze, Li et al. CHI 2021을 단순화): 프레임마다 "이 요소를 보고 있을 확률"을 구해 시간만큼 쌓고,
  // 쌓인 증거가 가장 크고 충분하면 고른다. 1등이 한 번 바뀌면 처음부터 다시 재는 NearestSelector와 달리
  // 떨림으로 잠깐 옆 요소가 더 가까워져도 쌓인 증거는 남아서, 작은 요소가 붙어 있을 때 선택이 덜 튄다.
  // - 가능도: exp(-d²/2σ²), σ = bayes_sigma_px(필터 거친 시선의 떨림 크기). d는 요소를 안쪽으로 줄인 상자까지 거리:
  //   테두리까지 거리(0 = 안)만 쓰면 붙어 있는 작은 버튼 여럿이 거의 같은 확률이 되어 고르지 못했다. 짧은 변의 40%씩 줄여서
  //   가운데에 가까울수록 확률이 크다(긴 링크는 가로로 긴 띠가 남는다). 보정 오차는 쓰지 않는다: 오차 대부분이 일정한 치우침이라 구분에 도움이 안 된다
  // - '아무것도 안 봄': 모든 요소가 bayes_none_sigmas·σ보다 멀면 이쪽이 커져 빈 곳을 볼 때 먼 요소가 뽑히지 않는다
  // - 쌓인 증거는 bayes_half_life_ms마다 반으로 줄어(최근 시선 위주) 다른 요소로 옮겨 가면 따라간다
  // - 고르는 조건: 1등의 증거(확률 × ms)가 bayes_dwell_ms 이상이고, 전체 증거 중 몫이 bayes_share 이상
  function shrink([x, y, w, h]) {
    const inset = Math.min(w, h) * .4;
    return [x + inset, y + inset, Math.max(0, w - 2 * inset), Math.max(0, h - 2 * inset)];
  }
  class BayesSelector {
    constructor() { this.reset(); }
    reset() {
      this.evidence = new Map(); // id → {value(ms), item}
      this.time = null;
      this.selected = null;
    }
    // items: 후보(거리순, distance px, rect), now: ms, point: 시선 [x, y] px(없으면 테두리 거리 distance를 쓴다)
    update(items, now, point = null) {
      const s = SETTINGS.select;
      // 프레임 간격이 크면(탭 전환 등) 한 프레임이 증거를 독차지하지 않게 자른다
      const dt = this.time === null ? 100 : Math.min(Math.max(now - this.time, 0), 300);
      this.time = now;
      const keep = Math.pow(.5, dt / s.bayes_half_life_ms);
      for (const [id, entry] of this.evidence) {
        entry.value *= keep;
        if (entry.value < .5) this.evidence.delete(id);
      }
      const sigma = s.bayes_sigma_px;
      const likelihood = d => Math.exp(-(d * d) / (2 * sigma * sigma));
      const none = likelihood(s.bayes_none_sigmas * sigma);
      const far = items.map(item => Array.isArray(point) && Array.isArray(item.rect) ? distanceToRect(point[0], point[1], shrink(item.rect)) : item.distance);
      const total = items.reduce((sum, item, i) => sum + likelihood(far[i]), none);
      items.forEach((item, i) => {
        const entry = this.evidence.get(item.id) || {value: 0};
        entry.value += likelihood(far[i]) / total * dt;
        entry.item = item; // 최신 위치 정보
        this.evidence.set(item.id, entry);
      });
      // 지금 후보에 없는 요소(스크롤로 사라짐)는 고르지 않는다
      const present = new Set(items.map(item => item.id));
      let leader = null, sum = 0;
      for (const [id, entry] of this.evidence) {
        if (!present.has(id)) continue;
        sum += entry.value;
        if (!leader || entry.value > leader.value) leader = entry;
      }
      if (this.selected && !present.has(this.selected.id)) this.selected = null;
      if (this.selected) this.selected = this.evidence.get(this.selected.id).item;
      if (leader && leader.value >= s.bayes_dwell_ms && leader.value / sum >= s.bayes_share) this.selected = leader.item;
      return this.selected;
    }
    // 정보 표시·기록용: 요소별 쌓인 증거 몫
    shares() {
      const total = [...this.evidence.values()].reduce((sum, e) => sum + e.value, 0) || 1;
      return [...this.evidence.entries()].map(([id, e]) => ({id, share: e.value / total})).sort((a, b) => b.share - a.share);
    }
  }
  // 눈 크기 경고: 보정할 때 눈 열림 범위(5~95%)를 벗어나면 예측이 틀어지기 쉬우므로 알려 준다.
  // 아래를 보면 눈이 자연스럽게 작아지므로 고정 기준 대신 보정 때 범위를 쓴다
  const EYE_MARGIN = .05; // 범위를 이만큼 넘어야 경고: 경계에서 메시지가 깜빡이지 않게
  function eyeRange(openness) {
    const sorted = [...openness].sort((a, b) => a - b);
    const at = ratio => sorted[Math.round((sorted.length - 1) * ratio)];
    return [at(.05), at(.95)];
  }
  // 'big' | 'small' | null
  function eyeSize(openness, range) {
    if (!range || !Number.isFinite(openness)) return null;
    if (openness > range[1] + EYE_MARGIN) return 'big';
    if (openness < range[0] - EYE_MARGIN) return 'small';
    return null;
  }
  // 가상 키보드 추천: entries는 자주 쓰는 순서의 [{word, key}] (key = 자모로 푼 단어).
  // 자모 단위로 앞부분을 비교해서 '학'까지 쳤을 때 '하고'도 나온다(받침이 다음 글자로 넘어갈 수 있다).
  // 다만 친 글자 그대로 시작하는 단어('학교')를 앞에 둔다. text = 입력칸에 보이는 조합 중인 글자
  function suggest(entries, key, text, count = 5) {
    if (!key) return [];
    const same = [], other = [], seen = new Set();
    for (const entry of entries) {
      // 내 단어와 빈도 목록에 같은 단어가 있으면 한 번만
      if (entry.key === key || !entry.key.startsWith(key) || seen.has(entry.word)) continue;
      seen.add(entry.word);
      (entry.word.startsWith(text) ? same : other).push(entry.word);
      if (same.length === count) break;
    }
    return [...same, ...other].slice(0, count);
  }
  // 입력칸에 이미 넣은 조합 중인 글자(old)를 새 글자(next)로 바꾸려면 몇 글자 지우고 무엇을 넣을지
  function textChange(old, next) {
    let same = 0;
    while (same < old.length && same < next.length && old[same] === next[same]) same++;
    return {remove: old.length - same, insert: next.slice(same)};
  }
  // 스크롤 모드: 화면 위·아래 band 안을 보면 그쪽으로 스크롤. 끝에 가까울수록 빠르다. 반환값은 초당 px(음수 = 위로)
  function scrollSpeed(y) {
    const {band, min_px, max_px} = SETTINGS.scroll;
    const depth = y < band ? (y - band) / band : y > 1 - band ? (y - 1 + band) / band : 0;
    if (!depth) return 0;
    const amount = Math.min(1, Math.abs(depth));
    return Math.sign(depth) * (min_px + (max_px - min_px) * amount);
  }
  // 최근 windowMs 동안 add()가 불린 빈도(초당 횟수). 정보 상자의 페이지 처리 fps 표시용
  class RateMeter {
    constructor(windowMs = 2000) { this.windowMs = windowMs; this.times = []; }
    add(time) { this.times.push(time); }
    value(now) {
      while (this.times.length && now - this.times[0] > this.windowMs) this.times.shift();
      const span = this.times.at(-1) - this.times[0];
      return this.times.length < 2 || !span ? 0 : (this.times.length - 1) * 1000 / span;
    }
  }
  function distanceToRect(x, y, rect) {
    return Math.hypot(Math.max(rect[0] - x, 0, x - rect[0] - rect[2]), Math.max(rect[1] - y, 0, y - rect[1] - rect[3]));
  }
  globalThis.GazeCore = {GAZE_INPUTS, gazeInput, selectGaze, fit, predict, predictFrame, POSE_STEPS, POSE_FEATURES, GUIDE_MOVES, guideArt, GUIDE_ART_CSS, poseSample, poseInput, poseSamples, fitPose, fitPoseRecords, posePredict, poseRms, poseHeldOut, pointFolds, halfFolds, Blink, MouthClick, NearestSelector, BayesSelector, MovingAverage, ExponentialSmoothing, FixationFilter, OneEuroFilter, FILTERS, DEFAULT_FILTER, RateMeter, jitter, distanceToRect, sameLayout, CALIBRATION_POINTS, CALIBRATION_ORDER, calibrationProgress, gazeRecord, medianGaze, fitPoints, average, eyeRange, eyeSize, suggest, textChange, scrollSpeed, mouthPhase, mouthRing, SETTINGS, SHORTCUTS, MY_WORDS, configure};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeCore;
})();
