const {test} = require('node:test');
const assert = require('node:assert/strict');
const {OneEuroFilter, FILTERS, DEFAULT_FILTER, BayesSelector, GAZE_INPUTS, gazeInput, selectGaze, predictFrame, POSE_STEPS, poseSamples, fitPose, fitPoseRecords, posePredict, halfFolds, Blink, MouthClick, NearestSelector, MovingAverage, ExponentialSmoothing, FixationFilter, RateMeter, jitter, sameLayout, fit, predict, distanceToRect, CALIBRATION_POINTS, CALIBRATION_ORDER, calibrationProgress, gazeRecord, medianGaze, fitPoints, eyeRange, eyeSize, suggest, textChange, scrollSpeed, mouthPhase, mouthRing, SETTINGS, SHORTCUTS, MY_WORDS, configure} = require('../extension/core.js');
const frame = (time, closed = false, valid = true) => ({time, closed, valid});

test('ordinary blink does not click', () => {
  const b = new Blink();
  b.update(frame(0), 'a'); b.update(frame(100, true), 'a');
  assert.equal(b.update(frame(250), 'b'), null);
});

test('deliberate 1.6 second closure clicks on reopening', () => {
  const b = new Blink(); b.update(frame(0), 'last');
  for (const time of [100, 400, 700, 1000, 1300, 1600]) b.update(frame(time, true), 'last');
  assert.equal(b.update(frame(1700), 'last'), 'last');
});

test('target freezes at eyelid descent before gaze shifts or eyes fully close', () => {
  const b = new Blink(); b.update(frame(0), 'a');
  b.update({...frame(100), closing: true}, 'a');
  assert.equal(b.active, true);
  b.update({...frame(150), closing: true}, 'wrong');
  b.update(frame(200, true), 'wrong');
  b.update(frame(500, true), null); b.update(frame(800, true), null);
  assert.equal(b.update(frame(900), 'wrong'), 'a');
  assert.equal(b.active, false);
});

test('prolonged squint cannot arm a stale target', () => {
  const b = new Blink(); b.update(frame(0), 'a');
  for (const time of [100, 350, 650]) b.update({...frame(time), closing: true}, 'a');
  b.update(frame(700, true), 'a'); b.update(frame(1000, true), 'a'); b.update(frame(1300, true), 'a');
  assert.equal(b.update(frame(1400), 'a'), null);
  assert.equal(b.result, 'no-target');
});
test('long blink clicks the pre-close target once, with cooldown', () => {
  const b = new Blink(); b.update(frame(0), 'a');
  b.update(frame(100, true), 'a'); b.update(frame(400, true), 'b'); b.update(frame(700, true), 'b');
  assert.equal(b.update(frame(900), 'b'), 'a');
  assert.equal(b.update(frame(1000), 'b'), null);
  b.update(frame(1050, true), 'b'); b.update(frame(1300, true), 'b');
  assert.equal(b.update(frame(1650), 'b'), null);
});
test('face loss, frame gaps, unselected targets and overly long closure cancel clicks', () => {
  for (const scenario of ['lost', 'gap', 'none', 'long']) {
    const b = new Blink(); b.update(frame(0), 'a');
    b.update(frame(100, true), scenario === 'none' ? null : 'a');
    b.update(frame(400, true), 'a');
    if (scenario === 'lost') b.update(frame(500, false, false), 'a');
    if (scenario === 'gap') { assert.equal(b.update(frame(1000), 'a'), null); continue; }
    b.update(frame(700, true), 'a');
    if (scenario === 'long') {
      b.update(frame(1000, true), 'a'); b.update(frame(1300, true), 'a');
      b.update(frame(1600, true), 'a'); b.update(frame(1900, true), 'a');
      assert.equal(b.update(frame(2200), 'a'), null);
    } else assert.equal(b.update(frame(850), 'a'), null);
  }
});
test('affine calibration recovers held-out positions', () => {
  const samples = [];
  for (const x of [.15, .5, .85]) for (const y of [.15, .5, .85]) samples.push({gaze: [x * .4 - .2, y * .3 - .1], target: [x, y]});
  const model = fit(samples), result = predict(model, [.4 * .3 - .2, .3 * .7 - .1]);
  assert.ok(Math.abs(result[0] - .3) < 1e-8 && Math.abs(result[1] - .7) < 1e-8);
  assert.throws(() => fit(samples.map(s => ({...s, gaze: [0, 0]}))));
});
test('distance uses element boundary, not only its center', () => {
  assert.equal(distanceToRect(30, 30, [10, 10, 100, 40]), 0);
  assert.equal(distanceToRect(120, 30, [10, 10, 100, 40]), 10);
});

test('gaze records keep the capture time, not the arrival time', () => {
  // 3000ms에 도착했지만 200ms 전에 찍은 프레임. 점은 1000ms에 나타났다
  assert.deepEqual(gazeRecord({valid: true, gaze: [.1, .2], captureAgeMs: 200}, 3000, 1000), {gaze: [.1, .2], time: 1800});
  assert.equal(gazeRecord({valid: true, closed: true, gaze: [.1, .2]}, 3000, 0), null);
  assert.equal(gazeRecord({valid: true}, 3000, 0), null);
  assert.equal(gazeRecord({valid: true, gaze: [.1, .2], captureAgeMs: 900}, 3000, 0), null);
});

