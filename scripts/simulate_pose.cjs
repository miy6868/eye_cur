#!/usr/bin/env node
// 자세가 바뀔 때 보정이 얼마나 버티는지 가상 사용자로 재 본다(실제 카메라 없이).
//   node scripts/simulate_pose.cjs [사용자 수]
// 가상 사용자마다 시선 모델 오차를 무작위로 정하고(아래 ERRORS), 서버가 낼 값(정규화 시선, 정규화 회전, 얼굴·눈 위치, 눈 뜬 정도, 머리 각도)을
// 기하로 만들어 낸다. 같은 보정 기록으로 기존 방식(평면 교점 + 스플라인, 9점)과 자세 보정 모델(9점만 / 9점 + 자세 바꾸기)을 맞춘 뒤,
// 자세를 바꾼 장면에서 오차(px, 1920×1080 화면 기준)를 잰다.
// 주의: 오차의 종류와 크기는 가정이다. 실제 효과는 확장 팝업의 '효과 비교 보기'(실제 보정 기록)로 확인한다.
const core = require('../extension/core.js');
const {fit, predict, predictFrame, fitPoseRecords, POSE_STEPS, CALIBRATION_POINTS, CALIBRATION_ORDER} = core;

let seed = 12345;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const uniform = (a, b) => a + (b - a) * random();
const gauss = (s = 1) => s * Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
const deg = Math.PI / 180;

// 노트북: 카메라가 화면 위 가운데, 화면은 카메라 평면(z = 0) 위
const SCREEN = {width: 340, height: 190, top: 10, px: [1920, 1080]};
const screenPoint = ([fx, fy]) => [(fx - .5) * SCREEN.width, SCREEN.top + fy * SCREEN.height, 0];

// backend/tracker.py FACE_3D와 같은 얼굴 틀(mm). 얼굴 중심 = (눈꼬리 4개 평균 + 콧방울 2개 평균) / 2
const FACE = [[-46.5, -38.3, 36.4], [-17.8, -32.6, 29.1], [18.0, -31.0, 29.1], [44.7, -34.1, 36.7], [-10.6, 13.0, 21.6], [11.3, 13.9, 21.8]];
const mean = rows => rows[0].map((_, k) => rows.reduce((s, r) => s + r[k], 0) / rows.length);
const EYE_MODEL = mean(FACE.slice(0, 4));
const CENTER_MODEL = mean([EYE_MODEL, mean(FACE.slice(4))]);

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
// 머리 회전: 얼굴 틀의 z축이 머리 뒤쪽(+z 카메라 방향)이라 정면이면 단위 행렬. yaw +: 사용자 기준 왼쪽을 본다
const headRotation = ({yaw, pitch, roll}) => matmul(ry(-yaw * deg), matmul(rx(pitch * deg), rz(-roll * deg)));

// 시선 모델·얼굴 추정 오차(가정). 사용자마다 이 범위에서 뽑는다
const ERRORS = globalThis.SIM_ERRORS = {
  bias: 2.5,          // 정규화 각도 치우침(°, 표준편차): 사람마다 다른 눈 축(카파 각) + 모델 치우침
  gain: [.8, 1.05],   // 각도 기울기: 외형 기반 모델은 큰 각도를 덜 크게 낸다
  leak: .12,          // 머리 각도가 시선 각도로 새는 비율(표준편차)
  squint: [5, 12],    // 눈 뜬 정도 1 줄 때 위아래 각도가 아래로 밀리는 크기(°)
  faceSize: [.9, 1.1],// 실제 얼굴 크기 / 틀 크기: 거리가 그만큼 틀린다
  focal: [.85, 1.15], // 초점거리 추정 / 실제(카메라를 재지 않았을 때)
  noise: 1.5,         // 프레임마다 각도 잡음(°). 보정 기록에 쓴다
  testNoise: .5,      // 시험 장면의 각도 잡음(°): 커서는 필터로 여러 프레임을 합쳐서 잡음이 줄어든다(√10배쯤)
};
function makeUser() {
  return {
    bias: [gauss(ERRORS.bias), gauss(ERRORS.bias)].map(v => v * deg),
    gain: [uniform(...ERRORS.gain), uniform(...ERRORS.gain)],
    leak: [[gauss(ERRORS.leak), gauss(ERRORS.leak / 2)], [gauss(ERRORS.leak / 2), gauss(ERRORS.leak)]],
    squint: uniform(...ERRORS.squint) * deg,
    faceSize: uniform(...ERRORS.faceSize), focal: uniform(...ERRORS.focal),
    rest: {x: uniform(-30, 30), y: uniform(-80, -20), z: uniform(500, 650), openness: uniform(.7, .9)},
  };
}

