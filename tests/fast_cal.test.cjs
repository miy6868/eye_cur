const {test} = require('node:test');
const assert = require('node:assert/strict');
const FastCal = require('../extension/fast_cal.js');
const {FAST_CALIBRATION_ORDER, FAST_CAL_DEFAULTS, PointCollector, robustPointSummary, cancelLinearDrift, fastCalibrationProgress} = FastCal;

// 시드 고정 난수(mulberry32): 테스트가 매번 같은 잡음으로 돈다
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const close = (a, b, eps, message) => assert.ok(Math.abs(a - b) <= eps, `${message || ''} ${a} vs ${b} (±${eps})`);
// 점 번호(0~8) → 화면 비율 [x, y]. 3×3 격자
const targetOf = index => [(index % 3) / 2, Math.floor(index / 3) / 2];
// 점 번호 → 가짜 참 시선 [좌우, 위아래] rad
const trueGaze = index => [((index % 3) - 1) * 0.2, (1 - Math.floor(index / 3)) * 0.12];
const detRot = r => r[0] * (r[4] * r[8] - r[5] * r[7]) - r[1] * (r[3] * r[8] - r[5] * r[6]) + r[2] * (r[3] * r[7] - r[4] * r[6]);
function assertRotation(r, eps = 1e-6) {
  assert.equal(r.length, 9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    // R^T R의 (i, j): 열 i와 열 j의 내적
    const dot = r[i] * r[j] + r[3 + i] * r[3 + j] + r[6 + i] * r[6 + j];
    close(dot, i === j ? 1 : 0, eps, `R^T R[${i}][${j}]`);
  }
  close(detRot(r), 1, eps, 'det(R)');
}
// 로드리게스 공식: 축·각도 → 회전 행렬(행 우선)
function rodrigues(axis, angle) {
  const n = Math.hypot(...axis), [x, y, z] = axis.map(v => v / n);
  const c = Math.cos(angle), s = Math.sin(angle), t = 1 - c;
  return [t * x * x + c, t * x * y - s * z, t * x * z + s * y,
    t * x * y + s * z, t * y * y + c, t * y * z - s * x,
    t * x * z - s * y, t * y * z + s * x, t * z * z + c];
}

test('상수: 순서는 가운데에서 위→시계방향 외곽 한 바퀴→가운데로 끝나는 10단계, 기본값은 명세와 같다', () => {
  assert.deepEqual(FAST_CALIBRATION_ORDER, [4, 1, 2, 3, 8, 7, 6, 5, 0, 4]);
  assert.equal(FAST_CALIBRATION_ORDER[0], FAST_CALIBRATION_ORDER[9]);
  assert.deepEqual(new Set(FAST_CALIBRATION_ORDER), new Set([0, 1, 2, 3, 4, 5, 6, 7, 8]));
  assert.deepEqual(FAST_CAL_DEFAULTS, {lead_ms: 350, settle_ms: 380, bottom_settle_ms: 500, collect_ms: 720, min_collect_ms: 520, min_records: 6, lock_records: 6, timeout_ms: 1800, lock_mad_rad: 0.025, lock_mad_mm: 24});
  assert.equal(globalThis.GazeFastCal, FastCal);
  assert.deepEqual(Object.keys(FastCal).sort(), ['FAST_CALIBRATION_ORDER', 'FAST_CAL_DEFAULTS', 'PointCollector', 'cancelLinearDrift', 'fastCalibrationProgress', 'robustPointSummary']);
});

test('빠른 보정 경로는 가운데를 건너뛰지 않고 외곽을 인접한 점으로 한 바퀴 돈다', () => {
  const {CALIBRATION_POINTS} = require('../extension/core.js');
  const perimeter = FAST_CALIBRATION_ORDER.slice(1, 9);
  for (let i = 0; i < perimeter.length - 1; i++) {
    const a = CALIBRATION_POINTS[perimeter[i]], b = CALIBRATION_POINTS[perimeter[i + 1]];
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    assert.ok(dist <= 0.41, `외곽 ${perimeter[i]}→${perimeter[i + 1]} 거리가 너무 큼: ${dist.toFixed(3)}`);
  }
  assert.ok(!perimeter.includes(4), '외곽 순회 중 가운데점을 다시 거치거나 건너뛰지 않는다');
  // 시계방향 확인: 1(상중)→2(우상)→3(우중)→8(우하)→7(하중)→6(좌하)→5(좌중)→0(좌상)
  const cross = (a, b) => (a[0] - 0.5) * (b[1] - 0.5) - (a[1] - 0.5) * (b[0] - 0.5);
  for (let i = 0; i < perimeter.length - 1; i++) {
    assert.ok(cross(CALIBRATION_POINTS[perimeter[i]], CALIBRATION_POINTS[perimeter[i + 1]]) > 0, `시계방향이어야 함: ${perimeter[i]}→${perimeter[i + 1]}`);
  }
});

