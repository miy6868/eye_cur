(() => {
  if (globalThis.GazePoseModel) return;
  // 3D 물리 자세 불변 보정 모델 (순수 JS, 외부 라이브러리 없음. Chrome MV3 콘텐츠 스크립트와 Node `require` 모두에서 동작).
  //
  // 아이디어: 정규화 공간 시선 [yaw, pitch]를 카메라 기준 벡터로 되돌려(denormalize) 눈 위치에서 화면 평면까지 광선을 쏘고,
  // 평면 위 점(mm)을 2D 아핀(+얇은 판 스플라인)으로 화면 비율에 대응시킨다. 이때 개인차·기하 오차를 물리 매개변수로 두고 맞춘다:
  //   kappa(시각축 편차) · gain(시선 이득) · logDepth(깊이 배율) · tiltPitch(화면 기울기) · leak(머리 자세 누설) · squintPitch(눈꺼풀)
  // 매개변수는 Levenberg–Marquardt(+ 변수 투영: 아핀은 매 평가마다 닫힌 식으로 풂)로 맞추고, 자세 변화가 없는 9점 정적 보정에서는
  // 사전분포(prior)가 매개변수를 묶어 두며 자세가 다양한 표본(클릭 연속 보정)이 들어오면 사전분포가 저절로 풀린다.
  //
  // 벡터 규약은 backend/gaze_geometry.py와 같다: [cos(p)·sin(y), sin(p), cos(p)·cos(y)]이고 실제 시선은 이 벡터의 반대 방향.
  // 정규화 회전은 9개 행 우선(행 = right, down, forward). 목표(target)는 core.js처럼 화면 비율(0~1)이다.
  // 각도 단위: 시선·kappa·leak·tilt는 라디안. 서버가 보내는 머리 각도(headYaw, headPitch, headRoll)는 도(deg)이고 이 모듈 안에서만 라디안으로 바꾼다.

  // 시선이 평면과 거의 나란하면(뒤를 보는 등) 교점이 무한히 멀어진다. 이보다 작으면 교점을 내지 않는다 (gaze_geometry.MIN_FORWARD와 같게)
  const MIN_FORWARD = 0.2;
  const DEG = Math.PI / 180;
  const MIN_RECORDS = 3;

  // ── 기본 수학 ──
  const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const num = v => (isNum(v) ? v : NaN);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  // 앞 n개가 모두 유한한 숫자인 배열(또는 타입 배열)인지
  function isVec(v, n) {
    if (v == null || typeof v === 'string' || typeof v.length !== 'number' || v.length < n) return false;
    for (let i = 0; i < n; i++) if (!isNum(v[i])) return false;
    return true;
  }
  const take = (v, n) => Array.from({length: n}, (_, i) => v[i]);

  // 가우스 소거(부분 피벗). 특이하면 던지지 않고 null (core.js solve와 달리 모델 맞춤 도중 조용히 포기할 수 있게)
  function solveLinear(matrix, vector) {
    const n = vector.length;
    const a = matrix.map((row, i) => [...row, vector[i]]);
    for (let i = 0; i < n; i++) {
      let pivot = i;
      for (let j = i + 1; j < n; j++) if (Math.abs(a[j][i]) > Math.abs(a[pivot][i])) pivot = j;
      if (!(Math.abs(a[pivot][i]) > 1e-12)) return null;
      [a[i], a[pivot]] = [a[pivot], a[i]];
      const divisor = a[i][i];
      for (let k = i; k <= n; k++) a[i][k] /= divisor;
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const factor = a[j][i];
        if (factor === 0) continue;
        for (let k = i; k <= n; k++) a[j][k] -= factor * a[i][k];
      }
    }
    const x = a.map(row => row[n]);
    return x.every(Number.isFinite) ? x : null;
  }

  // ── 3D 기하 (backend/gaze_geometry.py와 같은 규약) ──
  function pitchYawToVec(pitch, yaw) {
    return [Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), Math.cos(pitch) * Math.cos(yaw)];
  }
  // gaze = [yaw, pitch](정규화 공간), normRotation = 정규화 회전 9개(행 우선, 행 = right, down, forward).
  // 카메라 기준 벡터 R^T · pitchYawToVec(pitch, yaw)의 단위벡터. 입력이 유한하지 않거나 길이가 0이면 null
  function denormalizeVec(gaze, normRotation) {
    if (!isVec(gaze, 2) || !isVec(normRotation, 9) || normRotation.length !== 9) return null;
    const [x, y, z] = pitchYawToVec(gaze[1], gaze[0]);
    const r = normRotation;
    const vx = r[0] * x + r[3] * y + r[6] * z;
    const vy = r[1] * x + r[4] * y + r[7] * z;
    const vz = r[2] * x + r[5] * y + r[8] * z;
    const norm = Math.hypot(vx, vy, vz);
    if (!(norm > 0) || !Number.isFinite(norm)) return null;
    return [vx / norm, vy / norm, vz / norm];
  }
  // 눈(origin, 카메라 기준 mm)에서 나간 실제 시선(-vec)이 화면 평면과 만나는 점. 화면 평면은 카메라를 지나고
  // 카메라 x축을 중심으로 tiltPitch만큼 기울어 있다(tiltPitch 0이면 gaze_geometry.plane_point의 z = 0 평면과 같다).
  // 반환: 평면 안 좌표 [u, v](mm, u = 오른쪽, v = 아래쪽). 광선이 평면과 만나지 않으면(뒤·거의 나란함·NaN) null
  function intersectScreenPlane(origin, vec, tiltPitch = 0, depthScale = 1, planeZ = 0) {
    if (!isVec(origin, 3) || !isVec(vec, 3) || !isNum(tiltPitch) || !isNum(depthScale) || !isNum(planeZ)) return null;
    const scaled = [origin[0], origin[1], origin[2] * depthScale];
    const sin = Math.sin(tiltPitch), cos = Math.cos(tiltPitch);
    const normal = [0, sin, cos];
    const denom = dot(vec, normal);
    const signedDist = dot([scaled[0], scaled[1], scaled[2] - planeZ], normal);
    if (!Number.isFinite(denom) || !Number.isFinite(signedDist) || denom < MIN_FORWARD || signedDist <= 0 || !(depthScale > 0)) return null;
    const s = signedDist / denom;
    const hit = [scaled[0] - s * vec[0], scaled[1] - s * vec[1], scaled[2] - s * vec[2]];
    const rel = [hit[0], hit[1], hit[2] - planeZ];
    const u = [1, 0, 0], v = [0, cos, -sin];
    const point = [dot(rel, u), dot(rel, v)];
    return point.every(Number.isFinite) ? point : null;
  }

  // ── 매개변수 ──
  // 최적화 벡터 θ(11개): 0 kappaYaw, 1 kappaPitch, 2 gainYaw, 3 gainPitch, 4 logDepth, 5 tiltPitch, 6~9 leak[0..3], 10 squintPitch
  const THETA0 = [0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 0];
  const LOWER = [-.25, -.25, .65, .65, -.35, -.45, -.25, -.25, -.25, -.25, -.20];
  const UPPER = [.25, .25, 1.45, 1.45, .35, .45, .25, .25, .25, .25, .20];
  const K = THETA0.length;
  // 머리 자세 차이 한계(라디안 / 눈 열림): 예측에서 PnP가 튀어도 보정 항이 터지지 않게 한다
  const LIMIT_YAW = .8, LIMIT_PITCH = .6, LIMIT_OPEN = .5;
  // 자료 잡음 크기 가정(화면 비율)과 사전분포 폭(σ). σ가 작을수록 그 매개변수는 사전값(THETA0) 근처에 묶인다.
  // kappa는 좌우(코쪽 편차 약 5°)가 위아래(약 1~2°)보다 커서 피치 폭을 더 좁게 둔다: 위아래 kappa는 화면 기울기(tilt)의 세로 원근 곡률과 헷갈려
  // 가짜 값을 잡기 쉽다. 폭은 9점 정적 자료 시뮬레이션(잡음 0.3°, 자세 13가지)에서 정했다(기울기·초점 오차·kappa 조합 7가지 평균 오차 기준).
  // Wave 1 벤치마크 조정: 정적 9~10점이 평균 낸 뒤에도 남는 약 1.5° 시선 잡음을 외우지 않도록 사전분포를 조였다.
  // (NOISE .012, tiltBase .25, kappaYaw .12일 때는 dist 오차가 67→86px로 오르고 roll25가 잡음에 과적합했다)
  // depthMax·tiltMax·leakMax·squintMax는 그대로라서 자세 변화가 있는 표본(클릭 연속 보정, 자세가 조금 퍼진 보정)에서는 여전히 풀린다
  const NOISE = .03;
  const SIGMA = {kappaYaw: .045, kappaPitch: .03, gain: .025, depthBase: .015, depthMax: .25, tiltBase: .02, tiltMax: .35, leakBase: .003, leakMax: .15, squintBase: .003, squintMax: .12};

  function thetaToParams(th) {
    return {
      kappa: [th[0], th[1]], gain: [th[2], th[3]], logDepth: th[4], depthScale: Math.exp(th[4]), tiltPitch: th[5],
      leak: [th[6], th[7], th[8], th[9]], squintPitch: th[10],
    };
  }
  function paramsToTheta(p) {
    const th = THETA0.slice();
    if (!p) return th;
    const put = (i, v) => { if (isNum(v)) th[i] = clamp(v, LOWER[i], UPPER[i]); };
    put(0, p.kappa?.[0]); put(1, p.kappa?.[1]); put(2, p.gain?.[0]); put(3, p.gain?.[1]);
    put(4, isNum(p.logDepth) ? p.logDepth : (isNum(p.depthScale) && p.depthScale > 0 ? Math.log(p.depthScale) : 0));
    put(5, p.tiltPitch);
    for (let i = 0; i < 4; i++) put(6 + i, p.leak?.[i]);
    put(10, p.squintPitch);
    return th;
  }
  const clampTheta = th => th.map((v, i) => clamp(v, LOWER[i], UPPER[i]));

  // ── 입력 읽기 ──
  // 머리 각도(도): head = [roll, dist, pitch, yaw] 배열 또는 서버의 headRoll·headDistance·headPitch·headYaw 필드
  function readHead(src) {
    const h = src?.head;
    const arr = h != null && typeof h !== 'string' && typeof h.length === 'number' && h.length >= 4 ? h : null;
    return {
      roll: num(arr ? arr[0] : src?.headRoll), dist: num(arr ? arr[1] : src?.headDistance),
      pitch: num(arr ? arr[2] : src?.headPitch), yaw: num(arr ? arr[3] : src?.headYaw),
    };
  }
  const pickGaze = src => (isVec(src?.gazeNormalized, 2) ? take(src.gazeNormalized, 2) : isVec(src?.gaze, 2) ? take(src.gaze, 2) : null);
  const pickOrigin = src => (isVec(src?.eyeCenter, 3) ? take(src.eyeCenter, 3) : isVec(src?.faceCenter, 3) ? take(src.faceCenter, 3) : null);
  const pickRotation = src => (isVec(src?.normRotation, 9) && src.normRotation.length === 9 ? take(src.normRotation, 9) : null);

  // 입력 기록 하나 → 내부 기록. 목표·시선이 없으면 null. 3D 정보(rot, origin)는 없으면 null로 두고 호출한 쪽이 판단한다
  function prepareRecord(src, defaultWeight = 1) {
    if (!src || !isVec(src.target, 2)) return null;
    const g = pickGaze(src);
    if (!g) return null;
    const weight = isNum(src.weight) && src.weight >= 0 ? src.weight : defaultWeight;
    if (weight === 0) return null;
    const head = readHead(src);
    return {
      target: take(src.target, 2), g, rot: pickRotation(src), origin: pickOrigin(src),
      yaw: head.yaw, pitch: head.pitch, roll: head.roll, dist: head.dist, open: num(src.openness), w: weight,
      dYaw: 0, dPitch: 0, dOpen: 0,
    };
  }
  // 저장용 표본(JSON으로 저장돼도 되는 모양). 없는 값은 아예 빼고, 머리 각도 중 모르는 값은 null
  function compactRecord(rec) {
    const out = {target: rec.target.slice(), gaze: rec.g.slice()};
    if (rec.rot) out.normRotation = rec.rot.slice();
    if (rec.origin) out.eyeCenter = rec.origin.slice();
    if (isNum(rec.yaw) || isNum(rec.pitch)) out.head = [rec.roll, rec.dist, rec.pitch, rec.yaw].map(v => (isNum(v) ? v : null));
    if (isNum(rec.open)) out.openness = rec.open;
    if (rec.w !== 1) out.weight = rec.w;
    return out;
  }
  // 프레임(또는 클릭) 하나와 목표 → 모델에 넣을 표본. 보정 화면이 기록을 만들 때 쓴다
  function poseSample(frame, target, extra = {}) {
    const rec = prepareRecord({...frame, target, ...extra});
    return rec ? compactRecord(rec) : null;
  }

  // 기준 자세에 대한 차이(라디안, 한계로 자름). 머리 값이 없으면 기준과 같다고 본다. 맞춤과 예측이 같은 식을 쓴다
  function poseDeltas(ref, yawDeg, pitchDeg, open) {
    return {
      dYaw: isNum(yawDeg) ? clamp((yawDeg - ref.yaw) * DEG, -LIMIT_YAW, LIMIT_YAW) : 0,
      dPitch: isNum(pitchDeg) ? clamp((pitchDeg - ref.pitch) * DEG, -LIMIT_PITCH, LIMIT_PITCH) : 0,
      dOpen: isNum(open) ? clamp(open - ref.openness, -LIMIT_OPEN, LIMIT_OPEN) : 0,
    };
  }
  // 정규화 공간 시선 보정(kappa·gain·머리 자세 누설·눈꺼풀) → 광선 → 화면 평면 점(mm). 맞춤과 예측이 공유한다
  function projectGaze(th, g, rot, origin, d) {
    const gy = th[2] * g[0] + th[0] + th[6] * d.dYaw + th[8] * d.dPitch;
    const gp = th[3] * g[1] + th[1] + th[7] * d.dYaw + th[9] * d.dPitch + th[10] * d.dOpen;
    const vec = denormalizeVec([gy, gp], rot);
    if (!vec) return null;
    return intersectScreenPlane(origin, vec, th[5], Math.exp(th[4]), 0);
  }
  const projectRecord = (th, rec) => projectGaze(th, rec.g, rec.rot, rec.origin, rec);

  // ── 아핀 · 얇은 판 스플라인 ──
  function weightedMeanStd(values, weights) {
    let sw = 0, m = 0;
    for (let i = 0; i < values.length; i++) { sw += weights[i]; m += weights[i] * values[i]; }
    m /= sw || 1;
    let v = 0;
    for (let i = 0; i < values.length; i++) v += weights[i] * (values[i] - m) ** 2;
    return {mean: m, std: Math.sqrt(v / (sw || 1))};
  }
  // 가중 1차 회귀 [1, p0, p1] → 목표 두 축. 표준화한 좌표에서 풀고(작은 능선 1e-6), 원래 좌표 계수 wx·wy로도 돌려 준다
  function affineFit(points, targets, weights) {
    const n = points.length;
    const stats = [0, 1].map(k => weightedMeanStd(points.map(p => p[k]), weights));
    const mean = stats.map(s => s.mean);
    const scale = stats.map(s => (s.std > 1e-9 ? s.std : 1));
    const gram = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const rhs = [[0, 0, 0], [0, 0, 0]];
    let sw = 0;
    for (let i = 0; i < n; i++) {
      const w = weights[i];
      const z = [1, (points[i][0] - mean[0]) / scale[0], (points[i][1] - mean[1]) / scale[1]];
      sw += w;
      for (let a = 0; a < 3; a++) {
        for (let b = 0; b < 3; b++) gram[a][b] += w * z[a] * z[b];
        rhs[0][a] += w * z[a] * targets[i][0];
        rhs[1][a] += w * z[a] * targets[i][1];
      }
    }
    gram[1][1] += 1e-6 * sw; gram[2][2] += 1e-6 * sw;
    const coef = [0, 1].map(k => solveLinear(gram, rhs[k]));
    if (!coef[0] || !coef[1]) return null;
    const raw = coef.map(c => [c[0] - c[1] * mean[0] / scale[0] - c[2] * mean[1] / scale[1], c[1] / scale[0], c[2] / scale[1]]);
    return {mean, scale, coef, wx: raw[0], wy: raw[1]};
  }
  const evalAffine = (affine, p) => [affine.wx[0] + affine.wx[1] * p[0] + affine.wx[2] * p[1], affine.wy[0] + affine.wy[1] * p[0] + affine.wy[2] * p[1]];
  // 얇은 판 스플라인의 휘는 항. core.js bend와 똑같이 r² log r² / 2 (표준화한 좌표 사이 거리 r)
  function bend(a, b) {
    const r2 = (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
    return r2 > 0 ? r2 * Math.log(r2) / 2 : 0;
  }
  // core.js spline과 같은 꼴: 1차 항 + 점마다 휘는 항, smoothing이 클수록 1차에 가깝다(가중치가 큰 점은 덜 뭉갠다). 풀 수 없으면 null
  function fitTps(points, targets, weights, smoothing) {
    const n = points.length;
    if (n < 4 || !(smoothing > 0)) return null;
    const stats = [0, 1].map(k => {
      const m = points.reduce((s, p) => s + p[k], 0) / n;
      return {mean: m, scale: Math.sqrt(points.reduce((s, p) => s + (p[k] - m) ** 2, 0) / n) || 1};
    });
    const mean = stats.map(s => s.mean), scale = stats.map(s => (s.scale > 1e-9 ? s.scale : 1));
    const z = points.map(p => [(p[0] - mean[0]) / scale[0], (p[1] - mean[1]) / scale[1]]);
    const matrix = [
      ...z.map((a, i) => [...z.map((b, j) => bend(a, b) + (i === j ? smoothing / Math.max(weights[i], 1e-3) : 0)), 1, ...a]),
      ...[0, 1, 2].map(r => [...z.map(a => (r ? a[r - 1] : 1)), 0, 0, 0]),
    ];
    const solutions = [0, 1].map(k => solveLinear(matrix, [...targets.map(t => t[k]), 0, 0, 0]));
    if (!solutions[0] || !solutions[1]) return null;
    return {mean, scale, centers: z, weights: solutions.map(x => x.slice(0, n)), coefficients: solutions.map(x => x.slice(n)), smoothing};
  }
  function evalTps(tps, p) {
    const z = [(p[0] - tps.mean[0]) / tps.scale[0], (p[1] - tps.mean[1]) / tps.scale[1]];
    return tps.coefficients.map((c, axis) => c[0] + c[1] * z[0] + c[2] * z[1]
      + tps.weights[axis].reduce((sum, w, i) => sum + w * bend(z, tps.centers[i]), 0));
  }
  // 단계 B 사상(스플라인이 있으면 그것, 없으면 단계 A 아핀)
  const evalMap = (tps, affine, p) => (tps ? evalTps(tps, p) : evalAffine(affine, p));

  const rmsOf = pairs => Math.sqrt(pairs.reduce((s, [p, t]) => s + (p[0] - t[0]) ** 2 + (p[1] - t[1]) ** 2, 0) / Math.max(1, pairs.length));
  // 점 하나씩 빼고 맞혀 보는 교차 검증 오차(평면 점 p는 고정). 풀 수 없으면 Infinity (core.js crossError와 같은 약속)
  function leaveOneOut(points, targets, weights, smoothing, useTps) {
    const n = points.length;
    if (n < 4) return Infinity;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const idx = [...Array(n).keys()].filter(j => j !== i);
      const P = idx.map(j => points[j]), T = idx.map(j => targets[j]), W = idx.map(j => weights[j]);
      const affine = affineFit(P, T, W);
      if (!affine) return Infinity;
      const tps = useTps ? fitTps(P, T, W, smoothing) : null;
      const guess = evalMap(tps, affine, points[i]);
      sum += (guess[0] - targets[i][0]) ** 2 + (guess[1] - targets[i][1]) ** 2;
    }
    return Math.sqrt(sum / n);
  }

  // ── 단계 A: 물리 매개변수 LM (변수 투영) ──
  // 후보 θ에서 모든 기록을 평면 점으로 보내고, 가중 아핀을 닫힌 식으로 푼 뒤 잔차를 낸다.
  // 비용 = (1/ΣW)·Σ w·|아핀(p) − target|² + Σ λₖ(θₖ − θ0ₖ)²,  λₖ = σ잡음² / (ΣW·σₖ²)  (베이즈 사전분포와 같은 꼴)
  function evaluate(th, ctx) {
    const {recs, targets, weights, sqrtW, prior} = ctx;
    const n = recs.length;
    const points = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = projectRecord(th, recs[i]);
      if (!p) return null;
      points[i] = p;
    }
    const affine = affineFit(points, targets, weights);
    if (!affine) return null;
    const residual = new Array(2 * n + K);
    let cost = 0;
    for (let i = 0; i < n; i++) {
      const z0 = (points[i][0] - affine.mean[0]) / affine.scale[0], z1 = (points[i][1] - affine.mean[1]) / affine.scale[1];
      for (let k = 0; k < 2; k++) {
        const c = affine.coef[k];
        const r = sqrtW[i] * (c[0] + c[1] * z0 + c[2] * z1 - targets[i][k]);
        residual[2 * i + k] = r; cost += r * r;
      }
    }
    for (let k = 0; k < K; k++) {
      const r = prior.sqrtLambda[k] * (th[k] - THETA0[k]);
      residual[2 * n + k] = r; cost += r * r;
    }
    return {th, residual, cost, points, affine};
  }

  function runLM(ctx, start, maxIter) {
    let current = evaluate(clampTheta(start), ctx);
    if (!current) current = evaluate(THETA0.slice(), ctx);
    if (!current) return null;
    const m = current.residual.length;
    let mu = 1e-2, iterations = 0;
    for (; iterations < maxIter; iterations++) {
      // 앞으로 차분 야코비안(경계에서는 뒤로). 투영이 실패하는 열은 0으로 둔다
      const jac = Array.from({length: K}, () => new Array(m).fill(0));
      for (let k = 0; k < K; k++) {
        if (ctx.prior.sqrtLambda[k] > 1e6) continue; // 사실상 고정된 매개변수는 건너뜀
        const h = 1e-5 * (k === 4 || k === 5 ? 10 : 1);
        const dir = current.th[k] + h > UPPER[k] ? -1 : 1;
        const probe = current.th.slice(); probe[k] += dir * h;
        const next = evaluate(probe, ctx);
        if (!next) continue;
        for (let r = 0; r < m; r++) jac[k][r] = (next.residual[r] - current.residual[r]) / (dir * h);
      }
      const gram = Array.from({length: K}, (_, a) => Array.from({length: K}, (_, b) => {
        let s = 0; for (let r = 0; r < m; r++) s += jac[a][r] * jac[b][r]; return s;
      }));
      const grad = Array.from({length: K}, (_, a) => {
        let s = 0; for (let r = 0; r < m; r++) s += jac[a][r] * current.residual[r]; return s;
      });
      let accepted = null;
      for (let attempt = 0; attempt < 10 && !accepted; attempt++) {
        const damped = gram.map((row, a) => row.map((v, b) => v + (a === b ? mu * (gram[a][a] + 1e-9) + 1e-12 : 0)));
        const delta = solveLinear(damped, grad.map(v => -v));
        if (delta) {
          const candidate = evaluate(clampTheta(current.th.map((v, k) => v + delta[k])), ctx);
          if (candidate && candidate.cost < current.cost) accepted = candidate;
        }
        if (!accepted) mu *= 4;
      }
      if (!accepted) break;
      const step = accepted.th.reduce((mx, v, k) => Math.max(mx, Math.abs(v - current.th[k])), 0);
      const drop = (current.cost - accepted.cost) / Math.max(current.cost, 1e-18);
      current = accepted; mu = Math.max(mu / 3, 1e-7);
      if (step < 1e-6 || drop < 1e-9) { iterations++; break; }
    }
    return {...current, iterations};
  }

  // 표본의 자세·거리·열림 변화량 → 사전분포 σ. 변화가 없으면 leak·tilt·depth·squint는 사전값에 묶이고, 변화가 커질수록 풀린다
  const unlock = (x, lo, hi) => { const t = clamp((x - lo) / (hi - lo), 0, 1); return t * t; };
  function priorSigmas(recs, weights, sigma) {
    const S = {...SIGMA, ...(sigma || {})};
    const stat = values => { const ok = values.map((v, i) => [v, weights[i]]).filter(([v]) => isNum(v)); return ok.length < 2 ? 0 : weightedMeanStd(ok.map(a => a[0]), ok.map(a => a[1])).std; };
    const stdYaw = stat(recs.map(r => r.dYaw)), stdPitch = stat(recs.map(r => r.dPitch)), stdOpen = stat(recs.map(r => (isNum(r.open) ? r.dOpen : NaN)));
    const stdLogDist = stat(recs.map(r => (r.origin ? Math.log(Math.hypot(r.origin[0], r.origin[1], r.origin[2])) : NaN)));
    const stdX = stat(recs.map(r => r.origin?.[0])), stdY = stat(recs.map(r => r.origin?.[1]));
    const fDist = unlock(stdLogDist, .02, .10), fLat = unlock(Math.max(stdX, stdY), 15, 80), fVert = unlock(stdY, 15, 80);
    const fLeakYaw = unlock(stdYaw, .015, .075), fLeakPitch = unlock(stdPitch, .015, .075), fOpen = unlock(stdOpen, .02, .10);
    // 표본이 너무 적으면 자세 변화에서 읽은 값도 믿지 않는다
    const few = recs.length < 6 ? 0 : 1;
    const leak = f => S.leakBase + (S.leakMax - S.leakBase) * f * few;
    const sigma11 = [S.kappaYaw, S.kappaPitch, S.gain, S.gain,
      S.depthBase + (S.depthMax - S.depthBase) * Math.max(fDist, fLat) * few,
      S.tiltBase + (S.tiltMax - S.tiltBase) * Math.max(fDist, fVert) * few,
      leak(fLeakYaw), leak(fLeakYaw), leak(fLeakPitch), leak(fLeakPitch),
      S.squintBase + (S.squintMax - S.squintBase) * fOpen * few];
    return {sigma: sigma11, spread: {yaw: stdYaw, pitch: stdPitch, open: stdOpen, logDist: stdLogDist, x: stdX, y: stdY}};
  }

  // 기준 자세(가중 평균)를 구해 기록마다 차이를 채운다. 이후 예측도 같은 기준(ref)을 쓴다
  function bindReference(recs) {
    const mean = (pick, fallback) => {
      let s = 0, w = 0;
      for (const r of recs) { const v = pick(r); if (isNum(v)) { s += r.w * v; w += r.w; } }
      return w > 0 ? s / w : fallback;
    };
    const ref = {yaw: mean(r => r.yaw, 0), pitch: mean(r => r.pitch, 0), openness: mean(r => r.open, 1)};
    for (const r of recs) Object.assign(r, poseDeltas(ref, r.yaw, r.pitch, r.open));
    return ref;
  }

  function checkGazeSpread(recs) {
    for (let k = 0; k < 2; k++) {
      const std = weightedMeanStd(recs.map(r => r.g[k]), recs.map(r => r.w)).std;
      if (std < .003) throw new Error('시선 변화가 부족합니다. 조명과 카메라 위치를 확인하세요.');
    }
  }

  // 평면 점(또는 2D 시선)과 목표로 단계 B(스플라인)를 맞추고 오차를 채워 모델 본체를 만든다
  function finishModel(kind, ctx, points, params, ref, recs, affineA, options, diag) {
    const smoothing = options.smoothing ?? 3;
    const wantTps = options.tps !== false && smoothing > 0 && points.length >= 4;
    const tps = wantTps ? fitTps(points, ctx.targets, ctx.weights, smoothing) : null;
    const pairs = points.map((p, i) => [evalMap(tps, affineA, p), ctx.targets[i]]);
    const model = {
      kind, params, ref,
      affine: {wx: affineA.wx, wy: affineA.wy}, tps, tpsEnabled: wantTps, offset: [0, 0],
      samples: recs.map(compactRecord),
      error: rmsOf(pairs),
      crossError: options.fast ? NaN : leaveOneOut(points, ctx.targets, ctx.weights, smoothing, !!tps),
      smoothing, diag,
    };
    return model;
  }

  // 기록 배열 → 모델 (fitPoseModel의 본체). options.kind: 'pose' | 'fallback'을 강제, options.init: LM 시작 θ, options.maxIter, options.fast
  function buildModel(sources, options = {}) {
    const all = (Array.isArray(sources) ? sources : []).map(s => prepareRecord(s)).filter(Boolean);
    if (all.length < MIN_RECORDS) throw new Error('보정 자료가 부족합니다.');
    // 3D 기록: 정규화 회전·눈 중심이 있고 사전값에서 광선이 화면 평면에 닿는 기록
    const nominal = THETA0;
    const spatial = all.filter(r => {
      if (!r.rot || !r.origin) return false;
      const d = poseDeltas({yaw: 0, pitch: 0, openness: 1}, NaN, NaN, NaN);
      return !!projectGaze(nominal, r.g, r.rot, r.origin, d);
    });
    let kind = options.kind;
    if (!kind) kind = options.pose === false || spatial.length < MIN_RECORDS || spatial.length < .75 * all.length ? 'fallback' : 'pose';
    if (kind === 'pose' && spatial.length < MIN_RECORDS) throw new Error('3D 보정 자료가 부족합니다.');
    const recs = kind === 'pose' ? spatial : all;
    const meanW = recs.reduce((s, r) => s + r.w, 0) / recs.length;
    const weights = recs.map(r => r.w / meanW);
    recs.forEach((r, i) => { r.w = weights[i]; });
    checkGazeSpread(recs);
    const targets = recs.map(r => r.target);
    const ref = bindReference(recs);

    if (kind === 'fallback') {
      // 3D 정보가 없으면 정규화 시선 [yaw, pitch]에서 바로 아핀 + 스플라인(예전 방식)
      const points = recs.map(r => r.g);
      const ctx = {recs, targets, weights};
      const affine = affineFit(points, targets, weights);
      if (!affine) throw new Error('시선 변화가 너무 작습니다. 머리를 고정하고 다시 보정하세요.');
      return finishModel('fallback', ctx, points, thetaToParams(THETA0), ref, recs, affine, options, {records: recs.length});
    }

    const {sigma, spread} = priorSigmas(recs, weights, options.sigma);
    const noise = options.noise ?? NOISE;
    const sumW = weights.reduce((a, b) => a + b, 0);
    const prior = {sqrtLambda: sigma.map(s => Math.sqrt(noise * noise / (sumW * s * s)))};
    const ctx = {recs, targets, weights, sqrtW: weights.map(w => Math.sqrt(w / sumW)), prior};
    const fitted = runLM(ctx, options.init ? paramsToTheta(options.init) : THETA0.slice(), options.maxIter ?? 30);
    if (!fitted) throw new Error('보정 자료로 화면 평면 교점을 만들 수 없습니다.');
    return finishModel('pose', ctx, fitted.points, thetaToParams(fitted.th), ref, recs, fitted.affine, options,
      {records: recs.length, dropped: all.length - recs.length, iterations: fitted.iterations, cost: fitted.cost, sigma, spread});
  }

  // 모델 맞추기. records: [{target, gaze | gazeNormalized, normRotation, eyeCenter | faceCenter, head | headYaw..., openness, weight}]
  //  - 정규화 회전·눈 중심이 있는 기록이 3개 이상이고 대부분이면 kind 'pose'(3D 물리 모델), 아니면 'fallback'(2D 아핀 + 스플라인)
  //  - options: smoothing(기본 3, 0 이하면 스플라인 없이 아핀), tps(false면 스플라인 끔), noise, sigma(사전분포 폭 덮어쓰기), kind, maxIter
  //  - 표본이 3개 미만이면 Error('보정 자료가 부족합니다.'), 시선이 거의 안 변했으면 core.js처럼 Error
  function fitPoseModel(records, options = {}) {
    return buildModel(records, options);
  }

  // ── 예측 ──
  // 반환: [sx, sy](유한한 화면 비율) 또는 null. null인 경우: 모델이 없거나 모양이 틀림, frame에 필수 값(시선·정규화 회전 9개·눈/얼굴 중심)이
  // 없거나 유한하지 않음, 시선 광선이 화면 평면과 만나지 않음(카메라 뒤·평면과 거의 나란함·NaN·Infinity), 결과가 유한하지 않음. 던지지 않는다.
  // 머리 각도(head | headYaw, headPitch)·openness가 없으면 기준(ref)과 같다고 본다
  function predictPoseModel(model, frame) {
    try {
      if (!model || !frame) return null;
      const g = pickGaze(frame);
      if (!g) return null;
      const {offset, shift} = model;
      const finish = p => {
        const out = [0, 1].map(k => p[k] + (isNum(offset?.[k]) ? offset[k] : 0) + (isNum(shift?.[k]) ? shift[k] : 0));
        return out.every(Number.isFinite) ? out : null;
      };
      const tps = model.tps || null, affine = model.affine;
      if (!affine && !tps) return null;
      if (model.kind === 'fallback') return finish(evalMap(tps, affine, g));
      if (model.kind !== 'pose') return null;
      const rot = pickRotation(frame), origin = pickOrigin(frame);
      if (!rot || !origin || !model.params || !model.ref) return null;
      const head = readHead(frame);
      const d = poseDeltas(model.ref, head.yaw, head.pitch, num(frame.openness));
      const point = projectGaze(paramsToTheta(model.params), g, rot, origin, d);
      if (!point) return null;
      return finish(evalMap(tps, affine, point));
    } catch {
      return null;
    }
  }

  // 모델이 frame들을 얼마나 맞히나: 화면 비율 2D 거리의 제곱평균 제곱근(core.js rms와 같은 정의). 예측이 null이면 miss(기본 1)로 센다
  function frameError(model, frames, miss = 1) {
    let sum = 0;
    for (const f of frames) {
      const guess = predictPoseModel(model, f);
      sum += guess ? (guess[0] - f.target[0]) ** 2 + (guess[1] - f.target[1]) ** 2 : miss * miss;
    }
    return Math.sqrt(sum / Math.max(1, frames.length));
  }

  // ── 클릭 연속 보정 ──
  // 최근 클릭(각 {target, gaze, normRotation, eyeCenter | faceCenter, head, openness, weight})으로 기본 9점 모델을 두 단계로 고친다.
  //  1. 밀림(shift): 시간이 지나면 시선 전체가 한쪽으로 밀린다. 클릭마다의 어긋남을 모아 화면 비율 [dx, dy] 하나로 뺀다. 클릭 하나부터 쓴다.
  //  2. 다시 맞춤(refit): 밀림을 뺀 클릭을 기본 표본에 더해 다시 맞춘다. 클릭이 minClicks개 이상일 때만.
  //     자세·거리·열림 변화량이 클수록 leak·depth·tilt·squint 사전분포가 저절로 풀린다(표본이 다양해야 풀림).
  // 확인하는 조건(통과하지 못한 단계는 쓰지 않는다):
  //  - 밀림: 크기가 MAX_SHIFT 이하. 클릭이 minClicks개 이상이면 클릭을 하나씩 빼고 구한 밀림으로 뺀 클릭을 더 잘 맞혀야 한다
  //  - 다시 맞춤: 클릭을 하나씩 빼고 맞힌 오차(locoError) < 밀림만 뺀 오차(shiftError), 기본 표본 오차 증가(baseErrorDelta) <= click_guard
  // 반환: {model, accepted(둘 중 하나라도 썼으면 true), refit, shift, baseClickError, shiftError, locoError, baseErrorDelta, oldBaseError, newBaseError, usedClicks, reason?,
  //        before, after, held, plain}  (뒤 네 개는 core.js refitWithClicks와 같은 이름: before = oldBaseError, after = newBaseError,
  //        held = locoError, plain = baseClickError). 둘 다 못 쓰면 model은 기본 모델(받은 model이 이미 클릭으로 고친 것이면 그 기본 9점 모델).
  // 돌려주는 모델에는 받은 모델의 다른 정보(method·calibratedAt·눈 열림 범위 등)가 그대로 남는다: method가 빠지면 탭을 옮길 때 저장된 보정이 버려진다
  // options: clickGuard | click_guard(0.06), clickSamples | click_samples(20, 최근 것만), minClicks(3), clickWeight(0.6, 클릭 weight 없을 때)
  const MAX_SHIFT = .2;       // 이보다 큰 밀림은 잘못 누른 클릭으로 본다(화면 비율)
  const SHIFT_CAUTION = 3;    // 클릭 n개의 어긋남을 n / (n + 이 값)만큼만 옮긴다. 클릭이 적을수록 조금만
  function clickShift(residuals) {
    const n = residuals.length;
    if (!n) return [0, 0];
    // 3개부터는 중앙값: 잘못 누른 클릭 하나에 끌려가지 않는다
    const middle = values => { const s = [...values].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    return [0, 1].map(k => middle(residuals.map(r => r[k])) * n / (n + SHIFT_CAUTION));
  }
  function refitPoseWithClicks(model, clicks, options = {}) {
    const guard = options.clickGuard ?? options.click_guard ?? .06;
    const maxClicks = options.clickSamples ?? options.click_samples ?? 20;
    const minClicks = options.minClicks ?? 3;
    const clickWeight = options.clickWeight ?? .6;
    const rejected = (reason, extra = {}) => ({
      model, accepted: false, refit: false, shift: [0, 0], reason, baseClickError: NaN, shiftError: NaN, locoError: NaN, baseErrorDelta: NaN, oldBaseError: NaN, newBaseError: NaN,
      usedClicks: 0, before: NaN, after: NaN, held: NaN, plain: NaN, ...extra,
    });
    if (!model || !Array.isArray(model.samples) || model.samples.length < MIN_RECORDS || (model.kind !== 'pose' && model.kind !== 'fallback')) return rejected('no-samples');
    const base = model.samples;
    const fitOptions = {smoothing: options.smoothing ?? model.smoothing, tps: options.tps ?? model.tpsEnabled, noise: options.noise, sigma: options.sigma, kind: model.kind};
    // 모델 종류가 쓸 수 있는 클릭만(pose 모델은 3D 정보가 있고 광선이 닿는 클릭)
    // slice(-0)은 빈 배열이 아니라 전체라서, 클릭 표본 수가 0이면 따로 비운다
    const recent = (maxClicks > 0 && Array.isArray(clicks) ? clicks.slice(-maxClicks) : []).map(c => {
      const rec = prepareRecord(c, clickWeight);
      if (!rec) return null;
      if (model.kind === 'pose') {
        if (!rec.rot || !rec.origin || !projectGaze(THETA0, rec.g, rec.rot, rec.origin, {dYaw: 0, dPitch: 0, dOpen: 0})) return null;
      }
      const target = take(c.target, 2);
      return {source: {...c, target, weight: rec.w}, frame: {...c, target, gaze: c.gazeNormalized ?? c.gaze}};
    }).filter(Boolean);
    if (!recent.length) return rejected('few-clicks');
    try {
      const keepOffset = Array.isArray(model.offset) ? model.offset.slice() : [0, 0];
      const baseOnly = buildModel(base, fitOptions);
      const baseFrames = base.map(s => ({...s, gazeNormalized: undefined}));
      const oldBaseError = frameError(baseOnly, baseFrames);
      const clickFrames = recent.map(c => c.frame);
      const baseClickError = frameError(baseOnly, clickFrames);
      // 1단계: 밀림. 기본 모델이 클릭마다 얼마나 어긋났나(고정 오프셋 CLICK_DRIFT를 켰으면 그만큼은 이미 고친 것)
      const residuals = clickFrames.map(f => {
        const guess = predictPoseModel({...baseOnly, offset: keepOffset}, f);
        return guess ? [f.target[0] - guess[0], f.target[1] - guess[1]] : null;
      }).filter(Boolean);
      let shift = clickShift(residuals);
      const checked = residuals.length >= minClicks;
      const heldShift = checked ? residuals.reduce((sum, r, i) => { const s = clickShift(residuals.filter((_, j) => j !== i)); return sum + (r[0] - s[0]) ** 2 + (r[1] - s[1]) ** 2; }, 0) : 0;
      const plainShift = checked ? residuals.reduce((sum, r) => sum + r[0] ** 2 + r[1] ** 2, 0) : 0;
      if (Math.hypot(...shift) > MAX_SHIFT || (checked && heldShift >= plainShift)) shift = [0, 0];
      const move = target => [target[0] - shift[0], target[1] - shift[1]];
      const sources = recent.map(c => ({...c.source, target: move(c.source.target)}));
      const frames = clickFrames.map(f => ({...f, target: move(f.target)}));
      const shiftError = frameError(baseOnly, frames);
      // 2단계: 밀림을 뺀 클릭으로 다시 맞춤
      let next = null, newBaseError = oldBaseError, locoError = NaN;
      if (recent.length >= minClicks) {
        next = buildModel([...base, ...sources], fitOptions);
        newBaseError = frameError(next, baseFrames);
        // 클릭 하나씩 빼고 다시 맞춰 뺀 클릭을 맞혀 본다(전체 맞춤값에서 시작해 빠르게)
        let sum = 0;
        for (let j = 0; j < recent.length; j++) {
          const partial = buildModel([...base, ...sources.filter((_, i) => i !== j)], {...fitOptions, init: next.params, maxIter: 10, fast: true});
          const guess = predictPoseModel(partial, frames[j]);
          sum += guess ? (guess[0] - frames[j].target[0]) ** 2 + (guess[1] - frames[j].target[1]) ** 2 : 1;
        }
        locoError = Math.sqrt(sum / recent.length);
      }
      const baseErrorDelta = newBaseError - oldBaseError;
      const refit = next !== null && locoError < shiftError && baseErrorDelta <= guard;
      const moved = shift.some(v => v !== 0);
      const stats = {refit, shift, baseClickError, shiftError, locoError, baseErrorDelta, oldBaseError, newBaseError, usedClicks: recent.length,
        before: oldBaseError, after: newBaseError, held: locoError, plain: baseClickError};
      if (!refit && !moved && !model.refit && !model.shift) return {model, accepted: false, reason: recent.length < minClicks ? 'few-clicks' : 'gate', ...stats};
      // 저장되는 samples는 기본 표본만(다음 번에도 기본 + 새 클릭 목록으로 다시 맞춘다)
      const result = {...model, ...(refit ? next : baseOnly), samples: base, clicks: recent.map(c => compactRecord(prepareRecord(c.source))), refit, offset: keepOffset};
      if (moved) result.shift = shift; else delete result.shift;
      return {model: result, accepted: refit || moved, reason: refit || moved ? null : 'gate', ...stats};
    } catch {
      return rejected('fit-failed', {usedClicks: recent.length});
    }
  }

  // ── 자세 안정기 (VOR / 머리 속도 일관성 보호) ──
  // PnP가 한 프레임만 엉뚱하게 튀면(머리 각도·눈 중심·정규화 회전이 사람이 낼 수 없는 속도로 바뀜) 그 프레임의 자세·시선 값을
  // 마지막으로 믿은 프레임 값으로 잠시 붙잡는다. 다음 프레임이 같은 새 자세로 이어지면 진짜 빠른 움직임으로 보고 받아들인다.
  // 머리와 눈이 함께 움직이는 정상 시선 이동은 속도가 한계 안이라 그대로 지나간다.
  // 의심하는 세 가지(모두 '속도'로 판단, 직전에 믿은 프레임과 비교):
  //  head: 머리 각도(roll·pitch·yaw)가 minHeadJump도 이상 바뀌고 maxHeadSpeed(도/초)를 넘음
  //  center: 눈(얼굴) 중심이 minCenterJump mm 이상 바뀌고 maxCenterSpeed(mm/초)를 넘음
  //  gaze: 카메라 기준 시선 각도 변화가 정규화 시선 각도 변화보다 minHeadJump도 이상 크고 속도가 maxHeadSpeed를 넘음 (정규화 회전이 튀어 가짜 시선 점프가 생긴 경우)
  const HOLD_KEYS = ['gaze', 'gazeNormalized', 'gazePlane', 'gazeEyePlane', 'gazeCamera', 'normRotation', 'faceCenter', 'eyeCenter', 'head', 'headRoll', 'headPitch', 'headYaw', 'headDistance'];
  const angleBetween = (a, b) => Math.acos(clamp(dot(a, b), -1, 1)) / DEG;
  const angleDiff = (a, b) => { let d = (a - b) % 360; if (d > 180) d -= 360; if (d < -180) d += 360; return d; };

  class PoseStabilizer {
    constructor(options = {}) {
      this.options = {maxHeadSpeed: 450, minHeadJump: 8, maxCenterSpeed: 1500, minCenterJump: 60, maxHold: 3, confirmHead: 6, confirmCenter: 40, resetGapMs: 400, defaultDtMs: 33, ...options};
      this.reset();
    }
    // 상태를 비운다(얼굴을 놓쳤거나 사람이 바뀌었을 때)
    reset() { this.last = null; this.pending = null; this.held = 0; }
    static snapshot(frame) {
      const head = readHead(frame), origin = pickOrigin(frame), rot = pickRotation(frame), g = pickGaze(frame);
      const normVec = g ? pitchYawToVec(g[1], g[0]) : null;
      return {frame, time: isNum(frame.time) ? frame.time : null, head, origin, rot, normVec, camVec: g && rot ? denormalizeVec(g, rot) : null};
    }
    // 두 스냅샷 사이에서 의심되는 이유('head' | 'center' | 'gaze') 또는 null. dt는 초
    suspect(now, last, dt) {
      const o = this.options;
      for (const axis of ['roll', 'pitch', 'yaw']) {
        if (!isNum(now.head[axis]) || !isNum(last.head[axis])) continue;
        const jump = Math.abs(angleDiff(now.head[axis], last.head[axis]));
        if (jump >= o.minHeadJump && jump / dt > o.maxHeadSpeed) return 'head';
      }
      if (now.origin && last.origin) {
        const jump = Math.hypot(now.origin[0] - last.origin[0], now.origin[1] - last.origin[1], now.origin[2] - last.origin[2]);
        if (jump >= o.minCenterJump && jump / dt > o.maxCenterSpeed) return 'center';
      }
      if (now.camVec && last.camVec && now.normVec && last.normVec) {
        const extra = angleBetween(now.camVec, last.camVec) - angleBetween(now.normVec, last.normVec);
        if (extra >= o.minHeadJump && extra / dt > o.maxHeadSpeed) return 'gaze';
      }
      return null;
    }
    // 의심 프레임이 직전 의심 프레임과 같은 새 자세(머리 각도·눈 중심·정규화 회전)인지. 둘 다 같은 곳이면 진짜 움직임
    agrees(a, b) {
      const o = this.options;
      for (const axis of ['roll', 'pitch', 'yaw']) {
        if (isNum(a.head[axis]) && isNum(b.head[axis]) && Math.abs(angleDiff(a.head[axis], b.head[axis])) > o.confirmHead) return false;
      }
      if (a.origin && b.origin && Math.hypot(a.origin[0] - b.origin[0], a.origin[1] - b.origin[1], a.origin[2] - b.origin[2]) > o.confirmCenter) return false;
      // 정규화 회전(세 행)도 같은 방향이어야 한다: 시선(눈의 움직임)은 프레임마다 달라도 되지만 회전은 같은 새 자세를 가리킨다
      if (a.rot && b.rot) {
        for (let row = 0; row < 3; row++) if (angleBetween(a.rot.slice(3 * row, 3 * row + 3), b.rot.slice(3 * row, 3 * row + 3)) > o.confirmHead) return false;
      }
      return true;
    }
    // 프레임 하나 → {frame, spiked, reason}. spiked면 frame은 자세·시선 값을 마지막으로 믿은 프레임에서 가져오고 poseHeld = true를 단 사본.
    // 원본 frame은 바꾸지 않는다. valid: false이거나 자세 정보가 없는 프레임은 그대로 통과시킨다
    update(frame) {
      if (!frame || typeof frame !== 'object' || frame.valid === false) return {frame, spiked: false, reason: null};
      const o = this.options;
      const now = PoseStabilizer.snapshot(frame);
      if (!isNum(now.head.yaw) && !isNum(now.head.pitch) && !now.origin && !now.camVec) return {frame, spiked: false, reason: null};
      const last = this.last;
      const gap = last && now.time !== null && last.time !== null ? now.time - last.time : null;
      if (!last || (gap !== null && (gap > o.resetGapMs || gap <= 0))) {
        this.last = now; this.pending = null; this.held = 0;
        return {frame, spiked: false, reason: null};
      }
      const dt = Math.max(.001, (gap ?? o.defaultDtMs) / 1000);
      const reason = this.suspect(now, last, dt);
      if (!reason) { this.last = now; this.pending = null; this.held = 0; return {frame, spiked: false, reason: null}; }
      // 직전 의심 프레임과 같은 새 자세면 진짜 움직임(또는 다시 잡힌 자세)이다. 너무 오래 붙잡고 있어도 받아들인다
      if ((this.pending && this.agrees(now, this.pending)) || this.held >= o.maxHold) {
        this.last = now; this.pending = null; this.held = 0;
        return {frame, spiked: false, reason: null, confirmed: true};
      }
      this.pending = now; this.held += 1;
      const held = {...frame, poseHeld: true};
      for (const key of HOLD_KEYS) { if (key in last.frame) held[key] = last.frame[key]; else delete held[key]; }
      return {frame: held, spiked: true, reason};
    }
    // update와 같되 안정화한 frame만 돌려 준다
    filter(frame) { return this.update(frame).frame; }
  }

  globalThis.GazePoseModel = {
    MIN_FORWARD, pitchYawToVec, denormalizeVec, intersectScreenPlane,
    fitPoseModel, predictPoseModel, refitPoseWithClicks, poseSample, PoseStabilizer,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.GazePoseModel;
})();