test('calibration visits each of the 9 points twice, forward then backward', () => {
  assert.equal(CALIBRATION_ORDER.length, 18);
  for (const index of CALIBRATION_POINTS.keys()) {
    const steps = CALIBRATION_ORDER.flatMap((value, step) => value === index ? [step] : []);
    // 두 번 본 차례의 평균이 모든 점에서 8.5로 같다
    assert.equal(steps.length, 2);
    assert.equal((steps[0] + steps[1]) / 2, 8.5);
  }
});

test('calibration progress counts finished points and time in the current point', () => {
  const cal = {settle_ms: 800, collect_ms: 600};
  assert.deepEqual(calibrationProgress(0, 0, 18, cal), {fraction: 0, remainingMs: 18 * 1400});
  assert.equal(calibrationProgress(9, 700, 18, cal).fraction, 9.5 / 18);
  // 눈을 감아 점이 길어져도 그 점 몫을 넘지 않는다
  assert.equal(calibrationProgress(17, 5000, 18, cal).fraction, 1);
  assert.equal(calibrationProgress(17, 5000, 18, cal).remainingMs, 0);
});

test('median of a point ignores a stray frame', () => {
  const records = [{gaze: [.1, .2]}, {gaze: [.1, .2]}, {gaze: [.9, -.5]}];
  assert.deepEqual(medianGaze(records), [.1, .2]);
});

// 9개 점을 order 순서로 보며, 차례마다 시선 값이 세로로 0.004씩 밀리는(드리프트) 상황
function driftingPoints(order) {
  const points = CALIBRATION_POINTS.map(target => ({target, medians: []}));
  order.forEach((index, step) => {
    const [x, y] = CALIBRATION_POINTS[index];
    points[index].medians.push([x * .4 - .2, y * .3 - .1 + step * .004]);
  });
  return points;
}

test('round trip turns slow drift into the same shift for every point', () => {
  // 왕복: 드리프트가 모든 점에 똑같이 더해져서 1차 회귀가 정확히 맞는다
  const roundTrip = fitPoints(driftingPoints(CALIBRATION_ORDER));
  assert.ok(roundTrip.crossError < 1e-9);
  // 같은 방향으로 두 바퀴: 늦게 본 점일수록 더 밀려 점 사이 관계가 틀어진다
  const forward = [...CALIBRATION_POINTS.keys()];
  const twice = fitPoints(driftingPoints([...forward, ...forward]));
  assert.ok(twice.crossError > .01);
});

test('point fit averages both passes and uses one pass when the other is missing', () => {
  const points = CALIBRATION_POINTS.map(([x, y]) => ({target: [x, y], medians: [[x * .4 - .2 + .01, y * .3 - .1], [x * .4 - .2 - .01, y * .3 - .1]]}));
  // 한 점은 눈을 감아 한 바퀴만 얻었다
  points[4].medians = [[.5 * .4 - .2, .5 * .3 - .1]];
  const model = fitPoints(points);
  const result = predict(model, [.3 * .4 - .2, .7 * .3 - .1]);
  assert.ok(Math.abs(result[0] - .3) < 1e-8 && Math.abs(result[1] - .7) < 1e-8);
  assert.equal(model.degree, 1);
});

test('spline calibration bends toward curved gaze and smoothing 0 keeps the linear fit', () => {
  // 위아래로 볼수록 좌우 값이 휘는 시선(가장자리에서 1차가 못 맞춘다)
  const points = CALIBRATION_POINTS.map(([x, y]) => ({target: [x, y], medians: [[(x - .5) * .4 + .06 * (2 * y - 1) ** 2, (y - .5) * .3 + .04 * (2 * x - 1) ** 2]]}));
  try {
    configure({calibration: {smoothing: 0}});
    const linear = fitPoints(points);
    assert.equal(linear.weights, undefined);
    configure({calibration: {smoothing: 3}});
    const spline = fitPoints(points);
    assert.equal(spline.smoothing, 3);
    assert.ok(spline.crossError < linear.crossError && spline.error < linear.error);
    // 저장소에 넣었다 꺼낸 모델도 같은 값을 낸다
    const stored = JSON.parse(JSON.stringify(spline));
    assert.deepEqual(predict(stored, points[0].medians[0]), predict(spline, points[0].medians[0]));
    // 평활이 아주 작으면 보정 점을 거의 그대로 지난다
    configure({calibration: {smoothing: 1e-6}});
    const exact = fitPoints(points);
    for (const p of points) assert.ok(Math.hypot(...predict(exact, p.medians[0]).map((v, k) => v - p.target[k])) < 1e-4);
  } finally { configure({calibration: {smoothing: 3}}); }
});

test('saved calibration survives page zoom but not a moved or resized window', () => {
  // 사이트마다 다른 확대(110%): innerWidth 1447 × 1.1 → 실제 1592px로 같다
  assert.ok(sameLayout('1592,777,0,0,1', [Math.round(1447 * 1.1), Math.round(706 * 1.1), 0, 0, 1].join(',')));
  assert.ok(!sameLayout('1592,777,0,0,1', '1500,777,0,0,1'));  // 창 크기가 바뀜
  assert.ok(!sameLayout('1592,777,0,0,1', '1592,777,40,0,1'));  // 창이 옮겨 감
  assert.ok(!sameLayout('1592,777,0,0,1', '1592,777,0,0,2'));   // 핀치 확대
  // 예전 형식(devicePixelRatio를 따로 적던 6칸)은 버리고 새로 보정한다
  assert.ok(!sameLayout('1592,777,0,0,1,1', '1592,777,0,0,1'));
  assert.ok(!sameLayout(undefined, '1592,777,0,0,1'));
});

