// 머리 자세·신뢰도를 보는 연속 적응형 One Euro 시선 커서 필터(GazePoseFilter). DOM 없는 순수 계산이라 Node 테스트도 같은 파일을 require한다.
// 시선 값은 초당 약 9번(약 111ms 간격) 온다. core.js의 OneEuroFilter와 같은 update(point, time) 모양이고,
// 세 번째 인자 meta({confidence, headYaw, headPitch, headRoll})는 없어도 된다.
//
// 사용자 피드백(2026-12-19): 이전 버전의 응시 고정 게이트(120px 보류·순간이동), 낮은 정지 배율(restGain=0.25),
// 속도 데드존(noiseFloor=450px/s) 때문에 커서가 한곳에 달라붙었다가 튀는 불편한 느낌이 났다.
// 그래서 보류·고정·데드존을 모두 제거하고, 작은 이동이든 큰 이동이든 첫 프레임부터 바로 부드럽게 따라가는 연속 One Euro로 단순화했다:
//   fc = clamp(minCutoff + β·|속도| + headBoost·softRamp(headSpeed, headFloor), minCutoff, maxCutoff)
//   α  = alphaOf(fc, dt) · confidenceFactor(confidence)
//   out = out + α · (point - out)
(() => {
  if (globalThis.GazePoseFilter) return;

  const DEFAULT_DT = 0.11;      // 시간이 없거나 거꾸로 갈 때 쓰는 시선 간격(초)
  const MIN_DT = 0.001;
  const MAX_DT = 1.0;
  const CONF_MIN = 0.35;        // 신뢰도 하한: 낮은 신뢰도에서도 커서가 멈추지 않게 부드럽게만 완화한다
  const CONF_KNEE = 0.7;        // 이 값 이상이면 감쇠 없음

  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  // 컷오프(Hz) → 지수평균 계수. 1/(1 + 1/(2π·fc·dt))와 같다
  function alphaOf(cutoff, dt) {
    const x = 2 * Math.PI * Math.max(cutoff, 0) * dt;
    return x / (1 + x);
  }

  // 부드러운 데드존: s ≤ floor이면 0, floor~2·floor는 제곱으로 올라가고 그 뒤는 기울기 1로 이어진다(머리 각속도 잡음 억제용)
  function softRamp(s, floor) {
    if (!(s > floor)) return 0;
    if (s < 2 * floor) return (s - floor) ** 2 / (2 * floor);
    return s - 1.5 * floor;
  }

  // 신뢰도 → 완만한 가중 계수 g (0.7 이상 또는 없음/숫자 아님 = 1, 낮을수록 0.5 + 0.5·(c/0.7)로 최소 0.75까지 부드럽게 줄어든다)
  // 낮은 신뢰도 프레임의 떨림은 줄이면서도 커서가 얼어붙지 않게 한다
  function confidenceFactor(confidence) {
    const c = Number(confidence);
    if (confidence === null || confidence === undefined || !Number.isFinite(c)) return 1;
    const clamped = clamp(c, CONF_MIN, 1);
    return clamped >= CONF_KNEE ? 1 : 0.5 + 0.5 * (clamped / CONF_KNEE);
  }

  class PoseAdaptiveFilter {
    // minCutoff: 정지 시 기본 컷오프(Hz), beta: 속도 계수, dCutoff: 속도 평활 컷오프(Hz),
    // headBoost: 머리 각속도(deg/s) 1당 올리는 컷오프(Hz), headFloor: 머리 자세 잡음 문턱(deg/s),
    // maxCutoff: 최대 컷오프(Hz), headRadians: true면 머리 각도를 라디안으로 읽음
    constructor(options = {}) {
      const {
        minCutoff = 0.2, beta = 0.002, dCutoff = 1.0,
        headBoost = 0.03, headFloor = 6, maxCutoff = 6, headRadians = false,
      } = options;
      this.minCutoff = minCutoff; this.beta = beta; this.dCutoff = dCutoff;
      this.headBoost = headBoost; this.headFloor = headFloor;
      this.maxCutoff = maxCutoff; this.headRadians = headRadians;
      this.reset();
    }

    // 모든 내부 상태를 처음으로 되돌린다
    reset() {
      this.value = null;      // 필터 출력 [x, y]
      this.speed = [0, 0];    // 평활한 속도 벡터(px/s) = LPF((point - value) / dt)
      this.time = null;       // 직전 유효 시각(ms)
      this.head = null;       // 직전 머리 자세 [yaw, pitch]
      this.headSpeed = 0;     // 평활한 머리 각속도(deg/s)
    }

    // point: [x, y] px, time: ms(없어도 됨), meta: {confidence, headYaw, headPitch, headRoll}(없어도 됨)
    update(point, time, meta) {
      const p = [Number(point?.[0]), Number(point?.[1])];
      if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) return this.value ? [...this.value] : null;

      // 시간 처리: 없음/NaN/거꾸로/같은 시각 → 기본 간격 약 110ms, 그 외 (time - 직전)/1000을 [0.001, 1]로 자른다
      let dt = DEFAULT_DT, gap = 0;
      if (Number.isFinite(time)) {
        if (this.time !== null && time > this.time) { gap = (time - this.time) / 1000; dt = clamp(gap, MIN_DT, MAX_DT); }
        if (this.time === null || time !== this.time) this.time = time;
      } else this.time = null;

      this.updateHead(meta, dt);

      if (this.value === null || gap > MAX_DT) { // 첫 점이거나 1초 넘게 끊겼으면 바로 새 위치로 시작
        this.value = p; this.speed = [0, 0];
        return [...this.value];
      }

      // 연속 One Euro: 보류·데드존 없이 모든 크기의 이동에 첫 프레임부터 반응한다
      const aD = alphaOf(this.dCutoff, dt);
      this.speed = p.map((v, k) => aD * ((v - this.value[k]) / dt) + (1 - aD) * this.speed[k]);
      const cutoff = clamp(
        this.minCutoff
        + this.beta * Math.hypot(...this.speed)
        + this.headBoost * softRamp(this.headSpeed, this.headFloor),
        this.minCutoff, this.maxCutoff);
      const alpha = alphaOf(cutoff, dt) * confidenceFactor(meta?.confidence);
      this.value = this.value.map((v, k) => v + alpha * (p[k] - v));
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
