const {test} = require('node:test');
const assert = require('node:assert/strict');
const {adaptiveEyeRange, DebouncedEyeWarning, frameConfidence, compensateSmallEyePitch} = require('../extension/small_eye.js');
const {eyeRange} = require('../extension/core.js');

const near = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) < eps, `${actual} ≈ ${expected}`);
// 열림 값 배열을 보정 기록으로 바꾼다
const recs = (openness, extra = {}) => openness.map(o => ({openness: o, ...extra}));

// ---------- adaptiveEyeRange ----------
test('adaptiveEyeRange: 일반 눈은 ear 중앙값 0.19 이상이면 smallEye false', () => {
  const r = adaptiveEyeRange([0.5, 0.6, 0.7].map((o, i) => ({openness: o, ear: [0.25, 0.3, 0.28][i]})));
  assert.equal(r.smallEye, false);
  near(r.medianEar, 0.28);
  near(r.medianOpenness, 0.6);
});

test('adaptiveEyeRange: ear 중앙값이 0.19 미만이면 작은 눈', () => {
  const r = adaptiveEyeRange([0.3, 0.4, 0.5].map((o, i) => ({openness: o, ear: [0.15, 0.17, 0.18][i]})));
  assert.equal(r.smallEye, true);
  near(r.medianEar, 0.17);
});

test('adaptiveEyeRange: 경계값 ear 0.19는 작은 눈이 아니다', () => {
  assert.equal(adaptiveEyeRange(recs([0.5, 0.6], {ear: 0.19})).smallEye, false);
});

test('adaptiveEyeRange: r.smallEye === true 인 기록이 하나라도 있으면 작은 눈', () => {
  const records = [{openness: 0.5, ear: 0.3}, {openness: 0.6, ear: 0.3, smallEye: true}, {openness: 0.7, ear: 0.3}];
  assert.equal(adaptiveEyeRange(records).smallEye, true);
  // 참(true)이 아닌 값은 무시
  assert.equal(adaptiveEyeRange([{openness: 0.5, smallEye: 1}, {openness: 0.6, smallEye: 'yes'}]).smallEye, false);
});

test('adaptiveEyeRange: ear가 없으면 medianEar는 null', () => {
  const r = adaptiveEyeRange(recs([0.4, 0.5, 0.6]));
  assert.equal(r.medianEar, null);
  assert.equal(r.smallEye, false);
});

test('adaptiveEyeRange: 유효하지 않은 항목(NaN·null·문자열·ear<=0)을 걸러낸다', () => {
  const records = [
    null, undefined, 3, 'x', {}, {openness: NaN}, {openness: Infinity}, {openness: '0.5'},
    {openness: 0.5, ear: 0}, {openness: 0.6, ear: -1}, {openness: 0.7, ear: NaN}, {openness: 0.8, ear: 0.3},
  ];
  const r = adaptiveEyeRange(records);
  near(r.medianOpenness, 0.65); // 0.5, 0.6, 0.7, 0.8
  near(r.medianEar, 0.3);       // 유효한 ear는 0.3 하나
  // 열림 값이 유효하지 않은 기록의 smallEye 표시는 무시
  assert.equal(adaptiveEyeRange([{openness: NaN, smallEye: true}, {openness: 0.5}]).smallEye, false);
});

test('adaptiveEyeRange: 빈 입력·배열이 아닌 입력·유효 값 없음은 null', () => {
  for (const input of [[], null, undefined, 5, 'abc', {}, [{}], [{openness: NaN}], [null]]) {
    assert.equal(adaptiveEyeRange(input), null);
  }
});

test('adaptiveEyeRange: [p05, p95]는 core.js eyeRange와 같고 medianOpenness가 정확하다', () => {
  const openness = Array.from({length: 41}, (_, i) => 0.3 + i * 0.01);
  const shuffled = [...openness].reverse();
  const r = adaptiveEyeRange(recs(shuffled));
  assert.deepEqual(r.range, eyeRange(openness));
  near(r.medianOpenness, 0.5);
  // 짝수 개: 가운데 두 값의 평균
  near(adaptiveEyeRange(recs([0.2, 0.4, 0.6, 1.0])).medianOpenness, 0.5);
  // 하나뿐이면 양 끝이 같다
  assert.deepEqual(adaptiveEyeRange(recs([0.5])).range, [0.5, 0.5]);
});

// ---------- DebouncedEyeWarning ----------
test('DebouncedEyeWarning: 기본값', () => {
  const w = new DebouncedEyeWarning();
  assert.equal(w.normalMargin, 0.05);
  assert.equal(w.smallMargin, 0.12);
  assert.equal(w.holdMs, 900);
});

