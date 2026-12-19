// extension/pose_filter.js(GazePoseFilter)의 순수 계산 테스트. 잡음은 시드 고정 PRNG(Mulberry32 + Box-Muller)로 만들어 매번 같은 값이 나온다.
const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../extension/core.js');
const pose = require('../extension/pose_filter.js');
const {PoseAdaptiveFilter, confidenceFactor} = pose;

const DT = 111; // 시선은 초당 약 9번 온다(ms)
const SIGMA = [38, 27]; // 응시 잡음(px)

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussian(rand) { // Box-Muller
  const u = 1 - rand(), v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
const noisy = (rand, [x, y], sigma = SIGMA) => [x + sigma[0] * gaussian(rand), y + sigma[1] * gaussian(rand)];
const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

test('모듈: globalThis와 require가 같은 객체를 낸다', () => {
  assert.equal(globalThis.GazePoseFilter, pose);
  assert.equal(typeof PoseAdaptiveFilter, 'function');
});

test('연속 떨림 완화: σx=38, σy=27px 잡음을 9Hz로 넣으면 고정 없이도 2배 넘게 줄고 부드럽다', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const rand = mulberry32(seed);
    const filter = new PoseAdaptiveFilter();
    const raw = [], out = [];
    for (let i = 0; i < 600; i++) {
      const point = noisy(rand, [960, 540]);
      raw.push(point);
      out.push(filter.update(point, i * DT));
    }
    const before = core.jitter(raw), after = core.jitter(out);
    assert.ok(before > 43 && before < 50, `원본 떨림 ${before}`);
    assert.ok(before / after > 2, `seed ${seed}: ${before.toFixed(1)} → ${after.toFixed(1)}px`);
    assert.ok(after >= 12 && after <= 25, `seed ${seed}: 필터 떨림 ${after.toFixed(1)}px`);
  }
});

test('고정 없음: 50px·100px·400px 이동 모두 첫 프레임부터 즉시 움직인다', () => {
  for (const delta of [50, 100, 400]) {
    const filter = new PoseAdaptiveFilter();
    for (let i = 0; i < 15; i++) filter.update([500, 400], i * DT);
    const first = filter.update([500 + delta, 400], 15 * DT);
    assert.ok(first[0] > 500 + delta * 0.2, `${delta}px 이동 첫 프레임이 충분히 움직여야 한다: x=${first[0].toFixed(1)}`);
  }
});

test('작은 이동(100px)도 6프레임(약 666ms) 안에 75% 넘게 따라간다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT);
  let out;
  for (let i = 0; i < 6; i++) out = filter.update([600, 400], (20 + i) * DT);
  assert.ok((out[0] - 500) / 100 >= 0.75, `100px 이동 6프레임 뒤: ${((out[0] - 500)).toFixed(1)}%`);
});

test('계단 응답: 400px 도약의 90%에 250ms 안에(9Hz) 보류 없이 닿는다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT);
  const t0 = 20 * DT;
  let reached = null;
  for (let i = 0; i < 6 && reached === null; i++) {
    const out = filter.update([900, 400], t0 + i * DT);
    if (i === 0) assert.ok(out[0] > 600, `첫 프레임부터 이동해야 한다: x=${out[0].toFixed(1)}`);
    if ((out[0] - 500) / 400 >= 0.9) reached = i * DT;
  }
  assert.ok(reached !== null && reached < 250, `90% 도달 ${reached}ms`);
});

test('계단 응답: 잡음이 있어도 도약을 부드럽고 빠르게 따라가고 새 위치 근처에 머문다', () => {
  for (const seed of [21, 22, 23, 24, 25]) {
    for (const [sigma, share] of [[[12, 9], 0.9], [SIGMA, 0.75]]) {
      const rand = mulberry32(seed);
      const filter = new PoseAdaptiveFilter();
      for (let i = 0; i < 30; i++) filter.update(noisy(rand, [500, 400], sigma), i * DT);
      let reached = null, last;
      for (let i = 0; i < 12; i++) {
        last = filter.update(noisy(rand, [900, 400], sigma), (30 + i) * DT);
        if (reached === null && (last[0] - 500) / 400 >= share) reached = i * DT;
      }
      assert.ok(reached !== null && reached < 250, `seed ${seed} σ ${sigma}: ${reached}ms`);
      assert.ok(Math.abs(last[0] - 900) < 60, `seed ${seed}: 끝 ${last[0].toFixed(0)}`);
    }
  }
});