test('전형적인 10단계 합성 보정(lead 포함, 9~10Hz 프레임)이 12초 안에 끝난다', () => {
  const random = rng(7);
  let clock = FAST_CAL_DEFAULTS.lead_ms;        // 첫 점이 나타나기 전 lead_ms
  let nextFrame = clock + 40;                   // 프레임 도착 시각(간격 95~110ms ≈ 9~10Hz)
  const phases = [], summaries = [];
  FAST_CALIBRATION_ORDER.forEach((index, step) => {
    const shownAt = clock;
    const collector = new PointCollector(targetOf(index));
    let finished = null;
    while (!finished) {
      const time = nextFrame - shownAt;
      // 점이 나타난 직후 ~250ms는 눈이 이동하는 중이라 크게 벗어난 값(어차피 settle 구간에서 버려진다)
      const lag = time < 250 ? 0.18 * (1 - time / 250) : 0;
      const [gx, gy] = trueGaze(index);
      collector.add({gaze: [gx + lag + (random() - 0.5) * 0.01, gy + (random() - 0.5) * 0.01], time});
      const status = collector.status(time);
      if (status.done) finished = {status, at: nextFrame};
      nextFrame += 95 + random() * 15;
    }
    phases.push(finished.status.phase);
    clock = finished.at;
    summaries.push(robustPointSummary(collector.records));
    assert.ok(finished.status.count >= 4, `step ${step} 기록 수 ${finished.status.count}`);
  });
  if (process.env.FAST_CAL_DEBUG) console.log(Math.round(clock), phases.join());
  assert.ok(clock <= 12000, `전체 ${clock}ms`);
  assert.ok(clock < 26600 * 0.45, `예전 26.6초보다 55% 넘게 빨라야 한다: ${clock}ms`);
  assert.ok(phases.every(p => p === 'locked' || p === 'collecting'), phases.join());
  assert.ok(phases.filter(p => p === 'locked').length >= 8, `대부분 일찍 잠겨야 한다: ${phases.join()}`);
  // 모은 값이 참 시선 근처
  summaries.forEach((s, step) => {
    const [gx, gy] = trueGaze(FAST_CALIBRATION_ORDER[step]);
    close(s.gaze[0], gx, 0.01, `step ${step} x`);
    close(s.gaze[1], gy, 0.01, `step ${step} y`);
  });
});

test('robustPointSummary: MAD 이상치(순간 시선 이탈)를 버리고 선택 필드를 중앙값으로 보존한다', () => {
  const random = rng(3);
  const make = (i, outlier = false) => ({
    time: 500 + i * 100,
    gaze: outlier ? [0.4, 0.3] : [0.1 + (random() - 0.5) * 0.006, -0.05 + (random() - 0.5) * 0.006],
    gazeNormalized: outlier ? [0.9, 0.9] : [0.11, -0.04],
    gazeCamera: outlier ? [0.8, 0.8] : [0.12, -0.03],
    gazePlane: outlier ? [900, 900] : [140 + i, 90],
    gazeEyePlane: outlier ? [-500, 500] : [150, 95],
    head: outlier ? [50, 50, 50] : [1, 2, 3],
    eyeCenter: outlier ? [9, 9] : [100, 200],
    faceCenter: outlier ? [9, 9, 9] : [110, 210, 600],
    openness: outlier ? 0.01 : 0.3,
    lidToIris: outlier ? 5 : 0.5,
    ear: outlier ? 0.01 : 0.28,
    smallEye: !outlier ? false : true,
  });
  const records = [0, 1, 2, 3, 4, 5, 6, 7].map(i => make(i)).concat([make(8, true), make(9, true)]);
  const s = robustPointSummary(records);
  assert.equal(s.count, 8);
  assert.equal(s.rawCount, 10);
  close(s.gaze[0], 0.1, 0.004); close(s.gaze[1], -0.05, 0.004);
  assert.deepEqual(s.gazeNormalized, [0.11, -0.04]);
  assert.deepEqual(s.gazeCamera, [0.12, -0.03]);
  assert.deepEqual(s.gazePlane, [143.5, 90]);   // 140..147의 중앙값
  assert.deepEqual(s.gazeEyePlane, [150, 95]);
  assert.deepEqual(s.head, [1, 2, 3]);
  assert.deepEqual(s.eyeCenter, [100, 200]);
  assert.deepEqual(s.faceCenter, [110, 210, 600]);
  assert.equal(s.openness, 0.3);
  assert.equal(s.lidToIris, 0.5);
  assert.equal(s.ear, 0.28);
  assert.equal(s.smallEye, false);
});

