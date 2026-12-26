const {test} = require('node:test');
const assert = require('node:assert/strict');
const PM = require('../extension/pose_model.js');
const core = require('../extension/core.js');
const {fitPoseModel, predictPoseModel, refitPoseWithClicks, PoseStabilizer, pitchYawToVec, denormalizeVec, intersectScreenPlane, MIN_FORWARD} = PM;
const DEG = Math.PI / 180;

// ── 3D 사용자 시뮬레이터 ──
// 카메라는 원점, x 오른쪽, y 아래, z 사용자 쪽. 화면은 카메라를 지나 x축으로 tilt만큼 기울어진 평면이고 실제 크기(mm)가 있다.
// 사용자는 머리 회전 H(roll·yaw·pitch)와 눈 위치(mm)를 갖고, 머리 좌표계에서 kappa만큼 시각축과 광학축이 어긋나며,
// 시선 모델(UniGaze 역할)은 tracker.py와 같은 정규화 회전으로 만든 정규화 공간 각도를 낸다. PnP 초점 오차는 보고된 눈 중심 z를 zScale배로 만든다.
function rng(seed) {
  let a = seed >>> 0;
  const uniform = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const gauss = () => Math.sqrt(-2 * Math.log(uniform() + 1e-12)) * Math.cos(2 * Math.PI * uniform());
  return {uniform, gauss};
}
const mul = (A, B) => A.map((_, i) => [0, 1, 2].map(j => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
const mulVec = (A, v) => A.map(r => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const transpose = A => [0, 1, 2].map(i => [0, 1, 2].map(j => A[j][i]));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = v => { const n = Math.hypot(...v); return v.map(x => x / n); };
const rx = a => [[1, 0, 0], [0, Math.cos(a), -Math.sin(a)], [0, Math.sin(a), Math.cos(a)]];
const ry = a => [[Math.cos(a), 0, Math.sin(a)], [0, 1, 0], [-Math.sin(a), 0, Math.cos(a)]];
const rz = a => [[Math.cos(a), -Math.sin(a), 0], [Math.sin(a), Math.cos(a), 0], [0, 0, 1]];
const SCREEN = {w: 344, h: 194, top: 12};
function screenPoint(tilt, sx, sy) {
  const u = (sx - .5) * SCREEN.w, v = SCREEN.top + sy * SCREEN.h;
  return [u, v * Math.cos(tilt), -v * Math.sin(tilt)];
}
// user: {tilt, kappa: [yaw, pitch](머리 좌표 라디안), zScale, leak: [4], squint, noiseDeg}, pose: {roll, yaw, pitch(도), pos: 눈 위치 mm, open}
function simFrame(user, pose, target, rand = null) {
  const H = mul(mul(rz(pose.roll * DEG), ry(pose.yaw * DEG)), rx(pose.pitch * DEG));
  const eye = pose.pos;
  const reported = [eye[0], eye[1], eye[2] * (user.zScale ?? 1)];
  const P = screenPoint(user.tilt ?? 0, target[0], target[1]);
  const actual = unit([P[0] - eye[0], P[1] - eye[1], P[2] - eye[2]]);
  const vHead = mulVec(transpose(H), actual.map(x => -x));
  const kappa = user.kappa ?? [0, 0];
  const optical = mulVec(H, pitchYawToVec(Math.asin(vHead[1]) - kappa[1], Math.atan2(vHead[0], vHead[2]) - kappa[0]));
  const forward = unit(reported);
  const down = unit(cross(forward, [H[0][0], H[1][0], H[2][0]]));
  const right = unit(cross(down, forward));
  const R = [right, down, forward];
  const vn = mulVec(R, optical);
  let gy = Math.atan2(vn[0], vn[2]), gp = Math.asin(Math.max(-1, Math.min(1, vn[1])));
  const faceDir = [-H[0][2], -H[1][2], -H[2][2]];
  const head = [Math.atan2(H[1][0], H[0][0]) / DEG, Math.hypot(...reported), Math.atan2(faceDir[1], -faceDir[2]) / DEG, Math.atan2(faceDir[0], -faceDir[2]) / DEG];
  const open = pose.open ?? 1;
  const L = user.leak || [0, 0, 0, 0];
  gy += L[0] * head[3] * DEG + L[2] * head[2] * DEG;
  gp += L[1] * head[3] * DEG + L[3] * head[2] * DEG + (user.squint || 0) * (open - 1);
  if (rand && user.noiseDeg) { gy += rand.gauss() * user.noiseDeg * DEG; gp += rand.gauss() * user.noiseDeg * DEG; }
  return {target, gaze: [gy, gp], gazeNormalized: [gy, gp], normRotation: R.flat(), faceCenter: reported, head, openness: open, time: 0};
}
const GRID = [.1, .5, .9].flatMap(y => [.1, .5, .9].map(x => [x, y]));
const BASE_POSE = {roll: 0, yaw: 0, pitch: 0, pos: [0, 40, 600]};
// 9점 정적 보정: 점마다 12프레임의 중앙값(core.js medianGaze처럼)
function calibrate(user, seed, pose = BASE_POSE) {
  const r = rng(seed);
  return GRID.map(t => {
    const frames = Array.from({length: 12}, () => simFrame(user, pose, t, r));
    const median = k => frames.map(f => f.gaze[k]).sort((a, b) => a - b)[6];
    return {...frames[0], gaze: [median(0), median(1)], gazeNormalized: [median(0), median(1)]};
  });
}
// 비교 기준: 지금 앱의 gazePlane + core.js 보정(1차 + 얇은 판 스플라인)
function naiveFit(samples) {
  return core.fit(samples.map(s => ({target: s.target, gaze: intersectScreenPlane(s.faceCenter, denormalizeVec(s.gazeNormalized, s.normRotation), 0, 1, 0)})));
}
function naivePredict(model, frame) {
  const point = intersectScreenPlane(frame.faceCenter, denormalizeVec(frame.gazeNormalized, frame.normRotation), 0, 1, 0);
  return point ? core.predict(model, point) : null;
}
const rmsOn = (predict, frames) => Math.sqrt(frames.reduce((sum, f) => {
  const g = predict(f);
  return sum + (g ? (g[0] - f.target[0]) ** 2 + (g[1] - f.target[1]) ** 2 : 1);
}, 0) / frames.length);
const TEST_POSES = [
  BASE_POSE,
  {...BASE_POSE, roll: 20}, {...BASE_POSE, roll: -20}, {...BASE_POSE, yaw: 30}, {...BASE_POSE, yaw: -30}, {...BASE_POSE, pitch: 20}, {...BASE_POSE, pitch: -20},
  {...BASE_POSE, pos: [0, 40, 450]}, {...BASE_POSE, pos: [0, 40, 750]}, {...BASE_POSE, pos: [90, 40, 600]}, {...BASE_POSE, pos: [-90, 60, 600]},
  {roll: 12, yaw: 20, pitch: 10, pos: [60, 20, 700]}, {roll: -15, yaw: -25, pitch: -12, pos: [-70, 70, 500]},
];
const testFrames = (user, poses = TEST_POSES) => poses.flatMap(p => GRID.concat([[.3, .7], [.7, .3]]).map(t => simFrame(user, p, t)));
const CLEAN = {tilt: 0, kappa: [0, 0], zScale: 1, noiseDeg: .3};
// Wave 1 조정 전의 느슨한 사전분포(NOISE .012, kappaYaw .12, tiltBase .25 …). 잡음이 아주 작은 합성 자료에서 모델이 개인 kappa·기울기를 풀어내는 능력을 따로 확인할 때만 쓴다
const LOOSE = {noise: .012, sigma: {kappaYaw: .12, kappaPitch: .05, gain: .06, depthBase: .04, tiltBase: .25}};
// 점마다 중앙값을 낸 뒤에도 남는 약 1.5° 시선 잡음(실제 UniGaze 정적 보정 수준)
const NOISY = {...CLEAN, noiseDeg: 4.2};
function randomPose(r) {
  const s = () => r.uniform() * 2 - 1;
  return {roll: s() * 18, yaw: s() * 28, pitch: s() * 16, pos: [s() * 80, 40 + s() * 50, 600 * (1 + s() * .25)], open: 1 + s() * .15};
}
function makeClicks(user, seed, count, targetNoise = .008) {
  const r = rng(seed);
  return Array.from({length: count}, () => {
    const t = [.08 + r.uniform() * .84, .08 + r.uniform() * .84];
    const f = simFrame(user, randomPose(r), t, r);
    return {...f, target: [t[0] + r.gauss() * targetNoise, t[1] + r.gauss() * targetNoise]};
  });
}
const heldOut = (user, seed, count = 120) => {
  const r = rng(seed);
  return Array.from({length: count}, () => simFrame(user, randomPose(r), [.05 + r.uniform() * .9, .05 + r.uniform() * .9]));
};

// ── 1. 기하 ──
// 아래 기준값은 backend/gaze_geometry.py의 denormalize·plane_point로 만든 값이다(회전은 소수 6자리로 적었다)
const PYTHON_CASES = [
  {gaze: [0.12509546660466697, 0.31777104077566043], rot: [0.979927, 0.060692, -0.189895, -0.026138, 0.983424, 0.179428, 0.197637, -0.170863, 0.96527], center: [0.9096517915906617, 33.024602811173864, 798.2001133737571], vec: [0.29425170478587787, 0.15342374646145798, 0.943332967860413], plane: [-248.07109214787425, -96.79472503180618]},
  {gaze: [0.19203212088183919, -0.23951462081040387], rot: [0.946708, -0.063348, -0.315802, 0.0009, 0.980985, -0.194081, 0.322092, 0.183453, 0.928764], center: [1.554447260069992, 80.70090650393209, 544.505623605663], vec: [0.4824572766241091, -0.0695247554896419, 0.8731559337292242], plane: [-299.30899548069357, 124.05698859826563]},
  {gaze: [0.4678280510488214, -0.22799677011529598], rot: [0.913037, -0.293638, -0.283091, 0.361931, 0.903291, 0.230372, 0.188067, -0.312797, 0.931015], center: [10.465297533452755, -22.917125232663256, 753.622757678588], vec: [0.482787284949129, -0.605118754579293, 0.6330463887803596], plane: [-564.2784992939829, 697.4586207338824]},
];

test('pitchYawToVec·denormalizeVec·intersectScreenPlane match gaze_geometry.py', () => {
  assert.equal(MIN_FORWARD, 0.2);
  assert.deepEqual(pitchYawToVec(0, 0), [0, 0, 1]);
  const v = pitchYawToVec(0.3, -0.7);
  assert.ok(Math.abs(v[0] - Math.cos(0.3) * Math.sin(-0.7)) < 1e-15 && Math.abs(v[1] - Math.sin(0.3)) < 1e-15 && Math.abs(v[2] - Math.cos(0.3) * Math.cos(-0.7)) < 1e-15);
  for (const c of PYTHON_CASES) {
    const vec = denormalizeVec(c.gaze, c.rot);
    vec.forEach((x, i) => assert.ok(Math.abs(x - c.vec[i]) < 1e-5, `vec[${i}]`));
    const point = intersectScreenPlane(c.center, vec);
    point.forEach((x, i) => assert.ok(Math.abs(x - c.plane[i]) < 0.02, `plane[${i}] ${x} ${c.plane[i]}`));
  }
});

test('intersectScreenPlane returns null behind the camera, near-parallel or non-finite', () => {
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, 0.1]), null);
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, 0.19]), null);
  assert.ok(intersectScreenPlane([0, 0, 500], [0, 0, 0.21]));
  assert.equal(intersectScreenPlane([0, 0, -500], [0, 0, 1]), null);
  assert.equal(intersectScreenPlane([0, 0, 0], [0, 0, 1]), null);
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, 1], 0, 0), null);
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, 1], 0, -1), null);
  assert.equal(intersectScreenPlane([NaN, 0, 500], [0, 0, 1]), null);
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, Infinity]), null);
  assert.equal(intersectScreenPlane([0, 0, 500], [0, 0, 1], NaN), null);
  assert.equal(denormalizeVec([NaN, 0], [1, 0, 0, 0, 1, 0, 0, 0, 1]), null);
  assert.equal(denormalizeVec([0, 0], [1, 0, 0, 0, 1, 0, 0, 0]), null);
  assert.equal(denormalizeVec([0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0]), null);
});

