// 두더지 잡기 시각 효과 (Canvas 2D, 전역 MoleFX)
const MoleFX = (() => {
  const MAX_PARTICLES = 160;
  const MAX_AMBIENT = 10;
  const MAX_POPUPS = 16;

  const K_CLOD = 0;
  const K_PUFF = 1;
  const K_BLADE = 2;
  const K_PETAL = 3;
  const K_IMPACT = 4;
  const KIND_NAMES = ['clod', 'puff', 'blade', 'petal', 'impact'];

  let fxImg = null;
  const frameSets = [];
  let viewW = 1280;
  let viewH = 720;
  let stageScale = 1;
  let nowT = 0;
  let cloudSprite = null;

  const particles = new Array(MAX_PARTICLES);
  for (let i = 0; i < MAX_PARTICLES; i++) {
    particles[i] = {
      active: false,
      kind: 0,
      frame: 0,
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      gravity: 0,
      drag: 0,
      rot: 0,
      vrot: 0,
      size: 16,
      grow: 0,
      age: 0,
      life: 0.5,
      alpha: 1,
      fadeIn: 0.06,
      swayAmp: 0,
      swayFreq: 0,
      phase: 0,
      groundY: 0,
      bounced: false,
    };
  }
  let cursor = 0;

  const popups = new Array(MAX_POPUPS);
  for (let i = 0; i < MAX_POPUPS; i++) {
    popups[i] = {
      active: false,
      x: 0,
      y: 0,
      text: '',
      font: '',
      fill: '#f7f1e1',
      stroke: '#2a1c10',
      strokeW: 6,
      age: 0,
      life: 0.9,
      rise: 48,
      delay: 0,
      isMiss: false,
    };
  }

  const ambient = new Array(MAX_AMBIENT);
  for (let i = 0; i < MAX_AMBIENT; i++) {
    ambient[i] = {
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      size: 1.6,
      phase: 0,
      freq: 0.8,
      amp: 8,
      alpha: 0.28,
      midge: false,
    };
  }

  const cloud = { x: 0.25, y: 0.62, w: 0.34, h: 0.14, speed: 0.008, alpha: 0.06 };

  function ensureCloudSprite() {
    if (cloudSprite) return;
    cloudSprite = sprite(128, 64, (g, w, h) => {
      const blobs = [
        [w * 0.34, h * 0.52, w * 0.30, h * 0.42, 0.85],
        [w * 0.56, h * 0.46, w * 0.34, h * 0.46, 1.00],
        [w * 0.72, h * 0.56, w * 0.26, h * 0.36, 0.72],
      ];
      for (let i = 0; i < blobs.length; i++) {
        const b = blobs[i];
        g.save();
        g.translate(b[0], b[1]);
        g.scale(1, b[3] / b[2]);
        const grad = g.createRadialGradient(0, 0, 0, 0, 0, b[2]);
        grad.addColorStop(0.0, `rgba(22, 30, 32, ${b[4]})`);
        grad.addColorStop(0.5, `rgba(24, 32, 34, ${b[4] * 0.42})`);
        grad.addColorStop(1.0, 'rgba(24, 32, 34, 0)');
        g.fillStyle = grad;
        g.beginPath();
        g.arc(0, 0, b[2], 0, TAU);
        g.fill();
        g.restore();
      }
    }, 1);
  }

  function resetAmbient() {
    const sc = stageScale;
    for (let i = 0; i < MAX_AMBIENT; i++) {
      const a = ambient[i];
      const isMidge = i >= MAX_AMBIENT - 3;
      a.midge = isMidge;
      a.x = rand(0, viewW);
      a.y = isMidge ? rand(viewH * 0.38, viewH * 0.90) : rand(viewH * 0.14, viewH * 0.92);
      a.vx = isMidge ? rand(-10, 14) * sc : rand(6, 16) * sc;
      a.vy = isMidge ? rand(-4, 4) * sc : rand(-3, 5) * sc;
      a.size = (isMidge ? rand(1.1, 1.6) : rand(1.3, 2.2)) * sc;
      a.phase = rand(0, TAU);
      a.freq = isMidge ? rand(1.8, 3.0) : rand(0.45, 0.95);
      a.amp = (isMidge ? rand(10, 18) : rand(5, 11)) * sc;
      a.alpha = isMidge ? rand(0.24, 0.40) : rand(0.18, 0.34);
    }
  }

  function allocParticle() {
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const idx = (cursor + i) % MAX_PARTICLES;
      if (!particles[idx].active) {
        cursor = (idx + 1) % MAX_PARTICLES;
        return particles[idx];
      }
    }
    let oldest = particles[0];
    let best = -1;
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const p = particles[i];
      const r = p.age / p.life;
      if (r > best) { best = r; oldest = p; }
    }
    return oldest;
  }

  function emit(
    kind, x, y, vx, vy, gravity, drag, size, grow, life, alpha,
    rot, vrot, swayAmp, swayFreq, groundY, fadeIn
  ) {
    const p = allocParticle();
    const list = frameSets[kind];
    p.active = true;
    p.kind = kind;
    p.frame = Math.floor(Math.random() * list.length);
    p.x = x;
    p.y = y;
    p.vx = vx;
    p.vy = vy;
    p.gravity = gravity;
    p.drag = drag;
    p.size = size;
    p.grow = grow;
    p.age = 0;
    p.life = life;
    p.alpha = alpha;
    p.fadeIn = fadeIn;
    p.rot = rot;
    p.vrot = vrot;
    p.swayAmp = swayAmp;
    p.swayFreq = swayFreq;
    p.phase = rand(0, TAU);
    p.groundY = groundY;
    p.bounced = false;
  }

  function addPopup(x, y, text, sizePx, fill, stroke, life, rise, delay, isMiss) {
    let slot = null;
    for (let i = 0; i < MAX_POPUPS; i++) {
      if (!popups[i].active) { slot = popups[i]; break; }
    }
    if (!slot) {
      slot = popups[0];
      for (let i = 1; i < MAX_POPUPS; i++) {
        if (popups[i].age > slot.age) slot = popups[i];
      }
    }
    const sz = Math.round(clamp(sizePx, 16, 52));
    const mx = Math.max(68, sz * 2.5);
    const my = Math.max(44, sz * 1.3);
    slot.active = true;
    slot.x = clamp(x, mx, Math.max(mx, viewW - mx));
    slot.y = clamp(y, my, Math.max(my, viewH - my));
    slot.text = text;
    slot.font = `800 ${sz}px ${FONT}`;
    slot.fill = fill;
    slot.stroke = stroke;
    slot.strokeW = Math.max(4, sz * 0.22);
    slot.age = 0;
    slot.life = life;
    slot.rise = rise;
    slot.delay = delay;
    slot.isMiss = isMiss;
  }

  function holeScale(hole) {
    return hole && hole.rx > 0 ? hole.rx / 80 : stageScale;
  }

  function init({fx, frames}) {
    fxImg = fx;
    KIND_NAMES.forEach((name, i) => { frameSets[i] = frames[name]; });
  }

  function resize(view) {
    ensureCloudSprite();
    viewW = view.w; viewH = view.h;
    stageScale = Math.min(viewW / 1280, viewH / 720);
    resetAmbient();
  }

  function spawn(hole, gold) {
    const s = holeScale(hole);
    const rx = hole.rx || 80 * s;
    const ry = hole.ry || rx * 0.36;
    const hx = hole.x;
    const hy = hole.y;

    for (let i = 0; i < 5; i++) {
      const side = rand(-1, 1);
      emit(
        K_CLOD,
        hx + side * rx * rand(0.2, 0.85), hy + rand(-ry * 0.2, ry * 0.35),
        side * rand(40, 125) * s, -rand(120, 220) * s,
        780 * s, 0.45, rand(11, 20) * s, -0.15, rand(0.40, 0.68), 0.95,
        rand(0, TAU), rand(-8, 8), 0, 0, hy + ry * rand(0.35, 0.95), 0.04
      );
    }

    for (let i = 0; i < 3; i++) {
      const a = rand(-Math.PI * 0.88, -Math.PI * 0.12);
      const spd = rand(20, 60) * s;
      emit(
        K_PUFF,
        hx + rand(-rx * 0.6, rx * 0.6), hy + rand(-ry * 0.1, ry * 0.25),
        Math.cos(a) * spd, Math.sin(a) * spd - 10 * s,
        -12 * s, 2.5, rand(24, 38) * s, 0.85, rand(0.44, 0.72), 0.95,
        rand(-0.4, 0.4), rand(-1.2, 1.2), 0, 0, 0, 0.14
      );
    }

    for (let i = 0; i < 3; i++) {
      const side = i === 1 ? rand(-0.5, 0.5) : (i === 0 ? -1 : 1);
      emit(
        K_BLADE,
        hx + side * rx * rand(0.35, 0.9), hy + rand(-ry * 0.15, ry * 0.2),
        side * rand(35, 100) * s, -rand(105, 185) * s,
        390 * s, 1.5, rand(15, 24) * s, -0.06, rand(0.50, 0.82), 0.94,
        rand(0, TAU), rand(-6, 6), 16 * s, rand(5, 7.5), 0, 0.05
      );
    }

    if (gold) {
      for (let i = 0; i < 2; i++) {
        emit(
          K_PETAL,
          hx + rand(-rx * 0.55, rx * 0.55), hy - ry * 0.35,
          rand(-45, 45) * s, -rand(80, 130) * s,
          135 * s, 1.9, rand(14, 20) * s, 0, rand(0.75, 1.15), 0.90,
          rand(0, TAU), rand(-4, 4), 22 * s, rand(4, 6.5), 0, 0.08
        );
      }
    }
  }

  function whack(hole, gold, combo, points) {
    const s = holeScale(hole);
    const rx = hole.rx || 80 * s;
    const ry = hole.ry || rx * 0.36;
    const hx = hole.x;
    const hy = hole.y;
    const hitY = hy - rx * 0.65;

    // 타격선: 표정을 가리지 않게 정수리에 한 번만
    emit(
      K_IMPACT,
      hx, hy - rx * 1.25,
      0, 0, 0, 0,
      (gold ? 116 : 100) * s, 0.48, 0.18, 0.90,
      rand(-0.35, 0.35), 0, 0, 0, 0, 0.05
    );

    // 흙덩이 분출 (맞힌 순간의 주 효과)
    const clodCount = gold ? 12 : 10;
    for (let i = 0; i < clodCount; i++) {
      const a = -Math.PI * 0.5 + rand(-1.02, 1.02);
      const spd = rand(180, 410) * s;
      emit(
        K_CLOD,
        hx + rand(-rx * 0.55, rx * 0.55), hy + rand(-ry * 0.3, ry * 0.25),
        Math.cos(a) * spd, Math.sin(a) * spd,
        1020 * s, 0.32, rand(15, 28) * s, -0.18, rand(0.55, 0.92), 0.98,
        rand(0, TAU), rand(-12, 12), 0, 0, hy + ry * rand(0.35, 1.35), 0.03
      );
    }

    // 풀잎
    for (let i = 0; i < 7; i++) {
      const a = -Math.PI * 0.5 + rand(-1.15, 1.15);
      const spd = rand(145, 310) * s;
      emit(
        K_BLADE,
        hx + rand(-rx * 0.65, rx * 0.65), hy - ry * rand(0, 0.5),
        Math.cos(a) * spd, Math.sin(a) * spd,
        430 * s, 1.45, rand(18, 30) * s, -0.06, rand(0.62, 1.02), 0.96,
        rand(0, TAU), rand(-9, 9), 22 * s, rand(5, 8), 0, 0.04
      );
    }

    // 꽃잎은 황금일 때만(평소에는 흰 잡티처럼 보였다)
    for (let i = 0; gold && i < 7; i++) {
      const a = -Math.PI * 0.5 + rand(-1.25, 1.25);
      const spd = rand(115, 280) * s;
      emit(
        K_PETAL,
        hx + rand(-rx * 0.45, rx * 0.45), hitY + rand(-rx * 0.1, rx * 0.35),
        Math.cos(a) * spd, Math.sin(a) * spd,
        145 * s, 1.85, rand(15, 24) * s, -0.04, rand(0.82, 1.35), 0.94,
        rand(0, TAU), rand(-5, 5), 30 * s, rand(4.2, 7.0), 0, 0.06
      );
    }

    // 먼지 구름
    for (let i = 0; i < 6; i++) {
      const a = rand(-Math.PI, 0);
      const spd = rand(35, 120) * s;
      emit(
        K_PUFF,
        hx + rand(-rx * 0.65, rx * 0.65), hy + rand(-ry * 0.25, ry * 0.3),
        Math.cos(a) * spd, Math.sin(a) * spd - 14 * s,
        -18 * s, 2.2, rand(34, 56) * s, 1.0, rand(0.55, 0.95), 0.95,
        rand(-0.4, 0.4), rand(-1.4, 1.4), 0, 0, 0, 0.12
      );
    }

    // 평평하고 읽기 쉬운 점수 글자
    const pts = typeof points === 'number' ? points : (gold ? 300 : 100);
    const sz = (gold ? 36 : 32) * clamp(s, 0.80, 1.22);
    const popY = hy - rx * 1.15;
    addPopup(
      hx, popY,
      gold ? `황금! +${pts}` : `+${pts}`,
      sz,
      gold ? '#e8b343' : '#f7f1e1',
      '#2a1c10',
      gold ? 1.05 : 0.92,
      50 * s, 0, false
    );

    if (combo >= 3) {
      addPopup(
        hx, popY - sz * 1.15,
        `${combo}연속`,
        sz * 0.68,
        '#df9a52',
        '#2a1b0e',
        0.98,
        42 * s, 0.04, false
      );
    }
  }

  function miss(hole) {
    const s = holeScale(hole);
    const rx = hole.rx || 80 * s;
    const ry = hole.ry || rx * 0.36;
    const hx = hole.x;
    const hy = hole.y;

    for (let i = 0; i < 3; i++) {
      const a = rand(-Math.PI * 0.85, -Math.PI * 0.15);
      const spd = rand(16, 46) * s;
      emit(
        K_PUFF,
        hx + rand(-rx * 0.4, rx * 0.4), hy + rand(-ry * 0.1, ry * 0.2),
        Math.cos(a) * spd, Math.sin(a) * spd - 6 * s,
        -8 * s, 2.6, rand(18, 30) * s, 0.7, rand(0.42, 0.68), 0.95,
        rand(-0.4, 0.4), rand(-0.9, 0.9), 0, 0, 0, 0.14
      );
    }

    addPopup(
      hx, hy - rx * 0.65,
      '놓침',
      22 * clamp(s, 0.82, 1.15),
      '#dbd3c6',
      '#2a221b',
      0.75,
      26 * s, 0, true
    );
  }

  function update(dt, t) {
    const step = dt > 0 ? (dt > 0.05 ? 0.05 : dt) : 0;
    nowT = typeof t === 'number' ? t : nowT + step;

    cloud.x += cloud.speed * step;
    if (cloud.x > 1.25) cloud.x = -0.25;

    const pad = 20;
    for (let i = 0; i < MAX_AMBIENT; i++) {
      const a = ambient[i];
      if (a.midge) {
        a.x += (a.vx + Math.cos(nowT * a.freq + a.phase) * a.amp) * step;
        a.y += (a.vy + Math.sin(nowT * a.freq * 1.6 + a.phase) * a.amp * 0.6) * step;
        if (a.y < viewH * 0.36) a.vy = Math.abs(a.vy) + 3;
        if (a.y > viewH * 0.94) a.vy = -Math.abs(a.vy) - 3;
      } else {
        a.x += (a.vx + Math.sin(nowT * a.freq + a.phase) * a.amp * 0.5) * step;
        a.y += (a.vy + Math.cos(nowT * a.freq * 0.75 + a.phase) * a.amp * 0.35) * step;
      }
      if (a.x > viewW + pad) a.x = -pad;
      else if (a.x < -pad) a.x = viewW + pad;
      if (a.y > viewH + pad) a.y = viewH * 0.14;
      else if (a.y < -pad) a.y = viewH * 0.90;
    }

    for (let i = 0; i < MAX_PARTICLES; i++) {
      const p = particles[i];
      if (!p.active) continue;
      p.age += step;
      if (p.age >= p.life) {
        p.active = false;
        continue;
      }
      if (p.drag > 0) {
        const damp = Math.exp(-p.drag * step);
        p.vx *= damp;
        p.vy *= damp;
      }
      p.vy += p.gravity * step;
      let sx = p.vx;
      if (p.swayAmp > 0) {
        sx += Math.sin(p.age * p.swayFreq + p.phase) * p.swayAmp;
      }
      p.x += sx * step;
      p.y += p.vy * step;
      p.rot += p.vrot * step;

      if (p.groundY > 0 && !p.bounced && p.vy > 0 && p.y >= p.groundY) {
        p.y = p.groundY;
        p.vy = -p.vy * 0.30;
        p.vx *= 0.56;
        p.vrot *= 0.45;
        p.bounced = true;
      }
    }

    for (let i = 0; i < MAX_POPUPS; i++) {
      const pop = popups[i];
      if (!pop.active) continue;
      pop.age += step;
      if (pop.age >= pop.life + pop.delay) pop.active = false;
    }
  }

  function drawBehind(ctx) {
    const cw = viewW * cloud.w;
    const ch = viewH * cloud.h;
    const cx = cloud.x * viewW;
    const cy = cloud.y * viewH;
    ctx.save();
    ctx.globalAlpha = cloud.alpha;
    ctx.drawImage(cloudSprite, cx - cw * 0.5, cy - ch * 0.5, cw, ch);
    ctx.restore();
  }

  function drawFront(ctx) {
    ctx.save();

    // 잔잔한 꽃가루/날벌레 (10개)
    ctx.fillStyle = '#f6ecd4';
    for (let i = 0; i < MAX_AMBIENT; i++) {
      const a = ambient[i];
      ctx.globalAlpha = a.alpha;
      ctx.beginPath();
      ctx.arc(a.x, a.y, a.size, 0, TAU);
      ctx.fill();
    }

    // 입자 (전부 source-over)
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const p = particles[i];
      if (!p.active) continue;

      const u = p.age / p.life;
      let alpha = p.alpha;
      if (u < p.fadeIn) {
        alpha *= u / p.fadeIn;
      } else {
        const tail = (u - p.fadeIn) / (1 - p.fadeIn);
        alpha *= 1 - tail * tail;
      }
      if (alpha <= 0.005) continue;

      let scaleK = 1 + p.grow * u;
      if (p.kind === K_IMPACT) {
        scaleK = 0.72 + (1 - (1 - u) * (1 - u)) * 0.58;
      }
      const size = p.size * scaleK;
      if (size <= 0.5) continue;

      ctx.globalAlpha = alpha;
      ctx.save();
      ctx.translate(p.x, p.y);
      if (p.rot) ctx.rotate(p.rot);

      const list = frameSets[p.kind];
      // 먼지·타격선은 수명을 따라 넘기는 연속 그림, 나머지는 태어날 때 고른 한 장
      const flip = p.kind === K_PUFF || p.kind === K_IMPACT;
      const [fx, fy, sw, sh] = list[flip ? Math.min(list.length - 1, Math.floor(u * list.length)) : p.frame];
      const k = size / Math.max(sw, sh);
      ctx.drawImage(fxImg, fx, fy, sw, sh, -sw * k / 2, -sh * k / 2, sw * k, sh * k);
      ctx.restore();
    }

    // 점수 팝업 (평평한 색 + 어두운 테두리)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < MAX_POPUPS; i++) {
      const pop = popups[i];
      if (!pop.active || pop.age < pop.delay) continue;
      const u = (pop.age - pop.delay) / pop.life;
      if (u >= 1) continue;

      let sc = 1;
      if (pop.isMiss) {
        sc = u < 0.18 ? lerp(0.88, 1.0, u / 0.18) : 1.0;
      } else if (u < 0.14) {
        const k = u / 0.14;
        sc = 0.58 + 0.48 * (1 - (1 - k) * (1 - k));
      } else if (u < 0.24) {
        sc = lerp(1.06, 1.0, (u - 0.14) / 0.10);
      }

      const alpha = u < 0.68 ? 1 : 1 - (u - 0.68) / 0.32;
      const py = pop.y - (1 - (1 - u) * (1 - u) * (1 - u)) * pop.rise;

      ctx.save();
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.translate(pop.x, py);
      if (sc !== 1) ctx.scale(sc, sc);
      ctx.font = pop.font;
      ctx.lineWidth = pop.strokeW;
      ctx.strokeStyle = pop.stroke;
      ctx.strokeText(pop.text, 0, 0);
      ctx.fillStyle = pop.fill;
      ctx.fillText(pop.text, 0, 0);
      ctx.restore();
    }

    ctx.restore();
  }

  function ring(ctx, geom, dwell, gold, looking, appear, hole) {
    const vis = appear === undefined ? 1 : clamp(appear, 0, 1);
    if (vis <= 0.01) return;

    const x = geom.x;
    const y = geom.y;
    const r = geom.r;
    const d = clamp(dwell || 0, 0, 1);
    const lineW = clamp(hole && hole.rx ? hole.rx * 0.064 : r * 0.036, 3.5, 8.0);
    const trackW = lineW * 0.58;
    const mainColor = gold ? '#d6993a' : '#f3ebd8';

    ctx.save();
    ctx.lineCap = 'round';

    // 기본 고리 (얇은 어두운 바깥선 + 평평한 크림/황토 선)
    ctx.globalAlpha = vis * (looking ? 0.42 : 0.28);
    ctx.strokeStyle = '#1e160d';
    ctx.lineWidth = trackW + 2.6;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.stroke();

    ctx.globalAlpha = vis * (looking ? 0.62 : 0.36);
    ctx.strokeStyle = mainColor;
    ctx.lineWidth = trackW;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TAU);
    ctx.stroke();

    // 진행 호
    if (d > 0.004) {
      const startA = -Math.PI * 0.5;
      const endA = startA + TAU * d;

      ctx.globalAlpha = vis * 0.68;
      ctx.strokeStyle = '#1e150c';
      ctx.lineWidth = lineW + 2.8;
      ctx.beginPath();
      ctx.arc(x, y, r, startA, endA);
      ctx.stroke();

      ctx.globalAlpha = vis * 0.96;
      ctx.strokeStyle = mainColor;
      ctx.lineWidth = lineW;
      ctx.beginPath();
      ctx.arc(x, y, r, startA, endA);
      ctx.stroke();

      // 끝점 (번짐 없는 작은 점)
      const tipX = x + Math.cos(endA) * r;
      const tipY = y + Math.sin(endA) * r;
      ctx.globalAlpha = vis * 0.95;
      ctx.fillStyle = '#fffaf0';
      ctx.beginPath();
      ctx.arc(tipX, tipY, lineW * 0.42, 0, TAU);
      ctx.fill();
    }

    ctx.restore();
  }

  return { init, resize, spawn, whack, miss, update, drawBehind, drawFront, ring };
})();