test('robustPointSummary: MAD가 0인 같은 값들은 하나도 버리지 않고, 하나 튄 값은 버린다', () => {
  const same = n => Array.from({length: n}, (_, i) => ({time: 500 + i, gaze: [0.1, -0.2]}));
  const all = robustPointSummary(same(6));
  assert.equal(all.count, 6);
  assert.deepEqual(all.gaze, [0.1, -0.2]);
  // 거의 같은 값(MAD가 아주 작음)도 그대로
  const near = robustPointSummary(Array.from({length: 6}, (_, i) => ({time: i, gaze: [0.1 + i * 1e-7, -0.2]})));
  assert.equal(near.count, 6);
  // mm 평면 값도 마찬가지
  assert.equal(robustPointSummary(Array.from({length: 5}, (_, i) => ({time: i, gaze: [300, 200]}))).count, 5);
  // MAD가 0이어도 뚜렷하게 튄 한 프레임은 버린다
  const withOutlier = robustPointSummary([...same(5), {time: 700, gaze: [0.5, 0.4]}]);
  assert.equal(withOutlier.count, 5);
  assert.deepEqual(withOutlier.gaze, [0.1, -0.2]);
  const withOutlierMm = robustPointSummary([...Array.from({length: 5}, (_, i) => ({time: i, gaze: [300, 200]})), {time: 9, gaze: [380, 260]}]);
  assert.equal(withOutlierMm.count, 5);
});

test('robustPointSummary: 비었거나 잘못된 입력은 null, 4개 미만은 거르지 않는다, 입력을 바꾸지 않는다', () => {
  assert.equal(robustPointSummary([]), null);
  assert.equal(robustPointSummary(undefined), null);
  assert.equal(robustPointSummary([{time: 1}, {time: 2, gaze: [NaN, 0]}, {time: 3, gaze: [1]}, null]), null);
  const three = robustPointSummary([{time: 1, gaze: [0, 0]}, {time: 2, gaze: [0, 0]}, {time: 3, gaze: [0.5, 0.5]}]);
  assert.equal(three.count, 3);
  assert.equal(three.openness, undefined);
  assert.equal('normRotation' in three, false);
  // 잘못된 기록은 건너뛰고 쓸 수 있는 것만 센다
  const mixed = robustPointSummary([{time: 1, gaze: [0.1, 0.1]}, {time: 2, gaze: [NaN, 0]}, {time: 3, gaze: [0.1, 0.1]}]);
  assert.equal(mixed.count, 2);
  assert.equal(mixed.rawCount, 2);
  // 입력 기록 불변
  const records = [{time: 1, gaze: [0.1, 0.2]}, {time: 2, gaze: [0.1, 0.2]}, {time: 3, gaze: [0.9, 0.9]}, {time: 4, gaze: [0.1, 0.2]}, {time: 5, gaze: [0.1, 0.2]}];
  const before = JSON.stringify(records);
  robustPointSummary(records);
  assert.equal(JSON.stringify(records), before);
});

test('robustPointSummary: smallEye는 불리언이면 다수결, 숫자면 중앙값', () => {
  const rec = (smallEye, i) => ({time: i, gaze: [0.1, 0.1], smallEye});
  assert.equal(robustPointSummary([true, true, false, true, false].map(rec)).smallEye, true);
  assert.equal(robustPointSummary([true, false, false, false, true].map(rec)).smallEye, false);
  assert.equal(robustPointSummary([true, false, true, false].map(rec)).smallEye, false);   // 동수면 false
  assert.equal(robustPointSummary([1, 3, 2, 5, 4].map(rec)).smallEye, 3);
});

