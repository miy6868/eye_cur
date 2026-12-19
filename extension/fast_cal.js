(() => {
  if (globalThis.GazeFastCal) return;
  // 빠른 보정(고정 응시 잠금 보정) 순수 계산 모음. DOM 없이 동작해서 Node 테스트도 같은 파일을 require한다.
  // 기록 형식은 core.js gazeRecord와 같다: {gaze: [x, y], time: 점이 나타난 뒤 촬영까지(ms), ...선택 필드}

  // 점 순서(10단계): 가운데(4)에서 시작해 위쪽(1)으로 올라간 뒤 시계방향으로 외곽 8점을 한 바퀴 돌고(1→2→3→8→7→6→5→0), 마지막에 다시 가운데(4)로 돌아온다.
  // 가운데를 건너뛰거나 화면 반대편으로 크게 튀는 구간이 없고, 처음과 끝이 같은 점이라 두 값의 차이로 그동안 쌓인 선형 흐름(drift)을 걷어낸다(cancelLinearDrift)
  const FAST_CALIBRATION_ORDER = [4, 1, 2, 3, 8, 7, 6, 5, 0, 4];
  // 기본값(ms 단위). 실제 설정이 오면 PointCollector가 덮어쓴다.
  // lead_ms: 첫 점 시계를 시작하기 전 대기 / settle_ms: 점이 나타난 뒤 눈이 따라붙을 때까지 버리는 시간
  // bottom_settle_ms: 맨 아랫줄(target[1] >= 0.75)은 눈꺼풀이 내려와서 120ms 더 기다린다
  // collect_ms: 최대 모으는 시간 / min_collect_ms: 일찍 잠글 수 있는 최소 모으는 시간
  // min_records: 시간이 다 찼을 때 필요한 최소 기록 수 / lock_records: 안정 판정에 보는 최근 기록 수
  // timeout_ms: 눈을 감는 등으로 기록이 모자라도 이 시간이 지나면 넘어간다
  // lock_mad_rad / lock_mad_mm: 안정 판정 문턱(각도 rad, 평면 mm). 최근 기록의 MAD 분산이 이보다 작으면 잠근다
  const FAST_CAL_DEFAULTS = {
    lead_ms: 350,
    settle_ms: 380,
    bottom_settle_ms: 500,
    collect_ms: 720,
    min_collect_ms: 520,
    min_records: 6,
    lock_records: 6,
    timeout_ms: 1800,
    lock_mad_rad: 0.025,
    lock_mad_mm: 24,
  };
  // 값 크기로 단위를 가른다: 최대 절댓값이 이보다 크면 mm 평면 값, 아니면 rad 각도(시선 각도는 항상 2 rad보다 작다)
  const MM_MAGNITUDE = 2.0;
  // 이 필드들은 같은 [x, y](또는 3차원) 벡터라서 점마다 성분별 중앙값을 낸다
  const VECTOR_FIELDS = ['gazeNormalized', 'gazeCamera', 'gazePlane', 'gazeEyePlane', 'head', 'eyeCenter', 'faceCenter'];
  // 흐름 제거 대상: 점 사이를 이어 붙여도 되는 시선 입력들
  const DRIFT_FIELDS = ['gaze', 'gazeNormalized', 'gazeCamera', 'gazePlane', 'gazeEyePlane'];
  // lidToIris는 아래 robustPointSummary에서 배열([왼쪽, 오른쪽])도 받는다
  const SCALAR_FIELDS = ['openness', 'lidToIris', 'ear'];

  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const isNum = value => typeof value === 'number' && Number.isFinite(value);
  const isVec = (value, length) => Array.isArray(value) && (length === undefined ? value.length > 0 : value.length === length) && value.every(isNum);
  const validGaze = gaze => isVec(gaze, 2);
  function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }
  // 성분별 중앙값. vectors는 길이가 같은 숫자 배열들
  const medianVector = vectors => vectors[0].map((_, k) => median(vectors.map(v => v[k])));
  // 값 크기로 단위 고르기: kind가 명시되면 그대로, 없으면(또는 'auto') 크기로 판정. 반환: 'mm' | 'rad'
  function unitOf(kind, vectors) {
    const name = typeof kind === 'string' ? kind.toLowerCase() : 'auto';
    if (['mm', 'plane', 'eyeplane'].includes(name)) return 'mm';
    if (['rad', 'normalized', 'camera'].includes(name)) return 'rad';
    let largest = 0;
    for (const v of vectors) for (const x of v) largest = Math.max(largest, Math.abs(x));
    return largest > MM_MAGNITUDE ? 'mm' : 'rad';
  }

  // 점 하나에서 기록을 모으며 "아직 눈이 따라붙는 중 / 모으는 중 / 안정되어 잠김 / 시간 초과"를 알려 준다.
  // 시간(elapsedMs, record.time)은 모두 점이 나타난 뒤 지난 ms
  class PointCollector {
    // target: [tx, ty] (0~1). cal은 FAST_CAL_DEFAULTS 위에 덮어쓰고, options.kind는 안정 판정 단위('mm'/'rad'/'auto')
    constructor(target, cal = {}, options = {}) {
      this.target = target;
      this.cal = {...FAST_CAL_DEFAULTS, ...cal};
      this.options = options;
      // 맨 아랫줄은 눈꺼풀이 내려와 시선이 늦게 안정되므로 더 오래 기다린다
      this.minSettle = (Array.isArray(target) && target[1] >= 0.75) ? this.cal.bottom_settle_ms : this.cal.settle_ms;
      this.records = [];
    }
    // 기록 하나 넣기. 쓸 수 없는 기록이나 아직 눈이 따라붙기 전(time < minSettle) 기록은 버린다. 저장했으면 true
    add(record) {
      if (!record || !isNum(record.time) || !validGaze(record.gaze)) return false;
      if (record.time < this.minSettle) return false;
      this.records.push(record);
      return true;
    }
    // 최근 lock_records개 기록의 분산을 잰다. 기록이 모자라면 stability 0
    // 분산 = 성분별 MAD(중앙값 절대편차)를 이은 길이 hypot(MAD_x, MAD_y). 한두 프레임 튄 값에 덜 흔들린다
    // stability = 1 - 분산 / (2 × 문턱) 을 0~1로 자른 값: 분산 0이면 1, 문턱이면 0.5, 문턱의 2배 이상이면 0
    measure(kind) {
      const need = this.cal.lock_records;
      if (this.records.length < need || need < 1) return {stable: false, stability: 0, mad: Infinity};
      const window = this.records.slice(-need).map(r => r.gaze);
      const threshold = unitOf(kind, window) === 'mm' ? this.cal.lock_mad_mm : this.cal.lock_mad_rad;
      const center = medianVector(window);
      const mad = Math.hypot(...center.map((c, k) => median(window.map(v => Math.abs(v[k] - c)))));
      return {stable: mad <= threshold, stability: clamp(1 - mad / (2 * threshold), 0, 1), mad};
    }
    // kind: 'mm'/'plane' → mm 평면 문턱, 'rad'/'normalized'/'camera' → 각도 문턱, 없거나 'auto' → 값 크기로 판정
    isStable(kind) { return this.measure(kind).stable; }
    // 지금(elapsedMs)의 상태: {phase, done, stability, count}
    status(elapsedMs) {
      const {stable, stability} = this.measure(this.options.kind);
      const count = this.records.length;
      if (elapsedMs < this.minSettle) return {phase: 'settling', done: false, stability, count};
      // 일찍 잠금: 최소 모으는 시간이 지났고 최근 기록이 안정되면 바로 다음 점으로
      if (elapsedMs >= this.minSettle + this.cal.min_collect_ms && count >= this.cal.lock_records && stable) return {phase: 'locked', done: true, stability, count};
      // 끝까지 모으기: 안정되지 않아도 모으는 시간이 다 찼고 기록이 충분하면 넘어간다
      if (elapsedMs >= this.minSettle + this.cal.collect_ms && count >= this.cal.min_records) return {phase: 'collecting', done: true, stability, count};
      // 시간 초과: 눈을 감아 기록이 모자라도 더는 기다리지 않는다(기록이 없으면 호출한 쪽이 이 점을 건너뛴다)
      if (elapsedMs >= this.cal.timeout_ms) return {phase: 'timeout', done: true, stability, count};
      return {phase: 'collecting', done: false, stability, count};
    }
  }

  // 3×3 행렬(행 우선 9개) 도우미
  const det3 = m => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
  // 역행렬의 전치 (M^-T) = 여인수 행렬 / det. 특이하면 null
  function inverseTranspose3(m) {
    const d = det3(m);
    if (!Number.isFinite(d) || Math.abs(d) < 1e-12) return null;
    return [
      (m[4] * m[8] - m[5] * m[7]) / d, (m[5] * m[6] - m[3] * m[8]) / d, (m[3] * m[7] - m[4] * m[6]) / d,
      (m[2] * m[7] - m[1] * m[8]) / d, (m[0] * m[8] - m[2] * m[6]) / d, (m[1] * m[6] - m[0] * m[7]) / d,
      (m[1] * m[5] - m[2] * m[4]) / d, (m[2] * m[3] - m[0] * m[5]) / d, (m[0] * m[4] - m[1] * m[3]) / d,
    ];
  }
  // R^T R = I 과 det = +1을 얼마나 지키는지의 최대 오차
  function rotationError(r) {
    let worst = Math.abs(det3(r) - 1);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      const dot = r[i] * r[j] + r[3 + i] * r[3 + j] + r[6 + i] * r[6 + j];
      worst = Math.max(worst, Math.abs(dot - (i === j ? 1 : 0)));
    }
    return worst;
  }
  // 가장 가까운 회전 행렬(극분해의 직교 부분). 뉴턴 반복 R ← (R + R^-T) / 2 가 직교 행렬로 수렴한다.
  // det <= 0 이거나 특이하면 null (거울상이거나 퇴화한 행렬)
  function nearestRotation(m) {
    if (!isVec(m, 9) || det3(m) <= 1e-9) return null;
    let r = m;
    for (let i = 0; i < 50; i++) {
      const inv = inverseTranspose3(r);
      if (!inv) return null;
      const next = r.map((v, k) => (v + inv[k]) / 2);
      const change = Math.max(...next.map((v, k) => Math.abs(v - r[k])));
      r = next;
      if (change < 1e-15) break;
    }
    return rotationError(r) < 1e-9 ? r : null;
  }
  // 열 벡터를 차례로 직교화하는 그람-슈미트(극분해가 실패했을 때의 두 번째 방법). 세 번째 열은 외적으로 정해 det = +1을 보장한다
  function gramSchmidt(m) {
    if (!isVec(m, 9)) return null;
    const col = k => [m[k], m[3 + k], m[6 + k]];
    const unit = v => { const n = Math.hypot(...v); return n > 1e-12 ? v.map(x => x / n) : null; };
    const a = unit(col(0));
    if (!a) return null;
    const c1 = col(1), dot = a[0] * c1[0] + a[1] * c1[1] + a[2] * c1[2];
    const b = unit(c1.map((x, k) => x - dot * a[k]));
    if (!b) return null;
    const c = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const r = [a[0], b[0], c[0], a[1], b[1], c[1], a[2], b[2], c[2]];
    return rotationError(r) < 1e-9 ? r : null;
  }
  // 기록들의 normRotation 9개 값을 성분별 중앙값으로 합치고 올바른 회전 행렬로 바로잡는다.
  // 중앙값 행렬이 퇴화하면 중앙값에 가장 가까운 기록 하나의 회전을 쓴다. 쓸 수 있는 회전이 하나도 없으면 undefined
  function mergeRotation(records) {
    const rotations = records.map(r => r.normRotation).filter(r => isVec(r, 9));
    if (!rotations.length) return undefined;
    const merged = medianVector(rotations);
    const fixed = nearestRotation(merged) || gramSchmidt(merged);
    if (fixed && det3(fixed) > 0) return fixed;
    const distance = r => r.reduce((sum, v, k) => sum + (v - merged[k]) ** 2, 0);
    for (const r of [...rotations].sort((a, b) => distance(a) - distance(b))) {
      const valid = nearestRotation(r) || gramSchmidt(r);
      if (valid) return valid;
    }
    return undefined;
  }

  // 점 하나의 기록들 → 이상치를 거른 중앙값 요약. 쓸 수 있는 기록(2차원 gaze가 모두 유한)이 없으면 null
  // 이상치 거르기(기록이 4개 이상일 때): 중앙값 점에서 각 기록까지 거리의 중앙값 = 방사형 MAD.
  // 거리가 2.5 × max(MAD, 바닥값)을 넘는 기록(순간적으로 다른 데를 본 프레임)을 버린다.
  // 바닥값은 단위별로 둬서 MAD가 0이거나 아주 작을 때(거의 같은 기록들)도 정상 기록을 버리지 않는다. 남는 기록이 절반보다 적으면 거르지 않는다
  const OUTLIER_FLOOR = {rad: 0.004, mm: 4};
  const OUTLIER_SIGMAS = 2.5;
  function robustPointSummary(records) {
    if (!Array.isArray(records)) return null;
    const valid = records.filter(r => r && validGaze(r.gaze));
    if (!valid.length) return null;
    let kept = valid;
    if (valid.length >= 4) {
      const gazes = valid.map(r => r.gaze);
      const center = medianVector(gazes);
      const distances = gazes.map(g => Math.hypot(g[0] - center[0], g[1] - center[1]));
      const limit = OUTLIER_SIGMAS * Math.max(median(distances), OUTLIER_FLOOR[unitOf('auto', gazes)]);
      const inliers = valid.filter((_, k) => distances[k] <= limit);
      if (inliers.length >= Math.ceil(valid.length / 2)) kept = inliers;
    }
    const summary = {gaze: medianVector(kept.map(r => r.gaze))};
    // 벡터 필드: 남은 기록 중 이 필드가 있는 것들의 성분별 중앙값(길이가 다른 것은 첫 기록 길이에 맞춘다)
    for (const name of VECTOR_FIELDS) {
      const first = kept.find(r => isVec(r[name]));
      if (!first) continue;
      summary[name] = medianVector(kept.map(r => r[name]).filter(v => isVec(v, first[name].length)));
    }
    const rotation = mergeRotation(kept);
    if (rotation) summary.normRotation = rotation;
    for (const name of SCALAR_FIELDS) {
      // lidToIris는 숫자 하나이거나 [왼쪽, 오른쪽] 배열일 수 있다: 배열이 있으면 성분별 중앙값, 없으면 숫자 중앙값
      if (name === 'lidToIris') {
        const first = kept.find(r => isVec(r[name]));
        if (first) { summary[name] = medianVector(kept.map(r => r[name]).filter(v => isVec(v, first[name].length))); continue; }
      }
      const values = kept.map(r => r[name]).filter(isNum);
      if (values.length) summary[name] = median(values);
    }
    // smallEye: 불리언이면 다수결(동수면 false), 숫자면 중앙값
    const flags = kept.map(r => r.smallEye).filter(v => typeof v === 'boolean');
    if (flags.length) summary.smallEye = flags.filter(Boolean).length * 2 > flags.length;
    else {
      const values = kept.map(r => r.smallEye).filter(isNum);
      if (values.length) summary.smallEye = median(values);
    }
    summary.count = kept.length;
    summary.rawCount = valid.length;
    return summary;
  }

  // 흐름 제거 문턱: 처음·끝 가운데 점의 차이가 deadzone보다 작으면 잡음으로 보고 건드리지 않고, full보다 크면 진짜 흐름으로 보고 온전히 걷어낸다.
  // 둘 사이는 smoothstep으로 부드럽게 이어서 문턱 근처에서 보정값이 튀지 않게 한다. 단위: rad 각도 / mm 평면
  const DRIFT_DEADZONE = {rad: 0.012, mm: 12};
  const DRIFT_FULL = {rad: 0.03, mm: 30};
  // 선형 흐름 제거. stepSummaries[i]는 order[i]번째 단계의 robustPointSummary 결과(없으면 null).
  // 처음과 끝 단계가 같은 점(가운데 앵커)이라서 두 값의 차이 delta = 끝 − 처음 이 그사이 쌓인 흐름이다.
  //   rate = delta / (N − 1)                         (단계당 흐름)
  //   v_i' = v_i − shrink × (i − (N − 1) / 2) × rate (가운데 단계를 기준으로 한 선형 보정)
  // 가운데 기준(centered)이라 보정값의 평균이 0이어서 전체 위치는 그대로 두고 기울기만 바로잡는다.
  // shrink(0~1) = smoothstep((|delta| − deadzone) / (full − deadzone)): 잡음뿐인 데이터(|delta| ≤ deadzone)는 0이라 그대로,
  // 큰 흐름(|delta| ≥ full)은 1이라 온전히 걷어낸다. gaze·gazeNormalized·gazeCamera·gazePlane·gazeEyePlane 중 두 앵커에 모두 있는 필드마다 따로 계산한다.
  // 입력 배열과 요약 객체는 건드리지 않고 새 배열을 돌려준다. 조건이 안 맞으면 복사본만 돌려준다
  function cancelLinearDrift(stepSummaries, order = FAST_CALIBRATION_ORDER) {
    const copy = Array.isArray(stepSummaries) ? stepSummaries.map(s => (s && typeof s === 'object' ? {...s} : s)) : [];
    const n = Array.isArray(order) ? order.length : 0;
    if (copy.length !== n || n < 2 || order[0] !== order[n - 1]) return copy;
    const first = copy[0], last = copy[n - 1];
    if (!first || !last || !validGaze(first.gaze) || !validGaze(last.gaze)) return copy;
    for (const name of DRIFT_FIELDS) {
      const a = first[name], b = last[name];
      if (!isVec(a) || !isVec(b, a.length)) continue;
      const delta = b.map((v, k) => v - a[k]);
      const unit = unitOf('auto', [a, b]);
      const t = clamp((Math.hypot(...delta) - DRIFT_DEADZONE[unit]) / (DRIFT_FULL[unit] - DRIFT_DEADZONE[unit]), 0, 1);
      const shrink = t * t * (3 - 2 * t);
      if (shrink === 0) continue;
      const rate = delta.map(v => v / (n - 1));
      copy.forEach((summary, i) => {
        if (!summary || !isVec(summary[name], a.length)) return;
        summary[name] = summary[name].map((v, k) => v - shrink * (i - (n - 1) / 2) * rate[k]);
      });
    }
    return copy;
  }

  // 빠른 보정 진행바: 지금까지 본 점 수(step)와 지금 점에서 지난 시간(elapsed, ms)으로 {fraction 0~1, remainingMs}를 낸다.
  // 점 하나의 평소 시간 = 기다리는 시간(10점 중 맨 아랫줄 3개는 bottom_settle_ms, 7개는 settle_ms를 섞은 값)
  //   + 모으는 시간(min_collect_ms와 collect_ms의 중간: 일찍 잠기는 점과 끝까지 모으는 점의 평균) + 프레임 간격·전환 여유
  // 모두 합치면 점 10개에 약 9초(첫 점 전 lead_ms 제외). 눈을 감아 더 기다리는 점은 그만큼 진행이 멈춘다
  const BOTTOM_SHARE = 3 / 10;
  const FRAME_SLACK_MS = 100;
  function fastCalibrationProgress(step, elapsed, orderLen = FAST_CALIBRATION_ORDER.length, cal = FAST_CAL_DEFAULTS) {
    const c = {...FAST_CAL_DEFAULTS, ...cal};
    const settle = BOTTOM_SHARE * c.bottom_settle_ms + (1 - BOTTOM_SHARE) * c.settle_ms;
    const pointMs = settle + (c.min_collect_ms + c.collect_ms) / 2 + FRAME_SLACK_MS;
    const count = Math.max(1, orderLen);
    const stepValue = Number.isFinite(step) ? Math.max(0, step) : 0;
    const elapsedValue = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
    const done = Math.min(count, stepValue + Math.min(1, elapsedValue / pointMs));
    return {fraction: clamp(done / count, 0, 1), remainingMs: Math.max(0, (count - done) * pointMs)};
  }

  globalThis.GazeFastCal = {FAST_CALIBRATION_ORDER, FAST_CAL_DEFAULTS, PointCollector, robustPointSummary, cancelLinearDrift, fastCalibrationProgress};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeFastCal;
})();
