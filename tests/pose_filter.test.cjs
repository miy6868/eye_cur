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

test('응시 떨림: σx=38, σy=27px 잡음을 9Hz로 넣으면 떨림이 4배 넘게 줄고 5~9px이다', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const rand = mulberry32(seed);
    const filter = new PoseAdaptiveFilter();
    const raw = [], out = [];
    for (let i = 0; i < 600; i++) {
      const point = noisy(rand, [960, 540]);
      raw.push(point);
      out.push(filter.update(point, i * DT)); // 웜업 구간을 빼지 않고 전체를 잰다
    }
    const before = core.jitter(raw), after = core.jitter(out);
    assert.ok(before > 43 && before < 50, `원본 떨림 ${before}`); // √(38²+27²) ≈ 46.6
    assert.ok(before / after > 4, `seed ${seed}: ${before.toFixed(1)} → ${after.toFixed(1)}px`);
    assert.ok(after >= 5 && after <= 9, `seed ${seed}: 필터 떨림 ${after.toFixed(1)}px`);
  }
});

test('스파이크 게이트: 한 프레임짜리 250px 이상치는 커서를 거의 건드리지 않는다', () => {
  const run = withSpike => {
    const rand = mulberry32(11);
    const filter = new PoseAdaptiveFilter();
    const out = [];
    for (let i = 0; i < 80; i++) {
      let point = noisy(rand, [700, 500], [6, 6]);
      if (withSpike && i === 50) point = [point[0] + 250, point[1] - 60]; // 한 프레임 튀고 다음 프레임에 돌아온다
      out.push(filter.update(point, i * DT));
    }
    return out;
  };
  const clean = run(false), spiked = run(true);
  const excursion = Math.max(...clean.map((c, i) => Math.hypot(c[0] - spiked[i][0], c[1] - spiked[i][1])));
  assert.ok(excursion < 6, `이상치가 낸 출력 이탈 ${excursion.toFixed(2)}px`);
  // 속도 상태도 오염되지 않아 이상치 뒤 프레임이 평소처럼 움직인다
  assert.ok(Math.hypot(spiked[52][0] - clean[52][0], spiked[52][1] - clean[52][1]) < 6);
});

test('스파이크 게이트: 이상치 뒤 응시점 근처로 돌아오는 프레임은 보류분을 버린다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 10; i++) filter.update([500, 400], i * DT);
  const held = filter.update([900, 400], 10 * DT);
  assert.deepEqual(held, [500, 400]); // 보류 중에는 출력이 그대로
  assert.ok(filter.pending);
  filter.update([505, 402], 11 * DT);
  assert.equal(filter.pending, null);
});

test('스파이크 게이트: 연속 두 프레임 도약은 바로 확정되어 멈추지 않는다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT);
  assert.deepEqual(filter.update([900, 400], 20 * DT), [500, 400]); // 첫 프레임: 보류
  const confirmed = filter.update([900, 400], 21 * DT);              // 둘째 프레임: 확정
  assert.ok(Math.abs(confirmed[0] - 900) < 1, `확정 후 ${confirmed[0]}`);
  // 이후 새 응시점에 머문다(옛 점으로 끌려가지도, 멈춰 서지도 않는다)
  let last;
  for (let i = 22; i < 30; i++) last = filter.update([900, 400], i * DT);
  assert.ok(Math.abs(last[0] - 900) < 1 && Math.abs(last[1] - 400) < 1);
});

test('스파이크 게이트: 서로 맞지 않는 큰 점이 이어져도 두 프레임 안에 확정한다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT);
  filter.update([900, 400], 20 * DT);
  filter.update([100, 900], 21 * DT); // 보류 점과도 안 맞는다 → 갈아 끼움
  const out = filter.update([1500, 100], 22 * DT); // 보류 두 번 → 마지막 점으로 확정
  assert.ok(Math.hypot(out[0] - 1500, out[1] - 100) < 1);
});

test('계단 응답: 400px 도약의 90%에 250ms 안에(9Hz) 닿는다', () => {
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 20; i++) filter.update([500, 400], i * DT);
  const t0 = 20 * DT;
  let reached = null;
  for (let i = 0; i < 6 && reached === null; i++) {
    const out = filter.update([900, 400], t0 + i * DT);
    if ((out[0] - 500) / 400 >= 0.9) reached = i * DT;
  }
  assert.ok(reached !== null && reached < 250, `90% 도달 ${reached}ms`);
});

test('계단 응답: 잡음이 있어도 도약을 두 프레임 만에 확정하고 새 응시점 근처에 머문다', () => {
  // 확정 값은 두 점의 평균이라 잡음 σ의 약 70%만큼 흔들린다. 그래서 작은 잡음(σ 12·9px)은 90%·250ms를,
  // 실제 크기 잡음(σ 38·27px)은 75%·250ms와 1초 뒤 50px 이내를 확인한다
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
      assert.ok(Math.abs(last[0] - 900) < 50, `seed ${seed}: 끝 ${last[0].toFixed(0)}`);
    }
  }
});

test('120px 아래 이동도 몇 초 안에 따라간다(게이트에 안 걸리는 이동)', () => {
  const rand = mulberry32(7);
  const filter = new PoseAdaptiveFilter();
  for (let i = 0; i < 40; i++) filter.update(noisy(rand, [500, 400]), i * DT);
  let out;
  for (let i = 0; i < 18; i++) out = filter.update(noisy(rand, [600, 400]), (40 + i) * DT); // 약 2초
  assert.ok(out[0] > 560, `100px 이동 뒤 x=${out[0].toFixed(0)}`);
});