test('intersectScreenPlane point lies on the tilted plane and on the eye ray', () => {
  const origin = [30, -20, 640], vec = unit([0.2, 0.1, 0.9]);
  for (const tilt of [-0.3, 0, 0.25]) {
    for (const depthScale of [0.8, 1, 1.2]) {
      const [u, v] = intersectScreenPlane(origin, vec, tilt, depthScale);
      // 평면 안 좌표 → 3D 점이 광선 위에 있어야 한다: 3D = u·[1,0,0] + v·[0,cos,-sin]
      const hit = [u, v * Math.cos(tilt), -v * Math.sin(tilt)];
      const scaled = [origin[0], origin[1], origin[2] * depthScale];
      const d = [hit[0] - scaled[0], hit[1] - scaled[1], hit[2] - scaled[2]];
      const along = -(d[0] * vec[0] + d[1] * vec[1] + d[2] * vec[2]);
      assert.ok(along > 0);
      const off = Math.hypot(d[0] + along * vec[0], d[1] + along * vec[1], d[2] + along * vec[2]);
      assert.ok(off < 1e-9, `off-ray ${off}`);
    }
  }
  // 기울기 0이면 z = 0 평면 교점(gaze_geometry.plane_point)과 같다
  const flat = intersectScreenPlane(origin, vec, 0, 1);
  assert.ok(Math.abs(flat[0] - (origin[0] - origin[2] / vec[2] * vec[0])) < 1e-9);
  assert.ok(Math.abs(flat[1] - (origin[1] - origin[2] / vec[2] * vec[1])) < 1e-9);
  // planeZ를 옮기면 그만큼 가까운 평면
  assert.ok(intersectScreenPlane(origin, vec, 0, 1, 100));
  assert.equal(intersectScreenPlane(origin, vec, 0, 1, 700), null);
});