test('eye size warning uses the openness range seen during calibration', () => {
  // 보정 중 눈 열림 0.80~1.00 (가끔 튄 값 0.3, 1.3은 5~95% 범위 밖이라 무시)
  const range = eyeRange([.3, ...Array.from({length: 98}, (_, i) => .8 + .2 * i / 97), 1.3]);
  assert.ok(Math.abs(range[0] - .8) < .01 && Math.abs(range[1] - 1) < .01);
  assert.equal(eyeSize(.9, range), null);
  assert.equal(eyeSize(.77, range), null);   // 여유(0.05) 안
  assert.equal(eyeSize(.7, range), 'small');
  assert.equal(eyeSize(1.1, range), 'big');
  assert.equal(eyeSize(.5, undefined), null); // 예전 보정에는 범위가 없다
});

test('16-point calibration selects nonlinearity only when held-out points improve', () => {
  const mapping = ([x, y]) => [.5 + .8*x + .25*y*y, .5 + .8*y + .2*x*y];
  const samples = [-.4, -.15, .15, .4].flatMap(x => [-.4, -.15, .15, .4].map(y => ({gaze: [x, y], target: mapping([x, y])})));
  const model = fit(samples);
  assert.equal(model.degree, 2);
  for (const gaze of [[-.25, .1], [.2, -.3], [0, 0]]) {
    assert.ok(Math.hypot(...predict(model, gaze).map((v, k) => v - mapping(gaze)[k])) < .005);
  }
  const linear = fit(samples.map(s => ({gaze: s.gaze, target: s.gaze.map(v => .5 + v)})));
  assert.equal(linear.degree, 1);
});

// NearestSelector: 후보는 GazeDOM.collect처럼 거리순으로 넣는다
const near = (id, distance) => ({id, distance});

test('NearestSelector picks the closest candidate after dwelling', () => {
  const s = new NearestSelector();
  s.update([near('a', 5), near('b', 50)], 0);
  assert.equal(s.update([near('a', 5), near('b', 50)], 300).id, 'a');
});

test('NearestSelector does not select before 0.3 seconds', () => {
  const s = new NearestSelector();
  assert.equal(s.update([near('a', 5)], 0), null);
  assert.equal(s.update([near('a', 5)], 299), null);
});

test('NearestSelector keeps the selection unless the new leader is 30px closer', () => {
  const s = new NearestSelector();
  s.update([near('a', 0)], 0); s.update([near('a', 0)], 300);
  // b가 1등이지만 20px 차이뿐이라 0.3초가 지나도 a를 유지
  s.update([near('b', 0), near('a', 20)], 400);
  assert.equal(s.update([near('b', 0), near('a', 20)], 800).id, 'a');
  // 30px 이상 차이가 나면 b로 바뀜
  assert.equal(s.update([near('b', 0), near('a', 30)], 900).id, 'b');
});

test('MovingAverage averages only the last size points', () => {
  const f = new MovingAverage(3);
  assert.deepEqual(f.update([0, 0]), [0, 0]);
  assert.deepEqual(f.update([3, 6]), [1.5, 3]);
  f.update([6, 12]);
  // [0, 0]은 창 밖으로 밀려나 (3+6+9)/3, (6+12+18)/3
  assert.deepEqual(f.update([9, 18]), [6, 12]);
});

test('ExponentialSmoothing mixes new and previous values by alpha', () => {
  const f = new ExponentialSmoothing(0.45);
  assert.deepEqual(f.update([100, 0]), [100, 0]);
  const [x, y] = f.update([200, 100]);
  assert.ok(Math.abs(x - 145) < 1e-9 && Math.abs(y - 45) < 1e-9);
});

test('filters forget old points after reset', () => {
  const average = new MovingAverage(5), smooth = new ExponentialSmoothing(0.45);
  average.update([100, 100]); smooth.update([100, 100]);
  average.reset(); smooth.reset();
  assert.deepEqual(average.update([10, 20]), [10, 20]);
  assert.deepEqual(smooth.update([10, 20]), [10, 20]);
});

test('FixationFilter averages a fixation and ignores one stray point', () => {
  const f = new FixationFilter(120, 3, 30);
  f.update([100, 100]);
  f.update([140, 100]);
  // 한 번 멀리 튄 점은 무시하고 기존 응시 평균을 유지한다
  assert.deepEqual(f.update([600, 100]), [120, 100]);
  assert.deepEqual(f.update([120, 100]), [120, 100]);
});

test('FixationFilter jumps after 3 nearby far points, not after scattered noise', () => {
  const f = new FixationFilter(120, 3, 30);
  f.update([100, 100]);
  // 서로 먼 방향으로 튄 점 3개는 시선 이동이 아니다
  f.update([600, 100]);
  f.update([100, 600]);
  assert.deepEqual(f.update([-400, 100]), [100, 100]);
  // 같은 곳에 3번 연속 오면 바로 새 위치로 옮긴다
  f.update([800, 500]);
  f.update([820, 500]);
  assert.deepEqual(f.update([840, 500]), [820, 500]);
});

