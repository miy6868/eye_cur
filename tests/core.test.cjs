const {test} = require('node:test');
const assert = require('node:assert/strict');
const {OneEuroFilter, FILTERS, DEFAULT_FILTER, BayesSelector, GAZE_INPUTS, gazeInput, selectGaze, clickSample, refitWithClicks, Blink, MouthClick, NoClick, NearestSelector, MovingAverage, ExponentialSmoothing, FixationFilter, RateMeter, jitter, sameLayout, fit, predict, distanceToRect, CALIBRATION_POINTS, CALIBRATION_ORDER, gazeRecord, medianGaze, fitPoints, correctDrift, eyeRange, eyeSize, suggest, textChange, scrollSpeed, mouthPhase, mouthRing, SETTINGS, SHORTCUTS, MY_WORDS, configure} = require('../extension/core.js');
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

test('a click moves the offset halfway toward the clicked element center', () => {
  // 요소 가운데 (500, 300), 예측 (460, 360): 가로 +40px, 세로 -60px 차이의 절반만큼
  const offset = correctDrift(undefined, [460, 360], [450, 280, 100, 40], [1000, 600]);
  assert.ok(Math.abs(offset[0] - .02) < 1e-9 && Math.abs(offset[1] + .05) < 1e-9);
  // 이어서 다시 고치면 기존 오프셋에 더해진다
  assert.ok(Math.abs(correctDrift(offset, [460, 360], [450, 280, 100, 40], [1000, 600])[0] - .04) < 1e-9);
  // 가로로 긴 링크(300px)는 어디를 봤는지 몰라 가로는 그대로, 세로만 고친다
  const wide = correctDrift([0, 0], [460, 360], [350, 280, 300, 40], [1000, 600]);
  assert.equal(wide[0], 0);
  assert.ok(Math.abs(wide[1] + .05) < 1e-9);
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

test('NoClick ignores a long open mouth and closed eyes', () => {
  assert.equal(SETTINGS.click.enabled, true);
  const clicker = new NoClick();
  for (let time = 0; time < 6000; time += 100) {
    const open = time % 3000 < 2500;
    assert.equal(clicker.update({valid: true, mouthOpen: open, closed: open, closing: open, eyesReady: true, time}, 'a'), null);
    assert.equal(clicker.active, false); assert.equal(clicker.result, null);
  }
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
  assert.deepEqual(Object.keys(GAZE_INPUTS), ['normalized', 'camera', 'plane', 'eye_plane', 'pose']);
});

// 9점 보정 뒤 시선 값이 통째로 밀린 상황: 클릭 표본이 밀린 만큼을 배운다
function driftFixture() {
  const map = ([x, y]) => [x * .6 - .3, y * .4 - .2];
  const points = CALIBRATION_POINTS.map(target => ({target, medians: [map(target)]}));
  const model = fitPoints(points);
  const shifted = target => map(target).map((v, k) => v + [.04, -.03][k]);
  return {model, shifted};
}

test('clickSample uses the element center and skips large elements', () => {
  assert.deepEqual(clickSample([.1, .2], [90, 40, 20, 20], [1000, 500]).target, [.1, .1]);
  assert.equal(clickSample([.1, .2], [0, 0, 600, 20], [1000, 500]), null);
  assert.equal(clickSample(null, [90, 40, 20, 20], [1000, 500]), null);
});

test('click refit learns a drift the 9-point calibration did not see', () => {
  const {model, shifted} = driftFixture();
  const targets = [[.3, .3], [.7, .3], [.5, .6], [.2, .8], [.8, .8], [.4, .2], [.6, .7], [.3, .5]];
  const clicks = targets.map(target => ({gaze: shifted(target), target}));
  const {model: next, accepted} = refitWithClicks(model, clicks);
  assert.equal(accepted, true);
  const error = m => Math.hypot(...predict(m, shifted([.55, .45])).map((v, k) => v - [.55, .45][k]));
  assert.ok(error(next) < error(model) / 2, `${error(next)} vs ${error(model)}`);
  // 보정 방식·저장된 9점 표본은 그대로, 맞춘 값만 바뀐다
  assert.equal(next.samples, model.samples);
  assert.equal(next.clicks.length, clicks.length);
});

test('click refit falls back to the 9-point model when clicks contradict it', () => {
  const {model} = driftFixture();
  // 엉뚱한 곳을 보며 누른 클릭들: 9점을 크게 틀리게 만들면 받아들이지 않는다
  const clicks = [[.1, .1], [.9, .9], [.9, .1], [.1, .9], [.5, .5]].map(target => ({gaze: [.3 - target[0] * .6, .2 - target[1] * .4], target}));
  const result = refitWithClicks(model, clicks);
  assert.equal(result.accepted, false);
  assert.ok(result.after > result.before);
  assert.deepEqual(predict(result.model, [0, 0]), predict(model, [0, 0]));
});

test('click refit keeps only the last click_samples clicks', () => {
  const {model, shifted} = driftFixture();
  const saved = SETTINGS.calibration.click_samples;
  SETTINGS.calibration.click_samples = 3;
  const clicks = [[.3, .3], [.7, .3], [.5, .6], [.2, .8], [.8, .8]].map(target => ({gaze: shifted(target), target}));
  assert.equal(refitWithClicks(model, clicks).model.clicks.length, 3);
  SETTINGS.calibration.click_samples = 0;
  assert.equal(refitWithClicks(model, clicks).model.clicks.length, 0);
  SETTINGS.calibration.click_samples = saved;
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

test('filter list starts at One Euro and every entry can be made', () => {
  assert.equal(FILTERS[DEFAULT_FILTER].name, 'One Euro');
  for (const choice of FILTERS) { const f = choice.create(); if (f) assert.equal(f.update([1, 2], 0).length, 2); }
});

// ── 자세 모델·빠른 보정 통합 ──
const core = require('../extension/core.js');
const PoseMod = require('../extension/pose_model.js');
const FastCal = require('../extension/fast_cal.js');
const PoseFilterMod = require('../extension/pose_filter.js');
const SmallEye = require('../extension/small_eye.js');

// gaze_input을 잠시 바꿔 본다
function withGazeInput(value, run) {
  const saved = SETTINGS.calibration.gaze_input;
  SETTINGS.calibration.gaze_input = value;
  try { return run(); } finally { SETTINGS.calibration.gaze_input = saved; }
}

test('calibrationOrder gives the 9-step fast order by default and the 18-step order in standard mode', () => {
  assert.equal(SETTINGS.calibration.mode, 'fast');
  assert.deepEqual(core.calibrationOrder(), FastCal.FAST_CALIBRATION_ORDER);
  assert.equal(core.calibrationOrder(), core.FAST_CALIBRATION_ORDER);
  assert.equal(core.calibrationOrder().length, 9);
  assert.equal(core.calibrationOrder({mode: 'standard'}), CALIBRATION_ORDER);
  assert.equal(core.calibrationOrder({mode: 'bogus'}), CALIBRATION_ORDER);
  // 9점과 18단계 순서 상수는 그대로다
  assert.equal(CALIBRATION_POINTS.length, 9);
  assert.equal(CALIBRATION_ORDER.length, 18);
  // 서버 settings로 모드를 바꾼다
  const saved = SETTINGS.calibration.mode;
  try {
    configure({calibration: {mode: 'standard'}});
    assert.equal(core.calibrationOrder(), CALIBRATION_ORDER);
    configure({calibration: {mode: 'fast'}});
    assert.equal(core.calibrationOrder().length, 9);
  } finally { SETTINGS.calibration.mode = saved; }
});

test('fast calibration keys come from the server settings only when they have the right type', () => {
  const saved = structuredClone(SETTINGS.calibration);
  try {
    configure({calibration: {bottom_settle_ms: 600, min_collect_ms: '9', lock_records: 5, lock_mad_rad: .03, lock_mad_mm: 30}});
    assert.equal(SETTINGS.calibration.bottom_settle_ms, 600);
    assert.equal(SETTINGS.calibration.min_collect_ms, saved.min_collect_ms);
    assert.equal(SETTINGS.calibration.lock_records, 5);
    assert.equal(SETTINGS.calibration.lock_mad_rad, .03);
    assert.equal(SETTINGS.calibration.lock_mad_mm, 30);
  } finally { configure({calibration: saved}); }
  assert.equal(SETTINGS.calibration.lock_records, 6);
  // 빠른 보정이 쓰는 모든 키를 SETTINGS가 갖고 있다: 이름이 어긋나면 서버 값이 무시된다
  for (const key of ['move_ms', 'bottom_settle_ms', 'min_collect_ms', 'revisit_points', 'lock_records', 'lock_mad_rad', 'lock_mad_mm']) assert.ok(key in SETTINGS.calibration && key in FastCal.FAST_CAL_DEFAULTS, key);
});

test('selectGaze pose keeps the normalized gaze and prefers eye plane, then plane, then the original gaze', () => {
  const full = {valid: true, gaze: [.1, .2], gazeCamera: [.3, .4], gazePlane: [12, -30], gazeEyePlane: [15, -25],
    normRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], eyeCenter: [1, 2, 500], faceCenter: [3, 4, 510], headYaw: 3, headPitch: 4, headRoll: 5, headDistance: 500,
    openness: .8, lidToIris: .3, poseQuality: .9, eyeQuality: .8, smallEye: false, ear: .25};
  const chosen = selectGaze(full, 'pose');
  assert.deepEqual(chosen.gaze, [15, -25]);
  assert.deepEqual(chosen.gazeNormalized, [.1, .2]);
  // 자세·눈 필드는 모두 그대로
  for (const key of ['normRotation', 'eyeCenter', 'faceCenter', 'headYaw', 'headPitch', 'headRoll', 'headDistance', 'openness', 'lidToIris', 'poseQuality', 'eyeQuality', 'smallEye', 'ear', 'gazePlane', 'gazeEyePlane']) {
    assert.deepEqual(chosen[key], full[key], key);
  }
  assert.equal(full.gaze[0], .1); // 원본은 건드리지 않는다
  // eye plane이 없으면 plane, 둘 다 없으면 원래 gaze로 되돌아간다(시선 없음으로 버리지 않는다)
  assert.deepEqual(selectGaze({...full, gazeEyePlane: undefined}, 'pose').gaze, [12, -30]);
  assert.deepEqual(selectGaze({...full, gazeEyePlane: [NaN, 1]}, 'pose').gaze, [12, -30]);
  const bare = selectGaze({valid: true, gaze: [.1, .2], normRotation: full.normRotation}, 'pose');
  assert.deepEqual(bare.gaze, [.1, .2]);
  assert.deepEqual(bare.gazeNormalized, [.1, .2]);
  assert.deepEqual(bare.normRotation, full.normRotation);
  // 시선이 아예 없는 프레임은 그대로
  const none = {valid: true};
  assert.equal(selectGaze(none, 'pose'), none);
});

test('selectGaze eye_plane swaps the gaze like plane and drops it when the frame has none', () => {
  const frame = {valid: true, gaze: [.1, .2], gazePlane: [12, -30], gazeEyePlane: [15, -25]};
  assert.deepEqual(selectGaze(frame, 'eye_plane').gaze, [15, -25]);
  assert.deepEqual(selectGaze(frame, 'eye_plane').gazeNormalized, [.1, .2]);
  assert.equal(selectGaze({valid: true, gaze: [.1, .2], gazePlane: [12, -30]}, 'eye_plane').gaze, undefined);
  assert.equal(selectGaze({valid: true, gaze: [.1, .2], gazeEyePlane: [1]}, 'eye_plane').gaze, undefined);
  // 기존 입력은 그대로
  assert.deepEqual(selectGaze(frame, 'plane').gaze, [12, -30]);
  assert.equal(selectGaze(frame, 'normalized'), frame);
  // 모르는 입력 이름은 normalized처럼 프레임을 그대로 돌려준다
  assert.equal(selectGaze(frame, 'nonsense'), frame);
});

test('gazeInput accepts every supported input and falls back to normalized otherwise', () => {
  for (const kind of ['normalized', 'camera', 'plane', 'eye_plane', 'pose']) assert.equal(withGazeInput(kind, gazeInput), kind);
  for (const wrong of ['wrong', '', 'constructor', 'toString']) assert.equal(withGazeInput(wrong, gazeInput), 'normalized', wrong);
  assert.equal(GAZE_INPUTS.pose, 'gazeEyePlane');
  assert.equal(GAZE_INPUTS.eye_plane, 'gazeEyePlane');
  // 인자 없이 부르면 설정값을 따른다
  assert.deepEqual(withGazeInput('pose', () => selectGaze({valid: true, gaze: [.1, .2], gazeEyePlane: [5, 6]}).gaze), [5, 6]);
});

// 3D 자세 보정 합성 자료: 화면은 z = 0 평면(카메라를 지남), 머리·눈 위치가 프레임마다 달라진다
function poseFrame(target, pose = {}) {
  const eye = pose.eye || [0, 40, 600];
  const screen = [(target[0] - .5) * 344, 12 + target[1] * 194, 0];
  const actual = [screen[0] - eye[0], screen[1] - eye[1], screen[2] - eye[2]];
  const norm = Math.hypot(...actual);
  const toward = actual.map(v => -v / norm); // 모델이 말하는 벡터: 실제 시선의 반대 방향
  // 정규화 회전은 단위행렬로 두면 정규화 각도가 곧 카메라 기준 각도다
  const gaze = [Math.atan2(toward[0], toward[2]), Math.asin(toward[1])];
  return {valid: true, target, gaze, gazeNormalized: gaze, normRotation: [1, 0, 0, 0, 1, 0, 0, 0, 1], eyeCenter: eye, faceCenter: eye,
    head: [0, eye[2], pose.pitch ?? 0, pose.yaw ?? 0], openness: 1};
}
const POSE_GRID = [.1, .5, .9].flatMap(y => [.1, .5, .9].map(x => [x, y]));

test('predictFrame dispatches a pose model to the pose predictor and a legacy model to predict', () => {
  const samples = POSE_GRID.map(target => PoseMod.poseSample(poseFrame(target), target));
  const poseModel = core.fitPoseModel(samples);
  assert.equal(poseModel.kind, 'pose');
  const probe = poseFrame([.3, .7]);
  const viaCore = core.predictFrame(poseModel, probe);
  assert.deepEqual(viaCore, PoseMod.predictPoseModel(poseModel, probe));
  assert.ok(Math.hypot(viaCore[0] - .3, viaCore[1] - .7) < .02, `${viaCore}`);
  // 모델이 가리키는 값이 selectGaze로 바뀐 gaze가 아니라 정규화 시선이어도 된다
  assert.deepEqual(core.predictFrame(poseModel, selectGaze({...probe, gaze: probe.gazeNormalized, gazeEyePlane: [10, 20]}, 'pose')), viaCore);
  // 자세 정보가 없는 프레임은 null이고 던지지 않는다
  assert.equal(core.predictFrame(poseModel, {valid: true, gaze: [.1, .2]}), null);
  assert.equal(core.predictFrame(poseModel, null), null);
  // 옛 모델(kind 없음)은 predict(model, frame.gaze)와 같다
  const legacy = fit(CALIBRATION_POINTS.map(([x, y]) => ({gaze: [x * .4 - .2, y * .3 - .1], target: [x, y]})));
  assert.equal(legacy.kind, undefined);
  assert.deepEqual(core.predictFrame(legacy, {gaze: [.3 * .4 - .2, .7 * .3 - .1]}), predict(legacy, [.3 * .4 - .2, .7 * .3 - .1]));
  assert.equal(core.predictFrame(legacy, {valid: true}), null);
  assert.equal(core.predictFrame(legacy, {gaze: 'ab'}), null);
  assert.equal(core.predictFrame(null, {gaze: [0, 0]}), null);
  // fallback 모델(3D 정보 없이 맞춘 자세 모델)도 자세 예측기를 쓴다
  const flat = core.fitPoseModel(CALIBRATION_POINTS.map(([x, y]) => ({target: [x, y], gaze: [x * .4 - .2, y * .3 - .1]})));
  assert.equal(flat.kind, 'fallback');
  const guess = core.predictFrame(flat, {gazeNormalized: [.3 * .4 - .2, .7 * .3 - .1]});
  assert.ok(Math.hypot(guess[0] - .3, guess[1] - .7) < .01, `${guess}`);
});

test('FILTERS ends with the pose adaptive filter and keeps the earlier indices', () => {
  const last = FILTERS.at(-1);
  assert.equal(last.name, '자세 적응(Pose)');
  assert.equal(FILTERS.length, 9);
  assert.ok(last.create() instanceof PoseFilterMod.PoseAdaptiveFilter);
  assert.deepEqual(FILTERS.slice(0, 8).map(f => f.name), ['끔', '이동평균 강(10)', '지수평균 강(0.2)', '이동평균 최강(20)', '지수평균 최강(0.1)', '응시 고정(120px)', '응시 고정 가중(120px)', 'One Euro']);
  assert.equal(DEFAULT_FILTER, 7);
  // 세 번째 인자(meta)를 받아도 되고, 시선 점 둘을 낸다
  const f = last.create();
  f.update([100, 100], 0, {confidence: .9, headYaw: 1, headPitch: 2, headRoll: 0});
  const out = f.update([102, 98], 110, {confidence: .9, headYaw: 1, headPitch: 2, headRoll: 0});
  assert.equal(out.length, 2);
  assert.ok(out.every(Number.isFinite));
  // 다시 연결해도 필터가 겹쳐 들어가지 않는다
  core.refreshModules();
  assert.equal(FILTERS.filter(choice => choice.name === '자세 적응(Pose)').length, 1);
});

test('GazeCore re-exports every Wave 1 helper API from the same modules', () => {
  const expected = {
    FAST_CALIBRATION_ORDER: FastCal.FAST_CALIBRATION_ORDER, FAST_CAL_DEFAULTS: FastCal.FAST_CAL_DEFAULTS, PointCollector: FastCal.PointCollector,
    robustPointSummary: FastCal.robustPointSummary, pickRevisits: FastCal.pickRevisits, mergeVisits: FastCal.mergeVisits,
    fitPoseModel: PoseMod.fitPoseModel, predictPoseModel: PoseMod.predictPoseModel, refitPoseWithClicks: PoseMod.refitPoseWithClicks,
    poseSample: PoseMod.poseSample, PoseStabilizer: PoseMod.PoseStabilizer, PoseAdaptiveFilter: PoseFilterMod.PoseAdaptiveFilter,
    adaptiveEyeRange: SmallEye.adaptiveEyeRange, DebouncedEyeWarning: SmallEye.DebouncedEyeWarning,
    frameConfidence: SmallEye.frameConfidence, compensateSmallEyePitch: SmallEye.compensateSmallEyePitch,
  };
  for (const [name, value] of Object.entries(expected)) {
    assert.ok(value !== undefined, `${name} missing in module`);
    assert.equal(core[name], value, name);
  }
  assert.equal(globalThis.GazeCore, core);
  for (const name of ['calibrationOrder', 'predictFrame', 'refreshModules']) assert.equal(typeof core[name], 'function', name);
});

test('core.js loads alone without the optional modules and picks them up once they appear', () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const read = name => fs.readFileSync(require('node:path').join(__dirname, '..', 'extension', name), 'utf8');
  // 크롬의 iframe: core.js만 단독으로 들어간다(module·require 없음)
  const context = vm.createContext({});
  context.globalThis = context;
  vm.runInContext(read('core.js'), context);
  const alone = context.GazeCore;
  assert.ok(alone && typeof alone.fit === 'function');
  for (const name of ['PointCollector', 'fitPoseModel', 'PoseStabilizer', 'DebouncedEyeWarning', 'FAST_CALIBRATION_ORDER']) assert.equal(alone[name], undefined, name);
  assert.equal(alone.FILTERS.length, 8);
  // 모듈이 없으면 빠른 보정을 못 하므로 18단계로 되돌아가고, 자세 모델도 없으니 옛 모델 예측만 한다
  assert.equal(alone.calibrationOrder().length, 18);
  assert.equal(alone.predictFrame({kind: 'pose'}, {gaze: [.1, .2]}), null);
  assert.equal(alone.gazeInput(), 'plane');
  assert.equal(alone.selectGaze({valid: true, gaze: [1, 2], gazeEyePlane: [3, 4]}, 'pose').gaze[0], 3);
  // 맨 위 프레임: 나중에 worker.js가 모듈을 주입하면 content.js가 refreshModules()로 붙인다
  for (const name of ['pose_model.js', 'small_eye.js', 'fast_cal.js', 'pose_filter.js']) vm.runInContext(read(name), context);
  vm.runInContext(read('core.js'), context); // 두 번째 주입은 guard로 바로 끝난다
  assert.equal(context.GazeCore, alone);
  assert.equal(alone.PointCollector, undefined);
  alone.refreshModules();
  assert.equal(typeof alone.PointCollector, 'function');
  assert.equal(typeof alone.fitPoseModel, 'function');
  assert.equal(alone.calibrationOrder().length, 9);
  assert.equal(alone.FILTERS.at(-1).name, '자세 적응(Pose)');
  assert.equal(alone.FILTERS.length, 9);
});

// ── content.js 콜드 스타트 경쟁(워커가 서버 settings보다 먼저 start를 보내는 약 20ms) ──
// 브라우저 없이 content.js를 vm에서 돌리는 가벼운 스모크: DOM은 기록만 하는 가짜로 대신한다
function loadContentScript() {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const read = name => fs.readFileSync(require('node:path').join(__dirname, '..', 'extension', name), 'utf8');
  const sent = [];
  let listener = null;
  const elements = new Map();
  const makeElement = () => {
    const classes = new Set(), animations = [], attrs = {};
    const target = {hidden: false, style: {}, textContent: '', innerHTML: '', classes, animations, attrs};
    const classList = {toggle: (name, on) => { if (on === undefined ? !classes.has(name) : on) classes.add(name); else classes.delete(name); }, add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name)};
    return new Proxy(target, {
      get(t, key) {
        if (key in t) return t[key];
        if (key === 'classList') return classList;
        if (key === 'animate') return (frames, options) => { animations.push({frames, options}); };
        if (key === 'setAttribute') return (name, value) => { attrs[name] = value; };
        if (key === 'querySelectorAll') return () => [];
        if (key === 'getBoundingClientRect') return () => ({x: 0, y: 0, width: 0, height: 0});
        if (typeof key === 'symbol' || key === 'then') return undefined;
        return () => undefined; // addEventListener·append·remove 같은 호출은 아무 일도 하지 않는다
      },
      set(t, key, value) { t[key] = value; return true; },
    });
  };
  const shadow = {
    set innerHTML(html) { shadow.html = html; },
    querySelector(selector) { if (!elements.has(selector)) elements.set(selector, makeElement()); return elements.get(selector); },
    querySelectorAll: () => [],
  };
  const host = {style: {}, attachShadow: () => shadow, remove() {}};
  const noop = () => {};
  const context = vm.createContext({
    console, performance, setTimeout: noop, clearTimeout: noop, setInterval: () => 1, clearInterval: noop, requestAnimationFrame: () => 1,
    innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1, screenX: 0, screenY: 0, visualViewport: {scale: 1},
    location: {hostname: 'example.com', port: '', pathname: '/', origin: 'https://example.com'},
    document: {documentElement: {appendChild: noop}, createElement: () => host, addEventListener: noop, hasFocus: () => true, hidden: false, querySelectorAll: () => []},
    window: {addEventListener: noop, postMessage: noop},
    chrome: {runtime: {sendMessage: message => { sent.push(message); return Promise.resolve(); }, onMessage: {addListener: fn => { listener = fn; }}},
      storage: {local: {get: () => Promise.resolve({})}, onChanged: {addListener: noop}}},
  });
  context.globalThis = context;
  for (const name of ['pose_model.js', 'small_eye.js', 'fast_cal.js', 'pose_filter.js', 'core.js', 'content.js']) vm.runInContext(read(name), context);
  const receive = message => listener(message, {}, noop);
  const text = selector => shadow.querySelector(selector).textContent;
  const invalid = () => sent.filter(message => message.type === 'calibrationInvalid').length;
  return {receive, sent, shadow, invalid, text, element: selector => shadow.querySelector(selector), core: context.GazeCore};
}
const GEOMETRY = '1920,1080,0,0,1';
const POSE_SETTINGS = {type: 'settings', context: 1, calibration: {gaze_input: 'pose', mode: 'fast', lead_ms: 350, settle_ms: 380, bottom_settle_ms: 500, collect_ms: 720, min_collect_ms: 520, min_records: 6, timeout_ms: 1800}};
const savedCalibration = method => ({layout: GEOMETRY, model: {method, kind: 'pose', pixelError: 42, offset: [0.01, 0.02]}});

test('content.js cold start: settings arriving after start keep the saved pose calibration and switch to the pose filter', () => {
  const page = loadContentScript();
  page.receive({type: 'start', context: 1, calibration: savedCalibration('unigaze-pose-fast-v2-pose'), settings: null});
  // 서버 설정이 오기 전(gaze_input 기본 plane): 방식이 달라 보여도 저장 보정을 지우지 않고 판단을 미룬다
  assert.equal(page.invalid(), 0);
  page.receive(POSE_SETTINGS);
  assert.equal(page.invalid(), 0, 'saved pose calibration must not be invalidated');
  assert.equal(page.element('#veil').hidden, true, 'calibration screen is hidden once the saved model is adopted');
  assert.equal(page.element('#panel').classes.has('calibrating'), false);
  assert.match(page.text('#status'), /저장된 보정으로 계속합니다/);
  assert.match(page.text('#quality'), /42px/);
  assert.equal(page.core.gazeInput(), 'pose');
  assert.match(page.text('#filter'), /필터: 자세 적응\(Pose\)/);
  assert.equal(page.invalid(), 0);
});

test('content.js cold start: a saved calibration of another method is invalidated once, after settings arrive', () => {
  const page = loadContentScript();
  // 임시로 이어 쓰던(plane 기본값과 같은) 보정이 서버 설정(pose)으로 틀려지는 경우
  page.receive({type: 'start', context: 1, calibration: savedCalibration('unigaze-pose-fast-v2-plane'), settings: null});
  assert.equal(page.invalid(), 0);
  assert.equal(page.element('#veil').hidden, true, 'tentatively adopted until settings arrive');
  page.receive(POSE_SETTINGS);
  assert.equal(page.invalid(), 1);
  assert.equal(page.element('#veil').hidden, false, 'calibration screen shows up');
  assert.equal(page.element('#panel').classes.has('calibrating'), true);
  assert.match(page.text('#filter'), /자세 적응\(Pose\)/);
  // 같은 settings가 다시 와도(재연결) 보정을 또 지우지 않는다
  page.receive(POSE_SETTINGS);
  assert.equal(page.invalid(), 1);
});

test('content.js cold start: unstarted calibration is refreshed with the server settings', () => {
  const page = loadContentScript();
  page.receive({type: 'start', context: 1, calibration: savedCalibration('unigaze-pose-fast-v2-pose'), settings: null});
  page.receive({...POSE_SETTINGS, calibration: {...POSE_SETTINGS.calibration, gaze_input: 'camera'}}); // 저장 보정과 다른 방식 → 새 보정
  assert.equal(page.invalid(), 1);
  assert.match(page.element('#guide').textContent, /초록 점을 눈으로 따라가세요/);
  assert.equal(page.element('#dot').style.left, '50vw');
  // 서버가 standard를 고르면 두 바퀴 순서(왼쪽 위부터)로 바뀐다
  page.receive({...POSE_SETTINGS, calibration: {...POSE_SETTINGS.calibration, gaze_input: 'camera', mode: 'standard'}});
  assert.equal(page.element('#dot').style.left, '10vw');
});

test('content.js with settings already present at start validates the saved calibration immediately', () => {
  const ok = loadContentScript();
  ok.receive({type: 'start', context: 1, calibration: savedCalibration('unigaze-pose-fast-v2-pose'), settings: POSE_SETTINGS});
  assert.equal(ok.invalid(), 0);
  assert.equal(ok.element('#veil').hidden, true);
  assert.match(ok.text('#filter'), /자세 적응\(Pose\)/);
  const stale = loadContentScript();
  stale.receive({type: 'start', context: 1, calibration: savedCalibration('unigaze-pose-fast-v2-plane'), settings: POSE_SETTINGS});
  assert.equal(stale.invalid(), 1);
  const moved = loadContentScript();
  moved.receive({type: 'start', context: 1, calibration: {...savedCalibration('unigaze-pose-fast-v2-pose'), layout: '1280,720,0,0,1'}, settings: null});
  assert.equal(moved.invalid(), 1, 'a different window layout is always invalid');
});

// 보정 화면을 가짜 시계로 돌린다. lookAt(화면 비율 점) → 그때 실제로 본 곳
function runCalibration({lookAt = at => at, settings = {}, body}) {
  const page = loadContentScript();
  page.element('#choices').hidden = true;
  const origNow = performance.now.bind(performance);
  let clock = 1000;
  performance.now = () => clock;
  try {
    const timing = {lead_ms: 2500, move_ms: 800, settle_ms: 500, bottom_settle_ms: 600, collect_ms: 1000, min_collect_ms: 1000, min_records: 6, timeout_ms: 3000, revisit_points: 3, revisit_error: .12, dark_room: 60, ...settings};
    page.receive({type: 'start', context: 1, calibration: null, settings: {...POSE_SETTINGS, calibration: {...POSE_SETTINGS.calibration, ...timing}}});
    const dot = page.element('#dot');
    const at = () => [parseFloat(dot.style.left) / 100, parseFloat(dot.style.top) / 100];
    const frame = (extra = {}) => {
      clock += 100;
      const [x, y] = lookAt(at(), clock), gaze = [-.8 * (x - .5), .1 - .5 * y];
      page.receive({type: 'frame', context: 1, valid: true, eyesReady: true, closing: false, closed: false, mouthOpen: false, time: clock, captureAgeMs: 0,
        gaze, gazeEyePlane: [-350 * (x - .5), 200 * y], ...extra});
    };
    const wait = (ms = 2500) => { for (let t = 0; t < ms; t += 100) frame(); }; // 시작을 기다린다
    body({page, at, frame, wait, dot, now: () => clock, log: () => page.sent.find(m => m.type === 'calibrationLog')});
  } finally { performance.now = origNow; }
}

test('content.js calibration starts by itself after lead_ms, but not before the gaze is ready', () => {
  runCalibration({body({page, at, frame}) {
    const guide = page.element('#guide'), note = page.element('#note'), halo = page.element('#halo');
    assert.equal(guide.textContent, '초록 점을 눈으로 따라가세요');
    for (let i = 0; i < 20; i++) frame();
    assert.equal(guide.hidden, false, '안내를 읽는 동안은 시작하지 않는다');
    for (let i = 0; i < 20; i++) frame({gaze: undefined, gazeEyePlane: undefined});
    assert.equal(guide.hidden, false, '시선이 잡히기 전에는 시작하지 않는다');
    assert.match(note.textContent, /카메라 준비 중/);
    assert.equal(halo.animations.length, 0);
    frame(); frame();
    assert.equal(guide.hidden, true, '시작하면 글이 모두 사라진다');
    assert.equal(note.textContent, '');
    assert.equal(halo.animations.length, 1);
    assert.deepEqual(at(), [.5, .5]);
  }});
});

test('content.js calibration warns about a dark face only before it starts', () => {
  runCalibration({body({page, frame, wait}) {
    const note = page.element('#note');
    frame({frameBrightness: 130, faceBrightness: 20}); assert.equal(note.textContent, '', '밝은 방이면 피부색이 어두워도 알리지 않는다');
    frame({frameBrightness: 20}); assert.match(note.textContent, /어두워요/);
    frame(); assert.match(note.textContent, /어두워요/, '밝기가 없는 프레임에서 깜빡이지 않는다');
    wait(); frame({frameBrightness: 20}); assert.equal(note.textContent, '');
  }});
});

test('content.js calibration: 9 neighbouring points, no revisits when all fit; frames taken while moving are dropped', () => {
  runCalibration({body({page, at, frame, wait, now, log, dot}) {
    wait();
    const visits = [[at(), now()]];
    for (let i = 0; i < 400 && !log(); i++) { frame(); if (String(at()) !== String(visits.at(-1)[0])) visits.push([at(), now()]); }
    const saved = log();
    assert.equal(JSON.stringify(saved.order), JSON.stringify(FastCal.FAST_CALIBRATION_ORDER));
    assert.equal(visits.length, 9);
    assert.ok(saved.records.every(r => r.time >= 500));
    // 가운데 줄 점: 움직임 0.8초 + 가라앉기 0.5초 + 모으기 1초
    assert.ok(Math.abs(visits[2][1] - visits[1][1] - 2300) <= 100, `${visits[2][1] - visits[1][1]}ms`);
    assert.equal(dot.animations.length, 8);
    assert.ok(dot.animations.every(a => a.options.duration === 800));
    assert.ok(saved.errorPixels < 5, `${saved.errorPixels}px`);
    assert.ok(page.sent.some(m => m.type === 'calibrated'));
  }});
});

test('content.js calibration that fails keeps its reason on screen and offers a retry', () => {
  runCalibration({lookAt: () => [.5, .5], settings: {gaze_input: 'normalized'}, body({page, frame, wait}) { // 점을 전혀 따라 보지 않음
    wait();
    for (let i = 0; i < 500 && page.element('#choices').hidden !== false; i++) frame();
    assert.match(page.element('#guide').textContent, /보정이 잘 안 됐어요/);
    assert.equal(page.element('#guide').hidden, false);
    assert.notEqual(page.element('#note').textContent, '');
    assert.equal(page.element('#dot').hidden, true);
  }});
});

test('content.js calibration heals a point the user missed, and waits instead of skipping while the face is gone', () => {
  const run = revisit_points => {
    let missed = 0, result;
    runCalibration({settings: {revisit_points},
      lookAt: at => (at[0] === .9 && at[1] === .1 && missed < 25 ? (missed++, [.5, .1]) : at),   // 오른쪽 위에서 첫 번째에는 딴 데를 봄
      body({frame, wait, log}) { wait(); for (let i = 0; i < 400 && !log(); i++) frame(); result = log().errorPixels; }});
    return result;
  };
  const once = run(0), healed = run(3);
  assert.ok(healed < 5 && once > 50, `다시 보기 없음 ${once}px → 있음 ${healed}px`);
  runCalibration({body({page, at, frame, wait}) {
    wait(); frame();
    for (let i = 0; i < 100; i++) frame({gaze: undefined, gazeEyePlane: undefined});
    assert.deepEqual(at(), [.5, .5], '표본이 없으면 다음 점으로 가지 않는다');
    assert.match(page.element('#note').textContent, /눈이 잘 안 보여요/);
    for (let i = 0; i < 5; i++) frame();
    assert.notDeepEqual(at(), [.5, .5]);
    assert.equal(page.element('#note').textContent, '');
  }});
});