// 머리 상태 {x, y, z, yaw, pitch, roll, openness}로 목표 점을 볼 때 서버가 낼 프레임
function frameFor(user, pose, target, noise = ERRORS.noise) {
  const R = headRotation(pose);
  const center = [pose.x, pose.y, pose.z];
  const eye = add(center, mul(R, sub(EYE_MODEL, CENTER_MODEL)));
  const vector = unit(sub(eye, screenPoint(target))); // UniGaze 규칙: 실제 시선의 반대 방향
  // 서버의 얼굴 추정: 얼굴 크기 차이로 거리가 통째로, 초점거리 차이로 깊이만 틀린다. 프레임마다 조금 흔들린다
  const estimate = p => [p[0] / user.faceSize, p[1] / user.faceSize, p[2] * user.focal / user.faceSize];
  const jitter = [gauss(2), gauss(2), gauss(8)];
  const centerEst = add(estimate(center), jitter), eyeEst = add(estimate(eye), jitter);
  const Rest = matmul(R, matmul(ry(gauss(1) * deg), rx(gauss(1) * deg)));
  const forward = unit(centerEst);
  const xAxis = [Rest[0][0], Rest[1][0], Rest[2][0]];
  const down = unit(cross(forward, xAxis));
  const right = unit(cross(down, forward));
  const T = [right, down, forward];
  const n = mul(T, vector);
  const truth = [Math.atan2(n[0], n[2]), Math.asin(n[1])];
  // 정규화 공간에서 본 얼굴 방향: 머리 각도가 시선 값으로 새는 크기를 정한다
  const faceDir = mul(T, [-Rest[0][2], -Rest[1][2], -Rest[2][2]]);
  const relative = [Math.atan2(faceDir[0], -faceDir[2]), Math.atan2(faceDir[1], -faceDir[2])];
  const gaze = [0, 1].map(k => user.gain[k] * truth[k] + user.bias[k] + user.leak[k][0] * relative[0] + user.leak[k][1] * relative[1] + gauss(noise) * deg);
  gaze[1] += user.squint * (pose.openness - user.rest.openness);
  const fd = [-Rest[0][2], -Rest[1][2], -Rest[2][2]];
  const v = [0, 1, 2].map(i => T[0][i] * Math.cos(gaze[1]) * Math.sin(gaze[0]) + T[1][i] * Math.sin(gaze[1]) + T[2][i] * Math.cos(gaze[1]) * Math.cos(gaze[0]));
  const plane = origin => v[2] > .2 ? [origin[0] - origin[2] * v[0] / v[2], origin[1] - origin[2] * v[1] / v[2]] : null;
  return {
    valid: true, gaze, gazeNormalized: gaze, normRotation: T.flat(), faceCenter: centerEst, eyeCenter: eyeEst,
    gazePlaneFace: plane(centerEst), gazePlane: plane(eyeEst),
    openness: pose.openness + gauss(.03),
    headRoll: Math.atan2(Rest[1][0], Rest[0][0]) / deg, headDistance: norm(centerEst),
    headPitch: Math.atan2(fd[1], -fd[2]) / deg, headYaw: Math.atan2(fd[0], -fd[2]) / deg,
  };
}
// content.js annotate()와 같은 기록
function record(frame) {
  return {gaze: frame.gazePlane, openness: frame.openness, head: [frame.headRoll, frame.headDistance, frame.headPitch, frame.headYaw],
    inputs: {normalized: frame.gazeNormalized, plane: frame.gazePlane, planeFace: frame.gazePlaneFace}, face: frame.faceCenter, eye: frame.eyeCenter, rotation: frame.normRotation};
}
const restPose = user => ({...user.rest, yaw: gauss(2), pitch: gauss(2), roll: gauss(2)});
const wobble = (user, extra) => ({...restPose(user), x: user.rest.x + gauss(5), y: user.rest.y + gauss(5), z: user.rest.z + gauss(8), ...extra});