test('robustPointSummary: normRotation은 서로 다른 회전을 합쳐도 SO(3)이다', () => {
  const random = rng(11);
  for (let trial = 0; trial < 40; trial++) {
    const base = [random() - 0.5, random() - 0.5, random() - 0.5 + 0.2];
    const angle = (random() - 0.5) * 1.2;
    const n = 4 + Math.floor(random() * 5);
    const records = Array.from({length: n}, (_, i) => ({
      time: i, gaze: [0.1, 0.1],
      normRotation: rodrigues(base.map(v => v + (random() - 0.5) * 0.3), angle + (random() - 0.5) * 0.15),
    }));
    const s = robustPointSummary(records);
    assertRotation(s.normRotation);
  }
  // 회전 하나만 있으면 그 회전 그대로
  const single = rodrigues([0, 1, 0], 0.3);
  const s = robustPointSummary([{time: 1, gaze: [0, 0], normRotation: single}]);
  s.normRotation.forEach((v, k) => close(v, single[k], 1e-9));
  // 비뚤어진(살짝 비직교) 입력도 올바른 회전으로 바로잡는다
  const skewed = single.map(v => v * 1.02 + 0.003);
  assertRotation(robustPointSummary([{time: 1, gaze: [0, 0], normRotation: skewed}]).normRotation);
});

test('robustPointSummary: 퇴화한 normRotation은 잘못된 회전을 내보내지 않는다', () => {
  const zeros = Array.from({length: 4}, (_, i) => ({time: i, gaze: [0, 0], normRotation: new Array(9).fill(0)}));
  const s = robustPointSummary(zeros);
  assert.ok(!s.normRotation);
  // 거울상(det < 0)이 섞여도 결과는 올바른 회전이거나 없다
  const mirror = [1, 0, 0, 0, 1, 0, 0, 0, -1];
  const good = rodrigues([0, 0, 1], 0.2);
  const mixed = robustPointSummary([mirror, mirror, good, good, mirror].map((normRotation, i) => ({time: i, gaze: [0, 0], normRotation})));
  if (mixed.normRotation) assertRotation(mixed.normRotation);
  // 회전 중앙값이 퇴화해도 가장 가까운 유효 기록의 회전으로 대신한다
  const flip = [0, 1, 0, 1, 0, 0, 0, 0, 1];   // det = -1
  const fallback = robustPointSummary([flip, good, flip].map((normRotation, i) => ({time: i, gaze: [0, 0], normRotation})));
  if (fallback.normRotation) assertRotation(fallback.normRotation);
});

test('PointCollector: 맨 아랫줄은 bottom_settle_ms만큼 더 기다리고 그 전 기록은 버린다', () => {
  const top = new PointCollector([0.5, 0]), middle = new PointCollector([0.5, 0.5]), edge = new PointCollector([0.5, 0.74]), bottom = new PointCollector([0.5, 0.75]), low = new PointCollector([0.5, 1]);
  assert.equal(top.minSettle, 380);
  assert.equal(middle.minSettle, 380);
  assert.equal(edge.minSettle, 380);
  assert.equal(bottom.minSettle, 500);
  assert.equal(low.minSettle, 500);
  assert.equal(top.add({gaze: [0, 0], time: 379}), false);
  assert.equal(top.add({gaze: [0, 0], time: 380}), true);
  assert.equal(bottom.add({gaze: [0, 0], time: 400}), false);   // 윗줄이면 저장되지만 아랫줄은 아직
  assert.equal(bottom.add({gaze: [0, 0], time: 499.9}), false);
  assert.equal(bottom.add({gaze: [0, 0], time: 500}), true);
  assert.equal(top.records.length, 1);
  assert.equal(bottom.records.length, 1);
  assert.equal(top.status(379).phase, 'settling');
  assert.equal(bottom.status(499).phase, 'settling');
  assert.equal(bottom.status(500).phase, 'collecting');
  // 설정으로 바꿀 수 있다
  assert.equal(new PointCollector([0, 1], {bottom_settle_ms: 650}).minSettle, 650);
  // 같은 프레임 간격에서 아랫줄이 더 늦게 잠긴다
  const lockTime = target => {
    const c = new PointCollector(target);
    for (let time = 20; time < 3000; time += 100) {
      c.add({gaze: [0.1, 0.1], time});
      if (c.status(time).done) return time;
    }
    return Infinity;
  };
  assert.ok(lockTime([0.5, 1]) > lockTime([0.5, 0.5]));
  assert.ok(lockTime([0.5, 1]) - lockTime([0.5, 0.5]) >= 100);
});

test('PointCollector.add: 잘못된 기록은 무시한다', () => {
  const c = new PointCollector([0.5, 0.5]);
  for (const bad of [null, undefined, {}, {gaze: [0, 0]}, {time: 600}, {time: NaN, gaze: [0, 0]}, {time: 600, gaze: [0]}, {time: 600, gaze: [0, 0, 0]}, {time: 600, gaze: [NaN, 0]}, {time: 600, gaze: [0, Infinity]}, {time: 600, gaze: 'ab'}]) {
    assert.equal(c.add(bad), false);
  }
  assert.equal(c.records.length, 0);
  assert.equal(c.add({time: 600, gaze: [0, 0], extra: 1}), true);
  assert.equal(c.records[0].extra, 1);
});