test('simulator is self-consistent: ideal user is reproduced exactly', () => {
  const user = {tilt: -0.2, kappa: [0, 0], zScale: 1};
  const model = fitPoseModel(calibrate(user, 1), {sigma: {}});
  // 정답 기울기를 모르는 채로도(사전분포 0) 정적 9점에서 아주 잘 맞아야 한다
  assert.ok(model.error < 0.01, `error ${model.error}`);
  const frames = testFrames(user, [BASE_POSE]);
  assert.ok(rmsOn(f => predictPoseModel(model, f), frames) < 0.01);
});

// ── 2. 정적 9점 보정 ──
function staticStudy(user, seeds = [1, 2, 3], options = {}) {
  const frames = testFrames(user);
  let pose = 0, naive = 0, fit = null;
  for (const seed of seeds) {
    const calib = calibrate(user, seed);
    fit = fitPoseModel(calib, options);
    const n = naiveFit(calib);
    pose += rmsOn(f => predictPoseModel(fit, f), frames) ** 2;
    naive += rmsOn(f => naivePredict(n, f), frames) ** 2;
  }
  return {pose: Math.sqrt(pose / seeds.length), naive: Math.sqrt(naive / seeds.length), model: fit};
}

// 아래 두 테스트는 잡음이 아주 작은 자료에서 모델이 개인 kappa·기울기·초점 오차를 풀어내는 능력을 보므로 느슨한 사전분포(LOOSE)로 맞춘다.
// 기본(조정된) 사전분포는 실제 수준의 잡음에서 과적합하지 않도록 이들을 일부러 0 쪽에 묶어 두며, 그 동작은 바로 뒤의 테스트가 본다
test('static 9-point: personal kappa (3°) is identified from perspective curvature and survives roll/yaw/pitch/distance changes', () => {
  const user = {...CLEAN, kappa: [3 * DEG, -3 * DEG]};
  const {pose, naive, model} = staticStudy(user, undefined, LOOSE);
  assert.equal(model.kind, 'pose');
  assert.ok(pose < naive * 0.7, `pose ${pose} naive ${naive}`);
  // 개인 kappa를 거의 되찾는다(2도 안쪽)
  assert.ok(Math.abs(model.params.kappa[0] - 3 * DEG) < 2 * DEG, `kappa yaw ${model.params.kappa[0] / DEG}`);
  assert.ok(Math.abs(model.params.kappa[1] + 3 * DEG) < 2 * DEG, `kappa pitch ${model.params.kappa[1] / DEG}`);
  const bigger = staticStudy({...CLEAN, kappa: [-5 * DEG, 4 * DEG]}, undefined, LOOSE);
  assert.ok(bigger.pose < bigger.naive * 0.75, `pose ${bigger.pose} naive ${bigger.naive}`);
});

test('static 9-point: kappa + 15° tilted screen + 25% focal error + head roll/yaw/pitch + ±25% distance', () => {
  for (const user of [
    {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25},
    {...CLEAN, tilt: -8 * DEG, kappa: [-4 * DEG, 2 * DEG], zScale: 0.85},
  ]) {
    const {pose, naive, model} = staticStudy(user, undefined, LOOSE);
    assert.ok(pose < naive * 0.85, `pose ${pose} naive ${naive}`);
    assert.ok(pose < 0.04, `pose ${pose}`);
    // 매개변수는 물리 범위 안
    assert.ok(Math.abs(model.params.kappa[0]) <= 0.25 && Math.abs(model.params.tiltPitch) <= 0.45 && model.params.depthScale > 0.7 && model.params.depthScale < 1.43);
    assert.ok(model.crossError >= 0 && Number.isFinite(model.crossError));
  }
});

test('static 9-point, tuned priors: clean data is never worse than the naive plane fit', () => {
  for (const user of [
    {...CLEAN, kappa: [3 * DEG, -3 * DEG]},
    {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25},
  ]) {
    const {pose, naive} = staticStudy(user, [1, 2, 3, 4, 5, 6]);
    assert.ok(pose <= naive * 1.02, `pose ${pose} naive ${naive}`);
  }
});