test('DebouncedEyeWarning: 옛 배열 형식은 normalMargin 0.05를 쓴다', () => {
  const range = [0.4, 0.7];
  // 마진 이내: 경고 없음
  const w1 = new DebouncedEyeWarning();
  for (const t of [0, 500, 900, 2000]) assert.equal(w1.update(0.74, range, t), null);
  // 마진을 넘으면 holdMs 뒤에 경고
  const big = new DebouncedEyeWarning();
  assert.equal(big.update(0.76, range, 0), null);
  assert.equal(big.update(0.76, range, 900), 'big');
  const small = new DebouncedEyeWarning();
  assert.equal(small.update(0.34, range, 0), null);
  assert.equal(small.update(0.34, range, 900), 'small');
});

test('DebouncedEyeWarning: smallEye true는 smallMargin 0.12를 써서 0.08 이탈에 경고하지 않는다', () => {
  const range = [0.4, 0.7];
  const excursion = 0.7 + 0.08; // 범위를 0.08 넘음
  const normal = new DebouncedEyeWarning();
  normal.update(excursion, {range, smallEye: false}, 0);
  assert.equal(normal.update(excursion, {range, smallEye: false}, 1000), 'big');
  const small = new DebouncedEyeWarning();
  small.update(excursion, {range, smallEye: true}, 0);
  assert.equal(small.update(excursion, {range, smallEye: true}, 1000), null);
  assert.equal(small.update(excursion, {range, smallEye: true}, 5000), null);
  // 0.12를 넘으면 작은 눈도 경고
  const far = new DebouncedEyeWarning();
  far.update(0.4 - 0.13, {range, smallEye: true}, 0);
  assert.equal(far.update(0.4 - 0.13, {range, smallEye: true}, 900), 'small');
});

test('DebouncedEyeWarning: adaptiveEyeRange 결과를 그대로 넣을 수 있다', () => {
  const info = adaptiveEyeRange(recs([0.3, 0.35, 0.4, 0.45, 0.5], {ear: 0.15}));
  assert.equal(info.smallEye, true);
  const w = new DebouncedEyeWarning();
  w.update(0.9, info, 0);
  assert.equal(w.update(0.9, info, 900), 'big');
});

test('DebouncedEyeWarning: 디바운스 타이밍 0/500/899는 null, 900부터 경고', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  assert.equal(w.update(0.2, range, 0), null);
  assert.equal(w.update(0.2, range, 500), null);
  assert.equal(w.update(0.2, range, 899), null);
  assert.equal(w.update(0.2, range, 900), 'small');
  assert.equal(w.update(0.2, range, 1500), 'small');
  const b = new DebouncedEyeWarning();
  assert.equal(b.update(0.95, range, 1000), null);
  assert.equal(b.update(0.95, range, 1899), null);
  assert.equal(b.update(0.95, range, 1900), 'big');
});

test('DebouncedEyeWarning: 범위로 돌아오면 즉시 해제, 다음 이탈은 holdMs를 다시 센다', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  w.update(0.2, range, 0);
  assert.equal(w.update(0.2, range, 1000), 'small');
  assert.equal(w.update(0.5, range, 1010), null); // 즉시 해제
  assert.equal(w.update(0.2, range, 1020), null); // 다시 시작
  assert.equal(w.update(0.2, range, 1919), null);
  assert.equal(w.update(0.2, range, 1920), 'small');
});

test('DebouncedEyeWarning: big에서 small로 바로 바뀌면 타이머를 다시 시작한다', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  w.update(0.95, range, 0);
  assert.equal(w.update(0.95, range, 900), 'big');
  assert.equal(w.update(0.2, range, 950), null);   // 방향이 바뀌어 새로 시작
  assert.equal(w.update(0.2, range, 1849), null);
  assert.equal(w.update(0.2, range, 1850), 'small');
});

test('DebouncedEyeWarning: 시간이 거꾸로 가면 그 시각부터 다시 센다', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  w.update(0.2, range, 5000);
  assert.equal(w.update(0.2, range, 1000), null);
  assert.equal(w.update(0.2, range, 1899), null);
  assert.equal(w.update(0.2, range, 1900), 'small');
});

test('DebouncedEyeWarning: reset()이 대기 중인 이탈을 지운다', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  w.update(0.2, range, 0);
  w.update(0.2, range, 800);
  w.reset();
  assert.equal(w.update(0.2, range, 900), null); // reset이 없었다면 경고였을 시각
  assert.equal(w.update(0.2, range, 1799), null);
  assert.equal(w.update(0.2, range, 1800), 'small');
  // 경고 중에도 reset하면 해제
  w.reset();
  assert.equal(w.update(0.2, range, 1801), null);
});

test('DebouncedEyeWarning: holdMs와 margin을 바꿀 수 있다', () => {
  const w = new DebouncedEyeWarning({holdMs: 100, normalMargin: 0, smallMargin: 0.5});
  assert.equal(w.update(0.71, [0.4, 0.7], 0), null);
  assert.equal(w.update(0.71, [0.4, 0.7], 100), 'big');
});