test('FixationFilter keeps only the last maxPoints points', () => {
  const f = new FixationFilter(120, 3, 2);
  f.update([0, 0]);
  f.update([10, 0]);
  assert.deepEqual(f.update([20, 0]), [15, 0]);
  f.reset();
  assert.deepEqual(f.update([500, 500]), [500, 500]);
});

test('jitter is the standard deviation of points in pixels', () => {
  assert.equal(jitter([[5, 5]]), 0);
  assert.equal(jitter([[0, 0], [6, 8]]), 5);
});

// MouthClick: 0.1초마다 프레임이 오고, open초 동안 벌렸다가 다문다
function mouthClick(openSeconds) {
  const m = new MouthClick();
  m.update({valid: true, mouthOpen: false, time: 0}, 'a');
  for (let time = 100; time <= 100 + openSeconds * 1000; time += 100) m.update({valid: true, mouthOpen: true, time}, 'a');
  return {m, clicked: m.update({valid: true, mouthOpen: false, time: 200 + openSeconds * 1000}, 'b')};
}

test('MouthClick ignores a 0.2 second opening like speech', () => {
  const {m, clicked} = mouthClick(0.2);
  assert.equal(clicked, null);
  assert.equal(m.result, 'short');
});

test('MouthClick clicks the target fixed when the mouth opened after 1 second', () => {
  const {m, clicked} = mouthClick(1);
  assert.equal(clicked, 'a');
  // 0.8초 쿨다운 안에 다시 벌렸다 다물어도 클릭하지 않는다
  for (let time = 1300; time <= 1900; time += 100) m.update({valid: true, mouthOpen: true, time}, 'a');
  assert.equal(m.update({valid: true, mouthOpen: false, time: 1950}, 'a'), null);
  assert.equal(m.result, 'cooldown');
});

test('MouthClick cancels an opening longer than 2 seconds', () => {
  const {m, clicked} = mouthClick(2.5);
  assert.equal(clicked, null);
  assert.equal(m.result, 'long');
});

test('long mouth opening reports long even without a target (opens the menu)', () => {
  const m = new MouthClick();
  m.update({valid: true, mouthOpen: false, time: 0}, null);
  for (let time = 100; time <= 2600; time += 100) m.update({valid: true, mouthOpen: true, time}, null);
  assert.equal(m.update({valid: true, mouthOpen: false, time: 2700}, null), null);
  assert.equal(m.result, 'long');
});

test('mouthPhase tells what closing the mouth would do now', () => {
  assert.equal(mouthPhase(300), 'wait');
  assert.equal(mouthPhase(500), 'click');
  assert.equal(mouthPhase(2000), 'click');
  assert.equal(mouthPhase(2100), 'menu');
});

test('configure takes config.toml values of the right type and click timing follows them', () => {
  const saved = structuredClone(SETTINGS);
  try {
    configure({click: {mouth_min_ms: 300, mouth_max_ms: '9', mode: 'eyes'}, select: {dwell_ms: NaN}, unknown: {x: 1}});
    assert.equal(SETTINGS.click.mouth_min_ms, 300);
    assert.equal(SETTINGS.click.mouth_max_ms, 2000); // 글자로 온 숫자는 받지 않는다
    assert.equal(SETTINGS.click.mode, 'eyes');
    assert.equal(SETTINGS.select.dwell_ms, 300);
    assert.equal(mouthPhase(350), 'click');
  } finally { configure(saved); }
  assert.equal(mouthPhase(350), 'wait');
});