test('PointCollector.status: 일찍 잠금 / 끝까지 모으기 / 시간 초과 단계', () => {
  const feed = (c, times, gazeAt) => times.forEach(time => c.add({gaze: gazeAt(time), time}));
  // 안정: 380 + 520 = 900 이전에는 잠그지 않고, 그 뒤 첫 확인에서 잠근다
  const stable = new PointCollector([0.5, 0.5]);
  feed(stable, [400, 480, 560, 640, 720, 800], () => [0.1, 0.1]);
  const early = stable.status(899);
  assert.deepEqual([early.phase, early.done, early.count], ['collecting', false, 6]);
  assert.equal(early.stability, 1);
  assert.deepEqual(stable.status(900), {phase: 'locked', done: true, stability: 1, count: 6});
  // 흔들림: 안정이 아니라 잠그지 않고, 380 + 720 = 1100에 끝까지 모아서 넘어간다
  const shaky = new PointCollector([0.5, 0.5]);
  feed(shaky, [400, 480, 560, 640, 720, 800], t => [t % 160 === 0 ? 0.3 : -0.3, t % 160 === 0 ? 0.3 : -0.3]);
  assert.equal(shaky.isStable(), false);
  const waiting = shaky.status(900);
  assert.deepEqual([waiting.phase, waiting.done], ['collecting', false]);
  assert.ok(waiting.stability < 0.5);
  assert.deepEqual([shaky.status(1099).phase, shaky.status(1099).done], ['collecting', false]);
  assert.deepEqual([shaky.status(1100).phase, shaky.status(1100).done], ['collecting', true]);
  // 잠그려면 lock_records개 이상 필요: 5개만 있으면 안정이어도 일찍 잠그지 않는다(min_records 6도 못 채워 timeout까지 기다린다)
  const few = new PointCollector([0.5, 0.5]);
  feed(few, [400, 500, 600, 700, 800], () => [0.1, 0.1]);
  assert.equal(few.isStable(), false);
  assert.equal(few.status(900).done, false);
  assert.equal(few.status(1500).done, false);
  assert.equal(few.status(1800).phase, 'timeout');
});

test('PointCollector: 눈 깜빡임으로 기록이 없거나 모자라면 timeout_ms까지 기다린다', () => {
  // 깜빡임 동안 gazeRecord가 null이라 add가 불리지 않는 경우
  const none = new PointCollector([0.5, 0.5]);
  for (const elapsed of [0, 379, 400, 700, 1100, 1500, 1799]) {
    const s = none.status(elapsed);
    assert.equal(s.done, false, `elapsed ${elapsed}`);
    assert.equal(s.count, 0);
    assert.equal(s.stability, 0);
  }
  assert.deepEqual(none.status(1800), {phase: 'timeout', done: true, stability: 0, count: 0});
  // 유효한 기록이 몇 개뿐(min_records 미만)이면 시간이 다 차도 안 끝나고 timeout에서 끝난다
  const sparse = new PointCollector([0.5, 0.5]);
  sparse.add({gaze: [0.1, 0.1], time: 420}); sparse.add({gaze: [0.1, 0.1], time: 450});
  sparse.add({gaze: [NaN, 0.1], time: 500});   // 깜빡이는 순간의 잘못된 값
  assert.equal(sparse.status(1100).done, false);
  assert.equal(sparse.status(1799).done, false);
  assert.deepEqual([sparse.status(1800).phase, sparse.status(1800).done, sparse.status(1800).count], ['timeout', true, 2]);
  // 깜빡임이 아랫줄 settle을 넘겨 늦게 끝나도 timeout 전에는 그대로 기다린다
  const late = new PointCollector([0.5, 1]);
  late.add({gaze: [0.1, 0.1], time: 1300});
  assert.equal(late.status(1500).done, false);
  assert.equal(late.status(1800).phase, 'timeout');
  // timeout_ms 설정
  assert.equal(new PointCollector([0.5, 0.5], {timeout_ms: 1000}).status(1000).phase, 'timeout');
});