test('static 9-point, tuned priors: 1.5° point noise is not memorized (loose priors overfit it)', () => {
  // 점마다 12프레임 중앙값을 내도 약 1.5° 잡음이 남는 실제 수준. 느슨한 사전분포는 이 잡음으로 kappa를 10° 가까이 만들어 내며 과적합한다
  for (const user of [
    {...NOISY, kappa: [3 * DEG, -3 * DEG]},
    {...NOISY, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25},
    NOISY,
  ]) {
    const seeds = [1, 2, 3, 4, 5, 6];
    const tuned = staticStudy(user, seeds), loose = staticStudy(user, seeds, LOOSE);
    assert.ok(tuned.pose < loose.pose * 0.9, `tuned ${tuned.pose} loose ${loose.pose}`);
    assert.ok(tuned.pose <= tuned.naive * 1.05, `tuned ${tuned.pose} naive ${tuned.naive}`);
    // 정적 자료는 자세 변화가 없으므로 개인 kappa가 사전분포에 묶여 크게 벗어나지 못한다(3° 안쪽)
    assert.ok(Math.abs(tuned.model.params.kappa[0]) < 3 * DEG && Math.abs(tuned.model.params.kappa[1]) < 3 * DEG, `kappa ${tuned.model.params.kappa}`);
    assert.ok(Math.abs(tuned.model.params.tiltPitch) < 0.1, `tilt ${tuned.model.params.tiltPitch}`);
  }
});

test('static 9-point: an ideal user (no kappa/tilt/focal error) is not made worse', () => {
  const {pose, naive} = staticStudy(CLEAN);
  assert.ok(pose < 0.02 && pose < naive + 0.012, `pose ${pose} naive ${naive}`);
});

test('static 9-point cannot see head-pose leakage; fit keeps leak/squint at 0 and stays fast', () => {
  const user = {...CLEAN, kappa: [3 * DEG, -3 * DEG], leak: [0.12, 0.03, -0.04, 0.1], squint: 0.15};
  const calib = calibrate(user, 4);
  const started = process.hrtime.bigint();
  const model = fitPoseModel(calib);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 50, `fit took ${ms}ms`);
  assert.deepEqual(model.params.leak.map(v => Math.abs(v) < 0.02), [true, true, true, true]);
  assert.ok(Math.abs(model.params.squintPitch) < 0.02);
  assert.deepEqual(Object.keys(model).filter(k => ['kind', 'params', 'ref', 'affine', 'tps', 'offset', 'samples', 'error', 'crossError', 'smoothing'].includes(k)).length, 10);
  assert.deepEqual(model.offset, [0, 0]);
  assert.equal(model.samples.length, 9);
  assert.equal(model.params.depthScale, Math.exp(model.params.logDepth));
  assert.deepEqual(Object.keys(model.affine), ['wx', 'wy']);
  assert.equal(model.affine.wx.length, 3);
});

test('model survives a JSON round trip (storage) and tps:false / smoothing options', () => {
  const user = {...CLEAN, kappa: [3 * DEG, -3 * DEG]};
  const model = fitPoseModel(calibrate(user, 5));
  const restored = JSON.parse(JSON.stringify(model));
  for (const f of testFrames(user, [BASE_POSE, TEST_POSES[3]])) assert.deepEqual(predictPoseModel(restored, f), predictPoseModel(model, f));
  const plain = fitPoseModel(calibrate(user, 5), {tps: false});
  assert.equal(plain.tps, null);
  assert.ok(predictPoseModel(plain, testFrames(user, [BASE_POSE])[0]));
  const noSmooth = fitPoseModel(calibrate(user, 5), {smoothing: 0});
  assert.equal(noSmooth.tps, null);
  assert.ok(model.tps && model.tps.weights.length === 2 && model.tps.centers.length === 9);
});

// ── 3. 클릭 연속 보정 ──
test('multi-pose clicks: refit strongly improves on static 9-point and on naive gazePlane (depth, tilt, kappa, leak, squint)', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25, leak: [0.12, 0.03, -0.04, 0.1], squint: 0.15};
  for (const seed of [1, 2]) {
    const calib = calibrate(user, seed);
    const model = fitPoseModel(calib);
    const clicks = makeClicks(user, seed + 50, 20);
    const started = process.hrtime.bigint();
    const result = refitPoseWithClicks(model, clicks);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 1000, `refit took ${ms}ms`);
    assert.equal(result.accepted, true);
    assert.ok(result.locoError < result.baseClickError);
    assert.ok(result.baseErrorDelta <= 0.06);
    assert.equal(result.before, result.oldBaseError); assert.equal(result.after, result.newBaseError);
    assert.equal(result.held, result.locoError); assert.equal(result.plain, result.baseClickError);
    assert.equal(result.usedClicks, 20);
    const test = heldOut(user, seed + 700);
    const naive = rmsOn(f => naivePredict(naiveFit(calib), f), test);
    const before = rmsOn(f => predictPoseModel(model, f), test);
    const after = rmsOn(f => predictPoseModel(result.model, f), test);
    assert.ok(after < 0.035, `after ${after}`);
    assert.ok(after < before * 0.5, `before ${before} after ${after}`);
    assert.ok(after < naive * 0.4, `naive ${naive} after ${after}`);
    // 물리 매개변수가 정답에 가까워진다: 초점 오차 1.25배 → 깊이 배율 약 0.8, 누설은 부호가 반대(보정이므로)
    assert.ok(Math.abs(result.model.params.depthScale - 0.8) < 0.08, `depth ${result.model.params.depthScale}`);
    assert.ok(result.model.params.leak[0] < -0.05 && result.model.params.leak[3] < -0.04, `leak ${result.model.params.leak}`);
    // 저장되는 samples는 기본 9점만, 클릭은 따로, 깊은 복사
    assert.equal(result.model.samples.length, 9);
    assert.equal(result.model.clicks.length, 20);
    assert.equal(result.model.refit, true);
    assert.equal(model.samples.length, 9);
    assert.equal(model.refit, undefined);
  }
});

test('refit relaxes only when poses vary: clicks at the calibration pose leave leak/depth/tilt/squint near their priors', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const model = fitPoseModel(calibrate(user, 7));
  const r = rng(8);
  const still = Array.from({length: 12}, () => {
    const t = [.1 + r.uniform() * .8, .1 + r.uniform() * .8];
    return {...simFrame(user, BASE_POSE, t, r), target: [t[0] + r.gauss() * .006, t[1] + r.gauss() * .006]};
  });
  const result = refitPoseWithClicks(model, still);
  assert.ok(Math.abs(result.model.params.depthScale - 1) < 0.1, `depth ${result.model.params.depthScale}`);
  assert.ok(result.model.params.leak.every(v => Math.abs(v) < 0.03));
  assert.ok(Math.abs(result.model.params.squintPitch) < 0.03);
});

