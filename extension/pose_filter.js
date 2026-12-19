// 머리 자세·신뢰도를 보는 적응형 시선 커서 필터(GazePoseFilter). DOM 없는 순수 계산이라 Node 테스트도 같은 파일을 require한다.
// 시선 값은 초당 약 9번(약 111ms 간격) 온다. core.js의 OneEuroFilter와 같은 update(point, time) 모양이고,
// 세 번째 인자 meta({confidence, headYaw, headPitch, headRoll})는 없어도 된다.
//
// 필터 구성(프레임마다 위에서 아래로):
//   1) 3점 스파이크 사전 게이트: 지금 출력에서 spikePx보다 멀리 튄 점은 바로 쓰지 않고 한 프레임 보류한다.
//      다음 프레임이 옛 응시점으로 돌아오면 한 프레임짜리 이상치라서 버리고, 보류한 점 근처에서 이어지면 진짜 도약(saccade)이라
//      두 점의 평균으로 바로 건너간다. 그래서 400px 도약도 2번째 프레임(약 111ms)에 따라잡고, 이상치 한 번은 커서를 건드리지 않는다.
//   2) One Euro 핵심(신뢰도·머리 회전으로 조절): 컷오프 fc = 정지 컷오프 + β·속도 + 머리 부스트, α = 2π·fc·dt / (1 + 2π·fc·dt).
//      떨림 수학: 9Hz(dt=0.111s)에서 σx=38px, σy=27px 잡음의 2D 떨림은 √(38²+27²) ≈ 46.6px이다.
//      지수평균의 표준편차 비는 √(α/(2-α))라서 4배 넘게 줄이려면(11.6px 미만) α가 0.12 아래여야 하고, 5~9px을 노리면 α ≈ 0.04~0.09(fc ≈ 0.06~0.14Hz)다.
//      정지 컷오프는 minCutoff·restGain(= 0.25·0.25 ≈ 0.06Hz)으로 잡고(α ≈ 0.04), 웜업 평균과 속도 항이 조금 올려 실제로 6~8px이 나온다.
//      속도는 (점 - 출력)/dt를 평활한 값인데, 정지 중 잡음만으로도 약 200~400px/s가 나온다. β=0.004를 그대로 곱하면 컷오프가 1~2Hz로 뛰어
//      떨림이 13px 넘게 남으므로, 속도 항에는 noiseFloor(450px/s) 아래를 0으로 누르는 부드러운 데드존(softRamp)을 건다.
//      진짜 이동(100px 옮겨 가면 평활 속도가 약 900px/s)은 데드존을 넘겨 컷오프를 1~2Hz로 올리므로 몇 프레임 만에 따라간다.
//      웜업: 새 응시(첫 점, 도약 확정 직후) 초반에는 α를 1/(n+1)(= 지금까지 점의 평균)보다 작게 두지 않아 처음 오차가 σ/√n으로 빨리 줄어든다.
//   3) 신뢰도 감쇠: confidence가 0.7보다 낮으면 α에 (c/0.7)²을 곱해 점점 더 무겁게 거른다.
(() => {
  if (globalThis.GazePoseFilter) return;

  const DEFAULT_DT = 0.11;      // 시간이 없거나 거꾸로 갈 때 쓰는 시선 간격(초)
  const MIN_DT = 0.001;
  const MAX_DT = 1.0;
  const CONF_MIN = 0.15;        // 신뢰도 하한(0에 가까운 값이 필터를 완전히 멈추지 않게)
  const CONF_KNEE = 0.7;        // 이 값 이상이면 감쇠 없음

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  // 컷오프(Hz) → 지수평균 계수. 1/(1 + 1/(2π·fc·dt))와 같다
  function alphaOf(cutoff, dt) {
    const x = 2 * Math.PI * Math.max(cutoff, 0) * dt;
    return x / (1 + x);
  }

  // 부드러운 데드존: s ≤ floor이면 0, floor~2·floor는 제곱으로 천천히 올라가고, 그 뒤는 기울기 1로 이어진다(미분 연속).
  // 정지 응시의 잡음 속도(차분은 잡음을 크게 키운다)가 β·속도 항으로 컷오프를 밀어 올리지 못하게 막는다.
  //   floor < s < 2·floor : (s - floor)² / (2·floor)    (2·floor에서 floor/2, 기울기 1)
  //   s ≥ 2·floor         : s - 1.5·floor
  function softRamp(s, floor) {
    if (!(s > floor)) return 0;
    if (s < 2 * floor) return (s - floor) ** 2 / (2 * floor);
    return s - 1.5 * floor;
  }

  // 신뢰도 → 감쇠 계수 g (0.7 이상 또는 없음/숫자 아님 = 1, 그보다 낮으면 (c/0.7)²로 매끄럽게 줄어든다)
  //   c = 0.95 → 1,  c = 0.5 → 0.51,  c = 0.2 → 0.082,  c ≤ 0.15 → 0.046
  function confidenceFactor(confidence) {
    const c = Number(confidence);
    if (confidence === null || confidence === undefined || !Number.isFinite(c)) return 1;
    const clamped = clamp(c, CONF_MIN, 1);
    return clamped >= CONF_KNEE ? 1 : (clamped / CONF_KNEE) ** 2;
  }

  class PoseAdaptiveFilter {
    // minCutoff: 정지 응시 컷오프 기준(Hz), beta: 속도 계수, dCutoff: 속도 평활 컷오프(Hz),
    // spikePx: 스파이크 판정 거리(px), headBoost: 머리 각속도(deg/s) 1당 올리는 컷오프(Hz)
    // 아래는 추가 조절값: restGain(정지 컷오프 배율), noiseFloor(px/s, 이 속도 아래는 잡음으로 봄),
    //   headFloor(deg/s, 머리 자세 잡음), maxCutoff(Hz), headRadians(true면 머리 각도를 라디안으로 읽음)
    constructor(options = {}) {
      const {
        minCutoff = 0.25, beta = 0.004, dCutoff = 1.0, spikePx = 120, headBoost = 0.04,
        restGain = 0.25, noiseFloor = 450, headFloor = 6, maxCutoff = 6, headRadians = false,
      } = options;
      this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
      this.spikePx = spikePx; this.headBoost = headBoost;
      this.restGain = restGain; this.noiseFloor = noiseFloor; this.headFloor = headFloor;
      this.maxCutoff = maxCutoff; this.headRadians = headRadians;
      this.reset();
    }

    // 모든 내부 상태를 처음으로 되돌린다
    reset() {
      this.value = null;      // 필터 출력 [x, y]
      this.speed = [0, 0];    // 평활한 속도 벡터(px/s) = LPF((point - value) / dt)
      this.time = null;       // 직전 유효 시각(ms)
      this.pending = null;    // 보류 중인 스파이크 후보 {point, count}
      this.head = null;       // 직전 머리 자세 [yaw, pitch]
      this.headSpeed = 0;     // 평활한 머리 각속도(deg/s)
      this.count = 0;         // 현재 응시에 쌓인 표본 수(웜업 평균에 쓴다)
    }

    // point: [x, y] px, time: ms(없어도 됨), meta: {confidence, headYaw, headPitch, headRoll}(없어도 됨)
    update(point, time, meta) {
      const p = [Number(point?.[0]), Number(point?.[1])];
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return this.value ? [...this.value] : null;

      // 시간 처리: 없음/NaN → 약 110ms, 거꾸로·같은 시각 → 약 110ms, 그 외 (time - 직전)/1000을 [0.001, 1]로 자른다
      let dt = DEFAULT_DT, gap = 0;
      if (Number.isFinite(time)) {
        if (this.time !== null && time > this.time) { gap = (time - this.time) / 1000; dt = clamp(gap, MIN_DT, MAX_DT); }
        if (this.time === null || time !== this.time) this.time = time; // 같은 시각이 또 오면 직전 시각을 그대로 둔다
      } else this.time = null; // 시각이 끊기면 다음 유효 시각은 기본 간격으로 시작한다

      this.updateHead(meta, dt);

      if (this.value === null || gap > MAX_DT) { // 첫 점이거나 1초 넘게 끊겼다면 옛 응시점은 낡았으니 새로 시작
        this.value = p; this.speed = [0, 0]; this.pending = null; this.count = 1;
        return [...this.value];
      }

      const g = confidenceFactor(meta?.confidence);

      // 3점 스파이크 사전 게이트
      if (this.pending) {
        const held = this.pending;
        if (dist(p, this.value) <= this.spikePx) {
          this.pending = null; // 옛 응시점으로 돌아옴 = 한 프레임 이상치, 보류분은 통째로 버린다
        } else if (dist(p, held.point) <= this.spikePx || held.count >= 2) {
          // 보류한 점 근처에서 이어짐 = 진짜 도약. (계속 서로 안 맞는 점이 두 프레임 이어져도 멈춰 서지 않게 마지막 점으로 확정)
          const consistent = dist(p, held.point) <= this.spikePx;
          const target = consistent ? [(held.point[0] + p[0]) / 2, (held.point[1] + p[1]) / 2] : p;
          const w = 0.5 + 0.5 * g; // 신뢰도가 낮으면 한 번에 다 건너가지 않는다
          this.value = this.value.map((v, k) => v + w * (target[k] - v));
          this.speed = [0, 0]; this.pending = null; this.count = 2;
          return [...this.value];
        } else {
          held.point = p; held.count++; // 서로 다른 곳으로 튀는 점: 보류 후보를 갈아 끼운다
          return [...this.value];
        }
      } else if (dist(p, this.value) > this.spikePx) {
        this.pending = {point: p, count: 1}; // 출력은 그대로 두고 다음 프레임에서 판정
        return [...this.value];
      }

      // One Euro 핵심: 속도(= 출력과의 차이 / dt)를 평활 → 컷오프 → α
      const aD = alphaOf(this.dCutoff, dt);
      this.speed = p.map((v, k) => aD * ((v - this.value[k]) / dt) + (1 - aD) * this.speed[k]);
      const cutoff = Math.min(this.maxCutoff,
        this.minCutoff * this.restGain
        + this.beta * softRamp(Math.hypot(...this.speed), this.noiseFloor)
        + this.headBoost * softRamp(this.headSpeed, this.headFloor));
      // 웜업: 새 응시 초반에는 1/(n+1)(= 지금까지 점들의 평균)보다 느리게 따라가지 않는다
      const alpha = Math.max(alphaOf(cutoff, dt), 1 / (this.count + 1)) * g;
      this.value = this.value.map((v, k) => v + alpha * (p[k] - v));
      this.count++;
      return [...this.value];
    }

    // 머리 각속도 = hypot(Δyaw, Δpitch) / dt (deg/s). 두 프레임 연속으로 유한한 자세가 있을 때만 갱신, 없으면 0으로 가라앉는다
    updateHead(meta, dt) {
      const k = this.headRadians ? 180 / Math.PI : 1;
      const yaw = Number(meta?.headYaw) * k, pitch = Number(meta?.headPitch) * k;
      let raw = 0;
      if (Number.isFinite(yaw) && Number.isFinite(pitch)) {
        if (this.head) raw = Math.hypot(yaw - this.head[0], pitch - this.head[1]) / dt;
        this.head = [yaw, pitch];
      } else this.head = null;
      const a = alphaOf(this.dCutoff, dt);
      this.headSpeed = a * raw + (1 - a) * this.headSpeed;
    }
  }

  globalThis.GazePoseFilter = {PoseAdaptiveFilter, confidenceFactor, softRamp, alphaOf};
  if (typeof module !== 'undefined') module.exports = globalThis.GazePoseFilter;
})();