test('DebouncedEyeWarning: 값이 없거나 유한하지 않으면 null을 돌려주고 대기 상태를 지운다', () => {
  const range = [0.4, 0.7];
  const w = new DebouncedEyeWarning();
  const invalid = [
    [NaN, range, 0], [Infinity, range, 0], [undefined, range, 0], [0.2, range, NaN], [0.2, range, undefined],
    [0.2, null, 0], [0.2, undefined, 0], [0.2, {}, 0], [0.2, {range: null}, 0], [0.2, [0.4], 0],
    [0.2, [NaN, 0.7], 0], [0.2, {range: [0.4, NaN]}, 0], [0.2, 'abc', 0], [0.2, 5, 0],
  ];
  for (const args of invalid) assert.equal(w.update(...args), null);
  // 유효하지 않은 입력이 끼면 대기 중이던 이탈이 사라진다
  w.update(0.2, range, 0);
  w.update(NaN, range, 500);
  assert.equal(w.update(0.2, range, 900), null);
  assert.equal(w.update(0.2, range, 1800), 'small');
});

// ---------- frameConfidence ----------
const inRange = value => Number.isFinite(value) && value >= 0.2 && value <= 1;

test('frameConfidence: 빈·누락 필드는 중립이라 높은 신뢰도', () => {
  for (const frame of [{}, undefined, null, {poseQuality: 1}, {headYaw: 0.1, headPitch: -0.2}]) {
    const c = frameConfidence(frame);
    assert.ok(inRange(c));
    assert.equal(c, 1);
  }
});

test('frameConfidence: 깨끗한 최신 프레임은 1.0에 가깝다', () => {
  const c = frameConfidence({poseQuality: 1, eyeQuality: 1, openness: 0.8, captureAgeMs: 30, smallEye: false});
  assert.ok(c >= 0.99 && c <= 1);
});

test('frameConfidence: 일부 필드만 있어도 무너지지 않는다', () => {
  assert.ok(frameConfidence({captureAgeMs: 20}) >= 0.99);
  assert.ok(frameConfidence({openness: 0.9}) >= 0.99);
  assert.ok(frameConfidence({poseQuality: 0.9}) >= 0.89);
});

test('frameConfidence: poseQuality가 낮을수록 단조 감소', () => {
  const values = [1, 0.8, 0.6, 0.4].map(q => frameConfidence({poseQuality: q, eyeQuality: 1, openness: 0.8, captureAgeMs: 0}));
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1], values.join());
});

test('frameConfidence: eyeQuality가 낮을수록 단조 감소', () => {
  const values = [1, 0.8, 0.6, 0.4].map(q => frameConfidence({poseQuality: 1, eyeQuality: q, openness: 0.8, captureAgeMs: 0}));
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1], values.join());
});

test('frameConfidence: openness가 낮을수록 단조 감소, 0.75 이상은 1.0', () => {
  assert.equal(frameConfidence({openness: 0.75}), 1);
  assert.equal(frameConfidence({openness: 1.2}), 1);
  const values = [0.75, 0.6, 0.4, 0.2, 0.05].map(o => frameConfidence({openness: o}));
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1], values.join());
  // 가는 눈은 완만하게 깎인다: 닫히기 직전에도 0.5 이상
  assert.ok(frameConfidence({openness: 0.3}) > 0.7);
  assert.ok(frameConfidence({openness: 0}) >= 0.5);
});

test('frameConfidence: captureAgeMs가 클수록 단조 감소, 100ms 이하는 1.0', () => {
  assert.equal(frameConfidence({captureAgeMs: 0}), 1);
  assert.equal(frameConfidence({captureAgeMs: 100}), 1);
  const values = [100, 200, 300, 400, 500].map(age => frameConfidence({captureAgeMs: age}));
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1], values.join());
  // 500ms를 넘어도 더 내려가지 않고 하한 안에 머문다
  assert.equal(frameConfidence({captureAgeMs: 100000}), frameConfidence({captureAgeMs: 500}));
});

test('frameConfidence: 최악·극단·NaN·null 입력도 [0.2, 1.0]을 지킨다(0·NaN 없음)', () => {
  const worst = frameConfidence({poseQuality: 0, eyeQuality: 0, openness: 0, captureAgeMs: 1e9});
  assert.equal(worst, 0.2);
  const frames = [
    {poseQuality: NaN, eyeQuality: NaN, openness: NaN, captureAgeMs: NaN},
    {poseQuality: -5, eyeQuality: -5, openness: -5, captureAgeMs: -5},
    {poseQuality: 99, eyeQuality: 99, openness: 99, captureAgeMs: 0},
    {poseQuality: Infinity, eyeQuality: -Infinity, openness: Infinity, captureAgeMs: Infinity},
    {poseQuality: null, eyeQuality: null, openness: null, captureAgeMs: null},
    {poseQuality: 'x', eyeQuality: {}, openness: [], captureAgeMs: 'old'},
    null, undefined, 5, 'frame', [],
  ];
  for (const frame of frames) assert.ok(inRange(frameConfidence(frame)), JSON.stringify(frame));
});

