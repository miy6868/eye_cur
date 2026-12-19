#!/usr/bin/env node
// MEGA COOK 종합 벤치마크: 기존 보정(평면 교점 + 18단계 TPS)과 새 보정(GazePoseModel + 10단계 빠른 보정 + 클릭 자세 적응)을
// 같은 가상 사용자·같은 시험 장면으로 나란히 잰다(실제 카메라 없이).
//   node scripts/bench_mega_cook.cjs [사용자 수]        (기본 20명)
// 구성
//   1) 결정론적 물리 시뮬레이터: 기울어진 화면(±15°) + 카메라 위치 + 사용자별 시선 모델 오차(카파·이득·머리 자세 새어 나옴·눈 가늘어짐·
//      얼굴 크기·초점거리 오차) + 프레임마다 PnP 흔들림. 작은 눈 사용자가 섞여 있다
//   2) 장면별 오차(중앙값·P90, 1920×1080 px)와 보정 시간. 시험은 방식마다 '자기 보정이 끝난 뒤 15초'에 재서 드리프트 시간을 공평하게 맞추고,
//      드리프트 0 순수 자세 요약을 바로 뒤에 붙여 실제 사용(드리프트 포함)과 순수 기하 정확도를 함께 보여 준다
//   3) 실제 기록(logs/pursuit.jsonl, logs/clicks.jsonl) 다시 재생
//   4) 떨림 필터 비교(FixationFilter 등 vs PoseAdaptiveFilter)
// 선택 모듈(extension/pose_model.js, fast_cal.js, pose_filter.js, small_eye.js)이 없거나 쓰는 도중 깨져 있으면 기준(기존 방식)만
// 돌리고 종료 코드 0으로 끝난다. 모듈이 생기면 같은 명령이 자동으로 나란히 비교한다.
// 주의: 오차의 종류와 크기는 가정이다. 실제 효과는 실제 보정 기록(logs/)으로 확인한다.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const core = require(path.join(ROOT, 'extension', 'core.js'));