test('PointCollector.isStable: rad와 mm 평면 크기를 자동으로 가른다', () => {
  const random = rng(5);
  const build = (center, jitter, n = 6) => {
    const c = new PointCollector([0.5, 0.5]);
    for (let i = 0; i < n; i++) c.add({time: 400 + i * 100, gaze: [center[0] + (random() - 0.5) * 2 * jitter, center[1] + (random() - 0.5) * 2 * jitter]});
    return c;
  };
  // rad: 문턱 0.025
  assert.equal(build([0.1, -0.05], 0.004).isStable(), true);
  assert.equal(build([0.1, -0.05], 0.004).isStable('auto'), true);
  assert.equal(build([0.1, -0.05], 0.15).isStable(), false);
  // mm: 문턱 24. 같은 3mm 흔들림이 rad 문턱이었다면 불안정이다
  const mm = build([320, 210], 3);
  assert.equal(mm.isStable(), true);
  assert.equal(mm.isStable('auto'), true);
  assert.equal(mm.isStable('mm'), true);
  assert.equal(mm.isStable('plane'), true);
  assert.equal(mm.isStable('rad'), false);
  assert.equal(mm.isStable('camera'), false);
  assert.equal(build([320, 210], 60).isStable(), false);
  // 값이 mm여도 한 성분만 2를 넘으면 mm로 본다
  assert.equal(build([0.5, 210], 3).isStable(), true);
  // rad 값에 mm 문턱을 쓰면 느슨해진다
  const rad = build([0.1, -0.05], 0.1);
  assert.equal(rad.isStable('rad'), false);
  assert.equal(rad.isStable('normalized'), false);
  assert.equal(rad.isStable('mm'), true);
  // 기록이 lock_records(6)개 미만이면 false
  assert.equal(build([0.1, 0.1], 0, 5).isStable(), false);
  assert.equal(build([0.1, 0.1], 0, 6).isStable(), true);
  // 최근 6개만 본다: 앞쪽의 큰 흔들림은 상관없다
  const recovered = new PointCollector([0.5, 0.5]);
  [[0.4, 0.4], [-0.3, 0.3], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1]].forEach((gaze, i) => recovered.add({gaze, time: 400 + i * 80}));
  assert.equal(recovered.isStable(), true);
  // 한 프레임만 튄 것은 MAD가 견딘다
  const single = new PointCollector([0.5, 0.5]);
  [[0.1, 0.1], [0.1, 0.1], [0.45, 0.4], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1]].forEach((gaze, i) => single.add({gaze, time: 400 + i * 80}));
  assert.equal(single.isStable(), true);
});

test('PointCollector: options.kind로 status의 안정 판정 단위를 정한다', () => {
  const c = new PointCollector([0.5, 0.5], {}, {kind: 'rad'});
  [0, 1, 2, 3, 4, 5].forEach(i => c.add({gaze: [320 + i * 3, 210], time: 400 + i * 80}));
  assert.equal(c.status(900).phase, 'collecting');   // rad 문턱이라 mm 값은 안정이 아님
  const auto = new PointCollector([0.5, 0.5]);
  [0, 1, 2, 3, 4, 5].forEach(i => auto.add({gaze: [320 + i * 3, 210], time: 400 + i * 80}));
  assert.equal(auto.status(900).phase, 'locked');
});

test('cancelLinearDrift: rad·mm 필드의 선형 흐름을 걷어내고 입력은 바꾸지 않는다', () => {
  const n = FAST_CALIBRATION_ORDER.length;
  const driftRad = [0.06, -0.04], driftMm = [55, -40];
  const make = withDrift => FAST_CALIBRATION_ORDER.map((index, i) => {
    const [gx, gy] = trueGaze(index);
    const f = withDrift ? i / (n - 1) : 0;
    return {
      gaze: [gx + driftRad[0] * f, gy + driftRad[1] * f],
      gazeNormalized: [gx + 0.01 + driftRad[0] * f, gy + 0.01 + driftRad[1] * f],
      gazeCamera: [gx - 0.02 + driftRad[0] * f, gy - 0.02 + driftRad[1] * f],
      gazePlane: [200 * gx + 150 + driftMm[0] * f, 200 * gy + 90 + driftMm[1] * f],
      gazeEyePlane: [190 * gx + 140 + driftMm[0] * f, 190 * gy + 80 + driftMm[1] * f],
      head: [1, 2, 3], count: 6,
    };
  });
  const clean = make(false), drifted = make(true);
  const snapshot = JSON.stringify(drifted);
  const frozen = Object.freeze(drifted.map(s => Object.freeze(s)));
  const out = cancelLinearDrift(frozen);
  assert.equal(JSON.stringify(drifted), snapshot);   // 입력 불변
  assert.notEqual(out, frozen);
  assert.equal(out.length, n);
  out.forEach((s, i) => assert.notEqual(s, frozen[i]));
  // 가운데 기준 보정: 모든 단계가 참값에서 같은 만큼(흐름의 절반)만 벗어난다 = 단계 사이 기울기가 사라졌다
  const half = {gaze: driftRad, gazeNormalized: driftRad, gazeCamera: driftRad, gazePlane: driftMm, gazeEyePlane: driftMm};
  for (const name of Object.keys(half)) {
    const eps = name.includes('Plane') ? 1e-9 : 1e-12;
    out.forEach((s, i) => {
      for (let k = 0; k < 2; k++) close(s[name][k] - clean[i][name][k], half[name][k] / 2, eps, `${name}[${k}] step ${i}`);
    });
    // 보정 전에는 처음과 끝이 흐름만큼 벌어져 있었고, 보정 뒤에는 같다(가운데 점 4의 앵커 두 개)
    for (let k = 0; k < 2; k++) {
      close(frozen[n - 1][name][k] - frozen[0][name][k], half[name][k], 1e-9);
      close(out[n - 1][name][k] - out[0][name][k], 0, 1e-9, `${name} 앵커 차이`);
    }
  }
  assert.deepEqual(out[3].head, [1, 2, 3]);
  assert.equal(out[3].count, 6);
});

