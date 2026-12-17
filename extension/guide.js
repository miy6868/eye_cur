// 보정 안내 그림(GazeGuide): 잉크 선 하나로 그린 사람이 할 동작을 보여 준다.
// 디자인 근거(앤트로픽·Claude 디자인 언어): 손으로 그린 듯한 선, 사람 손의 불완전함을 살린 따뜻함,
// 아이보리 바탕 위 잉크(#141413), 조용히 '살랑이는' 움직임. 색·채운 면 없이 선만 쓴다.
//  - 선은 펜 자국처럼 굵기가 변하는 띠(양 끝이 가늘어짐)로 그린다. 그래서 SVG에서는 잉크색으로 채운 얇은 띠다.
//  - 얼굴은 구 위의 점을 3차원으로 돌려 투영한다. 고개를 돌리면 눈·코·귀가 실제로 돌아가 보인다(평면에서 미끄러지는 게 아니라).
//  - 움직임은 사람처럼: 천천히 가속해 가서 잠깐 머물고 돌아온다(swing). 눈동자가 머리보다 먼저 점을 찾고, 숨쉬기·눈 깜빡임이 있다.
//  - 선은 처음에 펜으로 그려지듯 나타나고(draw), 사라질 때는 펜이 떠나듯 지워진다.
// 모두 순수 함수라 node에서 시험한다(tests/core.test.cjs). 화면에 붙이고 매 프레임 그리는 일은 content.js가 한다.
(() => {
  const INK = '#141413';
  const VIEW = [240, 210];
  const MOVES = ['look', 'turn', 'near', 'nod', 'squint', 'shift', 'tilt'];
  const HEAD = {x: 120, y: 84};
  const TAU = Math.PI * 2, RAD = Math.PI / 180;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const smoothstep = (a, b, v) => { const k = clamp((v - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
  const easeInOut = k => .5 - .5 * Math.cos(Math.PI * clamp(k, 0, 1));

  // 사람의 반복 동작: period 동안 한쪽 끝(-1)에서 다른 끝(+1)으로 부드럽게 가서 hold 비율만큼 머물고 돌아온다
  function swing(t, period = 2.8, hold = .22) {
    const half = period / 2, u = (((t % period) + period) % period) / half;
    const k = u < 1 ? u : u - 1, moving = clamp(k / (1 - hold), 0, 1);
    const v = easeInOut(moving) * 2 - 1;
    return u < 1 ? v : -v;
  }
  // 손떨림이 아닌 '살아 있는' 느린 흔들림: 서로 나누어떨어지지 않는 사인 몇 개의 합(-1~1 근처)
  function drift(x, seed) {
    return .5 * Math.sin(x * 1.7 + seed) + .3 * Math.sin(x * 2.9 + seed * 2.3) + .2 * Math.sin(x * 5.3 + seed * .7);
  }

  // 동작별 자세. t는 초. 값: yaw·pitch·roll(도), scale, bodyX(px), open(눈 뜬 정도 0~1), dot [x, y](바라보는 점)
  function guidePose(move, t) {
    const pose = {yaw: 0, pitch: 0, roll: 0, scale: 1, bodyX: 0, open: 1, brow: 0, dot: [HEAD.x, 14], breath: Math.sin(t * TAU / 4.2)};
    const s = swing(t), late = swing(t - .14); // late: 머리·몸은 눈보다 조금 늦게 따라온다
    if (move === 'look') {
      // 머리는 그대로, 점이 천천히 화면을 가로지르고 눈동자만 따라간다
      pose.dot = [HEAD.x + 70 * swing(t, 3.4, .18), 16 + 5 * Math.sin(t * TAU / 3.4)];
      pose.yaw = 1.2 * swing(t - .5, 3.4, .18);
    } else if (move === 'turn') {
      pose.yaw = 30 * late; pose.roll = -2.5 * late; pose.pitch = 2 * Math.abs(late);
    } else if (move === 'near') {
      pose.scale = 1 + .13 * late; pose.pitch = -3 * late;
    } else if (move === 'nod') {
      pose.pitch = 17 * late; pose.scale = 1 + .015 * late;
    } else if (move === 'squint') {
      pose.open = .58 + .44 * s; pose.brow = 1 - pose.open;
    } else if (move === 'shift') {
      pose.bodyX = 36 * late; pose.yaw = -8 * late; pose.roll = 2.5 * swing(t - .3);
    } else if (move === 'tilt') {
      pose.roll = 15 * late; pose.yaw = 3 * late;
    }
    // 눈 깜빡임: 3.6초마다 0.17초(눈을 가늘게 뜨는 동작 중엔 하지 않는다)
    if (move !== 'squint') {
      const b = ((t - 1.3) % 3.6 + 3.6) % 3.6;
      if (b < .17) pose.open *= 1 - Math.sin(Math.PI * b / .17) * .95;
    }
    return pose;
  }

  // 머리 회전: 오른쪽 x, 아래 y, 보는 사람 쪽 z. yaw(세로축) → pitch(가로축) 순
  function rotate([x, y, z], pose) {
    const a = pose.yaw * RAD, b = pose.pitch * RAD;
    const x1 = x * Math.cos(a) + z * Math.sin(a), z1 = -x * Math.sin(a) + z * Math.cos(a);
    const y2 = y * Math.cos(b) - z1 * Math.sin(b), z2 = y * Math.sin(b) + z1 * Math.cos(b);
    return [x1, y2, z2];
  }
  // 머리 모양: 세로로 긴 타원체에 턱이 좁아지고 뒤통수가 조금 나온 형태. lon·lat(도) 방향의 표면 점 + 앞으로 out(px)
  const RX = 37, RY = 50, RZ = 43;
  function headPoint(lon, lat, out = 0, hair = 0) {
    const p = lon * RAD, q = lat * RAD, dx = Math.sin(p) * Math.cos(q), dy = Math.sin(q), dz = Math.cos(p) * Math.cos(q);
    const jaw = Math.max(0, dy) ** 2, back = Math.max(0, -dz);
    let x = dx * RX * (1 - .3 * jaw), y = dy * RY, z = dz * RZ * (1 + .12 * back) * (1 - .1 * jaw);
    if (hair) { const k = 1 + hair * smoothstep(.15, -.35, dy); x *= k; y = y < 0 ? y * k : y; z *= dz < 0 ? k : 1 + (k - 1) * .4; }
    const n = [x / RX ** 2, y / RY ** 2, z / RZ ** 2], len = Math.hypot(...n);
    return [x + n[0] / len * out, y + n[1] / len * out, z + n[2] / len * out, n];
  }
  // 화면 변환: 약한 원근 → 기울기(목 아래를 축으로) → 앞으로 다가오기(바닥 가운데를 축으로) → 몸 이동
  function place([x, y, z], pose, rollPivot = true) {
    const persp = 460 / (460 - z);
    let px = HEAD.x + x * persp, py = HEAD.y + y * persp + pose.breath * .7;
    if (rollPivot) {
      const c = Math.cos(pose.roll * RAD), s = Math.sin(pose.roll * RAD), ox = HEAD.x, oy = HEAD.y + 62;
      const dx = px - ox, dy = py - oy;
      px = ox + dx * c - dy * s; py = oy + dx * s + dy * c;
    }
    const bx = VIEW[0] / 2, by = VIEW[1];
    return [bx + (px - bx) * pose.scale + pose.bodyX, by + (py - by) * pose.scale];
  }
  // 앞을 향한 정도로 선 굵기를 줄여, 뒤로 넘어가는 부분이 자연스럽게 사라지게 한다
  const facing = (normal, pose, lo = -.05, hi = .3) => { const r = rotate(normal, pose); return smoothstep(lo, hi, r[2] / Math.hypot(...r)); };
  // 머리 표면 위의 곡선: [lon, lat, out] 목록 → 화면 점 [x, y, 굵기 배율]
  function surface(list, pose, hair = 0) {
    return list.map(([lon, lat, out = 0, weight = 1]) => {
      const [x, y, z, n] = headPoint(lon, lat, out, hair);
      return [...place(rotate([x, y, z], pose), pose), facing(n, pose) * weight];
    });
  }
  const range = (n, f) => Array.from({length: n}, (_, i) => f(i / (n - 1)));
  // 볼록 껍질(머리와 머리카락의 바깥 윤곽) + 모서리 깎기로 매끈하게
  function hull(points) {
    const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]), cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower = [], upper = [];
    for (const q of p) { while (lower.length > 1 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
    for (const q of p.reverse()) { while (upper.length > 1 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
    return lower.slice(0, -1).concat(upper.slice(0, -1));
  }
  function chaikin(points, rounds = 3) {
    let p = points;
    for (let r = 0; r < rounds; r++) p = p.flatMap((a, i) => { const b = p[(i + 1) % p.length]; return [[.75 * a[0] + .25 * b[0], .75 * a[1] + .25 * b[1]], [.25 * a[0] + .75 * b[0], .25 * a[1] + .75 * b[1]]]; });
    return p;
  }
  // 닫힌 선을 길이로 고르게 count개로 다시 뽑고, 화면 기준 각도 start(라디안, 위=0, 시계 방향)에서 시작하게 돈다
  function evenLoop(points, count, center, start) {
    const n = points.length, lengths = [0];
    for (let i = 1; i <= n; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i % n][0] - points[i - 1][0], points[i % n][1] - points[i - 1][1]));
    const total = lengths[n], angle = q => (Math.atan2(q[0] - center[0], -(q[1] - center[1])) - start + TAU * 2) % TAU;
    let first = 0; for (let i = 1; i < n; i++) if (angle(points[i]) < angle(points[first])) first = i;
    const out = [];
    for (let j = 0; j < count; j++) {
      const target = (lengths[first] + j / count * total) % total;
      let i = 1; while (i < n && lengths[i] < target) i++;
      const a = points[i - 1], b = points[i % n], k = (target - lengths[i - 1]) / ((lengths[i] - lengths[i - 1]) || 1);
      out.push([lerp(a[0], b[0], k), lerp(a[1], b[1], k), 1]);
    }
    return out;
  }
  // 머리와 머리카락 덩어리의 바깥 윤곽(돌리고 끄덕이면 실제로 모양이 바뀐다)
  function silhouette(pose) {
    const points = [];
    for (let lat = -88; lat <= 88; lat += 8) for (let lon = 0; lon < 360; lon += 8) {
      const [x, y, z] = headPoint(lon, lat, 0, .11);
      points.push(place(rotate([x, y, z], pose), pose));
    }
    return chaikin(hull(points), 2);
  }

  // 그림 한 장: 선(stroke)마다 id, 기본 굵기, 화면 점들 [x, y, 굵기 배율]
  function guideFigure(move, t) {
    const pose = guidePose(move, t), strokes = [];
    const add = (id, width, points, closed = false) => strokes.push({id, width, points, closed});
    const center = place(rotate([0, -6, 0], pose), pose);
    // 윤곽: 정수리(머리카락)에서 시작해 시계 방향으로 한 바퀴. 손그림처럼 끝이 시작을 살짝 지나친다
    const outline = evenLoop(silhouette(pose), 72, center, -.5 + pose.roll * RAD);
    add('head', 2.2, [...outline, ...outline.slice(0, 4).map(([x, y]) => [x, y, .6])]);
    // 앞머리 선: 왼쪽 관자놀이 → 이마 → 가르마(오른쪽) → 오른쪽 관자놀이. 머리카락 덩어리 표면 위에 있다
    // 앞머리 한 줄: 왼쪽 관자놀이에서 이마를 지나 가르마로 올라갔다가 오른쪽으로 흘러내린다
    add('hair', 1.6, surface([[-80, -10, 0, .2], [-66, -22], [-42, -27], [-16, -31], [6, -40], [18, -46], [32, -34], [52, -23], [72, -15], [84, -9, 0, .2]], pose, .11));
    // 귀: 바깥 테두리와 안쪽 작은 곡선. 정면에서는 얼굴 옆에, 돌리면 한쪽만 보인다
    for (const side of [-1, 1]) {
      const ear = (list, w) => list.map(([lat, push, back]) => {
        const [x, y, z, n] = headPoint(side * (90 + back), lat);
        const [rx, ry, rz] = rotate([x + side * push, y, z - back * .3], pose);
        return [...place([rx, ry, rz], pose), facing([side, 0, .35], pose, -.2, .12) * w];
      });
      add(`ear${side}`, 1.45, ear([[-6, 0, 2], [-9, 4, 6], [-5, 7, 10], [4, 7.5, 10], [12, 5, 8], [17, 1.5, 4]], 1));
    }
    const open = clamp(pose.open, 0, 1.1), eyes = [];
    for (const side of [-1, 1]) {
      // 눈 하나: 가운데 lon0. u는 안쪽(-1) → 바깥(+1), 값은 도 단위
      const lon0 = side * 20, lat0 = -1;
      const at = (u, h, out = 1.6, w = 1) => [lon0 + side * u * 12, lat0 + h, out, w];
      const upperH = u => -6.6 * open * Math.max(0, 1 - u * u) ** .7 * (1 - .18 * u) - .9 * u;
      const lowerH = u => 4.4 * open * Math.max(0, 1 - u * u) ** .9 - .9 * u + .5;
      add(`brow${side}`, 2.1, surface(range(11, k => { const u = lerp(-1.05, 1.15, k); return at(u, -12.5 + 3.5 * pose.brow - 3.2 * (1 - (u - .15) ** 2) + .6 * u, 2.5, k < .15 ? .7 : 1); }), pose));
      // 윗눈꺼풀: 바깥 끝에서 속눈썹처럼 살짝 위로 튄다
      add(`upper${side}`, 2.25, surface([...range(13, k => { const u = lerp(-1.02, 1.02, k); return at(u, upperH(u)); }), at(1.2, -2.2 - 1.2 * open, 1.6, .5)], pose));
      eyes.push({side, lon0, lat0, at, upperH, lowerH, seen: facing(headPoint(lon0, lat0)[3], pose)});
    }
    // 눈동자: 바라보는 점 쪽으로 움직이고, 눈을 감으면 사라진다
    for (const eye of eyes) {
      const c = place(rotate(headPoint(eye.lon0, eye.lat0, 1.6).slice(0, 3), pose), pose);
      const dx = pose.dot[0] - c[0], dy = pose.dot[1] - c[1], d = Math.hypot(dx, dy) || 1;
      const gu = clamp(dx / d * Math.min(1, d / 40) * .42 * eye.side, -.45, .45), gh = clamp(dy / d * Math.min(1, d / 40) * 2.2, -2.4, 1.6);
      const inside = (u, h) => smoothstep(-.6, .5, h - eye.upperH(u)) * smoothstep(-.6, .5, eye.lowerH(u) - h);
      const pr = 3.4 * smoothstep(.2, .55, open) * eye.seen * pose.scale * inside(gu, gh);
      if (pr > .2) {
        const [px, py] = place(rotate(headPoint(...eye.at(gu, gh).slice(0, 2), 1.8).slice(0, 3), pose), pose);
        strokes.push({id: `pupil${eye.side}`, disc: pr, points: [[px, py, 1]]});
      }
    }
    // 코: 콧대에서 코끝을 돌아 콧방울까지 한 획
    add('nose', 1.5, surface([[-4, 3, .5, .3], [-5, 12, 3], [-4, 19.5, 7], [0, 23.5, 8], [5, 23, 5], [8.5, 21, 2.5, .5]], pose));
    // 입: 한 획. 가운데가 살짝 내려간 미소
    add('mouth', 1.6, surface(range(11, k => { const u = lerp(-1, 1, k); return [u * 13, 35.5 + 1.4 * (1 - u * u), 3.2 - 2.4 * u * u, k < .12 || k > .88 ? .55 : 1]; }), pose));
    // 목과 어깨: 머리처럼 돌지 않고 몸 이동·다가오기·숨쉬기만 따른다
    const body = {...pose, yaw: 0, pitch: 0, roll: pose.roll * .25, breath: pose.breath * 1.6};
    const neck = {...body, roll: pose.roll * .7};
    for (const side of [-1, 1]) {
      add(`neck${side}`, 1.6, range(6, k => [...place([side * (15.5 - 2 * k + 1.5 * k * k), 38 + 30 * k, 0], neck), 1]));
      add(`shoulder${side}`, 2, range(14, k => {
        const x = side * lerp(24, 104, k), y = 74 + 26 * (1 - Math.cos(k * Math.PI / 2)) + 14 * k * k;
        return [...place([x, y, 0], body, false), k < .08 ? .5 : 1];
      }));
    }
    // 바라보는 점: 작은 고리
    add('dot', 1.5, range(16, k => [pose.dot[0] + 5 * Math.cos(k * TAU * 1.05 - 1.2), pose.dot[1] + 5 * Math.sin(k * TAU * 1.05 - 1.2), 1]));
    return {pose, strokes};
  }

  // 점들을 고르게 다시 뽑는다(Catmull-Rom). 선이 각지지 않고 이어진다
  function resample(points, closed, count) {
    const n = points.length, at = i => points[closed ? (i + n) % n : clamp(i, 0, n - 1)];
    const segs = closed ? n : n - 1, out = [];
    for (let j = 0; j < count; j++) {
      const f = j / (count - 1) * segs, i = Math.min(Math.floor(f), segs - 1), k = f - i;
      const p0 = at(i - 1), p1 = at(i), p2 = at(i + 1), p3 = at(i + 2), k2 = k * k, k3 = k2 * k;
      out.push(p1.map((_, c) => .5 * (2 * p1[c] + (-p0[c] + p2[c]) * k + (2 * p0[c] - 5 * p1[c] + 4 * p2[c] - p3[c]) * k2 + (-p0[c] + 3 * p1[c] - 3 * p2[c] + p3[c]) * k3)));
    }
    return out;
  }
  // 펜 자국 하나: 가운데 선을 따라 굵기가 변하는 띠. from~to는 그릴 구간(0~1, 펜으로 그려지거나 지워질 때)
  function inkPath(stroke, t, from = 0, to = 1, seed = 0) {
    if (to - from < .005) return '';
    // 눈동자처럼 잉크를 콕 찍은 점: 그려지는 동안 커진다
    if (stroke.disc) {
      const [x, y] = stroke.points[0], r = stroke.disc / 2 * Math.sqrt(to - from), f = v => v.toFixed(2);
      return `M${f(x - r)} ${f(y)}a${f(r)} ${f(r)} 0 1 0 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 0 ${f(-2 * r)} 0Z`;
    }
    const line = resample(stroke.points, stroke.closed, stroke.closed ? 24 : 32);
    // 길이 기준으로 구간을 자른다
    const lengths = [0];
    for (let i = 1; i < line.length; i++) lengths.push(lengths[i - 1] + Math.hypot(line[i][0] - line[i - 1][0], line[i][1] - line[i - 1][1]));
    const total = lengths[lengths.length - 1] || 1, pick = [];
    const pointAt = s => {
      let i = 1; while (i < lengths.length - 1 && lengths[i] < s * total) i++;
      const k = (s * total - lengths[i - 1]) / ((lengths[i] - lengths[i - 1]) || 1);
      return line[i].map((v, c) => lerp(line[i - 1][c], v, clamp(k, 0, 1)));
    };
    const steps = Math.max(4, Math.round(28 * (to - from)));
    for (let j = 0; j <= steps; j++) pick.push(pointAt(lerp(from, to, j / steps)));
    const left = [], right = [];
    pick.forEach((p, j) => {
      const a = pick[Math.max(0, j - 1)], b = pick[Math.min(pick.length - 1, j + 1)];
      let tx = b[0] - a[0], ty = b[1] - a[1]; const len = Math.hypot(tx, ty) || 1; tx /= len; ty /= len;
      const s = j / steps, at = lerp(from, to, s);
      // 펜 압력: 양 끝이 가늘고(그려지는 끝도 가늘다), 종이 위 잉크처럼 조금씩 굵기가 다르다
      const taper = stroke.closed && from === 0 && to === 1 ? 1 : Math.min(1, s / .16) ** .7 * Math.min(1, (1 - s) / .22) ** .6;
      const w = stroke.width * (p[2] ?? 1) * (.18 + .82 * taper) * (1 + .13 * drift(at * 4, seed)) / 2;
      // 살아 있는 선: 아주 느리게 0.4px 정도 출렁인다
      const wobble = .4 * drift(t * .35 + at * 2.1, seed + 3);
      const x = p[0] - ty * wobble, y = p[1] + tx * wobble;
      left.push([x - ty * w, y + tx * w]); right.push([x + ty * w, y - tx * w]);
    });
    const ring = [...left, ...right.reverse()];
    // 중점 사이를 2차 곡선으로 이어 매끈한 외곽선
    const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], f = v => v.toFixed(2);
    let d = `M${f(mid(ring[ring.length - 1], ring[0])[0])} ${f(mid(ring[ring.length - 1], ring[0])[1])}`;
    for (let i = 0; i < ring.length; i++) {
      const m = mid(ring[i], ring[(i + 1) % ring.length]);
      d += `Q${f(ring[i][0])} ${f(ring[i][1])} ${f(m[0])} ${f(m[1])}`;
    }
    return d + 'Z';
  }

  // 그리기 순서: 큰 윤곽 → 얼굴 → 몸 → 점. 선마다 조금씩 늦게 시작해 펜이 이어서 그리는 것처럼 보인다
  const ORDER = ['head', 'hair', 'ear-1', 'ear1', 'brow-1', 'brow1', 'upper-1', 'upper1', 'pupil-1', 'pupil1', 'nose', 'mouth', 'neck-1', 'neck1', 'shoulder-1', 'shoulder1', 'dot'];
  const DRAW_MS = 1300, STAGGER_MS = 45, ERASE_MS = 420;
  // 나타난 지 shownMs, 사라지기 시작한 지 hiddenMs(없으면 null)일 때 선마다 그릴 구간
  function strokeSpan(id, shownMs, hiddenMs = null) {
    const order = Math.max(0, ORDER.indexOf(id)), start = order * STAGGER_MS, own = DRAW_MS - ORDER.length * STAGGER_MS * .5;
    const to = 1 - (1 - smoothstep(0, 1, (shownMs - start) / own)) ** 1.6;
    if (hiddenMs === null) return [0, to];
    const from = easeInOut((hiddenMs - order * STAGGER_MS * .3) / ERASE_MS);
    return [Math.min(from, to), to];
  }
  function strokeSeed(id) { let h = 7; for (const c of id) h = (h * 31 + c.charCodeAt(0)) % 997; return h / 97; }
  // 한 프레임의 SVG 경로들: [{id, d}]. reduced = 움직임 줄이기(멈춘 그림, 그리기 효과 없음)
  function guidePaths(move, timeMs, {shownMs = 1e9, hiddenMs = null, reduced = false} = {}) {
    const t = reduced ? 1.9 : timeMs / 1000;
    const {strokes} = guideFigure(move, t);
    return strokes.map(stroke => {
      const [from, to] = reduced ? [0, hiddenMs === null ? 1 : 0] : strokeSpan(stroke.id, shownMs, hiddenMs);
      return {id: stroke.id, d: inkPath(stroke, reduced ? 0 : t, from, to, strokeSeed(stroke.id))};
    });
  }
  const GUIDE_ERASE_MS = ERASE_MS + ORDER.length * STAGGER_MS * .3;
  const svgOpen = `<svg class="guide-art" viewBox="0 0 ${VIEW[0]} ${VIEW[1]}" aria-hidden="true">`;

  globalThis.GazeGuide = {INK, VIEW, MOVES, swing, guidePose, guideFigure, inkPath, guidePaths, strokeSpan, GUIDE_ERASE_MS, svgOpen};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeGuide;
})();