// 보정 기록: 9점 두 바퀴(점마다 표본 18개) + 자세 바꾸기(차례마다 4.5초 중 0.8초 뒤부터 30fps)
function calibrationLog(user) {
  const log = [];
  CALIBRATION_ORDER.forEach((point, step) => {
    for (let i = 0; i < 18; i++) log.push({...record(frameFor(user, wobble(user, {}), CALIBRATION_POINTS[point])), point, step});
  });
  const moves = {
    turn: t => ({yaw: 20 * Math.sin(t)}), nod: t => ({pitch: 12 * Math.sin(t)}), tilt: t => ({roll: 12 * Math.sin(t)}),
    near: t => ({z: user.rest.z + 150 * Math.sin(t)}), shift: t => ({x: user.rest.x + 100 * Math.sin(t)}),
    squint: t => ({openness: user.rest.openness + .3 * Math.sin(t) - .05}),
  };
  POSE_STEPS.forEach((step, pose) => {
    for (let i = 0; i < 110; i++) {
      const t = 2 * Math.PI * i / 110 + uniform(-.1, .1);
      log.push({...record(frameFor(user, wobble(user, moves[step.move](t)), step.point)), pose});
    }
  });
  return log;
}
// 시험 장면: 자세를 바꾼 채 화면 아무 곳이나 본다
const SCENES = {
  '보정 때 자세': user => ({}),
  '고개 좌우 ±20°': user => ({yaw: uniform(-20, 20)}),
  '끄덕임 ±15°': user => ({pitch: uniform(-15, 15)}),
  '갸웃 ±15°': user => ({roll: uniform(-15, 15)}),
  '거리 40~80cm': user => ({z: uniform(400, 800)}),
  '자리 이동 ±12cm': user => ({x: user.rest.x + uniform(-120, 120), y: user.rest.y + uniform(-50, 50)}),
  '눈 크기 0.45~1.1': user => ({openness: uniform(.45, 1.1)}),
  '모두 섞음': user => ({yaw: uniform(-15, 15), pitch: uniform(-10, 10), roll: uniform(-10, 10), z: uniform(420, 780),
    x: user.rest.x + uniform(-80, 80), y: user.rest.y + uniform(-40, 40), openness: uniform(.5, 1.05)}),
};
function pixelError(p, target) {
  if (!p || p.some(v => !Number.isFinite(v))) return 2000;
  return Math.hypot((p[0] - target[0]) * SCREEN.px[0], (p[1] - target[1]) * SCREEN.px[1]);
}
// 기존 방식: content.js fitPoints처럼 점마다 차례별 중앙값 → 두 바퀴 평균 → fit
function plainModel(log, key) {
  const med = v => { const s = [...v].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
  const samples = CALIBRATION_POINTS.map((target, point) => {
    const steps = [...new Set(log.filter(r => r.point === point).map(r => r.step))];
    const values = steps.map(step => { const rs = log.filter(r => r.step === step); return [0, 1].map(k => med(rs.map(r => r.inputs[key][k]))); });
    return {target, gaze: [0, 1].map(k => (values[0][k] + values[values.length - 1][k]) / 2)};
  });
  return fit(samples);
}

function run(users = 20) {
  const methods = ['기존(평면·얼굴 중심)', '기존(평면·눈 위치)', '자세 모델(9점만)', '자세 모델(+자세 바꾸기)'];
  const results = Object.fromEntries(Object.keys(SCENES).map(scene => [scene, methods.map(() => [])]));
  for (let u = 0; u < users; u++) {
    const user = makeUser();
    const log = calibrationLog(user);
    const models = [plainModel(log, 'planeFace'), plainModel(log, 'plane'), fitPoseRecords(log.filter(r => !Number.isInteger(r.pose))), fitPoseRecords(log)];
    for (const [scene, make] of Object.entries(SCENES)) {
      for (let i = 0; i < 60; i++) {
        const target = [uniform(.05, .95), uniform(.05, .95)];
        const frame = frameFor(user, wobble(user, make(user)), target, ERRORS.testNoise);
        const errors = [predict(models[0], frame.gazePlaneFace), predict(models[1], frame.gazePlane),
          predictFrame(models[2], frame), predictFrame(models[3], frame)].map(p => pixelError(p, target));
        errors.forEach((e, m) => results[scene][m].push(e));
      }
    }
  }
  const median = v => { const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]; };
  const rows = Object.entries(results).map(([scene, list]) => [scene, ...list.map(v => Math.round(median(v)))]);
  return {methods, rows};
}

if (require.main === module) {
  const users = Number(process.argv[2]) || 20;
  const {methods, rows} = run(users);
  console.log(`가상 사용자 ${users}명 · 장면마다 60번 · 오차 중앙값(px, 1920×1080)`);
  console.log(['장면', ...methods].join(' | '));
  for (const row of rows) console.log(row.join(' | '));
}
module.exports = {run, makeUser, frameFor, calibrationLog, SCENES};