test('cancelLinearDrift: 흐름이 없거나 잡음뿐인 데이터는 건드리지 않는다', () => {
  const random = rng(21);
  const make = (noise, plane) => FAST_CALIBRATION_ORDER.map(index => {
    const [gx, gy] = trueGaze(index);
    return {gaze: [gx + (random() - 0.5) * noise, gy + (random() - 0.5) * noise], gazePlane: [plane * gx + 100 + (random() - 0.5) * noise * 400, plane * gy + 60 + (random() - 0.5) * noise * 400], count: 5};
  });
  // 정확히 흐름 0
  const zero = make(0, 200);
  assert.deepEqual(cancelLinearDrift(zero), zero);
  // 작은 잡음(앵커 차이 0.004 rad, 약 1.6 mm): 그대로
  const tiny = make(0.004, 200);
  tiny[9].gaze = [tiny[0].gaze[0] + 0.004, tiny[0].gaze[1] - 0.003];
  tiny[9].gazePlane = [tiny[0].gazePlane[0] + 3, tiny[0].gazePlane[1] - 2];
  assert.deepEqual(cancelLinearDrift(tiny), tiny);
  // 문턱 바로 위의 흐름은 부분만 걷어낸다(0 < shrink < 1): 0과 완전 보정 사이
  const mid = make(0, 200);
  mid[9].gaze = [mid[0].gaze[0] + 0.02, mid[0].gaze[1]];
  const midOut = cancelLinearDrift(mid);
  const full = midOut[9].gaze[0] - mid[9].gaze[0];
  assert.ok(full < 0 && full > -0.01 - 1e-9, `부분 보정 ${full}`);   // 완전 보정이면 -0.01
  assert.ok(Math.abs(full) > 1e-6);
});

test('cancelLinearDrift: 조건이 맞지 않으면 값을 바꾸지 않고 복사본을 돌려준다', () => {
  const s = i => ({gaze: [0.1 * i, 0], gazePlane: [100 * i, 0]});
  const nine = Array.from({length: 9}, (_, i) => s(i));
  const outNine = cancelLinearDrift(nine);
  assert.deepEqual(outNine, nine);
  assert.notEqual(outNine, nine);
  const ten = Array.from({length: 10}, (_, i) => s(i));
  assert.deepEqual(cancelLinearDrift(ten, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]), ten);   // 처음과 끝이 다른 점
  assert.deepEqual(cancelLinearDrift([s(1)], [4]), [s(1)]);                         // 단계 2개 미만
  const missing = [...ten]; missing[0] = null;
  assert.deepEqual(cancelLinearDrift(missing), missing);
  const invalid = ten.map(x => ({...x})); invalid[9].gaze = [NaN, 0];
  assert.deepEqual(cancelLinearDrift(invalid), invalid);
  assert.deepEqual(cancelLinearDrift(undefined), []);
  // 한쪽 앵커에만 있는 필드는 건드리지 않는다
  const partial = Array.from({length: 10}, (_, i) => ({gaze: [0.1, 0.1 + 0.01 * i]}));
  partial[0].gazePlane = [100, 100];
  assert.deepEqual(cancelLinearDrift(partial).map(x => x.gazePlane), partial.map(x => x.gazePlane));
  // 단계 2개짜리도 동작: [4, 4] 앵커만
  const pair = cancelLinearDrift([{gaze: [0, 0]}, {gaze: [0.1, 0]}], [4, 4]);
  close(pair[0].gaze[0], 0.05, 1e-12); close(pair[1].gaze[0], 0.05, 1e-12);
});

