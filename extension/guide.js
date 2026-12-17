// 보정 안내 그림(GazeGuide): 잉크 선 몇 개로 그린 캐릭터가 할 동작을 보여 준다.
// 디자인 근거(앤트로픽·Claude 디자인 언어): 손으로 그린 듯한 선, 사람 손의 불완전함을 살린 따뜻함,
// 아이보리 바탕 위 잉크(#141413), 조용히 '살랑이는' 움직임. 색·채운 면 없이 선만 쓴다.
//  - 선은 펜 자국처럼 굵기가 변하는 띠(양 끝이 가늘어짐)로 그린다. 그래서 SVG에서는 잉크색으로 채운 얇은 띠다.
//  - 사실적인 얼굴을 흉내 내지 않는다. 동그란 머리에 콩 같은 눈 둘과 작은 입만 있는 기호 같은 캐릭터다.
//    머리는 공이라 고개를 돌리거나 끄덕이면 눈·입·머리카락 한 가닥이 공 위로 미끄러져 돈다.
//  - 움직임은 사람처럼: 천천히 가속해 가서 잠깐 머물고 돌아온다(swing). 눈동자가 머리보다 먼저 점을 찾고, 숨쉬기·눈 깜빡임이 있다.
//  - 선은 처음에 펜으로 그려지듯 나타나고(draw), 사라질 때는 펜이 떠나듯 지워진다.
// 모두 순수 함수라 node에서 시험한다(tests/core.test.cjs). 화면에 붙이고 매 프레임 그리는 일은 content.js가 한다.
(() => {
  const INK = '#141413';
  const VIEW = [240, 210];
  const MOVES = ['look', 'turn', 'near', 'nod', 'squint', 'shift', 'tilt'];
  const HEAD = {x: 120, y: 92};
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
      pose.scale = 1 + .1 * late; pose.pitch = -3 * late;
    } else if (move === 'nod') {
      pose.pitch = 17 * late; pose.scale = 1 + .015 * late;
    } else if (move === 'squint') {
      pose.open = .58 + .44 * s; pose.brow = 1 - pose.open;
    } else if (move === 'shift') {
      pose.bodyX = 36 * late; pose.yaw = -8 * late; pose.roll = 2.5 * swing(t - .3);
    } else if (move === 'tilt') {
      pose.roll = 15 * late; pose.yaw = 3 * late;
    }
    // 눈 깜빡임: 3.6초마다 0.22초(눈을 가늘게 뜨는 동작 중엔 하지 않는다)
    if (move !== 'squint') {
      const b = ((t - 1.3) % 3.6 + 3.6) % 3.6;
      if (b < .22) pose.open *= 1 - Math.sin(Math.PI * b / .22) * .95;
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
  // 머리는 공 하나. lon·lat(도) 방향의 표면 점(+ 바깥으로 out px)과 그 방향
  const R = 44;
  function ball(lon, lat, out = 0) {
    const p = lon * RAD, q = lat * RAD, n = [Math.sin(p) * Math.cos(q), Math.sin(q), Math.cos(p) * Math.cos(q)];
    return {at: n.map(v => v * (R + out)), n};
  }
  // 화면 변환: 약한 원근 → 기울기(목 자리를 축으로) → 앞으로 다가오기(바닥 가운데를 축으로) → 몸 이동
  function place([x, y, z], pose, rollPivot = true) {
    const persp = 460 / (460 - z);
    let px = HEAD.x + x * persp, py = HEAD.y + y * persp + pose.breath * .7;
    if (rollPivot) {
      const c = Math.cos(pose.roll * RAD), s = Math.sin(pose.roll * RAD), ox = HEAD.x, oy = HEAD.y + R + 4;
      const dx = px - ox, dy = py - oy;
      px = ox + dx * c - dy * s; py = oy + dx * s + dy * c;
    }
    const bx = VIEW[0] / 2, by = VIEW[1];
    return [bx + (px - bx) * pose.scale + pose.bodyX, by + (py - by) * pose.scale];
  }
  // 앞을 향한 정도로 선 굵기를 줄여, 공 뒤로 넘어가는 부분이 자연스럽게 사라지게 한다
  const facing = (normal, pose, lo = -.05, hi = .3) => { const r = rotate(normal, pose); return smoothstep(lo, hi, r[2]); };
  // 공 표면 위의 곡선: [lon, lat, out, weight] 목록 → 화면 점 [x, y, 굵기 배율]
  function surface(list, pose, fade = true) {
    return list.map(([lon, lat, out = 0, weight = 1]) => {
      const {at, n} = ball(lon, lat, out);
      return [...place(rotate(at, pose), pose), (fade ? facing(n, pose) : 1) * weight];
    });
  }
  const range = (n, f) => Array.from({length: n}, (_, i) => f(i / (n - 1)));

  // 그림 한 장: 사실적인 얼굴이 아니라 기호 같은 캐릭터. 동그란 머리, 콩 같은 눈 둘, 작은 입, 정수리 머리카락 한 가닥, 어깨 한 줄.
  // 선(stroke)마다 id, 기본 굵기, 화면 점들 [x, y, 굵기 배율]
  function guideFigure(move, t) {
    const pose = guidePose(move, t), strokes = [];
    const add = (id, width, points, closed = false) => strokes.push({id, width, points, closed});
    // 머리: 손으로 그린 조약돌 같은 동그라미. 왼쪽 위에서 시작해 한 바퀴 돌고 시작점을 살짝 지나친다
    const loop = range(41, k => {
      const a = -.7 + k * (TAU + .32), r = R * (1 + .03 * Math.sin(2 * a + 1.1) + .015 * Math.sin(3 * a + .4));
      return [...place([r * Math.sin(a), -r * Math.cos(a) * .97, 0], pose), k > .97 ? .5 : 1];
    });
    add('head', 2.3, loop);
    // 정수리 머리카락 한 가닥: 머리와 같이 돌아서 고개 방향이 보인다
    add('tuft', 1.7, surface([[-4, -86, -1, .4], [-12, -90, 5], [-2, -94, 11], [10, -90, 12], [12, -84, 8, .6]], pose, false));
    // 눈: 뜨면 세로 콩, 감으면 위로 볼록한 짧은 호(^). 두 모양 사이를 부드럽게 오간다.
    // 눈은 바라보는 점 쪽으로 조금 옮겨 가고, 고개를 돌려도 점을 계속 본다
    const open = clamp(pose.open, 0, 1.1), shut = smoothstep(.85, .15, open);
    const head = place(rotate([0, 0, 0], pose), pose);
    const dx = pose.dot[0] - head[0], dy = pose.dot[1] - head[1];
    const gazeLon = clamp(dx / 70, -1, 1) * 9 - pose.yaw * .25, gazeLat = clamp(dy / 80, -1, 1) * 5 - pose.pitch * .25;
    for (const side of [-1, 1]) {
      const lon0 = side * 18 + gazeLon, lat0 = -4 + gazeLat;
      add(`eye${side}`, lerp(5.2, 2.3, shut), surface(range(7, k => {
        const u = k * 2 - 1;
        const lonOpen = side * .5 * (1 - u * u), latOpen = u * 6.5 * Math.max(open, .15);
        const lonShut = u * 6.5, latShut = 1.5 - 3.4 * (1 - u * u);
        return [lon0 + lerp(lonOpen, lonShut, shut), lat0 + lerp(latOpen, latShut, shut), 1.5, 1];
      }), pose));
    }
    // 입: 짧은 미소 한 획
    add('mouth', 2, surface(range(7, k => { const u = k * 2 - 1; return [u * 8 + gazeLon * .3, 17 + 3 * (1 - u * u) + gazeLat * .3, 1, k === 0 || k === 6 ? .5 : 1]; }), pose));
    // 어깨: 머리처럼 돌지 않고 몸 이동·다가오기·숨쉬기만 따른다. 좌우 한 획씩, 턱 아래에서 바깥으로 둥글게
    const body = {...pose, yaw: 0, pitch: 0, roll: pose.roll * .2, breath: pose.breath * 1.6};
    for (const side of [-1, 1]) {
      add(`body${side}`, 2.1, range(12, k => {
        const x = side * lerp(16, 74, k), y = 56 + 22 * (1 - Math.cos(k * Math.PI / 2)) + 20 * k * k * k;
        return [...place([x, y, 0], body, false), k < .1 ? .45 : 1];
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
  const ORDER = ['head', 'tuft', 'eye-1', 'eye1', 'mouth', 'body-1', 'body1', 'dot'];
  const DRAW_MS = 1300, STAGGER_MS = 90, ERASE_MS = 420;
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