// ---------- compensateSmallEyePitch ----------
test('compensateSmallEyePitch: 입력 gaze를 바꾸지 않고 새 배열을 돌려준다', () => {
  const gaze = [0.1, -0.2];
  const out = compensateSmallEyePitch(gaze, 0.3, 0.6, 0.1);
  assert.deepEqual(gaze, [0.1, -0.2]);
  assert.notEqual(out, gaze);
  const same = compensateSmallEyePitch(gaze, 0.6, 0.6, 0.1);
  assert.notEqual(same, gaze);
  assert.deepEqual(gaze, [0.1, -0.2]);
});

test('compensateSmallEyePitch: coeff 0 또는 openness === refOpenness면 그대로 복사', () => {
  assert.deepEqual(compensateSmallEyePitch([0.1, -0.2], 0.3, 0.6, 0), [0.1, -0.2]);
  assert.deepEqual(compensateSmallEyePitch([0.1, -0.2], 0.3, 0.6), [0.1, -0.2]); // 기본 coeff는 0
  assert.deepEqual(compensateSmallEyePitch([0.1, -0.2], 0.6, 0.6, 0.1), [0.1, -0.2]);
});

test('compensateSmallEyePitch: 가늘어지면 pitch만 옮기고 yaw는 그대로', () => {
  // delta = (0.6 - 0.3) / 0.6 = 0.5, shift = 0.1 * 0.5 = 0.05
  const out = compensateSmallEyePitch([0.1, -0.2], 0.3, 0.6, 0.1);
  assert.equal(out[0], 0.1);
  near(out[1], -0.15);
  // 부호가 반대인 coeff는 반대 방향
  near(compensateSmallEyePitch([0.1, -0.2], 0.3, 0.6, -0.1)[1], -0.25);
  // 더 가늘수록 더 크게 옮긴다
  const a = compensateSmallEyePitch([0, 0], 0.4, 0.6, 0.1)[1];
  const b = compensateSmallEyePitch([0, 0], 0.2, 0.6, 0.1)[1];
  assert.ok(b > a && a > 0);
  // 기준보다 크게 뜨면 반대 방향
  assert.ok(compensateSmallEyePitch([0, 0], 0.9, 0.6, 0.1)[1] < 0);
});

test('compensateSmallEyePitch: 극단 openness·큰 coeff는 ±0.15로 제한', () => {
  assert.equal(compensateSmallEyePitch([0, 0], 0, 0.6, 100)[1], 0.15);
  assert.equal(compensateSmallEyePitch([0, 0], 0, 0.6, -100)[1], -0.15);
  assert.equal(compensateSmallEyePitch([0, 0.5], 0.3, 0.6, 1e9)[1], 0.65);
  // 극단적으로 크게 뜬 값도 delta가 -1로 잘려 coeff 한도 안
  const wide = compensateSmallEyePitch([0, 0], 1e6, 0.6, 0.1)[1];
  assert.equal(wide, -0.1);
  assert.ok(Math.abs(compensateSmallEyePitch([0, 0], -1e6, 0.6, 0.1)[1]) <= 0.1);
});

test('compensateSmallEyePitch: 유효하지 않은 값은 그대로 복사', () => {
  const gaze = [0.1, -0.2];
  for (const args of [[NaN, 0.6, 0.1], [0.3, NaN, 0.1], [0.3, 0.6, NaN], [0.3, 0, 0.1], [0.3, -1, 0.1], [0.3, 0.6, Infinity], [undefined, 0.6, 0.1]]) {
    const out = compensateSmallEyePitch(gaze, ...args);
    assert.deepEqual(out, [0.1, -0.2]);
    assert.notEqual(out, gaze);
  }
});

test('compensateSmallEyePitch: 잘못된 gaze는 보정하지 않고 방어적으로 돌려준다', () => {
  assert.equal(compensateSmallEyePitch(null, 0.3, 0.6, 0.1), null);
  assert.equal(compensateSmallEyePitch(undefined, 0.3, 0.6, 0.1), undefined);
  assert.deepEqual(compensateSmallEyePitch([NaN, 0.2], 0.3, 0.6, 0.1), [NaN, 0.2]);
  const short = [0.1];
  const out = compensateSmallEyePitch(short, 0.3, 0.6, 0.1);
  assert.deepEqual(out, [0.1]);
  assert.notEqual(out, short);
});
