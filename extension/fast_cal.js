(() => {
  if (globalThis.GazeFastCal) return;
  // 한 바퀴 9점 보정(mode = "fast") 순수 계산 모음. DOM 없이 동작해서 Node 테스트도 같은 파일을 require한다.
  // 기록 형식은 core.js gazeRecord와 같다: {gaze: [x, y], time: 점이 도착한 뒤 촬영까지(ms), ...선택 필드}

  // 점 순서: 가운데에서 시작해 위로 올라간 뒤 시계방향으로 한 바퀴(번호는 core.js CALIBRATION_POINTS). 늘 바로 옆 점으로만 움직인다.
  // 가운데에서 시작하면 안내 글을 읽던 자리에서 그대로 시작할 수 있다. 9점 뒤에는 많이 안 맞은 점만 다시 본다(pickRevisits)
  const FAST_CALIBRATION_ORDER = [4, 1, 2, 3, 8, 7, 6, 5, 0];
  // 기본값(ms 단위). 실제 설정이 오면 PointCollector가 덮어쓴다. 시간은 모두 점이 도착한 때부터 잰다(move_ms·lead_ms는 content.js가 쓴다)
  // lead_ms: 보정 화면을 켜고 시작하기까지 최소 시간(안내 한 줄을 읽는 시간) / move_ms: 점이 다음 자리로 움직이는 시간
  // settle_ms: 점이 도착한 뒤 눈이 가라앉을 때까지 버리는 시간 / bottom_settle_ms: 맨 아랫줄(target[1] >= 0.75)의 같은 시간
  // collect_ms: 최대 모으는 시간 / min_collect_ms: 일찍 잠글 수 있는 최소 모으는 시간. 둘을 같게 둬서 점마다 머무는 시간이 일정하다
  // min_records: 시간이 다 찼을 때 필요한 최소 기록 수 / lock_records: 안정 판정에 보는 최근 기록 수
  // timeout_ms: 기록이 min_records보다 모자라도 이 시간이 지나면 넘어간다(그래도 MIN_USABLE개는 있어야 한다)
  // revisit_points: 9점을 본 뒤 다시 볼 점의 최대 수 / revisit_error: 나머지 점으로 맞힌 자리와 이만큼(화면 비율) 넘게 다른 점만 다시 본다
  // lock_mad_rad / lock_mad_mm: 안정 판정 문턱(각도 rad, 평면 mm). 최근 기록의 MAD 분산이 이보다 작으면 잠근다
  const FAST_CAL_DEFAULTS = {
    lead_ms: 2500,
    move_ms: 800,
    settle_ms: 500,
    bottom_settle_ms: 800,
    collect_ms: 1000,
    min_collect_ms: 1000,
    min_records: 6,
    lock_records: 6,
    timeout_ms: 3000,
    revisit_points: 3,
    revisit_error: 0.12,
    lock_mad_rad: 0.025,
    lock_mad_mm: 24,
  };
  // 시간이 넘어도 기록이 이보다 적으면 다음 점으로 가지 않는다: 얼굴이 안 보이는 동안 점만 지나가 버리면 보정이 통째로 실패한다
  const MIN_USABLE = 3;
  // 값 크기로 단위를 가른다: 최대 절댓값이 이보다 크면 mm 평면 값, 아니면 rad 각도(시선 각도는 항상 2 rad보다 작다)
  const MM_MAGNITUDE = 2.0;
  // 이 필드들은 같은 [x, y](또는 3차원) 벡터라서 점마다 성분별 중앙값을 낸다
  const VECTOR_FIELDS = ['gazeNormalized', 'gazeCamera', 'gazePlane', 'gazeEyePlane', 'head', 'eyeCenter', 'faceCenter'];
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
  // 시간(elapsedMs, record.time)은 모두 점이 도착한 뒤 지난 ms(움직이는 동안은 음수)
  class PointCollector {
    // target: [tx, ty] (0~1). cal은 FAST_CAL_DEFAULTS 위에 덮어쓰고, options.kind는 안정 판정 단위('mm'/'rad'/'auto')
    constructor(target, cal = {}, options = {}) {
      this.target = target;
      this.cal = {...FAST_CAL_DEFAULTS, ...cal};
      this.options = options;
      // 맨 아랫줄은 눈꺼풀이 늦게 내려와 따로 정할 수 있다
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
      // 시간 초과: 눈을 감아 기록이 모자라도 더는 기다리지 않는다. 쓸 기록이 거의 없으면 얼굴이 다시 보일 때까지 이 점에서 기다린다
      if (elapsedMs >= this.cal.timeout_ms && count >= MIN_USABLE) return {phase: 'timeout', done: true, stability, count};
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

  // ── 다시 볼 점 고르기 ──
  // 처음 쓰는 사람은 한두 점에서 딴 데를 보거나 늦게 따라온다. 그 점 하나가 회귀 전체를 틀어지게 하므로,
  // 9점을 본 뒤 나머지 점으로 맞힌 자리와 많이 다른 점만 한 번씩 더 보여 준다. 제대로 본 점까지 다시 보면 그사이 밀린 시선 값이 섞여 오히려 조금 나빠졌다. 그 사람 자신의 자료만 쓴다(사람마다 다른 값을 미리 넣지 않는다).
  // samples: [{gaze: [x, y], target: [tx, ty]}]. 반환: 화면 비율 위치 예측 함수, 풀 수 없으면 null
  function affineMap(samples) {
    const n = samples.length;
    if (n < 3) return null;
    const mean = values => values.reduce((sum, v) => sum + v, 0) / n;
    const g = [0, 1].map(k => mean(samples.map(s => s.gaze[k]))), t = [0, 1].map(k => mean(samples.map(s => s.target[k])));
    let xx = 0, xy = 0, yy = 0;
    const cross = [[0, 0], [0, 0]];
    for (const s of samples) {
      const dx = s.gaze[0] - g[0], dy = s.gaze[1] - g[1];
      xx += dx * dx; xy += dx * dy; yy += dy * dy;
      for (const k of [0, 1]) { const d = s.target[k] - t[k]; cross[k][0] += dx * d; cross[k][1] += dy * d; }
    }
    const det = xx * yy - xy * xy;
    if (!(det > 1e-9 * xx * yy)) return null; // 시선이 거의 안 변했거나 한 줄로만 변했다
    const w = cross.map(([a, b]) => [(a * yy - b * xy) / det, (b * xx - a * xy) / det]);
    return ([x, y]) => w.map(([a, b], k) => t[k] + a * (x - g[0]) + b * (y - g[1]));
  }
  const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  // 점마다 그 점을 빼고 맞춘 회귀로 그 점을 맞혀 본 오차(화면 비율). 표본이 없는 점은 Infinity(가장 먼저 다시 본다)
  function pointErrors(summaries, targets) {
    const samples = targets.map((target, i) => (validGaze(summaries[i]?.gaze) ? {gaze: summaries[i].gaze, target} : null));
    return samples.map((sample, i) => {
      if (!sample) return Infinity;
      const map = affineMap(samples.filter((s, j) => s && j !== i));
      return map ? gap(map(sample.gaze), sample.target) : 0;
    });
  }
  // 오차가 cal.revisit_error를 넘는 점을 큰 것부터 cal.revisit_points개까지 골라 last(지금 점이 있는 자리)에서 가까운 순으로 잇는다. 방금 본 점은 되도록 뒤로 미룬다
  function pickRevisits(summaries, targets, cal, last) {
    const {revisit_points: count, revisit_error: limit} = {...FAST_CAL_DEFAULTS, ...cal};
    const errors = pointErrors(summaries, targets);
    const left = targets.map((_, i) => i).filter(i => errors[i] > limit).sort((a, b) => (errors[a] === errors[b] ? a - b : errors[b] - errors[a])).slice(0, Math.max(0, count));
    const path = [];
    let at = last;
    while (left.length) {
      const cost = i => (i === at ? 10 : at === undefined ? 0 : gap(targets[i], targets[at]));
      left.sort((a, b) => cost(a) - cost(b));
      at = left.shift();
      path.push(at);
    }
    return path;
  }
  // 두 번 본 값이 화면에서 이만큼(비율) 넘게 다르면 한 번은 딴 데를 본 것으로 본다. 정상 기록의 두 번 차이는 보통 0.08 안쪽이다
  const VISIT_DISAGREE = .15;
  // visits: 점마다 [한 번 본 기록 배열, ...]. 반환: 점마다 요약 하나(쓸 기록이 없는 점은 null).
  // 두 번이 비슷하면 기록을 모두 합쳐 잡음을 줄이고, 많이 다르면 나머지 점들로 맞힌 자리에 더 가까운 쪽만 쓴다(평균 내면 잘못 본 값이 반이나 섞인다)
  function mergeVisits(visits, targets) {
    const first = visits.map(list => list.map(robustPointSummary).filter(Boolean));
    const merged = first.map(list => list[0] || null);
    visits.forEach((list, i) => {
      if (first[i].length < 2) return;
      const map = affineMap(targets.map((target, j) => (j !== i && merged[j] ? {gaze: merged[j].gaze, target} : null)).filter(Boolean));
      const seen = map ? first[i].map(s => map(s.gaze)) : null;
      if (seen && seen.some(a => gap(a, seen[0]) > VISIT_DISAGREE)) {
        const errors = seen.map(p => gap(p, targets[i]));
        merged[i] = first[i][errors.indexOf(Math.min(...errors))];
      } else merged[i] = robustPointSummary(list.flat());
    });
    return merged;
  }

  globalThis.GazeFastCal = {FAST_CALIBRATION_ORDER, FAST_CAL_DEFAULTS, PointCollector, robustPointSummary, pointErrors, pickRevisits, mergeVisits};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeFastCal;
})();