test('refit gate rejects corrupted clicks and keeps the base model', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const model = fitPoseModel(calibrate(user, 9));
  const r = rng(10);
  // 잘못 누른 클릭: 목표를 마구 바꿔 시선과 맞지 않게 한다
  const noisy = makeClicks(user, 11, 20).map(c => ({...c, target: [r.uniform(), r.uniform()]}));
  const result = refitPoseWithClicks(model, noisy);
  assert.equal(result.accepted, false);
  assert.equal(result.model, model);
  assert.ok(Number.isFinite(result.baseClickError) && Number.isFinite(result.locoError));
  assert.ok(result.locoError >= result.baseClickError || result.baseErrorDelta > 0.06);
  // 일부만 잘못 누른 경우: 정상 클릭 12 + 엉뚱한 클릭 8도 base 9점을 해치지 않는다(받아들여도 base 오차 증가는 click_guard 이하)
  const mixed = [...makeClicks(user, 12, 12), ...makeClicks(user, 13, 8).map(c => ({...c, target: [r.uniform(), r.uniform()]}))];
  const mixedResult = refitPoseWithClicks(model, mixed);
  if (mixedResult.accepted) assert.ok(mixedResult.baseErrorDelta <= 0.06);
  else assert.equal(mixedResult.model, model);
});

test('refit gate: consistent but base-breaking clicks are stopped by click_guard', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const model = fitPoseModel(calibrate(user, 14));
  // 클릭끼리는 서로 일관되지만(전부 같은 쪽으로 0.3 밀림) 9점 보정과는 크게 어긋난다
  const shifted = makeClicks(user, 15, 24, 0).map(c => ({...c, target: [c.target[0] + 0.3, c.target[1] + 0.3]}));
  const guarded = refitPoseWithClicks(model, shifted);
  assert.equal(guarded.accepted, false);
  assert.equal(guarded.model, model);
  assert.ok(guarded.baseErrorDelta > 0.06, `delta ${guarded.baseErrorDelta}`);
  // 같은 클릭도 click_guard를 풀면(snake_case 이름도 같다) 받아들여진다 → 거절 이유가 click_guard였다
  const loose = refitPoseWithClicks(model, shifted, {click_guard: 5});
  assert.equal(loose.accepted, true);
  assert.equal(refitPoseWithClicks(model, shifted, {clickGuard: 5}).accepted, true);
});

test('refit rejects too few clicks, unusable clicks and unusable models without throwing', () => {
  const user = {...CLEAN, kappa: [3 * DEG, -3 * DEG]};
  const model = fitPoseModel(calibrate(user, 16));
  const clicks = makeClicks(user, 17, 6);
  // 클릭 두 개로는 모양을 다시 맞추지 않는다(밀림만 조금 옮긴다. 아래 시험)
  const few = refitPoseWithClicks(model, clicks.slice(0, 2));
  assert.equal(few.refit, false); assert.deepEqual(few.model.params, model.params); assert.deepEqual(few.model.tps, model.tps);
  const none = refitPoseWithClicks(model, []);
  assert.equal(none.accepted, false); assert.equal(none.model, model); assert.equal(none.reason, 'few-clicks');
  const bad = refitPoseWithClicks(model, clicks.map(c => ({...c, normRotation: undefined, faceCenter: undefined})));
  assert.equal(bad.accepted, false); assert.equal(bad.usedClicks, 0);
  assert.equal(refitPoseWithClicks(null, clicks).accepted, false);
  assert.equal(refitPoseWithClicks({kind: 'pose'}, clicks).accepted, false);
  assert.equal(refitPoseWithClicks(model, null).accepted, false);
  assert.equal(refitPoseWithClicks(model, [NaN, null, {}, {target: [NaN, 0]}]).accepted, false);
});

test('refit works from a JSON-restored model, keeps drift offset, and later refits start from the base samples again', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const model = JSON.parse(JSON.stringify(fitPoseModel(calibrate(user, 18))));
  model.offset = [0.01, -0.02];
  const first = refitPoseWithClicks(model, makeClicks(user, 19, 20));
  assert.equal(first.accepted, true);
  assert.deepEqual(first.model.offset, [0.01, -0.02]);
  assert.equal(first.model.samples.length, 9);
  const second = refitPoseWithClicks(first.model, makeClicks(user, 19, 20).slice(5));
  assert.equal(second.model.samples.length, 9);
  // 거절되면 이미 클릭으로 다시 맞춘 모델이 아니라 기본 9점 모델로 돌아간다
  const r = rng(20);
  const rejected = refitPoseWithClicks(first.model, makeClicks(user, 21, 20).map(c => ({...c, target: [r.uniform(), r.uniform()]})));
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.model.refit, false);
  assert.equal(rejected.model.samples.length, 9);
});

// 시간이 지나면 시선 전체가 한쪽으로 밀린다. 9점 표본은 밀리기 전 값이라 클릭을 섞기만 하면 늦게 따라간다 → 밀림을 먼저 뺀다
test('refit removes an overall drift from the very first click, cautiously, and follows it as clicks add up', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const model = fitPoseModel(calibrate(user, 61));
  const drift = [.06, -.05];
  const drifted = seed => GRID.map((t, i) => ({...simFrame(user, BASE_POSE, t, rng(seed + i)), target: [t[0] + drift[0], t[1] + drift[1]]}));
  const clicks = [...drifted(62)].sort((a, b) => a.target[0] * 7 % 1 - b.target[0] * 7 % 1), test = drifted(162);
  const error = m => rmsOn(f => predictPoseModel(m, f), test);
  const at = [0, 1, 3, 8].map(n => (n ? refitPoseWithClicks(model, clicks.slice(0, n)) : {model}));
  const errors = at.map(r => error(r.model));
  assert.ok(errors[1] < errors[0] && errors[2] < errors[1] && errors[3] < errors[0] * .5, `${errors}`);
  // 클릭 하나로는 어긋남의 4분의 1만 옮긴다(잘못 누른 클릭일 수도 있다)
  assert.equal(at[1].accepted, true); assert.equal(at[1].refit, false);
  assert.ok(Math.abs(at[1].shift[0] - drift[0] / 4) < .01 && Math.abs(at[1].shift[1] - drift[1] / 4) < .01, `${at[1].shift}`);
  // 밀림은 쌓이지 않는다: 고친 모델로 같은 클릭을 다시 넣어도 결과가 같다
  const again = refitPoseWithClicks(at[1].model, clicks.slice(0, 1));
  assert.deepEqual(again.shift, at[1].shift);
  assert.deepEqual(predictPoseModel(again.model, test[0]), predictPoseModel(at[1].model, test[0]));
  // 화면 비율로 터무니없이 먼 클릭 하나는 밀림으로 보지 않는다
  assert.equal(refitPoseWithClicks(model, [{...clicks[0], target: [clicks[0].target[0] + .9, clicks[0].target[1]]}]).accepted, false);
});