// ───────────────────────── 난수·통계 도우미 ─────────────────────────
let rngState = 1;
function seedRandom(seed) { rngState = (seed >>> 0) || 1; }
// mulberry32: 같은 시드면 어디서 돌려도 같은 수열
function random() {
  rngState = (rngState + 0x6D2B79F5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const uniform = (a, b) => a + (b - a) * random();
const gauss = (s = 1) => s * Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
const signed = (low, high) => (random() < .5 ? -1 : 1) * uniform(low, high);
const deg = Math.PI / 180;
const isNum = v => typeof v === 'number' && Number.isFinite(v);
const isVec = (v, n = 2) => Array.isArray(v) && v.length === n && v.every(isNum);

function sortedCopy(values) { return [...values].filter(isNum).sort((a, b) => a - b); }
function quantile(values, q) {
  const s = sortedCopy(values);
  if (!s.length) return NaN;
  const pos = (s.length - 1) * q, low = Math.floor(pos), high = Math.ceil(pos);
  return s[low] + (s[high] - s[low]) * (pos - low);
}
const medianOf = values => quantile(values, .5);
const meanOf = values => { const s = sortedCopy(values); return s.length ? s.reduce((a, b) => a + b, 0) / s.length : NaN; };
const fmt = (v, digits = 0) => (isNum(v) ? v.toFixed(digits) : '-');

// 마크다운 표
function table(headers, rows) {
  const line = cells => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

// ───────────────────────── 3차원 도우미(extension/core 밖: 시뮬레이터 전용) ─────────────────────────
const mean = rows => rows[0].map((_, k) => rows.reduce((s, r) => s + r[k], 0) / rows.length);
const mul = (R, v) => [0, 1, 2].map(i => R[i][0] * v[0] + R[i][1] * v[1] + R[i][2] * v[2]);
const add = (a, b) => a.map((v, k) => v + b[k]);
const sub = (a, b) => a.map((v, k) => v - b[k]);
const scale = (a, s) => a.map(v => v * s);
const norm = a => Math.hypot(...a);
const unit = a => scale(a, 1 / norm(a));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const matmul = (A, B) => A.map(row => [0, 1, 2].map(j => row[0] * B[0][j] + row[1] * B[1][j] + row[2] * B[2][j]));
const rx = a => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
const ry = a => [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];
const rz = a => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
// 머리 회전: 얼굴 틀 z축이 머리 뒤쪽이라 정면이면 단위 행렬. yaw +: 사용자 기준 왼쪽, pitch +: 아래로 숙임, roll +: 사용자 기준 왼쪽으로 기울임
const headRotation = ({yaw, pitch, roll}) => matmul(ry(-yaw * deg), matmul(rx(pitch * deg), rz(-roll * deg)));

// backend/tracker.py FACE_3D와 같은 ETH-XGaze 얼굴 틀(mm): 눈꼬리 4개 + 콧방울 2개.
// 얼굴 중심 = (눈꼬리 4개 평균 + 콧방울 2개 평균) / 2, 눈 중심 = 눈꼬리 4개 평균
const FACE_3D = [[-46.509499, -38.327095, 36.416004], [-17.760721, -32.585197, 29.076157], [18.043911, -30.956823, 29.062967],
  [44.737587, -34.107872, 36.732437], [-10.611665, 12.958349, 21.622765], [11.28963, 13.864244, 21.8379]];
const EYE_MODEL = mean(FACE_3D.slice(0, 4));
const CENTER_MODEL = mean([EYE_MODEL, mean(FACE_3D.slice(4))]);

// 1920×1080 화면(340×190mm). top = 카메라에서 화면 윗변까지(mm)
const SCREEN = {width: 340, height: 190, px: [1920, 1080]};
// 시선 모델·얼굴 추정 오차(가정). 사용자마다 이 범위에서 뽑는다
const ERRORS = {
  bias: 2.5,           // 카파 각(개인 시각축) + 모델 치우침: 정규화 각도 표준편차(°)
  gain: [.82, 1.05],   // 각도 기울기: 외형 기반(UniGaze)은 큰 각도를 덜 크게 낸다
  leak: .12,           // 머리 각도가 정규화 시선으로 새는 비율(표준편차)
  squint: [5, 12],     // 눈 뜬 정도 1 줄 때 위아래 각도가 아래로 밀리는 크기(°)
  faceSize: [.9, 1.1], // 실제 얼굴 크기 / 틀 크기: 거리가 그만큼 틀린다
  focal: [.8, 1.2],    // 초점거리 추정 / 실제(카메라를 재지 않았을 때): 깊이만 틀린다
  tilt: 15,            // 화면 기울기 ±°(윗변 기준 pitch): 화면 점의 z가 0이 아니다
  top: [10, 20],       // 카메라 → 화면 윗변(mm)
  pnpXY: 2, pnpZ: 8,   // 프레임마다 PnP 이동 흔들림(mm)
  pnpRot: 1,           // 프레임마다 PnP 회전 흔들림(°)
  noise: 1.5,          // 보정 프레임의 시선 각도 잡음(°)
  testNoise: .5,       // 시험 프레임의 각도 잡음(°): 커서는 필터로 여러 프레임을 합쳐 잡음이 줄어든다
  drift: .06,          // 천천히 밀리는 시선 값(드리프트): °/초 표준편차
  smallShare: .25,     // 작은 눈 사용자 비율(사용자 번호 % 4 === 3)
};
const SMALL_EYE = {restEar: [.08, .14], openness: [.55, .72], lidK: [.9, 1.2]};
const NORMAL_EYE = {restEar: [.24, .32], openness: [.78, .92], lidK: [.4, .6]};
const CAL_FPS = 15;       // 시선 프레임 빈도(실제 약 9~30Hz)
const POST_CAL_SEC = 15;  // 보정이 끝난 뒤 시험까지 지난 시간(초): 두 방식 모두 같은 값을 쓴다(공정한 드리프트 시계)
// 시험 프레임 시각 = 그 방식의 보정 길이 + POST_CAL_SEC. 같은 시각(t=30 고정)에 재면 보정이 짧은 쪽이 보정 뒤 더 오래 흐른 값이 된다
const testTimeOf = durationMs => durationMs / 1000 + POST_CAL_SEC;
const ZERO_DRIFT_SCENES = ['frontal', 'yaw25', 'pitch20', 'roll25', 'distance', 'combined', 'smallEye']; // 드리프트 0 요약에 쓰는 대표 장면
const SCREEN_ERROR = 2000; // 예측이 없을 때 오차(px)

function makeUser(index = null) {
  const small = Number.isInteger(index) ? index % 4 === 3 : random() < ERRORS.smallShare;
  const eye = small ? SMALL_EYE : NORMAL_EYE;
  const user = {
    index, small,
    bias: [gauss(ERRORS.bias), gauss(ERRORS.bias)].map(v => v * deg),
    gain: [uniform(...ERRORS.gain), uniform(...ERRORS.gain)],
    leak: [[gauss(ERRORS.leak), gauss(ERRORS.leak / 2)], [gauss(ERRORS.leak / 2), gauss(ERRORS.leak)]],
    squint: uniform(...ERRORS.squint) * deg,
    faceSize: uniform(...ERRORS.faceSize), focal: uniform(...ERRORS.focal),
    tilt: uniform(-ERRORS.tilt, ERRORS.tilt) * deg, top: uniform(...ERRORS.top),
    drift: [gauss(ERRORS.drift), gauss(ERRORS.drift)].map(v => v * deg),
    // 얼굴 중심이 카메라 아래쪽(+y)에 온다: 실제 보정 기록의 faceCenter가 y +30~50mm, z 450~520mm
    rest: {x: uniform(-30, 30), y: uniform(20, 90), z: uniform(450, 620), openness: uniform(...eye.openness)},
    restEar: uniform(...eye.restEar), lidK: uniform(...eye.lidK),
  };
  return user;
}

// 화면 점(비율) → 카메라 기준 3차원 점(mm). 화면은 윗변(카메라 위 top mm)을 축으로 tilt만큼 기울어져 있다.
// 기울기 규칙은 backend/gaze_geometry.py plane_point_tilted와 같다(아랫방향 v = [0, cos t, -sin t])
function screenPoint(user, [fx, fy]) {
  return [(fx - .5) * SCREEN.width, user.top + fy * SCREEN.height * Math.cos(user.tilt), -fy * SCREEN.height * Math.sin(user.tilt)];
}

// 머리 상태 {x, y, z, yaw, pitch, roll, openness}로 목표 점을 볼 때 서버가 낼 프레임.
// opts.t: 보정 시작 뒤 지난 초(드리프트), opts.time: 점이 나타난 뒤 촬영까지 ms
function frameFor(user, pose, target, noise = ERRORS.noise, opts = {}) {
  const R = headRotation(pose);
  const center = [pose.x, pose.y, pose.z];
  const eye = add(center, mul(R, sub(EYE_MODEL, CENTER_MODEL)));
  const vector = unit(sub(eye, screenPoint(user, target))); // UniGaze 규칙: 실제 시선의 반대 방향
  // 서버의 얼굴 추정: 얼굴 크기 차이로 거리가 통째로, 초점거리 차이로 깊이만 틀린다. 프레임마다 PnP가 조금 흔들린다
  const estimate = p => [p[0] / user.faceSize, p[1] / user.faceSize, p[2] * user.focal / user.faceSize];
  const jitter = [gauss(ERRORS.pnpXY), gauss(ERRORS.pnpXY), gauss(ERRORS.pnpZ)];
  const centerEst = add(estimate(center), jitter), eyeEst = add(estimate(eye), jitter);
  const Rest = matmul(R, matmul(ry(gauss(ERRORS.pnpRot) * deg), rx(gauss(ERRORS.pnpRot) * deg)));
  // 정규화 변환 T = [right, down, forward] (backend/tracker.py face_warp와 같다)
  const forward = unit(centerEst);
  const xAxis = [Rest[0][0], Rest[1][0], Rest[2][0]];
  const down = unit(cross(forward, xAxis));
  const right = unit(cross(down, forward));
  const T = [right, down, forward];
  const n = mul(T, vector);
  const truth = [Math.atan2(n[0], n[2]), Math.asin(Math.max(-1, Math.min(1, n[1])))];
  // 정규화 공간에서 본 얼굴 방향: 머리 각도가 시선 값으로 새는 크기를 정한다
  const faceDir = mul(T, [-Rest[0][2], -Rest[1][2], -Rest[2][2]]);
  const relative = [Math.atan2(faceDir[0], -faceDir[2]), Math.atan2(faceDir[1], -faceDir[2])];
  // 아래를 볼수록 눈꺼풀이 내려와 눈이 가늘어진다(작은 눈일수록 크다). 가늘어진 눈은 위아래 각도를 아래로 민다
  const downness = Math.max(0, -truth[1]);
  const openness = Math.max(.05, pose.openness - user.lidK * downness + gauss(.03));
  const t = opts.t || 0;
  const gaze = [0, 1].map(k => user.gain[k] * truth[k] + user.bias[k] + user.leak[k][0] * relative[0] + user.leak[k][1] * relative[1]
    + user.drift[k] * t + gauss(noise) * deg);
  gaze[1] += user.squint * (openness - user.rest.openness);
  // 서버가 하는 일: 정규화 시선 → 카메라 기준 벡터(UniGaze 규칙) → 평면 교점
  const v = [0, 1, 2].map(i => T[0][i] * Math.cos(gaze[1]) * Math.sin(gaze[0]) + T[1][i] * Math.sin(gaze[1]) + T[2][i] * Math.cos(gaze[1]) * Math.cos(gaze[0]));
  const plane = origin => (v[2] > .2 ? [origin[0] - origin[2] * v[0] / v[2], origin[1] - origin[2] * v[1] / v[2]] : null);
  const headRoll = Math.atan2(Rest[1][0], Rest[0][0]) / deg, headDistance = norm(centerEst);
  const headPitch = Math.atan2(-Rest[1][2], Rest[2][2]) / deg, headYaw = Math.atan2(-Rest[0][2], Rest[2][2]) / deg;
  const age = 40 + random() * 40;
  const facePlane = plane(centerEst);
  return {
    valid: true, time: (opts.time || 0) + age, eyesReady: true, closing: false, closed: false,
    gaze, gazeNormalized: gaze.slice(), normRotation: T.flat(),
    gazeCamera: [Math.atan2(v[0], v[2]), Math.asin(Math.max(-1, Math.min(1, v[1])))],
    gazePlane: facePlane,                // 서버 gazePlane = 얼굴 중심에서 나간 교점(backend/gaze_geometry.gaze_inputs)
    gazePlaneFace: facePlane,            // 호환용 별칭
    gazeEyePlane: plane(eyeEst),         // 눈 중심 교점(새 backend)
    faceCenter: centerEst, eyeCenter: eyeEst,
    headRoll, headPitch, headYaw, headDistance,
    head: [headRoll, headDistance, headPitch, headYaw],
    openness, ear: user.restEar * openness / user.rest.openness,
    iris: [.35 * truth[0] + gauss(.01), .35 * truth[1] + gauss(.01)],
    captureAgeMs: age, inferenceMs: 55,
    _truthTarget: target,
  };
}
// 같은 자세·같은 목표·같은 난수(잡음·PnP 흔들림·촬영 지연)로 시각만 다른 프레임들을 만든다(방식 사이 짝 비교를 지키는 핵심)
function pairedFrames(user, pose, target, noise, times) {
  const saved = rngState;
  let after = saved;
  const frames = times.map(t => { rngState = saved; const f = frameFor(user, pose, target, noise, {t}); after = rngState; return f; });
  rngState = after;
  return frames;
}
// 기준 예측: GazeCore.predictFrame이 있으면 그것을, 없거나 못 쓰면 core.predict(gazePlane)로 돌아간다
const baselineStats = {predictFrame: 0, plane: 0};
function baselinePredict(model, frame) {
  if (typeof core.predictFrame === 'function') {
    // 옛 평면(plane) 모델(kind 없음)은 mm 단위 gazePlane으로 맞춘 계수라서, 라디안인 frame.gaze를 그대로 넣으면 엉뚱한 곳(약 900px 오차)을 가리킨다.
    // 그래서 옛 모델에는 selectGaze(frame, 'plane')으로 gaze를 평면 교점으로 바꿔 준다. 자세 모델(kind 있음)은 원래 프레임을 쓴다
    const selected = !model?.kind && typeof core.selectGaze === 'function' ? core.selectGaze(frame, 'plane') : frame;
    try { const p = toFraction(core.predictFrame(model, selected)); if (p) { baselineStats.predictFrame++; return p; } } catch { /* 아래 기본 경로 */ }
    if (!model?.kind && !isVec(selected?.gaze)) return null;
  }
  baselineStats.plane++;
  return isVec(frame.gazePlane) ? core.predict(model, frame.gazePlane) : null;
}
const restPose = user => ({...user.rest, yaw: gauss(2), pitch: gauss(2), roll: gauss(2)});
const wobble = (user, extra = {}) => ({...restPose(user), x: user.rest.x + gauss(5), y: user.rest.y + gauss(5), z: user.rest.z + gauss(8), ...extra});

// ───────────────────────── 시험 장면 ─────────────────────────
// 부호는 무작위, 크기는 절반~최대에서 뽑는다(최대 자세를 자주 잰다)
const SCENES = [
  {key: 'frontal', label: '정면(보정 자세)', pose: () => ({})},
  {key: 'yaw15', label: '머리 좌우 ±15°', pose: () => ({yaw: signed(7.5, 15)})},
  {key: 'yaw25', label: '머리 좌우 ±25°', pose: () => ({yaw: signed(12.5, 25)})},
  {key: 'yaw35', label: '머리 좌우 ±35°', pose: () => ({yaw: signed(17.5, 35)})},
  {key: 'pitch15', label: '끄덕임 ±15°', pose: () => ({pitch: signed(7.5, 15)})},
  {key: 'pitch20', label: '끄덕임 ±20°', pose: () => ({pitch: signed(10, 20)})},
  {key: 'roll15', label: '갸웃 ±15°', pose: () => ({roll: signed(7.5, 15)})},
  {key: 'roll25', label: '갸웃 ±25°', pose: () => ({roll: signed(12.5, 25)})},
  {key: 'distance', label: '거리 38~78cm', pose: () => ({z: uniform(380, 780)})},
  {key: 'lateral', label: '좌우 이동 ±12cm', pose: user => ({x: user.rest.x + signed(60, 120), y: user.rest.y + uniform(-30, 30)})},
  {key: 'combined', label: '자세 섞음(모두)', pose: user => ({
    yaw: signed(5, 15), pitch: signed(3, 10), roll: signed(3, 10), z: uniform(420, 780),
    x: user.rest.x + uniform(-80, 80), y: user.rest.y + uniform(-40, 40), openness: user.rest.openness * uniform(.6, 1.1)})},
  {key: 'squint', label: '눈 가늘어짐(전체 사용자)', pose: user => ({openness: user.rest.openness * uniform(.55, .95)})},
  {key: 'smallEye', label: '작은 눈 사용자만(가늘어짐)', only: user => user.small,
    pose: user => ({openness: user.rest.openness * uniform(.6, .95), pitch: uniform(-8, 12)})},
];

function pixelError(p, target) {
  if (!isVec(p)) return SCREEN_ERROR;
  return Math.min(SCREEN_ERROR, Math.hypot((p[0] - target[0]) * SCREEN.px[0], (p[1] - target[1]) * SCREEN.px[1]));
}

// ───────────────────────── 선택 모듈 감지 ─────────────────────────
const OPTIONAL = [
  {key: 'poseModel', rel: 'extension/pose_model.js', name: 'GazePoseModel', role: '자세 모델(켜짐·이득·기울기·깊이 보정)'},
  {key: 'fastCal', rel: 'extension/fast_cal.js', name: 'GazeFastCal', role: '10단계 빠른 보정'},
  {key: 'poseFilter', rel: 'extension/pose_filter.js', name: 'PoseAdaptiveFilter', global: 'GazePoseFilter', role: '자세 적응 떨림 필터'},
  {key: 'smallEye', rel: 'extension/small_eye.js', name: 'GazeSmallEye', role: '작은 눈 대응'},
];
// 파일이 없거나 쓰는 도중(문법 오류 등)이면 present/loaded만 알리고 죽지 않는다
function detectModules() {
  const found = {};
  for (const spec of OPTIONAL) {
    const file = path.join(ROOT, spec.rel);
    const info = {...spec, file, present: fs.existsSync(file), loaded: false, api: null, exports: [], error: null};
    if (info.present) {
      try {
        let api = require(file);
        const empty = !api || (typeof api === 'object' && !Object.keys(api).length);
        const fallback = globalThis[spec.global || spec.name];
        if (empty && fallback) api = fallback;
        info.api = api;
        info.loaded = !!api;
        info.exports = api ? Object.keys(api) : [];
      } catch (error) { info.error = String(error.message || error).split('\n')[0]; }
    }
    found[spec.key] = info;
  }
  return found;
}
function statusLines(mods) {
  return table(['모듈', '파일', '상태', '내보낸 API'], OPTIONAL.map(spec => {
    const m = mods[spec.key];
    const state = m.loaded ? '감지됨(비교에 사용)' : m.present ? `읽기 실패(${m.error || '내보내기 없음'}) → 기준만` : '대기(없음) → 기준만';
    return [`${spec.name} · ${spec.role}`, spec.rel, state, m.loaded ? m.exports.slice(0, 8).join(', ') || '-' : '-'];
  }));
}

// ───────────────────────── GazePoseModel 어댑터(탐색형) ─────────────────────────
// pose_model.js가 어떤 모양으로 내보내도 쓰도록 흔한 이름을 차례로 시도한다. 하나도 안 맞으면 그 열을 '오류'로 표시하고 기준은 그대로 돈다
const FIT_NAMES = ['fitPoseRecords', 'fitPoseModel', 'fitSteps', 'fitRecords', 'fromRecords', 'createPoseModel', 'fit', 'calibrate', 'train', 'create'];
const PREDICT_NAMES = ['predictFrame', 'predict', 'estimate', 'predictPoint', 'map'];
const CLICK_NAMES = ['addClick', 'addClickSample', 'observeClick', 'updateWithClick', 'adaptClick', 'adaptToClick', 'learnClick', 'click'];
const CLICKS_NAMES = ['refitWithClicks', 'adaptWithClicks', 'adaptToClicks', 'addClicks', 'updateWithClicks', 'refit'];
function findFn(holders, names) {
  for (const name of names) for (const holder of holders) {
    if (holder && typeof holder[name] === 'function') return {holder, name, fn: holder[name]};
  }
  return null;
}
// 예측 결과를 화면 비율 [x, y]로 맞춘다: 배열/{x,y}/{point}/{px}/{screen}. 절댓값이 3을 넘으면 px로 본다
function toFraction(result) {
  let value = result;
  if (result && !Array.isArray(result) && typeof result === 'object') {
    value = result.px ?? result.pixels ?? result.point ?? result.screen ?? result.prediction ?? result.ratio ?? (isNum(result.x) ? [result.x, result.y] : null);
    if (value === result.px || value === result.pixels) value = value.map((v, k) => v / SCREEN.px[k]);
  }
  if (!isVec(value)) return null;
  return Math.max(Math.abs(value[0]), Math.abs(value[1])) > 3 ? value.map((v, k) => v / SCREEN.px[k]) : value;
}
function makePoseAdapter(info) {
  if (!info?.loaded) return null;
  const api = info.api;
  const Cls = [api.GazePoseModel, globalThis.GazePoseModel, typeof api === 'function' ? api : null].find(x => typeof x === 'function' || (x && typeof x === 'object'));
  const holders = [...new Set([Cls, api].filter(Boolean))];
  const adapter = {name: 'GazePoseModel', notes: [], clickVia: null, predictVia: null, stats: {clicks: 0, accepted: 0}};
  // 빠른 보정 단계 요약·프레임 → pose_model.js 기록 모양({target, gazeNormalized, normRotation, eyeCenter, faceCenter, head, openness})
  const recordOf = (src, target) => ({target, gazeNormalized: src.gazeNormalized ?? src.gaze, normRotation: src.normRotation,
    eyeCenter: src.eyeCenter, faceCenter: src.faceCenter, head: src.head, openness: src.openness});
  // 실제 API(fitPoseModel / predictPoseModel / refitPoseWithClicks)가 있으면 바로 연결한다
  if (typeof api.fitPoseModel === 'function' && typeof api.predictPoseModel === 'function') {
    adapter.direct = true;
    adapter.fit = (steps, ctx) => api.fitPoseModel(steps.map(s => recordOf(s, s.target)), ctx?.options || {});
    adapter.predict = (model, frame) => toFraction(api.predictPoseModel(model, frame));
    adapter.adapt = (model, clicks) => {
      if (typeof api.refitPoseWithClicks !== 'function') return {model, applied: false};
      const result = api.refitPoseWithClicks(model, clicks.map(c => recordOf(c.frame, c.center)));
      adapter.clickVia = 'refitPoseWithClicks';
      adapter.stats.clicks++;
      if (result.accepted) adapter.stats.accepted++;
      return {model: result.model || model, applied: true, accepted: !!result.accepted};
    };
    return adapter;
  }
  // 모델 만들기: 정적/모듈 함수 → 클래스 인스턴스 순
  adapter.fit = (steps, ctx) => {
    const errors = [];
    const attempts = [];
    const fit = findFn(holders, FIT_NAMES);
    if (fit) attempts.push(() => fit.fn.call(fit.holder, steps, ctx));
    if (typeof Cls === 'function') {
      attempts.push(() => {
        const instance = new Cls(ctx);
        const method = findFn([instance], FIT_NAMES);
        if (!method) return instance.ready === false ? null : instance;
        const result = method.fn.call(instance, steps, ctx);
        return result && typeof result === 'object' ? result : instance;
      });
    }
    for (const attempt of attempts) {
      try {
        let model = attempt();
        if (model && typeof model === 'object' && model.model && typeof model.model === 'object' && !findFn([model], PREDICT_NAMES)) model = model.model;
        if (model) return model;
      } catch (error) { errors.push(String(error.message || error).split('\n')[0]); }
    }
    throw new Error(errors.join(' / ') || 'fit API를 찾지 못함');
  };
  adapter.predict = (model, frame) => {
    const own = findFn([model], PREDICT_NAMES);
    const stat = findFn(holders, PREDICT_NAMES);
    const tries = [];
    if (own) tries.push(() => own.fn.call(model, frame));
    if (stat) tries.push(() => stat.fn.call(stat.holder, model, frame));
    let last = null;
    for (const attempt of tries) {
      try { const p = toFraction(attempt()); if (p) return p; } catch (error) { last = error; }
    }
    if (last) throw last;
    return null;
  };
  // 클릭 적응: 클릭 하나씩 → 한꺼번에 → 정적 함수 순으로 처음 통하는 방법을 쓴다. 반환: 적응된 모델(없으면 원래 모델) + 적용 여부
  adapter.adapt = (model, clicks, ctx) => {
    const samples = clicks.map(c => ({...c.frame, gaze: c.frame.gazePlane, frame: c.frame, target: c.center, rect: c.rect, screen: SCREEN.px}));
    const own = findFn([model], CLICK_NAMES), bulk = findFn([model], CLICKS_NAMES), stat = findFn(holders, CLICKS_NAMES);
    const tries = [];
    if (own) tries.push(['model.' + own.name, () => { samples.forEach(s => own.fn.call(model, s, s.target)); return model; }]);
    if (bulk) tries.push(['model.' + bulk.name, () => { const r = bulk.fn.call(model, samples, ctx); return r && typeof r === 'object' && r.model ? r.model : model; }]);
    if (stat) tries.push([stat.name, () => { const r = stat.fn.call(stat.holder, model, samples, ctx); return r && typeof r === 'object' ? (r.model || r) : model; }]);
    for (const [via, attempt] of tries) {
      try { const next = attempt(); adapter.clickVia = via; return {model: next, applied: true}; } catch (error) { adapter.notes.push(`${via}: ${String(error.message || error).split('\n')[0]}`); }
    }
    return {model, applied: false};
  };
  return adapter;
}

// ───────────────────────── 보정 시뮬레이션 ─────────────────────────
// 기존 보정: 점 9개 × 두 바퀴(18단계). 단계마다 settle_ms를 버리고 collect_ms 동안 CAL_FPS로 모은다(core.gazeRecord로 기록을 만든다)
function oldCalibration(user) {
  const cal = core.SETTINGS.calibration;
  const points = core.CALIBRATION_POINTS.map(target => ({target, medians: []}));
  const records = [];
  let clock = cal.lead_ms;
  core.CALIBRATION_ORDER.forEach(point => {
    const target = core.CALIBRATION_POINTS[point];
    const got = [];
    const count = Math.max(3, Math.round(CAL_FPS * cal.collect_ms / 1000));
    for (let i = 0; i < count; i++) {
      const time = cal.settle_ms + (i + random()) * cal.collect_ms / count;
      const frame = frameFor(user, wobble(user), target, ERRORS.noise, {t: (clock + time) / 1000, time});
      const record = core.gazeRecord(core.selectGaze(frame, 'plane'), time + frame.captureAgeMs, 0);
      if (record) { got.push(record); records.push({...record, openness: frame.openness, ear: frame.ear}); }
    }
    if (got.length) points[point].medians.push(core.medianGaze(got));
    clock += cal.settle_ms + cal.collect_ms;
  });
  const nominal = cal.lead_ms + core.CALIBRATION_ORDER.length * (cal.settle_ms + cal.collect_ms);
  return {points, records, durationMs: nominal};
}
// 빠른 보정: fast_cal.js PointCollector가 점마다 일찍 잠글 때까지 모으고, robustPointSummary → cancelLinearDrift
function fastCalibration(user, fast, pointsOnly = false) {
  const cal = {...fast.FAST_CAL_DEFAULTS};
  const order = fast.FAST_CALIBRATION_ORDER;
  const gap = 1000 / CAL_FPS;
  let clock = cal.lead_ms;
  const summaries = [];
  order.forEach((point, step) => {
    const target = core.CALIBRATION_POINTS[point];
    const collector = new fast.PointCollector(target, cal, {kind: 'plane'});
    let time = 0;
    for (; time <= cal.timeout_ms + gap; time += gap * uniform(.85, 1.15)) {
      const frame = frameFor(user, wobble(user), target, ERRORS.noise, {t: (clock + time) / 1000, time});
      if (isVec(frame.gazePlane)) collector.add({...frame, gaze: frame.gazePlane, time});
      if (collector.status(time).done) break;
    }
    const summary = fast.robustPointSummary(collector.records);
    summaries.push(summary ? {...summary, target, point, step} : null);
    clock += time;
  });
  const corrected = fast.cancelLinearDrift(summaries, order);
  // 기존 회귀(core.fitPoints)에 넣을 점: 같은 점이 두 번(가운데 앵커)이면 두 값을 함께 둔다
  const points = core.CALIBRATION_POINTS.map(target => ({target, medians: []}));
  corrected.forEach((s, i) => { if (s && isVec(s.gaze)) points[order[i]].medians.push(s.gaze); });
  return {points, steps: corrected.filter(Boolean), durationMs: clock};
}
function safeFit(points) {
  try { return core.fitPoints(points); } catch { return null; }
}

// ───────────────────────── 한 사용자 평가 ─────────────────────────
const METHODS = [
  {key: 'base18', label: '기존 18단계(평면)'},
  {key: 'base18click', label: '기존 + 클릭 재맞춤'},
  {key: 'fast10plane', label: '10단계 + 기존 회귀'},
  {key: 'mega10', label: 'MEGA 10단계'},
  {key: 'mega10click', label: 'MEGA 10단계 + 클릭 적응'},
];
// times = [기존 시험 시각, 빠른 보정 시험 시각]: 같은 클릭 위치·같은 자세에서 시각(드리프트)만 다른 두 프레임을 만든다
function makeClicks(user, scene, count, times) {
  const clicks = [];
  for (let i = 0; i < count; i++) {
    const center = [uniform(.06, .94), uniform(.06, .94)];
    // 사용자는 요소 가운데를 보려 하지만 실제 응시는 조금 빗나간다(약 8px)
    const aimed = center.map((v, k) => v + gauss(8) / SCREEN.px[k]);
    const [frame, frameFast] = pairedFrames(user, wobble(user, scene.pose(user)), aimed, ERRORS.testNoise, times);
    const rect = [center[0] * SCREEN.px[0] - 40, center[1] * SCREEN.px[1] - 20, 80, 40];
    clicks.push({frame, frameFast, center, rect});
  }
  return clicks;
}
function evaluateUser(user, ctx, acc, opts = {}) {
  const {mods, adapter, status} = ctx;
  const old = oldCalibration(user);
  const base = safeFit(old.points);
  acc.durations.old.push(old.durationMs);
  // 작은 눈 판별 정확도(small_eye.js)
  if (mods.smallEye.loaded && typeof mods.smallEye.api.adaptiveEyeRange === 'function') {
    try { const r = mods.smallEye.api.adaptiveEyeRange(old.records); acc.smallEye.push({truth: user.small, found: !!r?.smallEye}); } catch { /* 건너뜀 */ }
  }
  let fast = null, fastPlane = null, megaModel = null;
  if (mods.fastCal.loaded) {
    try {
      fast = fastCalibration(user, mods.fastCal.api);
      acc.durations.fast.push(fast.durationMs);
      fastPlane = safeFit(fast.points);
    } catch (error) { status.fast10plane = `오류: ${String(error.message).split('\n')[0]}`; fast = null; }
  }
  const poseCtx = fast && adapter ? {screen: SCREEN.px, screenMm: [SCREEN.width, SCREEN.height], order: mods.fastCal.api.FAST_CALIBRATION_ORDER,
    targets: core.CALIBRATION_POINTS, kind: 'pose'} : null;
  if (poseCtx && !String(status.mega10).startsWith('오류')) {
    try { megaModel = adapter.fit(fast.steps, poseCtx); status.mega10 = 'ok'; } catch (error) { status.mega10 = `오류: ${String(error.message).slice(0, 80)}`; }
  }
  // 시험 시각: 각 방식이 자기 보정이 끝난 뒤 같은 POST_CAL_SEC초에 잰다(빠른 보정이 없으면 기존과 같은 값)
  const oldTestT = testTimeOf(old.durationMs);
  const fastTestT = fast ? testTimeOf(fast.durationMs) : oldTestT;
  acc.testTimes.old.push(oldTestT);
  if (fast) acc.testTimes.fast.push(fastTestT);
  for (const scene of SCENES) {
    if (scene.only && !scene.only(user)) continue;
    if (opts.sceneKeys && !opts.sceneKeys.includes(scene.key)) continue;
    const clickCount = 12 + Math.floor(random() * 9);
    const clicks = makeClicks(user, scene, clickCount, [oldTestT, fastTestT]);
    const clicksFast = clicks.map(c => ({...c, frame: c.frameFast}));
    // 기존 + 클릭 재맞춤(core.refitWithClicks)
    let clicked = base;
    if (base) {
      const samples = clicks.map(c => core.clickSample(c.frame.gazePlane, c.rect, SCREEN.px)).filter(Boolean);
      try { clicked = core.refitWithClicks(base, samples).model; } catch { clicked = base; }
    }
    // MEGA + 클릭 자세 적응: 장면마다 새로 맞춘 모델에 클릭을 더한다(앞 장면 클릭이 섞이지 않게)
    let megaClick = null;
    if (poseCtx && megaModel) {
      try {
        // 기본 모델은 바뀌지 않는다(refitPoseWithClicks가 새 모델을 돌려준다): 장면마다 같은 9점 모델에서 시작
        const result = adapter.adapt(megaModel, clicksFast, poseCtx);
        megaClick = result.model;
        status.mega10click = result.applied ? `ok(${adapter.clickVia})` : '클릭 API 미발견: 적응 없이 측정';
      } catch (error) { status.mega10click = `오류: ${String(error.message).slice(0, 80)}`; }
    }
    const bucket = acc.scenes[scene.key];
    for (let i = 0; i < 60; i++) {
      const target = [uniform(.05, .95), uniform(.05, .95)];
      // 같은 자세·같은 목표·같은 난수: 기존 방식 프레임(oldTestT)과 빠른 보정 프레임(fastTestT)은 드리프트 시각만 다르다
      const [frame, frameFast] = pairedFrames(user, wobble(user, scene.pose(user)), target, ERRORS.testNoise, [oldTestT, fastTestT]);
      const push = (key, fn) => {
        let p = null;
        try { p = fn(); } catch { p = null; }
        const e = pixelError(p, target);
        bucket[key].push(e);
        if (e >= SCREEN_ERROR) bucket.fail[key]++;
      };
      if (base) push('base18', () => baselinePredict(base, frame));
      if (clicked) push('base18click', () => baselinePredict(clicked, frame));
      if (fastPlane) push('fast10plane', () => baselinePredict(fastPlane, frameFast));
      if (megaModel && String(status.mega10) === 'ok') push('mega10', () => adapter.predict(megaModel, frameFast));
      if (megaClick) push('mega10click', () => adapter.predict(megaClick, frameFast));
    }
  }
}

function newAccumulator() {
  const scenes = {};
  for (const scene of SCENES) scenes[scene.key] = {...Object.fromEntries(METHODS.map(m => [m.key, []])), fail: Object.fromEntries(METHODS.map(m => [m.key, 0]))};
  return {scenes, durations: {old: [], fast: []}, testTimes: {old: [], fast: []}, smallEye: []};
}

function runBenchmark({users = 20, seed = 20260101, say = () => {}} = {}) {
  seedRandom(seed);
  const mods = detectModules();
  const adapter = makePoseAdapter(mods.poseModel);
  const status = {base18: 'ok', base18click: 'ok', fast10plane: mods.fastCal.loaded ? 'ok' : '대기', mega10: adapter ? '대기' : '대기', mega10click: adapter ? '대기' : '대기'};
  if (!mods.fastCal.loaded) { status.mega10 = status.mega10click = '대기'; }
  const acc = newAccumulator();
  const ctx = {mods, adapter, status};
  const started = Date.now();
  say(`## 모듈 감지\n\n${statusLines(mods)}\n`);
  const userList = [];
  for (let u = 0; u < users; u++) { const user = makeUser(u); userList.push(user); evaluateUser(user, ctx, acc); }
  // 드리프트 0 순수 자세 정확도: 같은 사용자들(드리프트만 [0, 0])을 대표 장면에서 다시 잰다. 어댑터·상태·난수는 따로 쓴다
  const zeroCtx = {mods, adapter: makePoseAdapter(mods.poseModel), status: {...status}};
  const zeroAcc = newAccumulator();
  seedRandom((seed ^ 0x9E3779B9) >>> 0);
  for (const user of userList) evaluateUser({...user, drift: [0, 0]}, zeroCtx, zeroAcc, {sceneKeys: ZERO_DRIFT_SCENES});
  const elapsed = Date.now() - started;

  // 결과 표
  const active = METHODS.filter(m => acc.scenes.frontal[m.key].length > 0);
  const columnLabel = m => `${m.label}`;
  const cell = (values, stat) => (values.length ? fmt(stat === 'p90' ? quantile(values, .9) : stat === 'mean' ? meanOf(values) : medianOf(values)) : '대기');
  const best = row => {
    const nums = active.map(m => ({m, v: medianOf(row[m.key])})).filter(x => isNum(x.v));
    return nums.length ? nums.sort((a, b) => a.v - b.v)[0].m.key : null;
  };
  const rowsFor = stat => SCENES.map(scene => {
    const row = acc.scenes[scene.key];
    const cells = METHODS.map(m => cell(row[m.key], stat));
    const n = Math.max(...METHODS.map(m => row[m.key].length));
    const mark = stat === 'median' ? best(row) : null;
    return [scene.label, String(n), ...METHODS.map((m, i) => (m.key === mark ? `**${cells[i]}**` : cells[i]))];
  });
  const headers = ['장면', '표본', ...METHODS.map(columnLabel)];
  say(`## 장면별 오차 — 가상 사용자 ${users}명(작은 눈 ${Math.floor((users + 0) / 4)}명 포함, 시드 ${seed}), 장면마다 사용자당 60점, 1920×1080 px\n`);
  const meanT = v => (v.length ? fmt(meanOf(v), 1) : '-');
  say(`공정한 시험 시각: 각 방식이 **자기 보정이 끝난 뒤 정확히 ${POST_CAL_SEC}초**에 잰다(시선 값 드리프트 시계). 같은 시각에 재면 보정이 짧은 쪽이 보정 뒤 더 오래 흐른 값을 받아 불리해진다. 평균 시험 시각: 기존(18단계) ${meanT(acc.testTimes.old)}초, 빠른 보정(10단계) ${meanT(acc.testTimes.fast)}초. 같은 장면·같은 목표·같은 자세·같은 잡음 난수로 시각(드리프트)만 다른 프레임을 만들어 짝 비교를 지킨다.\n`);
  say(`### 중앙값(px, 작을수록 좋음, **굵게** = 그 장면 최소)\n\n${table(headers, rowsFor('median'))}\n`);
  // 드리프트 0 요약: 순수 기하(자세) 정확도. 위 표는 실제 사용처럼 드리프트가 있다
  const zeroScenes = SCENES.filter(sc => ZERO_DRIFT_SCENES.includes(sc.key));
  const zeroActive = METHODS.filter(m => zeroAcc.scenes.frontal[m.key].length > 0);
  const zeroRows = zeroScenes.map(scene => {
    const row = zeroAcc.scenes[scene.key];
    const med = zeroActive.map(m => ({m, v: medianOf(row[m.key])})).filter(x => isNum(x.v)).sort((a, b) => a.v - b.v)[0];
    const n = Math.max(...METHODS.map(m => row[m.key].length));
    return [scene.label, String(n), ...METHODS.map(m => {
      if (!row[m.key].length) return '대기';
      const text = `${fmt(medianOf(row[m.key]))} / ${fmt(quantile(row[m.key], .9))}`;
      return med && med.m.key === m.key ? `**${text}**` : text;
    })];
  });
  say(`### 드리프트 0 순수 자세 요약(중앙값 / P90, px) — 같은 ${users}명, 보정·시험 모두 드리프트 = [0, 0]\n\n${table(headers, zeroRows)}\n`);
  say(`위 중앙값 표 = **실제 사용처럼 드리프트 포함**, 이 표 = **순수 기하(자세) 정확도**. 두 표를 함께 본다.\n`);
  say(`### P90(px)\n\n${table(headers, rowsFor('p90'))}\n`);
  say(`### 평균(px)\n\n${table(headers, rowsFor('mean'))}\n`);
  // 개선율: 가장 좋은 새 방식(MEGA) 대비 기존
  const newest = ['mega10click', 'mega10', 'fast10plane'].find(key => acc.scenes.frontal[key].length > 0);
  if (newest && newest !== 'fast10plane' || (newest && !adapter)) {
    const label = METHODS.find(m => m.key === newest).label;
    const gain = SCENES.map(scene => {
      const row = acc.scenes[scene.key];
      const a = medianOf(row.base18), b = medianOf(row[newest]);
      return [scene.label, fmt(a), fmt(b), isNum(a) && isNum(b) && a > 0 ? `${fmt((a - b) / a * 100, 1)}%` : '-'];
    });
    say(`### 기존 18단계 대비 개선(중앙값, ${label})\n\n${table(['장면', '기존(px)', `${label}(px)`, '개선율'], gain)}\n`);
  }
  // 무응답
  const failRows = METHODS.filter(m => acc.scenes.frontal[m.key].length).map(m => {
    const total = SCENES.reduce((s, sc) => s + acc.scenes[sc.key][m.key].length, 0);
    const fail = SCENES.reduce((s, sc) => s + acc.scenes[sc.key].fail[m.key], 0);
    return [m.label, String(total), String(fail), `${fmt(fail / Math.max(total, 1) * 100, 2)}%`];
  });
  say(`### 예측 실패(교점 없음·계산 오류, ${SCREEN_ERROR}px로 계산)\n\n${table(['방식', '시험 점', '실패', '비율'], failRows)}\n`);

  // 보정 시간
  const cal = core.SETTINGS.calibration;
  const oldMs = acc.durations.old.length ? meanOf(acc.durations.old) : cal.lead_ms + core.CALIBRATION_ORDER.length * (cal.settle_ms + cal.collect_ms);
  const newMs = acc.durations.fast.length ? meanOf(acc.durations.fast) : NaN;
  const nominalNew = mods.fastCal.loaded && typeof mods.fastCal.api.fastCalibrationProgress === 'function'
    ? (mods.fastCal.api.FAST_CAL_DEFAULTS.lead_ms + mods.fastCal.api.fastCalibrationProgress(0, 0).remainingMs) : NaN;
  const durationRows = [
    ['기존 18단계', `lead ${cal.lead_ms} + 18 × (settle ${cal.settle_ms} + collect ${cal.collect_ms})`, fmt(oldMs), '-'],
    ['10단계 빠른 보정(시뮬레이션 실측 평균)', 'fast_cal.js PointCollector 일찍 잠금', isNum(newMs) ? fmt(newMs) : '대기', isNum(newMs) ? `${fmt((oldMs - newMs) / oldMs * 100, 1)}%` : '-'],
    ['10단계 빠른 보정(fastCalibrationProgress 공칭)', 'lead + 진행바 추정', isNum(nominalNew) ? fmt(nominalNew) : '대기', isNum(nominalNew) ? `${fmt((oldMs - nominalNew) / oldMs * 100, 1)}%` : '-'],
  ];
  say(`## 보정 시간\n\n${table(['방식', '계산', '총 시간(ms)', '단축'], durationRows)}\n`);
  if (isNum(newMs)) say(`10단계 보정은 ${fmt(oldMs / 1000, 1)}초 → ${fmt(newMs / 1000, 1)}초(${fmt(oldMs / newMs, 2)}배 빠름).\n`);

  // 작은 눈 판별
  if (acc.smallEye.length) {
    const small = acc.smallEye.filter(x => x.truth), other = acc.smallEye.filter(x => !x.truth);
    const recall = small.length ? small.filter(x => x.found).length / small.length * 100 : NaN;
    const falsePos = other.length ? other.filter(x => x.found).length / other.length * 100 : NaN;
    say(`### small_eye.js 작은 눈 판별(보정 기록 EAR 중앙값 < ${mods.smallEye.api.SMALL_EYE_EAR ?? 0.19})\n\n${table(['작은 눈 사용자', '검출률', '일반 사용자', '오검출률'], [[String(small.length), `${fmt(recall, 1)}%`, String(other.length), `${fmt(falsePos, 1)}%`]])}\n`);
  }

  // 상태 메모
  const pending = METHODS.filter(m => !acc.scenes.frontal[m.key].length);
  const notes = [];
  for (const m of METHODS) if (status[m.key] !== 'ok' && !String(status[m.key]).startsWith('ok')) notes.push(`- ${m.label}: ${status[m.key]}`);
  if (adapter?.stats?.clicks) notes.push(`- pose_model.refitPoseWithClicks: 장면 ${adapter.stats.clicks}번 중 ${adapter.stats.accepted}번 받아들임(${fmt(adapter.stats.accepted / adapter.stats.clicks * 100, 0)}%). 거절되면 9점 모델로 돌아간다.`);
  if (adapter?.notes.length) notes.push(...[...new Set(adapter.notes)].slice(0, 4).map(n => `- 클릭 적응 시도 실패: ${n}`));
  notes.push(core.predictFrame ? `- GazeCore.predictFrame 감지됨: 기준 예측에 사용(성공 ${baselineStats.predictFrame}번, 못 쓰면 core.predict(gazePlane)로 대체 ${baselineStats.plane}번).` : '- GazeCore.predictFrame 없음: 기준 예측은 core.predict(gazePlane)을 쓴다.');
  notes.push('- gazeEyePlane(눈 중심 교점)은 모든 프레임에 실리며 빠른 보정 드리프트 제거(cancelLinearDrift)와 자세 모델 입력에 그대로 전달된다. 기준 방식은 얼굴 중심 교점(gazePlane)만 쓴다.');
  if (pending.length) notes.push('- 대기 열은 해당 Wave 1 모듈이 생기면 같은 명령으로 자동 채워진다.');
  if (notes.length) say(`### 상태 메모\n\n${notes.join('\n')}\n`);
  say(`(시뮬레이션 ${fmt(elapsed / 1000, 1)}초)\n`);
  return {mods, adapter, status, acc, users, seed, elapsedMs: elapsed};
}

// ───────────────────────── 실제 기록 재생 ─────────────────────────
// BOM을 떼고 한 줄씩 안전하게 읽는다. 파일이 없거나 비면 null(죽지 않는다)
function readJsonl(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; }
  const rows = [];
  let bad = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line.replace(/^\uFEFF/, ''))); } catch { bad++; }
  }
  return {rows, bad};
}
// 저장소 안 파일은 상대 경로로, 밖이면 그대로 보여 준다
const shown = file => (path.relative(ROOT, file).startsWith('..') ? file : path.relative(ROOT, file));
const inputPixels = (error, screen) => error * Math.hypot(...screen) / Math.SQRT2;
// scripts/compare_inputs.cjs와 같은 계산: 한 기록 → 입력 방식별 점 표본(step < 9가 첫 바퀴)
function logPoints(log, kind, round = null) {
  return core.CALIBRATION_POINTS.map((target, index) => {
    const medians = [0, 1].filter(r => round === null || r === round).map(r => {
      const values = log.records.filter(rec => rec.point === index && (rec.step < 9 ? 0 : 1) === r)
        .map(rec => rec.inputs?.[kind]).filter(v => isVec(v));
      return values.length ? [0, 1].map(k => medianOf(values.map(v => v[k]))) : null;
    }).filter(Boolean);
    return {target, medians};
  });
}
function evaluateLogInput(log, kind) {
  const screen = isVec(log.screen) ? log.screen : [1920, 1080];
  const all = logPoints(log, kind);
  if (all.some(p => !p.medians.length)) return null;
  const leaveOne = inputPixels(core.fitPoints(all).crossError, screen);
  const rounds = [0, 1].map(r => logPoints(log, kind, r));
  let between = null;
  if (rounds.every(r => r.every(p => p.medians.length))) {
    const errors = [0, 1].map(r => {
      const model = core.fitPoints(rounds[r]);
      const test = rounds[1 - r];
      return Math.sqrt(test.reduce((sum, p) => sum + core.predict(model, p.medians[0]).reduce((e, v, k) => e + (v - p.target[k]) ** 2, 0), 0) / test.length);
    });
    between = inputPixels((errors[0] + errors[1]) / 2, screen);
  }
  return {leaveOne, between};
}
function replayLogs({say = () => {}, mods = detectModules(), adapter = makePoseAdapter(mods.poseModel), dir = path.join(ROOT, 'logs')} = {}) {
  const result = {pursuit: null, clicks: null};
  // 1) 보정 기록: 시선 입력 방식 비교
  const pursuitFile = path.join(dir, 'pursuit.jsonl');
  const pursuit = readJsonl(pursuitFile);
  say('## 실제 기록 재생\n');
  if (!pursuit || !pursuit.rows.length) {
    say(`- 보정 기록이 없거나 비어 있습니다(${shown(pursuitFile)}). 이 부분은 건너뜁니다.\n`);
  } else {
    const logs = pursuit.rows.filter(l => Array.isArray(l.records) && l.records.some(r => r.inputs));
    if (!logs.length) say(`- ${shown(pursuitFile)}: ${pursuit.rows.length}줄이 있지만 세 입력(normalized/camera/plane)이 모두 남은 기록이 없습니다. 새 버전으로 보정 후 다시 돌려 주세요.\n`);
    else {
      const kinds = ['normalized', 'camera', 'plane'];
      const stats = Object.fromEntries(kinds.map(k => [k, {leaveOne: [], between: []}]));
      // 자세 모델에는 정규화 회전과 눈(또는 얼굴) 중심이 필요하다. 예전 기록은 face(얼굴 중심)만 있다
      const rotationOf = r => r.normRotation ?? r.rotation;
      const originOf = r => r.eyeCenter ?? r.eye ?? r.faceCenter ?? r.face;
      const poseCapable = logs.filter(l => l.records.some(r => Array.isArray(rotationOf(r)) && Array.isArray(originOf(r))));
      for (const log of logs) for (const kind of kinds) {
        try {
          const r = evaluateLogInput(log, kind);
          if (!r) continue;
          stats[kind].leaveOne.push(r.leaveOne);
          if (r.between !== null) stats[kind].between.push(r.between);
        } catch { /* 이 기록은 이 입력으로 맞출 수 없음 */ }
      }
      const rows = kinds.map(kind => {
        const s = stats[kind];
        const f = v => (v.length ? `${fmt(medianOf(v))} / ${fmt(meanOf(v))}` : '-');
        return [kind, f(s.leaveOne), f(s.between), String(s.leaveOne.length)];
      });
      say(`### 보정 기록 ${logs.length}개 — 입력 방식별 픽셀 RMS (중앙 / 평균)${pursuit.bad ? ` · 읽지 못한 줄 ${pursuit.bad}` : ''}\n\n${table(['입력', '점 빼기(LOOCV)', '바퀴 사이', '사용 기록'], rows)}\n`);
      result.pursuit = stats;
      if (adapter && poseCapable.length) {
        say(`- GazePoseModel 재생: normRotation·eyeCenter가 있는 기록 ${poseCapable.length}개 — 어댑터가 점 빼기 재생을 시도합니다.\n`);
        const errors = [];
        for (const log of poseCapable) {
          try {
            const steps = core.CALIBRATION_POINTS.map((target, point) => {
              const recs = log.records.filter(r => r.point === point && Array.isArray(rotationOf(r)) && Array.isArray(originOf(r)));
              const r = recs[Math.floor(recs.length / 2)];
              return r ? {target, point, gazeNormalized: r.inputs?.normalized ?? r.gazeNormalized, normRotation: rotationOf(r),
                eyeCenter: originOf(r), faceCenter: r.face ?? r.faceCenter, head: r.head, openness: r.openness} : null;
            });
            if (steps.some(s => !s || !isVec(s.gazeNormalized))) continue;
            const screen = isVec(log.screen) ? log.screen : [1920, 1080];
            steps.forEach((held, i) => {
              const model = adapter.fit(steps.filter((_, j) => j !== i), {screen, kind: 'pose'});
              const p = adapter.predict(model, held);
              if (p) errors.push(Math.hypot((p[0] - held.target[0]) * screen[0], (p[1] - held.target[1]) * screen[1]));
            });
          } catch (error) { say(`- GazePoseModel 재생 실패: ${String(error.message).split('\n')[0]}\n`); break; }
        }
        if (errors.length) say(table(['GazePoseModel 점 빼기(px)', '중앙', '평균', '표본'], [['9점 중 1점 빼고 맞힘', fmt(medianOf(errors)), fmt(meanOf(errors)), String(errors.length)]]) + '\n');
      } else {
        say(`- GazePoseModel 재생: ${adapter ? '기록에 normRotation·eyeCenter가 없어(예전 형식)' : 'pose_model.js 대기 중이라'} 건너뜁니다.\n`);
      }
    }
  }
  // 2) 클릭 기록: 9점만 vs 클릭 연속 보정
  const clicksFile = path.join(dir, 'clicks.jsonl');
  const clicks = readJsonl(clicksFile);
  if (!clicks || !clicks.rows.length) {
    say(`- 클릭 기록이 없거나 비어 있습니다(${shown(clicksFile)}). 이 부분은 건너뜁니다.\n`);
    return result;
  }
  const lines = clicks.rows.filter(l => Array.isArray(l.base) && isVec(l.input) && l.used && isVec(l.screen) && Array.isArray(l.rect) && l.rect.length === 4);
  if (!lines.length) {
    say(`- ${shown(clicksFile)}: ${clicks.rows.length}줄이 있지만 쓸 수 있는 클릭(used, base, rect)이 없습니다.\n`);
    return result;
  }
  const groups = new Map();
  for (const line of lines) {
    const key = `${line.calibratedAt ?? 'unknown'}|${line.gazeInput ?? ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(line);
  }
  const savedSmoothing = core.SETTINGS.calibration.smoothing;
  const totals = {base: [], refit: [], live: []};
  let accepted = 0;
  const groupRows = [];
  try {
    for (const [key, group] of groups) {
      group.sort((a, b) => a.time - b.time);
      core.SETTINGS.calibration.smoothing = group[0].smoothing ?? savedSmoothing;
      let baseModel;
      try { baseModel = {...core.fitPoints(group[0].base.map(s => ({target: s.target, medians: [s.gaze]})))}; } catch { continue; }
      const mine = {base: [], refit: []};
      const used = [];
      for (const line of group) {
        const sample = core.clickSample(line.input, line.rect, line.screen);
        if (!sample) continue;
        const distance = model => Math.hypot(...core.predict(model, sample.gaze).map((v, k) => (v - sample.target[k]) * line.screen[k]));
        try {
          const refit = core.refitWithClicks(baseModel, used);
          if (refit.accepted) accepted++;
          mine.base.push(distance(baseModel));
          mine.refit.push(distance(refit.model));
        } catch { continue; }
        if (Array.isArray(line.predicted) && line.predicted.every(isNum)) totals.live.push(Math.hypot(line.predicted[0] - sample.target[0] * line.screen[0], line.predicted[1] - sample.target[1] * line.screen[1]));
        used.push(sample);
      }
      if (!mine.base.length) continue;
      totals.base.push(...mine.base); totals.refit.push(...mine.refit);
      const stamp = Number(key.split('|')[0]);
      groupRows.push([stamp ? new Date(stamp).toISOString().slice(0, 16).replace('T', ' ') : key, String(mine.base.length), fmt(medianOf(mine.base)), fmt(medianOf(mine.refit))]);
    }
  } finally { core.SETTINGS.calibration.smoothing = savedSmoothing; }
  if (!totals.base.length) { say('- 클릭 기록에서 재생할 수 있는 클릭이 없습니다.\n'); return result; }
  const summary = v => (v.length ? [fmt(medianOf(v)), fmt(meanOf(v)), fmt(quantile(v, .9))] : ['-', '-', '-']);
  say(`### 클릭 기록 ${totals.base.length}개 — 보정 ${groups.size}묶음${clicks.bad ? ` · 읽지 못한 줄 ${clicks.bad}` : ''}\n\n${table(['보정 시각(UTC)', '클릭 수', '9점만 중앙(px)', '클릭 재맞춤 중앙(px)'], groupRows)}\n`);
  say(table(['방식', '중앙(px)', '평균(px)', 'P90(px)'], [
    ['9점 보정만', ...summary(totals.base)],
    [`core.refitWithClicks (받아들인 클릭 ${accepted}개)`, ...summary(totals.refit)],
    ['실제로 쓴 예측(그때 설정)', ...summary(totals.live)],
  ]) + '\n');
  say(`- GazePoseModel 클릭 적응 재생: 클릭 기록의 inputs가 비어 있어(시선 입력 한 가지만 저장) 자세 모델로 재생할 수 없습니다. 기록 형식이 늘어나면 어댑터로 연결합니다.\n`);
  result.clicks = totals;
  return result;
}

// ───────────────────────── 떨림 필터 비교 ─────────────────────────
// PoseAdaptiveFilter 어댑터: new PoseAdaptiveFilter(...) 또는 createPoseFilter(). update(점, 시각, 자세) 또는 update(점, {시각, ...자세})
function makeFilterFactory(info) {
  if (!info?.loaded) return null;
  const api = info.api;
  const Cls = [api.PoseAdaptiveFilter, globalThis.PoseAdaptiveFilter, globalThis.GazePoseFilter?.PoseAdaptiveFilter, typeof api === 'function' ? api : null].find(x => typeof x === 'function');
  const factory = findFn([api], ['createPoseFilter', 'createPoseAdaptiveFilter', 'create']);
  if (!Cls && !factory) return null;
  let via = null; // 처음 통한 호출 방식을 기억
  const make = () => {
    const inner = Cls ? new Cls() : factory.fn.call(api);
    return {
      update(point, time, pose) {
        const norm = r => (isVec(r) ? r : isVec(r?.point) ? r.point : isVec(r?.value) ? r.value : isNum(r?.x) ? [r.x, r.y] : null);
        const variants = [() => inner.update(point, time, pose), () => inner.update(point, {time, ...pose}), () => inner.update(point, time), () => inner.update(point)];
        const order = via === null ? variants.map((_, i) => i) : [via];
        for (const i of order) {
          try { const r = norm(variants[i]()); if (r) { via = i; return r; } } catch { /* 다음 방식 */ }
        }
        throw new Error('PoseAdaptiveFilter.update 호출 방식을 찾지 못함');
      },
    };
  };
  return make;
}
function benchFilters({say = () => {}, mods = detectModules(), rates = [9, 30], trials = 30} = {}) {
  const poseMake = makeFilterFactory(mods.poseFilter);
  // core.js FILTERS에 자세 적응 필터가 이미 들어 있으면(pose_filter.js를 읽은 경우) 아래에서 meta를 넘겨 따로 재므로 여기서는 뺀다(같은 필터 두 줄 방지)
  const poseName = core.POSE_FILTER_NAME || '자세 적응(Pose)';
  const contenders = core.FILTERS.filter(f => f.name !== '끔' && !(poseMake && f.name === poseName)).map(f => ({name: f.name, create: () => { const x = f.create(); return {update: (p, t) => (x.update(p, t))}; }}));
  contenders.unshift({name: '원본(필터 없음)', create: () => ({update: p => p})});
  if (poseMake) contenders.push({name: 'PoseAdaptiveFilter', create: poseMake, pose: true});
  const sigma = [30, 22];
  const rows = [];
  for (const rate of rates) {
    const dt = 1000 / rate;
    for (const contender of contenders) {
      seedRandom(777 + rate); // 필터마다 같은 잡음을 쓴다
      const stat = {jitter: [], headRms: [], headLag: [], j150: [], j400: [], miss: 0, jumps: 0, error: null};
      for (let trial = 0; trial < trials; trial++) {
        try {
          const target = [uniform(500, 1400), uniform(300, 800)];
          const noisy = (p, extra = [0, 0]) => [p[0] + extra[0] + gauss(sigma[0]), p[1] + extra[1] + gauss(sigma[1])];
          // 1) 정지 응시: 10초
          let f = contender.create();
          const still = [];
          for (let i = 0; i < Math.round(rate * 10); i++) still.push(f.update(noisy(target), i * dt, {headYaw: 0, headPitch: 0, headRoll: 0, headDistance: 550, headYawRate: 0}));
          stat.jitter.push(core.jitter(still.slice(Math.floor(still.length / 2))));
          // 2) 머리 돌림: 같은 곳을 보는데 머리가 ±20°로 4초 주기로 돌며 시선 값이 천천히 쓸린다(최대 70px)
          f = contender.create();
          const out = [], clean = [];
          const frames = Math.round(rate * 12);
          for (let i = 0; i < frames; i++) {
            const phase = 2 * Math.PI * (i * dt / 1000) / 4;
            const drift = [70 * Math.sin(phase), 28 * Math.sin(phase + 1)];
            const pose = {headYaw: 20 * Math.sin(phase), headPitch: 4 * Math.sin(phase + 1), headRoll: 0, headDistance: 550, headYawRate: 20 * 2 * Math.PI / 4 * Math.cos(phase)};
            clean.push([target[0] + drift[0], target[1] + drift[1]]);
            out.push(f.update(noisy(target, drift), i * dt, pose));
          }
          const warm = Math.round(rate * 2);
          stat.headRms.push(Math.sqrt(out.slice(warm).reduce((s, p) => s + (p[0] - target[0]) ** 2 + (p[1] - target[1]) ** 2, 0) / (out.length - warm)));
          // 머리 움직임 신호(잡음 없는)에 대한 출력의 지연: 가장 잘 맞는 이동량
          let bestLag = 0, bestErr = Infinity;
          for (let lag = 0; lag <= Math.round(rate * 1.5); lag++) {
            let sum = 0, n = 0;
            for (let i = warm + lag; i < frames; i++) { sum += (out[i][0] - clean[i - lag][0]) ** 2 + (out[i][1] - clean[i - lag][1]) ** 2; n++; }
            if (n && sum / n < bestErr) { bestErr = sum / n; bestLag = lag; }
          }
          stat.headLag.push(bestLag * dt);
          // 3) 도약: 150px, 400px. 정지 40프레임 뒤 뛰어서 새 점의 50px 안에 3프레임 연속 머무는 데 걸린 시간
          for (const jump of [150, 400]) {
            f = contender.create();
            const angle = uniform(0, 2 * Math.PI);
            let from = [uniform(700, 1200), uniform(400, 700)];
            const to = [from[0] + jump * Math.cos(angle), from[1] + jump * Math.sin(angle)];
            const hold = Math.round(rate * 3), after = Math.round(rate * 4);
            let settled = null, streak = 0;
            for (let i = 0; i < hold + after; i++) {
              const goal = i < hold ? from : to;
              const p = f.update(noisy(goal), i * dt, {headYaw: 0, headPitch: 0, headRoll: 0, headDistance: 550, headYawRate: 0});
              if (i >= hold) {
                streak = Math.hypot(p[0] - to[0], p[1] - to[1]) <= 50 ? streak + 1 : 0;
                if (streak >= 3 && settled === null) settled = (i - hold - 2) * dt;
              }
            }
            stat.jumps++;
            if (settled === null) { stat.miss++; settled = after * dt; }
            (jump === 150 ? stat.j150 : stat.j400).push(settled);
          }
        } catch (error) { stat.error = String(error.message).split('\n')[0]; break; }
      }
      rows.push({rate, name: contender.name, stat});
    }
  }
  say('## 떨림 필터 비교\n');
  say(`합성 시선(잡음 σ ${sigma[0]}×${sigma[1]}px, ${trials}번 시행 중앙값, 1920×1080 위 임의 점). 정지 떨림·머리 돌림(±20°, 최대 70px 쓸림)·도약 후 50px 안정 시간.\n`);
  const body = rows.map(({rate, name, stat}) => stat.error
    ? [`${rate}Hz`, name, '오류', stat.error, '-', '-', '-', '-']
    : [`${rate}Hz`, name, fmt(medianOf(stat.jitter), 1), fmt(medianOf(stat.headRms), 1), fmt(medianOf(stat.headLag)), fmt(medianOf(stat.j150)), fmt(medianOf(stat.j400)), `${fmt(stat.miss / Math.max(stat.jumps, 1) * 100, 0)}%`]);
  say(table(['빈도', '필터', '정지 떨림(px)', '머리 돌림 오차 RMS(px)', '머리 돌림 지연(ms)', '150px 도약 안정(ms)', '400px 도약 안정(ms)', '도약 못 따라감'], body) + '\n');
  if (!poseMake) say(`- ${mods.poseFilter.present ? `extension/pose_filter.js를 읽었지만 PoseAdaptiveFilter를 찾지 못했습니다(${mods.poseFilter.error || '내보내기 없음'})` : 'extension/pose_filter.js 대기 중'}: 위 표는 core.js 필터(기준)만 보여 줍니다.\n`);
  return rows;
}

// ───────────────────────── 진입점 ─────────────────────────
function printAll(users) {
  const lines = [];
  const say = text => { lines.push(text); console.log(text); };
  say('# MEGA COOK 벤치마크\n');
  say(`기존 = 평면 교점(gazePlane) + 18단계 보정(core.fitPoints / core.predict). 새 방식 = GazePoseModel + 10단계 빠른 보정 + 클릭 자세 적응.\n`);
  const run = runBenchmark({users, say});
  replayLogs({say, mods: run.mods, adapter: run.adapter});
  benchFilters({say, mods: run.mods});
  say('작을수록 좋다. 가상 사용자 오차는 가정이므로 절대값보다 방식 사이 차이를 본다. 실제 효과는 실제 보정 기록으로 확인한다.');
  return lines;
}
if (require.main === module) {
  try {
    const users = Math.max(1, Math.floor(Number(process.argv[2]) || 20));
    printAll(users);
  } catch (error) {
    // 벤치마크는 개발 도구라 어떤 일이 있어도 종료 코드 0: 원인만 알리고 끝낸다
    console.error(`벤치마크 중 예기치 않은 오류: ${error && error.stack || error}`);
  }
}
module.exports = {runBenchmark, makeUser, frameFor, replayLogs, benchFilters, SCENES};