test('shortcuts keep config order, accept only http(s) and at most 9', () => {
  configure({shortcuts: {'네이버': 'https://www.naver.com', '나쁜': 'javascript:alert(1)', '숫자': 3, a: 'http://a', b: 'http://b', c: 'http://c', d: 'http://d', e: 'http://e', f: 'http://f', g: 'http://g', h: 'http://h', i: 'http://i'}});
  assert.deepEqual(SHORTCUTS.map(([name]) => name), ['네이버', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  configure({shortcuts: {}});
  assert.equal(SHORTCUTS.length, 0);
});

test('my words from the server replace the old list and are suggested like other words, without duplicates', () => {
  configure({words: ['학교 축제', ' 학교 ', '', 3]});
  assert.deepEqual(MY_WORDS, ['학교 축제', '학교']);
  const entries = ['학교', '학생', ...MY_WORDS].map(word => ({word, key: word}));
  assert.deepEqual(suggest(entries, '학', '학'), ['학교', '학생', '학교 축제']);
  configure({words: []});
  assert.equal(MY_WORDS.length, 0);
});

test('mouthRing: one turn is 1.25 x menu time, so grey/click/menu parts are all visible', () => {
  assert.deepEqual(mouthRing(0), {fill: 0, click: 72, menu: 288});
  assert.equal(mouthRing(1250).fill, 180);
  assert.equal(mouthRing(9000).fill, 360);
});

test('suggest matches by jamo prefix, typed syllables first, and skips the exact word', () => {
  const entries = [['하고', 'ㅎㅏㄱㅗ'], ['학교', 'ㅎㅏㄱㄱㅛ'], ['학', 'ㅎㅏㄱ'], ['하나', 'ㅎㅏㄴㅏ'], ['you', 'you']].map(([word, key]) => ({word, key}));
  assert.deepEqual(suggest(entries, 'ㅎㅏㄱ', '학'), ['학교', '하고']); // '학'으로 시작하는 단어가 먼저
  assert.deepEqual(suggest(entries, 'ㅎ', 'ㅎ', 2), ['하고', '학교']);
  assert.deepEqual(suggest(entries, '', ''), []);
  assert.deepEqual(suggest(entries, 'yo', 'yo'), ['you']);
});

test('textChange removes only the changed tail of the composing text', () => {
  assert.deepEqual(textChange('', 'ㅇ'), {remove: 0, insert: 'ㅇ'});
  assert.deepEqual(textChange('ㅇ', '아'), {remove: 1, insert: '아'});
  assert.deepEqual(textChange('안', '아나'), {remove: 1, insert: '아나'});
  assert.deepEqual(textChange('안녕', '안녀'), {remove: 1, insert: '녀'});
  assert.deepEqual(textChange('hel', 'hello '), {remove: 0, insert: 'lo '});
});

test('scrollSpeed is zero in the middle and faster toward the edges', () => {
  assert.equal(scrollSpeed(.5), 0);
  assert.ok(scrollSpeed(.2) < 0 && scrollSpeed(.8) > 0);
  assert.ok(scrollSpeed(0) < scrollSpeed(.2));
  assert.equal(scrollSpeed(-.1), scrollSpeed(0)); // 화면 밖은 최고 속도로 자른다
  assert.equal(scrollSpeed(1), -scrollSpeed(0));
});

test('rate meter counts events per second over its window and decays to zero', () => {
  const rate = new RateMeter(2000);
  assert.equal(rate.value(0), 0);
  for (let t = 0; t <= 1000; t += 100) rate.add(t);
  assert.equal(rate.value(1000), 10);
  // 오래된 것은 창 밖으로 빠진다: 3000ms에는 1000ms 하나만 남아 0
  assert.equal(rate.value(3000), 0);
});

test('selectGaze swaps in the chosen gaze input and keeps the normalized one', () => {
  const frame = {valid: true, gaze: [.1, .2], gazeCamera: [.3, .4], gazePlane: [12, -30]};
  assert.deepEqual(selectGaze(frame, 'plane').gaze, [12, -30]);
  assert.deepEqual(selectGaze(frame, 'plane').gazeNormalized, [.1, .2]);
  assert.deepEqual(selectGaze(frame, 'camera').gaze, [.3, .4]);
  assert.equal(selectGaze(frame, 'normalized'), frame);
  // 고른 입력이 없으면(시선이 화면 쪽을 안 볼 때) 이번 프레임은 시선 없음으로 본다
  assert.equal(selectGaze({valid: true, gaze: [.1, .2]}, 'plane').gaze, undefined);
  assert.equal(selectGaze({valid: true}, 'plane').gaze, undefined);
});

test('gazeInput falls back to normalized for an unknown setting', () => {
  const saved = SETTINGS.calibration.gaze_input;
  SETTINGS.calibration.gaze_input = 'plane';
  assert.equal(gazeInput(), 'plane');
  SETTINGS.calibration.gaze_input = 'wrong';
  assert.equal(gazeInput(), 'normalized');
  SETTINGS.calibration.gaze_input = saved;
  assert.deepEqual(Object.keys(GAZE_INPUTS), ['normalized', 'camera', 'plane']);
});

const seen = (id, distance) => ({id, distance, rect: [0, 0, 20, 20]});

test('BayesSelector picks the element looked at after enough evidence', () => {
  const selector = new BayesSelector();
  assert.equal(selector.update([seen('a', 0), seen('b', 40)], 0), null);
  let chosen = null;
  for (let t = 110; t <= 440; t += 110) chosen = selector.update([seen('a', 0), seen('b', 40)], t);
  assert.equal(chosen.id, 'a');
});

test('BayesSelector does not jump on one noisy frame between small neighbours', () => {
  const selector = new BayesSelector();
  let t = 0;
  for (; t < 1000; t += 110) selector.update([seen('a', 5), seen('b', 30)], t);
  // 떨림으로 한 프레임만 b가 더 가깝다: 가까운 순(머무름 50ms)이면 바뀔 수 있지만 쌓인 증거는 a가 크다
  assert.equal(selector.update([seen('b', 5), seen('a', 30)], t).id, 'a');
  // 계속 b를 보면 따라간다
  let chosen;
  for (t += 110; t < 2500; t += 110) chosen = selector.update([seen('b', 5), seen('a', 30)], t);
  assert.equal(chosen.id, 'b');
});

test('BayesSelector keeps nothing selected while looking at empty space', () => {
  const selector = new BayesSelector();
  let chosen = null;
  for (let t = 0; t < 1000; t += 110) chosen = selector.update([seen('far', 150)], t, 30);
  assert.equal(chosen, null);
});

test('BayesSelector waits among equally close elements and drops vanished ones', () => {
  const selector = new BayesSelector();
  let chosen = null;
  for (let t = 0; t < 1000; t += 110) chosen = selector.update([seen('a', 10), seen('b', 10), seen('c', 10)], t);
  assert.equal(chosen, null);
  for (let t = 1000; t < 2000; t += 110) chosen = selector.update([seen('a', 0), seen('b', 60)], t);
  assert.equal(chosen.id, 'a');
  assert.equal(selector.update([seen('b', 60)], 2100), null);
});

test('weighted FixationFilter leans toward recent points inside a fixation', () => {
  const plain = new FixationFilter(120, 3, 15), weighted = new FixationFilter(120, 3, 15, true);
  for (const x of [0, 0, 0, 0, 30, 30]) { plain.update([x, 0]); weighted.update([x, 0]); }
  // 응시 안에서 30px 옮겼다: 가중 평균이 더 가까이 따라간다
  assert.equal(plain.update([30, 0])[0], 90 / 7 + 0);
  assert.ok(weighted.update([30, 0])[0] > 18);
  // 멀리 뛰는 것은 둘 다 3개 만에 따라간다
  for (const f of [plain, weighted]) { f.update([500, 0]); f.update([500, 0]); assert.equal(f.update([500, 0])[0], 500); }
});

test('OneEuroFilter smooths small jitter but follows a fast move', () => {
  const filter = new OneEuroFilter();
  let out;
  for (let i = 0; i < 20; i++) out = filter.update([i % 2 ? 10 : -10, 0], i * 110);
  assert.ok(Math.abs(out[0]) < 5, `jitter left ${out[0]}`);
  for (let i = 20; i < 26; i++) out = filter.update([800, 0], i * 110);
  assert.ok(out[0] > 600, `lag ${out[0]}`);
  filter.reset();
  assert.deepEqual(filter.update([3, 4]), [3, 4]);
});

test('filter list starts at the fixation filter and every entry can be made', () => {
  assert.equal(FILTERS[DEFAULT_FILTER].name, '응시 고정(120px)');
  for (const choice of FILTERS) { const f = choice.create(); if (f) assert.equal(f.update([1, 2], 0).length, 2); }
});

// ── measure.js: 효과 비교 화면의 계산 ──
const measure = require('../extension/measure.js');
// 합성 보정 기록: plane은 목표에 비례(잡음 작음), normalized는 바퀴마다 통째로 밀린다(머리가 움직인 것처럼)
function syntheticLog(seed = 1) {
  let state = seed;
  const noise = () => { state = (state * 16807) % 2147483647; return (state / 2147483647 - .5) * .004; };
  const records = [];
  CALIBRATION_ORDER.forEach((point, step) => {
    const [tx, ty] = CALIBRATION_POINTS[point], shift = step < 9 ? 0 : .05;
    for (let i = 0; i < 6; i++) {
      const plane = [tx * 300 + noise() * 100, ty * 200 + noise() * 100];
      const camera = [tx * .4 + noise(), ty * .3 + noise()];
      const normalized = [tx * .4 + shift + noise(), ty * .3 + shift + noise()];
      records.push({gaze: plane, time: step * 1000 + i * 110, point, step, inputs: {normalized, camera, plane}});
    }
  });
  const points = CALIBRATION_POINTS.map((target, index) => {
    const values = records.filter(r => r.point === index);
    return {target, medians: [0, 1].map(round => [0, 1].map(k => measure.median(values.filter(r => (r.step < 9 ? 0 : 1) === round).map(r => r.gaze[k]))))};
  });
  return {screen: [1600, 900], gazeInput: 'plane', points, records};
}
const DEFAULT_CURRENT = {gaze_input: 'normalized', model: 'pose', select_method: 'nearest', filter: FILTERS[DEFAULT_FILTER].name};

test('measure recommends the gaze input that holds up between rounds', () => {
  const logs = [1, 2, 3].map(syntheticLog);
  const sections = measure.report(logs, [], DEFAULT_CURRENT);
  const inputs = sections.find(s => s.id === 'inputs');
  assert.equal(inputs.enough, true);
  assert.equal(inputs.result.metric, 'between');
  const row = kind => inputs.result.rows.find(r => r.kind === kind);
  assert.ok(row('normalized').between > row('plane').between);
  assert.notEqual(inputs.choice?.gaze_input, 'normalized');
  assert.ok(inputs.choice);
});

test('measure waits for enough records before recommending', () => {
  const sections = measure.report([syntheticLog(4)], [], DEFAULT_CURRENT);
  for (const section of sections) {
    assert.equal(section.enough, false);
    assert.equal(section.choice, null);
    assert.match(section.need, /더/);
  }
});

test('measure keeps the current setting when it is already best', () => {
  const logs = [1, 2, 3].map(syntheticLog);
  const first = measure.report(logs, [], DEFAULT_CURRENT).find(s => s.id === 'inputs');
  const sections = measure.report(logs, [], {...DEFAULT_CURRENT, gaze_input: first.choice.gaze_input});
  assert.equal(sections.find(s => s.id === 'inputs').choice, null);
});

test('measure compares selectors and filters on the same records', () => {
  const logs = [1, 2, 3].map(syntheticLog);
  const selectors = measure.compareSelectors(logs);
  assert.equal(selectors.logs, 3);
  assert.deepEqual(selectors.rows.map(r => r.method), ['nearest', 'bayes']);
  const filters = measure.compareFilters(logs);
  assert.equal(filters.rows.length, FILTERS.length);
  const off = filters.rows.find(r => r.name === '끔');
  assert.ok(filters.rows.some(r => r.jitter < off.jitter));
});

test('measure skips broken lines', () => {
  assert.deepEqual(measure.parseLines('{"a":1}\nnot json\n\n{"b":2}'), [{a: 1}, {b: 2}]);
});

// ── 자세 보정 모델 (가상 사용자: scripts/simulate_pose.cjs) ──
const sim = require('../scripts/simulate_pose.cjs');
const pixelsOff = (p, target) => p ? Math.hypot((p[0] - target[0]) * 1920, (p[1] - target[1]) * 1080) : 2000;
const middle = values => [...values].sort((a, b) => a - b)[values.length >> 1];

test('click calibration is gone: no click refit, no click offset', () => {
  const core = require('../extension/core.js');
  for (const name of ['clickSample', 'refitWithClicks', 'correctDrift']) assert.equal(core[name], undefined);
  for (const key of ['click_refit', 'click_samples', 'click_max_px', 'click_guard']) assert.equal(key in SETTINGS.calibration, false);
  assert.equal(SETTINGS.calibration.model, 'pose');
});

test('poseSamples makes one sample per 9-point step and chunks of the pose round', () => {
  const log = sim.calibrationLog(sim.makeUser());
  const samples = poseSamples(log);
  const nine = samples.filter(s => s.group[0] === 'p'), moved = samples.filter(s => s.group[0] === 'm');
  assert.equal(nine.length, CALIBRATION_ORDER.length);
  assert.equal(new Set(moved.map(s => s.group)).size, POSE_STEPS.length);
  // 자세 바꾸기 표본의 목표는 그 차례의 점, 조각은 번갈아 두 묶음
  for (const s of moved) assert.deepEqual(s.target, POSE_STEPS[Number(s.group.slice(1))].point);
  assert.deepEqual(halfFolds(samples).map(f => f.length > 0), [true, true]);
  // 정규화 회전이 없는 옛 기록은 표본이 되지 않는다
  assert.equal(poseSamples(log.map(({rotation, ...r}) => r)).length, 0);
});

test('pose model keeps accuracy when head pose, distance and eye openness change', () => {
  const user = sim.makeUser();
  const log = sim.calibrationLog(user);
  const nineOnly = fitPoseRecords(log.filter(r => !Number.isInteger(r.pose)));
  const full = fitPoseRecords(log);
  assert.ok(Number.isFinite(full.crossError) && full.crossError < .1);
  const scene = sim.SCENES['모두 섞음'];
  const errors = {nine: [], full: []};
  for (let i = 0; i < 80; i++) {
    const target = [.1 + .8 * ((i * 37) % 80) / 80, .1 + .8 * ((i * 53) % 80) / 80];
    const pose = {...user.rest, yaw: 0, pitch: 0, roll: 0, ...scene(user)};
    const frame = sim.frameFor(user, pose, target, .5);
    errors.nine.push(pixelsOff(predictFrame(nineOnly, frame), target));
    errors.full.push(pixelsOff(predictFrame(full, frame), target));
  }
  assert.ok(middle(errors.full) < middle(errors.nine) * .7, `${middle(errors.full)} vs ${middle(errors.nine)}`);
});

test('pose model does not stretch corrections past what calibration saw', () => {
  const user = sim.makeUser();
  const model = fitPoseRecords(sim.calibrationLog(user));
  const frame = sim.frameFor(user, {...user.rest, yaw: 0, pitch: 0, roll: 0}, [.5, .5], 0);
  const [low, high] = model.featureRange[0];
  // 눈 뜬 정도가 본 범위 밖이면 범위 끝 값과 같은 예측
  assert.deepEqual(predictFrame(model, {...frame, openness: high + 1}), predictFrame(model, {...frame, openness: high}));
  assert.deepEqual(predictFrame(model, {...frame, openness: low - 1}), predictFrame(model, {...frame, openness: low}));
  // 머리 값이 없는 프레임은 예측하지 않는다
  assert.equal(predictFrame(model, {...frame, normRotation: undefined}), null);
});

test('measure compares the plain and pose models on the pose round and on clicks', () => {
  const logs = [1, 2].map(calibratedAt => {
    const user = sim.makeUser();
    const records = sim.calibrationLog(user);
    const clicks = Array.from({length: 20}, (_, i) => {
      const target = [.15 + .7 * ((i * 37) % 20) / 20, .15 + .7 * ((i * 53) % 20) / 20];
      const pose = {...user.rest, yaw: (i % 5 - 2) * 8, pitch: (i % 3 - 1) * 8, roll: 0, openness: .5 + (i % 4) * .15};
      const f = sim.frameFor(user, pose, target, .5);
      return {calibratedAt, gazeInput: 'plane', screen: [1920, 1080], rect: [target[0] * 1920 - 20, target[1] * 1080 - 15, 40, 30],
        input: f.gazePlane, inputs: {normalized: f.gazeNormalized, plane: f.gazePlane}, face: f.faceCenter, eye: f.eyeCenter,
        rotation: f.normRotation, openness: f.openness, head: [f.headRoll, f.headDistance, f.headPitch, f.headYaw]};
    });
    return {log: {screen: [1920, 1080], calibratedAt, points: [], records}, clicks};
  });
  const calibrations = logs.map(l => l.log), clicks = logs.flatMap(l => l.clicks);
  const poses = measure.comparePose(calibrations, 'plane');
  assert.equal(poses.logs, 2);
  assert.ok(poses.moved.pose < poses.moved.plain, JSON.stringify(poses));
  const used = measure.compareClicks(calibrations, clicks, 'plane');
  assert.equal(used.clicks, 40);
  assert.ok(used.pose < used.plain, JSON.stringify(used));
  // 예전 방식을 쓰고 있으면 자세 보정 모델을 추천한다
  const section = measure.report(calibrations, clicks, {...DEFAULT_CURRENT, gaze_input: 'plane', model: 'plain'}).find(s => s.id === 'pose');
  assert.equal(section.enough, true);
  assert.deepEqual(section.choice, {model: 'pose'});
});

test('guide figure: ink lines only, every move drawn, and nothing jumps between frames', () => {
  const G = require('../extension/guide.js');
  // 보정 시작 전('look')과 자세 바꾸기 모든 차례에 그림이 있다
  for (const move of ['look', ...POSE_STEPS.map(step => step.move)]) assert.ok(G.MOVES.includes(move), move);
  assert.equal(G.INK, '#141413');
  assert.doesNotMatch(G.svgOpen, /fill=|stroke=|<text|<image/);
  const nearest = (p, line) => Math.min(...line.map(q => Math.hypot(p[0] - q[0], p[1] - q[1])));
  for (const move of G.MOVES) {
    // 경로는 숫자와 경로 명령만(색·글자 없음), NaN 없음
    for (const {d} of G.guidePaths(move, 1234)) assert.match(d, /^(|[MQZa0-9. \-]+)$/, move);
    // 미끄러지듯: 초당 60장으로 6초 동안, 어느 선의 어느 점도 한 장 사이에 3px(그림 폭 240 기준) 넘게 뛰지 않는다.
    // 눈 깜빡임만 원래 빠른 동작이라 5px까지(그래도 0.22초에 걸쳐 이어진다)
    let prev = null, worst = 0, blink = 0;
    for (let f = 0; f < 360; f++) {
      const figure = new Map(G.guideFigure(move, f / 60).strokes.map(s => [s.id, s]));
      if (prev) for (const [id, stroke] of figure) {
        const before = prev.get(id);
        if (!before) continue;
        if (id === 'head') { for (const p of stroke.points) worst = Math.max(worst, nearest(p, before.points)); continue; }
        stroke.points.forEach((p, i) => { const d = Math.hypot(p[0] - before.points[i][0], p[1] - before.points[i][1]);
          if (id.startsWith('eye')) blink = Math.max(blink, d); else worst = Math.max(worst, d); });
      }
      prev = figure;
    }
    assert.ok(worst < 3 && blink < 5, `${move} ${worst} ${blink}`);
    // 움직임 줄이기: 시간이 흘러도 같은 그림
    assert.deepEqual(G.guidePaths(move, 0, {reduced: true}), G.guidePaths(move, 5000, {reduced: true}));
  }
  // 펜으로 그려지듯 나타나고 지워진다
  assert.ok(G.guidePaths('turn', 0, {shownMs: 0}).every(p => p.d === ''));
  assert.ok(G.guidePaths('turn', 3000, {shownMs: 3000}).every(p => p.d !== ''));
  assert.ok(G.guidePaths('turn', 3000, {shownMs: 3000, hiddenMs: G.GUIDE_ERASE_MS + 1}).every(p => p.d === ''));
  // 고개를 돌리면 동그란 머리 위로 입이 옆으로 미끄러진다
  const mouthX = t => { const f = G.guideFigure('turn', t); return {x: f.strokes.find(s => s.id === 'mouth').points[3][0], pose: f.pose}; };
  const a = mouthX(0), b = mouthX(1.4);
  assert.ok(a.pose.yaw < -20 && b.pose.yaw > 20);
  assert.ok(b.x - a.x > 15, `${a.x} ${b.x}`);
  // 눈은 뜨면 세로로 길고, 찡그리면 납작한 호가 된다
  const eyeShape = (move, t) => { const p = G.guideFigure(move, t).strokes.find(s => s.id === 'eye1').points, ys = p.map(q => q[1]);
    return Math.max(...ys) - Math.min(...ys); };
  const squints = Array.from({length: 28}, (_, i) => eyeShape('squint', i / 10));
  assert.ok(eyeShape('look', .5) > 8 && Math.min(...squints) < 4, `${eyeShape('look', .5)} ${Math.min(...squints)}`);
  // 사람처럼 끝에서 잠깐 머문다: 끝 근처(|v| > 0.95)에 있는 시간이 단순 사인보다 길다
  const hold = range => Array.from({length: 2800}, (_, i) => Math.abs(range(i / 1000)) > .95).filter(Boolean).length;
  assert.ok(hold(t => G.swing(t)) > 1.5 * hold(t => Math.sin(t * 2 * Math.PI / 2.8)));
  assert.ok(SETTINGS.calibration.intro_ms > 0 && SETTINGS.calibration.preview_ms > 0);
});