// 실제로 겪은 버그: 다시 맞춘 모델에 method가 빠져서, 클릭 세 번 뒤 페이지를 옮기면 저장된 보정이 버려지고 처음부터 다시 보정했다
test('refit keeps the calibration identity (method, calibratedAt, eye range, head) so the saved model stays usable', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG], zScale: 1.25};
  const extra = {method: 'm1', calibratedAt: 123, calibrationMode: 'fast', head: {roll: 1, distance: 600, pitch: 2}, eyeRange: [.7, 1.1], eyeInfo: {smallEye: false}};
  const model = {...fitPoseModel(calibrate(user, 7)), ...extra};
  const clicks = makeClicks(user, 57, 20), r = rng(3);
  const refitted = refitPoseWithClicks(model, clicks);
  assert.equal(refitted.refit, true);
  const back = refitPoseWithClicks(refitted.model, clicks.map(c => ({...c, target: [r.uniform(), r.uniform()]})));
  assert.equal(back.accepted, false);
  for (const result of [refitPoseWithClicks(model, clicks.slice(0, 1)), refitted, back]) {
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(result.model[key], value, key);
  }
});

// ── 4. 2D 대체 ──
test('without normRotation or eye/face center the model falls back to 2D affine + TPS', () => {
  const r = rng(30);
  const records = GRID.map(([x, y]) => ({target: [x, y], gaze: [(x - .5) * 0.4 + r.gauss() * .002, (y - .5) * 0.25 + r.gauss() * .002]}));
  const model = fitPoseModel(records);
  assert.equal(model.kind, 'fallback');
  assert.ok(model.error < 0.02);
  assert.ok(model.crossError < 0.05);
  const p = predictPoseModel(model, {gaze: [0.04, -0.025]});
  assert.ok(Math.abs(p[0] - 0.6) < 0.03 && Math.abs(p[1] - 0.4) < 0.03, `${p}`);
  assert.deepEqual(predictPoseModel(model, {gazeNormalized: [0.04, -0.025], gaze: [9, 9]}), p);
  assert.equal(predictPoseModel(model, {gaze: [NaN, 0]}), null);
  assert.equal(predictPoseModel(model, {}), null);
  // 3D 정보가 일부 기록에만 있어도(75% 미만) 2D로
  const user = {...CLEAN};
  const calib = calibrate(user, 31).map((c, i) => (i < 4 ? {...c, normRotation: undefined} : c));
  assert.equal(fitPoseModel(calib).kind, 'fallback');
  assert.equal(fitPoseModel(calibrate(user, 31).map(c => ({...c, faceCenter: undefined}))).kind, 'fallback');
  assert.equal(fitPoseModel(calibrate(user, 31).map(c => ({...c, normRotation: c.normRotation.slice(0, 8)}))).kind, 'fallback');
  // 둘 중 하나만 빠진 한두 개는 건너뛰고 3D로
  assert.equal(fitPoseModel(calibrate(user, 31).map((c, i) => (i === 0 ? {...c, faceCenter: undefined} : c))).kind, 'pose');
  // eyeCenter가 있으면 faceCenter보다 우선
  const eye = fitPoseModel(calibrate(user, 31).map(c => ({...c, eyeCenter: c.faceCenter, faceCenter: undefined})));
  assert.equal(eye.kind, 'pose');
  // 폴백 모델도 클릭 연속 보정이 된다
  const clicks = Array.from({length: 8}, (_, i) => ({target: [.2 + i * .08, .3 + (i % 3) * .1], gaze: [(.2 + i * .08 - .5) * 0.4, (.3 + (i % 3) * .1 - .5) * 0.25]}));
  const fallbackRefit = refitPoseWithClicks(model, clicks);
  assert.equal(fallbackRefit.model.kind, 'fallback');
  assert.ok('accepted' in fallbackRefit);
});

test('fit refuses too few or flat samples like core.js', () => {
  assert.throws(() => fitPoseModel([]), /보정 자료가 부족합니다/);
  assert.throws(() => fitPoseModel(null), /보정 자료가 부족합니다/);
  assert.throws(() => fitPoseModel(GRID.map(t => ({target: t, gaze: [0.1, 0.1]}))), /시선 변화가 부족합니다/);
  // NaN이 섞인 기록은 건너뛴다
  const calib = calibrate(CLEAN, 32);
  const model = fitPoseModel([...calib, {...calib[0], gaze: [NaN, 0], gazeNormalized: undefined}, {...calib[1], target: [NaN, 0]}, null, 7]);
  assert.equal(model.kind, 'pose');
  assert.equal(model.samples.length, 9);
});