test('머리 회전 부스트: 시선+머리 램프에서 headYaw를 주면 따라가는 지연이 작다', () => {
  const lag = (withHead, noise) => {
    const rand = mulberry32(3);
    const filter = new PoseAdaptiveFilter();
    let err = 0, n = 0;
    for (let i = 0; i < 60; i++) {
      const x = 300 + 30 * i; // 약 270px/s 램프
      const meta = withHead ? {headYaw: 3 * i + (noise ? 0.5 * gaussian(rand) : 0), headPitch: noise ? 0.5 * gaussian(rand) : 0} : undefined;
      const point = noise ? noisy(rand, [x, 400]) : [x, 400];
      const out = filter.update(point, i * DT, meta); // 머리 약 27deg/s
      if (i >= 20) { err += Math.abs(out[0] - x); n++; }
    }
    return err / n;
  };
  for (const noise of [false, true]) {
    const without = lag(false, noise), withHead = lag(true, noise);
    assert.ok(withHead < without * 0.9, `잡음 ${noise}: 머리 정보 있음 ${withHead.toFixed(1)}px, 없음 ${without.toFixed(1)}px`);
  }
});

test('머리 정보가 멈춰 있으면 부스트가 없다(자세 잡음이 떨림을 키우지 않는다)', () => {
  const rand = mulberry32(5);
  const plain = new PoseAdaptiveFilter(), withMeta = new PoseAdaptiveFilter();
  const a = [], b = [];
  for (let i = 0; i < 400; i++) {
    const point = noisy(rand, [960, 540]);
    a.push(plain.update(point, i * DT));
    b.push(withMeta.update(point, i * DT, {confidence: 0.95, headYaw: 0.4 * gaussian(rand), headPitch: 0.4 * gaussian(rand), headRoll: 1}));
  }
  assert.ok(core.jitter(b) < core.jitter(a) * 1.15, `${core.jitter(b).toFixed(1)} vs ${core.jitter(a).toFixed(1)}`);
});

test('신뢰도 완화: confidence 0.2는 떨림을 줄이면서도 커서를 멈추지 않는다', () => {
  const jitterAt = confidence => {
    const rand = mulberry32(8);
    const filter = new PoseAdaptiveFilter();
    const out = [];
    for (let i = 0; i < 600; i++) out.push(filter.update(noisy(rand, [960, 540]), i * DT, {confidence}));
    return core.jitter(out.slice(30));
  };
  const high = jitterAt(0.95), low = jitterAt(0.2);
  assert.ok(low < high * 0.9, `낮은 신뢰도 ${low.toFixed(1)}px, 보통 ${high.toFixed(1)}px`);

  // 낮은 신뢰도에서도 90px 이동에 얼어붙지 않고 바로 따라간다
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT, {confidence: 0.2});
  const first = filter.update([590, 400], 20 * DT, {confidence: 0.2});
  assert.ok(first[0] > 515 && first[0] < 590, `낮은 신뢰도 이동 첫 프레임: ${first[0].toFixed(1)}`);
});

test('confidenceFactor: 0.7 이상·없음·숫자 아님은 1, 낮을수록 매끄럽게 줄고 0.35에서 0.75로 멈춘다', () => {
  for (const c of [undefined, null, NaN, 'x', 0.7, 0.95, 1, 5]) assert.equal(confidenceFactor(c), 1, String(c));
  const values = [0.69, 0.6, 0.5, 0.4, 0.35].map(confidenceFactor);
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1]);
  assert.ok(values[0] > 0.99);
  assert.equal(confidenceFactor(0.35), 0.75);
  assert.equal(confidenceFactor(0), confidenceFactor(0.35));
  assert.equal(confidenceFactor(-3), confidenceFactor(0.35));
});