test('fastCalibrationProgress: 단조 증가, 0~1 범위, 현실적인 총 시간(약 8~12초)', () => {
  const start = fastCalibrationProgress(0, 0);
  assert.equal(start.fraction, 0);
  assert.ok(start.remainingMs >= 8000 && start.remainingMs <= 12000, `총 ${start.remainingMs}ms`);
  const end = fastCalibrationProgress(10, 0);
  assert.equal(end.fraction, 1);
  assert.equal(end.remainingMs, 0);
  let previous = {fraction: -1, remainingMs: Infinity};
  for (let step = 0; step < 10; step++) {
    for (let elapsed = 0; elapsed <= 1200; elapsed += 50) {
      const now = fastCalibrationProgress(step, elapsed);
      assert.ok(now.fraction >= 0 && now.fraction <= 1);
      assert.ok(now.remainingMs >= 0);
      assert.ok(now.fraction >= previous.fraction - 1e-12, `fraction ${step}/${elapsed}`);
      assert.ok(now.remainingMs <= previous.remainingMs + 1e-9, `remaining ${step}/${elapsed}`);
      previous = now;
    }
  }
  // 범위 밖·잘못된 입력도 안전
  for (const [step, elapsed] of [[-3, -100], [99, 99999], [NaN, NaN], [4, Infinity]]) {
    const p = fastCalibrationProgress(step, elapsed);
    assert.ok(p.fraction >= 0 && p.fraction <= 1);
    assert.ok(p.remainingMs >= 0 && Number.isFinite(p.remainingMs));
  }
  // 점 하나에서 오래 걸리면 그 점의 진행이 멈춘다(다음 점으로 넘어가지 않는다)
  const stalled = fastCalibrationProgress(3, 60000);
  assert.equal(stalled.fraction, 0.4);
  // 설정을 반영: 기다림이 길수록 남은 시간이 늘어난다
  assert.ok(fastCalibrationProgress(0, 0, 10, {settle_ms: 800}).remainingMs > start.remainingMs);
  // 점 수에 비례
  close(fastCalibrationProgress(0, 0, 5).remainingMs, start.remainingMs / 2, 1e-6);
  assert.equal(fastCalibrationProgress(5, 0).fraction, 0.5);
});

// 백엔드가 눈마다 보낼 때 lidToIris는 [왼쪽, 오른쪽] 배열이다: 숫자로만 보고 버리지 않고 성분별 중앙값으로 합친다(숫자 하나일 때의 결과는 위 테스트와 같다)
test('robustPointSummary: [left, right] lidToIris is summarised componentwise, scalar stays scalar', () => {
  const make = (i, outlier = false) => ({
    gaze: outlier ? [0.4, 0.3] : [0.1 + (i % 3) * 0.001, -0.05], time: 500 + i * 100,
    lidToIris: outlier ? [5, 6] : [0.5 + (i % 2) * 0.01, 0.7],
  });
  const records = [0, 1, 2, 3, 4, 5, 6, 7].map(i => make(i)).concat([make(8, true), make(9, true)]);
  const s = robustPointSummary(records);
  assert.equal(s.count, 8);
  assert.ok(Array.isArray(s.lidToIris) && s.lidToIris.length === 2, `lidToIris=${JSON.stringify(s.lidToIris)}`);
  close(s.lidToIris[0], 0.505, 1e-9); close(s.lidToIris[1], 0.7, 1e-9);
  // 숫자와 배열이 섞여도 배열이 있으면 배열 성분 중앙값, 배열이 하나도 없으면 숫자 중앙값
  const mixed = robustPointSummary([{gaze: [0, 0], lidToIris: 0.4}, {gaze: [0, 0], lidToIris: [0.5, 0.6]}, {gaze: [0, 0], lidToIris: [0.7, 0.8]}]);
  assert.deepEqual(mixed.lidToIris, [0.6, 0.7]);
  const scalar = robustPointSummary([{gaze: [0, 0], lidToIris: 0.4}, {gaze: [0, 0], lidToIris: 0.6}, {gaze: [0, 0], lidToIris: 0.5}]);
  assert.equal(scalar.lidToIris, 0.5);
  assert.equal(robustPointSummary([{gaze: [0, 0]}]).lidToIris, undefined);
});