// ── 5. 안전 ──
test('predictPoseModel returns null and never throws or yields NaN on bad input', () => {
  const user = {...CLEAN, kappa: [3 * DEG, -3 * DEG]};
  const model = fitPoseModel(calibrate(user, 40));
  const good = simFrame(user, BASE_POSE, [.5, .5]);
  const p = predictPoseModel(model, good);
  assert.ok(p && p.every(Number.isFinite));
  assert.ok(Math.abs(p[0] - .5) < .05 && Math.abs(p[1] - .5) < .05);
  const bads = [
    null, undefined, 7, 'x', {}, [],
    {...good, gazeNormalized: [NaN, 0], gaze: [NaN, 0]}, {...good, gazeNormalized: [Infinity, 0], gaze: undefined},
    {...good, gazeNormalized: undefined, gaze: undefined},
    {...good, gazeNormalized: [0.1], gaze: undefined},
    {...good, normRotation: undefined}, {...good, normRotation: good.normRotation.slice(0, 8)}, {...good, normRotation: good.normRotation.map(() => NaN)},
    {...good, normRotation: good.normRotation.map(() => 0)},
    {...good, faceCenter: undefined}, {...good, faceCenter: [0, 0]}, {...good, faceCenter: [NaN, 0, 600]}, {...good, faceCenter: [0, 0, Infinity]},
    {...good, faceCenter: [0, 0, -600]},          // 카메라 뒤
    {...good, faceCenter: [0, 0, 0]},
    {...good, gazeNormalized: [0, 0.6], normRotation: [1, 0, 0, 0, 0, -1, 0, 1, 0]},   // 평면과 거의 나란한 시선
  ];
  for (const frame of bads) {
    let result;
    assert.doesNotThrow(() => { result = predictPoseModel(model, frame); }, JSON.stringify(frame));
    assert.equal(result, null, `expected null for ${JSON.stringify(frame)}`);
  }
  // 머리 값이 망가지거나 없으면 기준 자세로 보고 값은 그대로 낸다(필수 입력이 아님)
  for (const frame of [{...good, head: undefined}, {...good, head: [NaN, NaN, NaN, NaN]}, {...good, head: [0, 600, 1e9, -1e9]}, {...good, openness: NaN}, {...good, openness: 1e9}]) {
    const out = predictPoseModel(model, frame);
    assert.ok(out && out.every(Number.isFinite), JSON.stringify(frame));
  }
  // 모델이 망가졌을 때도 던지지 않는다
  for (const broken of [null, {}, {kind: 'pose'}, {kind: 'x'}, {...model, params: null}, {...model, ref: undefined}, {...model, affine: undefined, tps: null}, {...model, params: {kappa: [NaN, NaN]}}]) {
    assert.doesNotThrow(() => predictPoseModel(broken, good));
    const out = predictPoseModel(broken, good);
    assert.ok(out === null || out.every(Number.isFinite));
  }
  // 서버 필드 이름(headYaw 등)과 head 배열은 같은 결과, 기울기가 한계를 넘어도 같은 한계로 잘린다
  const far = {...good, head: [5, 600, 12, -20]};
  const flat = {...good, head: undefined, headRoll: 5, headDistance: 600, headPitch: 12, headYaw: -20};
  assert.deepEqual(predictPoseModel(model, far), predictPoseModel(model, flat));
  // offset은 더해진다
  const nudged = {...model, offset: [0.02, -0.01]};
  const q = predictPoseModel(nudged, good);
  assert.ok(Math.abs(q[0] - p[0] - 0.02) < 1e-12 && Math.abs(q[1] - p[1] + 0.01) < 1e-12);
  // 광선이 평면과 만나지 않는 보정 기록(카메라 뒤 눈)은 건너뛰어도 던지지 않는다
  assert.doesNotThrow(() => fitPoseModel([...calibrate(user, 41), {...good, faceCenter: [0, 0, -300]}]));
});

// ── 6. PoseStabilizer ──
const FRAME_MS = 33;
function sequence(user, yaws, targets, extra = {}) {
  return yaws.map((yaw, i) => ({...simFrame(user, {...BASE_POSE, yaw}, targets[i]), time: i * FRAME_MS, valid: true, ...extra}));
}
// PnP가 한 프레임만 튄 것처럼: 머리 각도 + 40도, 눈 중심 + 150mm, 정규화 회전이 다른 방향으로 돌아가고 모델이 본 눈 영상(시선)은 그대로
function spiked(frame) {
  const R = [frame.normRotation.slice(0, 3), frame.normRotation.slice(3, 6), frame.normRotation.slice(6, 9)];
  const turned = mul(ry(40 * DEG), R).flat();
  const head = [...frame.head]; head[3] += 40; head[2] += 15;
  return {...frame, normRotation: turned, head, faceCenter: [frame.faceCenter[0] + 150, frame.faceCenter[1], frame.faceCenter[2]]};
}

test('PoseStabilizer rejects a single-frame PnP spike and holds the last trusted pose', () => {
  const stabilizer = new PoseStabilizer();
  const frames = sequence(CLEAN, [0, 1, 0, -1, 0, 1, 0, 0], GRID.slice(0, 8));
  const outs = frames.slice(0, 5).map(f => stabilizer.update(f));
  assert.ok(outs.every(o => o.spiked === false && o.frame === frames[outs.indexOf(o)]));
  const bad = spiked(frames[5]);
  const result = stabilizer.update(bad);
  assert.equal(result.spiked, true);
  assert.ok(['head', 'center', 'gaze'].includes(result.reason));
  assert.equal(result.frame.poseHeld, true);
  assert.deepEqual(result.frame.normRotation, frames[4].normRotation);
  assert.deepEqual(result.frame.head, frames[4].head);
  assert.deepEqual(result.frame.faceCenter, frames[4].faceCenter);
  assert.deepEqual(result.frame.gazeNormalized, frames[4].gazeNormalized);
  assert.equal(result.frame.time, bad.time);          // 시각·그 밖의 필드는 이 프레임 것
  assert.equal(bad.poseHeld, undefined);              // 원본은 건드리지 않는다
  // 다음 정상 프레임은 마지막으로 믿은 프레임과 비교하므로 그대로 통과
  const after = stabilizer.update(frames[6]);
  assert.equal(after.spiked, false); assert.equal(after.frame, frames[6]);
  assert.equal(stabilizer.filter(frames[7]), frames[7]);
});

test('PoseStabilizer also holds gazeEyePlane (the pose-mode gaze input) while a spike is held', () => {
  const stabilizer = new PoseStabilizer();
  const frames = sequence(CLEAN, [0, 1, 0, -1, 0, 1], GRID.slice(0, 6)).map((f, i) => ({...f, gazeEyePlane: [100 + i, 200 + i]}));
  frames.slice(0, 5).forEach(f => stabilizer.update(f));
  const bad = {...spiked(frames[5]), gazeEyePlane: [900, -900]};
  const result = stabilizer.update(bad);
  assert.equal(result.spiked, true);
  assert.deepEqual(result.frame.gazeEyePlane, frames[4].gazeEyePlane);
  assert.deepEqual(bad.gazeEyePlane, [900, -900]);
  // 마지막으로 믿은 프레임에 gazeEyePlane이 없으면 붙잡은 프레임에도 없다(옛 서버)
  const legacy = new PoseStabilizer();
  const old = sequence(CLEAN, [0, 1, 0, -1, 0, 1], GRID.slice(0, 6));
  old.slice(0, 5).forEach(f => legacy.update(f));
  const held = legacy.update({...spiked(old[5]), gazeEyePlane: [900, -900]});
  assert.equal(held.spiked, true);
  assert.equal('gazeEyePlane' in held.frame, false);
});