test('호환: update(point)와 update(point, time)과 meta가 없는 호출이 모두 동작하고 같은 값을 낸다', () => {
  const rand = mulberry32(2);
  const points = Array.from({length: 40}, () => noisy(rand, [300, 300]));
  const one = new PoseAdaptiveFilter(), two = new PoseAdaptiveFilter(), three = new PoseAdaptiveFilter();
  points.forEach((p, i) => {
    const a = one.update(p);
    const b = two.update(p, i * 110);
    const c = three.update(p, i * 110, undefined);
    assert.ok(a.every(Number.isFinite) && b.every(Number.isFinite));
    assert.deepEqual(b, c);
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9);
  });
  assert.deepEqual(new PoseAdaptiveFilter().update([12, 34]), [12, 34]);
});

test('시간 방어: NaN·중복·거꾸로 간 시각에서도 유한한 값을 내고 튀지 않는다', () => {
  const filter = new PoseAdaptiveFilter();
  const times = [0, 111, 111, 50, NaN, undefined, null, 400, 400, 300, 511, Infinity, 700, 811];
  let prev = null;
  times.forEach((time, i) => {
    const out = filter.update([100 + (i % 2) * 5, 200], time);
    assert.ok(out.every(Number.isFinite), `i=${i} time=${time}`);
    if (prev) assert.ok(Math.hypot(out[0] - prev[0], out[1] - prev[1]) < 10);
    prev = out;
  });
  // 1초 넘게 끊긴 뒤에는 낡은 위치를 버리고 새로 시작한다
  const far = new PoseAdaptiveFilter();
  far.update([0, 0], 0);
  assert.deepEqual(far.update([800, 600], 5000), [800, 600]);
});

test('잘못된 점은 이전 출력을 그대로 돌려주고 상태를 오염시키지 않는다', () => {
  const filter = new PoseAdaptiveFilter();
  assert.equal(filter.update([NaN, 1], 0), null);
  filter.update([10, 20], 0);
  assert.deepEqual(filter.update([NaN, 5], 111), [10, 20]);
  assert.deepEqual(filter.update(undefined, 222), [10, 20]);
  assert.ok(filter.update([12, 21], 333).every(Number.isFinite));
});

test('reset(): 모든 상태를 지워 새 필터와 똑같이 동작한다', () => {
  const rand = mulberry32(4);
  const stream = Array.from({length: 30}, (_, i) => ({p: noisy(rand, [400 + i * 4, 300]), t: i * DT, m: {confidence: 0.5, headYaw: i, headPitch: 0}}));
  const used = new PoseAdaptiveFilter();
  for (const s of stream) used.update(s.p, s.t, s.m);
  used.reset();
  assert.equal(used.value, null);
  assert.equal(used.head, null);
  assert.equal(used.time, null);
  assert.deepEqual(used.speed, [0, 0]);
  assert.equal(used.headSpeed, 0);
  const fresh = new PoseAdaptiveFilter();
  for (const s of stream) assert.deepEqual(used.update(s.p, s.t, s.m), fresh.update(s.p, s.t, s.m));
});

test('생성자: 옵션 기본값과 사용자 지정값', () => {
  const d = new PoseAdaptiveFilter();
  assert.deepEqual([d.minCutoff, d.beta, d.dCutoff, d.headBoost], [0.2, 0.002, 1.0, 0.03]);
  const c = new PoseAdaptiveFilter({minCutoff: 0.8, headBoost: 0.1});
  assert.equal(c.minCutoff, 0.8);
  assert.equal(c.headBoost, 0.1);
});

test('머리 각도 단위: headRadians를 켜면 라디안 입력이 deg/s와 같은 부스트를 만든다', () => {
  const run = options => {
    const filter = new PoseAdaptiveFilter(options);
    let out;
    for (let i = 0; i < 60; i++) {
      const yaw = 3 * i;
      out = filter.update([300 + 30 * i, 400], i * DT, {headYaw: options?.headRadians ? yaw * Math.PI / 180 : yaw, headPitch: 0});
    }
    return out;
  };
  const deg = run(), rad = run({headRadians: true});
  assert.ok(Math.hypot(deg[0] - rad[0], deg[1] - rad[1]) < 1e-6);
});