test('머리 회전 부스트: 시선+머리 램프에서 headYaw를 주면 따라가는 지연이 눈에 띄게 작다', () => {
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
    assert.ok(withHead < without * 0.8, `잡음 ${noise}: 머리 정보 있음 ${withHead.toFixed(1)}px, 없음 ${without.toFixed(1)}px`);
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
  assert.ok(core.jitter(b) < core.jitter(a) * 1.25, `${core.jitter(b).toFixed(1)} vs ${core.jitter(a).toFixed(1)}`);
});

test('신뢰도 감쇠: confidence 0.2는 0.95보다 떨림과 흔들림이 훨씬 작다', () => {
  const jitterAt = confidence => {
    const rand = mulberry32(8);
    const filter = new PoseAdaptiveFilter();
    const out = [];
    for (let i = 0; i < 600; i++) out.push(filter.update(noisy(rand, [960, 540]), i * DT, {confidence}));
    return core.jitter(out.slice(30));
  };
  const high = jitterAt(0.95), low = jitterAt(0.2);
  assert.ok(low < high * 0.5, `낮은 신뢰도 ${low.toFixed(1)}px, 보통 ${high.toFixed(1)}px`);

  // 120px 아래의 짧은 오검출 3프레임이 커서를 얼마나 끄는가
  const deflection = confidence => {
    const filter = new PoseAdaptiveFilter();
    for (let i = 0; i < 40; i++) filter.update([500, 400], i * DT, {confidence});
    let peak = 0;
    for (let i = 0; i < 3; i++) peak = Math.max(peak, filter.update([590, 400], (40 + i) * DT, {confidence})[0] - 500);
    return peak;
  };
  const dHigh = deflection(0.95), dLow = deflection(0.2);
  assert.ok(dLow < dHigh * 0.5, `끌림 낮은 신뢰도 ${dLow.toFixed(1)}px, 보통 ${dHigh.toFixed(1)}px`);
});

test('confidenceFactor: 0.7 이상·없음·숫자 아님은 1, 낮을수록 매끄럽게 줄고 0.15에서 멈춘다', () => {
  for (const c of [undefined, null, NaN, 'x', 0.7, 0.95, 1, 5]) assert.equal(confidenceFactor(c), 1, String(c));
  const values = [0.69, 0.6, 0.5, 0.4, 0.3, 0.2, 0.15].map(confidenceFactor);
  for (let i = 1; i < values.length; i++) assert.ok(values[i] < values[i - 1]);
  assert.ok(values[0] > 0.95); // 0.7 근처는 거의 끊김 없이 이어진다
  assert.equal(confidenceFactor(0), confidenceFactor(0.15));
  assert.equal(confidenceFactor(-3), confidenceFactor(0.15));
});

test('호환: update(point)와 update(point, time)과 meta가 없는 호출이 모두 동작하고 같은 값을 낸다', () => {
  const rand = mulberry32(2);
  const points = Array.from({length: 40}, () => noisy(rand, [300, 300]));
  const one = new PoseAdaptiveFilter(), two = new PoseAdaptiveFilter(), three = new PoseAdaptiveFilter();
  points.forEach((p, i) => {
    const a = one.update(p);                          // 시간 없음 → 기본 간격 약 110ms
    const b = two.update(p, i * 110);
    const c = three.update(p, i * 110, undefined);
    assert.ok(a.every(Number.isFinite) && b.every(Number.isFinite));
    assert.deepEqual(b, c);
    assert.ok(Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-9); // 110ms 간격이면 기본 간격과 같은 결과
  });
  assert.deepEqual(new PoseAdaptiveFilter().update([12, 34]), [12, 34]); // 첫 점은 그대로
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
  // 1초 넘게 끊긴 뒤에는 낡은 응시점을 버리고 새로 시작한다
  const far = new PoseAdaptiveFilter();
  far.update([0, 0], 0);
  const out = far.update([800, 600], 5000);
  assert.deepEqual(out, [800, 600]);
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
  used.update([1900, 1000], 99999); // 보류 중인 스파이크도 남겨 둔다
  used.update([200, 100], 100110);
  used.reset();
  assert.equal(used.value, null);
  assert.equal(used.pending, null);
  assert.equal(used.head, null);
  assert.equal(used.time, null);
  assert.deepEqual(used.speed, [0, 0]);
  assert.equal(used.headSpeed, 0);
  const fresh = new PoseAdaptiveFilter();
  for (const s of stream) assert.deepEqual(used.update(s.p, s.t, s.m), fresh.update(s.p, s.t, s.m));
});

test('생성자: 옵션 기본값과 사용자 지정값', () => {
  const d = new PoseAdaptiveFilter();
  assert.deepEqual([d.minCutoff, d.beta, d.dCutoff, d.spikePx, d.headBoost], [0.25, 0.004, 1.0, 120, 0.04]);
  const c = new PoseAdaptiveFilter({spikePx: 50, headBoost: 0.1});
  assert.equal(c.spikePx, 50);
  assert.equal(c.headBoost, 0.1);
  // spikePx를 줄이면 더 작은 점프도 보류한다
  for (let i = 0; i < 5; i++) c.update([0, 0], i * DT);
  assert.deepEqual(c.update([80, 0], 5 * DT), [0, 0]);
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