test('PoseStabilizer detects a spike of the gaze alone: normRotation jump with calm head fields', () => {
  const stabilizer = new PoseStabilizer();
  const frames = sequence(CLEAN, [0, 0, 0, 0], GRID.slice(0, 4));
  stabilizer.update(frames[0]); stabilizer.update(frames[1]);
  const R = [frames[2].normRotation.slice(0, 3), frames[2].normRotation.slice(3, 6), frames[2].normRotation.slice(6, 9)];
  const bad = {...frames[2], normRotation: mul(ry(35 * DEG), R).flat()};
  const result = stabilizer.update(bad);
  assert.equal(result.spiked, true);
  assert.equal(result.reason, 'gaze');
});

test('PoseStabilizer preserves a legitimate coordinated head + eye saccade', () => {
  const stabilizer = new PoseStabilizer();
  // 머리가 0 → 24도로 프레임당 6도(약 180도/초) 돌면서 시선도 화면 왼쪽 → 오른쪽으로 바뀐다
  const yaws = [0, 0, 6, 12, 18, 24, 24, 24];
  const targets = [[.1, .5], [.1, .5], [.3, .5], [.5, .4], [.7, .4], [.9, .5], [.9, .5], [.9, .5]];
  const frames = sequence(CLEAN, yaws, targets);
  for (const f of frames) {
    const out = stabilizer.update(f);
    assert.equal(out.spiked, false, `frame ${f.time}`);
    assert.equal(out.frame, f);
  }
  // 한 프레임에 크게 돌아도 다음 프레임이 같은 새 자세면(진짜 빠른 움직임) 이어서 받아들인다
  const fast = new PoseStabilizer();
  const seq = sequence(CLEAN, [0, 0, 0, 0], GRID.slice(0, 4));
  fast.update(seq[0]); fast.update(seq[1]);
  const jump = seq.slice(2).map(f => spiked(f));
  const first = fast.update(jump[0]);
  assert.equal(first.spiked, true);
  const second = fast.update(jump[1]);
  assert.equal(second.spiked, false); assert.equal(second.confirmed, true); assert.equal(second.frame, jump[1]);
});

test('PoseStabilizer.reset, frame gaps, invalid frames and frames without pose data', () => {
  const stabilizer = new PoseStabilizer();
  const frames = sequence(CLEAN, [0, 0, 0, 0], GRID.slice(0, 4));
  stabilizer.update(frames[0]); stabilizer.update(frames[1]);
  assert.equal(stabilizer.update(spiked(frames[2])).spiked, true);
  stabilizer.reset();
  // reset 뒤 첫 프레임은 비교할 기준이 없어 그대로 받아들인다(새 기준이 된다)
  const first = stabilizer.update(spiked(frames[3]));
  assert.equal(first.spiked, false);
  // 프레임이 0.4초 넘게 끊기면 기준을 새로 잡는다
  const gap = {...frames[3], time: frames[3].time + 1000};
  assert.equal(stabilizer.update(gap).spiked, false);
  // 시간이 거꾸로 가도 기준을 새로 잡는다
  assert.equal(stabilizer.update({...frames[3], time: 0}).spiked, false);
  // valid: false, 자세 없는 프레임, 이상한 입력은 그대로 통과(상태도 안 건드림)
  const bare = {gaze: [0, 0], time: 5, valid: true};
  for (const f of [{...frames[0], valid: false}, bare, null, undefined, 5]) assert.equal(stabilizer.update(f).frame, f);
  assert.equal(stabilizer.update(frames[0]).spiked, false);
  // time이 없는 프레임은 기본 간격(33ms)으로 본다
  const untimed = new PoseStabilizer();
  const plain = sequence(CLEAN, [0, 0], GRID.slice(0, 2)).map(({time, ...rest}) => rest);
  untimed.update(plain[0]);
  assert.equal(untimed.update(spiked(plain[1])).spiked, true);
  // 붙잡는 프레임이 maxHold를 넘으면 더 붙잡지 않는다(계속 다른 자세가 오는 경우)
  const held = new PoseStabilizer({maxHold: 2});
  const base = sequence(CLEAN, [0, 0, 0, 0, 0, 0], GRID.slice(0, 6));
  held.update(base[0]);
  const wild = [40, -40, 40, -40, 40].map((yaw, i) => ({...base[1 + (i % 5)], head: [0, 600, 0, yaw], time: base[0].time + (i + 1) * FRAME_MS}));
  const flags = wild.map(f => held.update(f).spiked);
  assert.deepEqual(flags.slice(0, 2), [true, true]);
  assert.equal(flags[2], false);
});

// click_samples = 0이면 클릭을 하나도 쓰지 않는다: slice(-0)이 배열 전체를 돌려줘 모든 클릭이 쓰이던 버그를 막는다
test('refitPoseWithClicks: click_samples 0 uses no clicks (never slice(-0) of all of them)', () => {
  const user = {...CLEAN, tilt: -15 * DEG, kappa: [3 * DEG, -3 * DEG]};
  const model = fitPoseModel(calibrate(user, 7));
  const clicks = makeClicks(user, 57, 20);
  for (const options of [{click_samples: 0}, {clickSamples: 0}]) {
    const result = refitPoseWithClicks(model, clicks, options);
    assert.equal(result.usedClicks, 0);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'few-clicks');
    assert.equal(result.model, model);
  }
  // 양수면 최근 n개만, 기본(20)이면 20개 모두
  assert.equal(refitPoseWithClicks(model, clicks, {click_samples: 5}).usedClicks, 5);
  assert.equal(refitPoseWithClicks(model, clicks).usedClicks, 20);
});

test('pose_model.js is idempotent: loading it again keeps the first module object', () => {
  const vm = require('node:vm');
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'extension', 'pose_model.js'), 'utf8');
  const context = vm.createContext({});
  context.globalThis = context;
  vm.runInContext(source, context);
  const first = context.GazePoseModel;
  assert.equal(typeof first.fitPoseModel, 'function');
  vm.runInContext(source, context);
  assert.equal(context.GazePoseModel, first);
});
