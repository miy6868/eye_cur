// 쌓인 기록(logs/pursuit.jsonl 보정 기록, logs/clicks.jsonl 클릭 기록)으로 개선 방법들의 효과를 같은 자료에서 비교한다.
// 확장 프로그램의 '효과 비교' 화면(report.html)과 node scripts/measure.cjs가 같이 쓴다. 계산은 모두 core.js(GazeCore) 함수를 그대로 쓴다.
// 보정 회귀를 같은 기록으로 맞추므로 절대 정확도가 아니라 같은 기록에서 방법끼리의 차이를 보는 용도다.
(() => {
  if (globalThis.GazeMeasure) return;
  const core = globalThis.GazeCore || (typeof require !== 'undefined' ? require('./core.js') : null);
  const KINDS = ['normalized', 'camera', 'plane'];
  // 비교에 필요한 최소 기록 수. 이보다 적으면 결과를 보여 주되 추천은 하지 않는다
  const NEED = {calibrations: 3, clicks: 30, poseCalibrations: 2};

  const median = values => {
    if (!values.length) return NaN;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : NaN;
  // 정규화 오차 → 대각선 기준 px(core.js pixelError와 같은 환산)
  const pixels = (error, screen) => error * Math.hypot(...screen) / Math.SQRT2;
  function parseLines(text) {
    return String(text || '').split('\n').filter(line => line.trim()).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  }

  // 1. 시선 입력 방식(normalized / camera / plane): 점 하나 빼고 맞히기, 한 바퀴로 맞추고 다른 바퀴 맞히기(머리가 조금 움직여도 버티는지)
  function inputPoints(log, kind, round = null) {
    return core.CALIBRATION_POINTS.map((target, index) => {
      const medians = [0, 1].filter(r => round === null || r === round).map(r => {
        const values = log.records.filter(rec => rec.point === index && (rec.step < 9 ? 0 : 1) === r)
          .map(rec => rec.inputs?.[kind]).filter(v => Array.isArray(v) && v.every(Number.isFinite));
        return values.length ? [0, 1].map(k => median(values.map(v => v[k]))) : null;
      }).filter(Boolean);
      return {target, medians};
    });
  }
  function evaluateInput(log, kind) {
    const screen = log.screen || [1920, 1080];
    const all = inputPoints(log, kind);
    if (all.some(p => !p.medians.length)) return null;
    const leaveOne = pixels(core.fitPoints(all).crossError, screen);
    const rounds = [0, 1].map(r => inputPoints(log, kind, r));
    let between = null;
    if (rounds.every(r => r.every(p => p.medians.length))) {
      const errors = [0, 1].map(r => {
        const model = core.fitPoints(rounds[r]);
        const test = rounds[1 - r];
        return Math.sqrt(test.reduce((sum, p) => sum + core.predict(model, p.medians[0]).reduce((e, v, k) => e + (v - p.target[k]) ** 2, 0), 0) / test.length);
      });
      between = pixels((errors[0] + errors[1]) / 2, screen);
    }
    return {leaveOne, between};
  }
  function compareInputs(calibrations) {
    const logs = calibrations.filter(log => log.records?.some(r => r.inputs));
    const kinds = Object.fromEntries(KINDS.map(kind => [kind, {leaveOne: [], between: []}]));
    for (const log of logs) {
      for (const kind of KINDS) {
        try {
          const result = evaluateInput(log, kind);
          if (!result) continue;
          kinds[kind].leaveOne.push(result.leaveOne);
          if (result.between !== null) kinds[kind].between.push(result.between);
        } catch { /* 시선 변화가 부족한 기록 등은 건너뛴다 */ }
      }
    }
    // 바퀴 사이 값이 충분하면 그걸로, 아니면 점빼기로 고른다(바퀴 사이가 실제 쓰임에 더 가깝다)
    const useBetween = KINDS.every(kind => kinds[kind].between.length >= NEED.calibrations);
    const rows = KINDS.map(kind => ({kind, leaveOne: median(kinds[kind].leaveOne), between: median(kinds[kind].between),
      score: median(useBetween ? kinds[kind].between : kinds[kind].leaveOne), count: kinds[kind].leaveOne.length}));
    return {logs: logs.length, rows, metric: useBetween ? 'between' : 'leaveOne'};
  }

  // 2. 보정 모델(예전 방식 plain / 자세 보정 pose): 자세가 바뀐 장면을 얼마나 맞히는지.
  //   자세 바꾸기 기록이 있는 보정마다 세 가지를 같은 기록으로 맞춰 자세 바꾸기 표본을 맞혀 본다(오차 중앙값, px)
  //   plain = 예전 방식(gaze_input 값, 9점만), pose9 = 자세 보정 모델을 9점만으로, pose = 자세 보정 모델을 9점 + 자세 바꾸기로.
  //   pose는 자세 바꾸기를 0.5초 조각으로 나눠 번갈아 빼고 맞힌다(core.js halfFolds): 맞힐 표본은 맞추는 데 쓰지 않는다
  //   rest = 9점에서 점 하나씩 빼고 맞힌 오차(자세를 안 바꿨을 때)
  const MAX_CLICK_PX = 200; // 이보다 큰 요소는 어디를 봤는지 몰라 클릭 오차 재기에서 뺀다
  function pixelDistance(p, target, screen) {
    return p && p.every(Number.isFinite) ? Math.hypot((p[0] - target[0]) * screen[0], (p[1] - target[1]) * screen[1]) : NaN;
  }
  // 보정 기록 하나 → {plain, pose9, pose} 모델과 표본. 자세 보정 값(정규화 회전 등)이 없는 옛 기록은 null
  function modelsFor(log, kind) {
    const samples = core.poseSamples(log.records || []);
    const nine = samples.filter(s => s.group[0] === 'p');
    if (nine.length < 9) return null;
    let plain = null, pose9 = null, pose = null;
    try { plain = core.fitPoints(inputPoints(log, kind)); } catch { /* 시선 변화 부족 등 */ }
    try { pose9 = core.fitPose(nine); } catch { /* 위와 같다 */ }
    try { pose = core.fitPose(samples); } catch { /* 위와 같다 */ }
    return {samples, nine, plain, pose9, pose};
  }
  function comparePose(calibrations, kind) {
    const errors = {plain: [], pose9: [], pose: []}, rest = {plain: [], pose: []};
    let logs = 0;
    for (const log of calibrations) {
      const screen = log.screen || [1920, 1080];
      const built = modelsFor(log, kind);
      if (!built?.plain || !built.pose) continue;
      const moved = built.samples.filter(s => s.group[0] === 'm' && s.inputs?.[kind]);
      if (moved.length < 10) continue;
      logs++;
      const plainErrors = moved.map(s => pixelDistance(core.predict(built.plain, s.inputs[kind]), s.target, screen));
      const pose9Errors = built.pose9 ? moved.map(s => pixelDistance(core.posePredict(built.pose9, s), s.target, screen)) : [];
      const poseErrors = [];
      for (const fold of core.halfFolds(built.samples)) {
        const held = new Set(fold);
        let model;
        try { model = core.fitPose(built.samples.filter(s => !held.has(s)), built.pose); } catch { continue; }
        for (const s of fold) if (s.inputs?.[kind]) poseErrors.push(pixelDistance(core.posePredict(model, s), s.target, screen));
      }
      errors.plain.push(median(plainErrors.filter(Number.isFinite)));
      if (pose9Errors.length) errors.pose9.push(median(pose9Errors.filter(Number.isFinite)));
      errors.pose.push(median(poseErrors.filter(Number.isFinite)));
      rest.plain.push(pixels(built.plain.crossError, screen));
      rest.pose.push(pixels(core.poseHeldOut(built.samples, core.pointFolds(built.samples), built.pose), screen));
    }
    return {logs, kind, moved: {plain: median(errors.plain), pose9: median(errors.pose9), pose: median(errors.pose)},
      rest: {plain: median(rest.plain), pose: median(rest.pose)}};
  }
  // 3. 실제로 쓰는 동안의 오차: 작은 요소를 클릭했을 때 그 요소 가운데와 예측 위치의 거리(px).
  //   클릭한 보정의 기록으로 두 모델을 다시 맞춰 같은 클릭을 맞혀 본다. 클릭은 재기만 하고 보정에는 쓰지 않는다
  function compareClicks(calibrations, clicks, kind) {
    const byTime = new Map(calibrations.filter(log => Number.isFinite(log.calibratedAt)).map(log => [log.calibratedAt, log]));
    const cache = new Map(), errors = {plain: [], pose: [], live: []};
    for (const line of clicks) {
      if (!Array.isArray(line.rect) || !Array.isArray(line.screen) || line.rect[2] > MAX_CLICK_PX || line.rect[3] > MAX_CLICK_PX) continue;
      const log = byTime.get(line.calibratedAt);
      if (!log) continue;
      if (!cache.has(log)) cache.set(log, modelsFor(log, kind));
      const built = cache.get(log);
      if (!built?.plain || !built.pose) continue;
      const target = [(line.rect[0] + line.rect[2] / 2) / line.screen[0], (line.rect[1] + line.rect[3] / 2) / line.screen[1]];
      const plainInput = line.gazeInput === kind && Array.isArray(line.input) ? line.input : line.inputs?.[kind];
      const sample = core.poseSample({inputs: {normalized: line.inputs?.normalized}, rotation: line.rotation, eye: line.eye, face: line.face,
        openness: line.openness, head: line.head}, target);
      if (!Array.isArray(plainInput) || !sample) continue;
      errors.plain.push(pixelDistance(core.predict(built.plain, plainInput), target, line.screen));
      errors.pose.push(pixelDistance(core.posePredict(built.pose, sample), target, line.screen));
      if (Array.isArray(line.predicted)) errors.live.push(Math.hypot(line.predicted[0] - target[0] * line.screen[0], line.predicted[1] - target[1] * line.screen[1]));
    }
    const ok = values => values.filter(Number.isFinite);
    return {clicks: ok(errors.plain).length, plain: median(ok(errors.plain)), pose: median(ok(errors.pose)), live: median(ok(errors.live))};
  }

  // 보정 기록을 점마다 [{time, xy(px)}] 줄로 바꾼다. 보정 회귀는 그 기록의 점으로 맞춘다
  function steps(log) {
    const screen = log.screen || [1920, 1080];
    let model;
    try { model = core.fitPoints(log.points); } catch { return null; }
    const result = [];
    for (let step = 0; step < 18; step++) {
      const records = log.records.filter(r => r.step === step).sort((a, b) => a.time - b.time);
      if (!records.length) continue;
      result.push({center: core.CALIBRATION_POINTS[records[0].point].map((v, k) => v * screen[k]),
        records: records.map(r => ({time: r.time, xy: core.predict(model, r.gaze).map((v, k) => v * screen[k])}))});
    }
    return result;
  }
  const usable = calibrations => calibrations.filter(log => log.records?.length && Array.isArray(log.points));

  // 3. 대상 고르기(가까운 순 / 증거 누적): 보정 점마다 그 점을 가운데로 작은 버튼을 바둑판처럼 깔고 기록된 시선을 흘린다
  //   picked = 무언가 골라진 프레임 비율, hit = 골라진 것 중 가운데 버튼 비율, right = 가운데 버튼이 골라진 프레임 비율(둘을 곱한 값)
  //   switches = 한 점을 보는 동안 선택이 바뀐 횟수(평균), first = 가운데 버튼이 처음 골라지기까지(ms, 눈이 옮겨 가는 시간 포함)
  function compareSelectors(calibrations, {size = 40, gap = 8} = {}) {
    const methods = {nearest: () => new core.NearestSelector(), bayes: () => new core.BayesSelector()};
    const totals = Object.fromEntries(Object.keys(methods).map(m => [m, {hit: 0, picked: 0, frames: 0, switches: 0, points: 0, first: []}]));
    let logs = 0;
    for (const log of usable(calibrations)) {
      const list = steps(log);
      if (!list) continue;
      logs++;
      for (const {center, records} of list) {
        const grid = [];
        for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
          grid.push({id: `${i},${j}`, rect: [center[0] + i * (size + gap) - size / 2, center[1] + j * (size + gap) - size / 2, size, size]});
        }
        for (const [method, create] of Object.entries(methods)) {
          const selector = create(), filter = new core.FixationFilter(120, 3, 15), total = totals[method];
          let last = null, first = null;
          for (const record of records) {
            const [x, y] = filter.update(record.xy);
            const items = grid.map(item => ({...item, distance: Math.round(core.distanceToRect(x, y, item.rect))}))
              .filter(item => item.distance <= 240).sort((a, b) => a.distance - b.distance).slice(0, 8);
            const chosen = selector.update(items, record.time, [x, y]);
            total.frames++;
            if (!chosen) continue;
            total.picked++;
            if (chosen.id === '0,0') { total.hit++; if (first === null) first = record.time - records[0].time; }
            if (last !== null && chosen.id !== last) total.switches++;
            last = chosen.id;
          }
          total.points++;
          if (first !== null) total.first.push(first);
        }
      }
    }
    const rows = Object.entries(totals).map(([method, t]) => ({method,
      picked: t.picked / Math.max(1, t.frames), hit: t.hit / Math.max(1, t.picked), right: t.hit / Math.max(1, t.frames),
      switches: t.switches / Math.max(1, t.points), first: median(t.first)}));
    return {logs, size, rows};
  }

  // 4. 떨림 제거 필터(core.js FILTERS, F 키 목록): 떨림 = 한 점을 계속 볼 때 결과의 표준편차(px),
  //    따라감 = 새 점으로 바뀐 뒤 그 점 원본 중앙값의 50px 안에 처음 들어오기까지(ms). 둘 다 작을수록 좋다
  function compareFilters(calibrations) {
    const results = core.FILTERS.map(() => ({jitter: [], lag: [], missed: 0}));
    let logs = 0;
    for (const log of usable(calibrations)) {
      const list = steps(log);
      if (!list) continue;
      logs++;
      core.FILTERS.forEach((choice, index) => {
        const filter = choice.create();
        let clock = 0;
        for (const {records} of list) {
          const start = records[0].time;
          const goal = [0, 1].map(k => median(records.map(r => r.xy[k])));
          const out = records.map(r => {
            const time = clock + r.time - start;
            return {time, xy: filter ? filter.update(r.xy, time) : r.xy};
          });
          clock = out[out.length - 1].time + 110;
          const reached = out.find(o => Math.hypot(o.xy[0] - goal[0], o.xy[1] - goal[1]) <= 50);
          // 끝까지 못 들어오면 그 점을 본 시간 전체를 지연으로 친다(실제보다 작게 잡힌 값)
          if (reached) results[index].lag.push(reached.time - out[0].time);
          else { results[index].missed++; results[index].lag.push(out[out.length - 1].time - out[0].time + 110); }
          // 떨림: 새 필터에 같은 점 기록을 두 번 흘리고 두 번째의 흩어짐을 잰다(옮겨 가는 동안은 빼려고)
          const fresh = choice.create();
          if (records.length >= 2) {
            const twice = [...records, ...records].map((r, i) => fresh ? fresh.update(r.xy, i * 110) : r.xy);
            results[index].jitter.push(core.jitter(twice.slice(records.length)));
          }
        }
      });
    }
    return {logs, rows: core.FILTERS.map((choice, index) => ({name: choice.name, jitter: median(results[index].jitter),
      lag: median(results[index].lag), missed: results[index].missed}))};
  }

  // 지금 쓰는 설정(current)과 비교 결과로 섹션마다 결론 한 줄과 추천(choice: 적용할 값)을 만든다.
  // current = {gaze_input, model, select_method, filter(이름)}. 추천은 지금보다 뚜렷이 나을 때만 한다
  const LAG_PX_PER_MS = .05; // 필터 점수: 떨림(px) + 따라감(ms) × 0.05 (100ms 늦는 것 ≈ 떨림 5px)
  function report(calibrations, clicks, current) {
    const sections = [];
    const inputs = compareInputs(calibrations);
    {
      const rows = inputs.rows.filter(r => Number.isFinite(r.score));
      const now = rows.find(r => r.kind === current.gaze_input);
      const best = rows.reduce((a, b) => (!a || b.score < a.score ? b : a), null);
      const enough = inputs.logs >= NEED.calibrations;
      const better = enough && best && now && best.kind !== now.kind && best.score < now.score * .9;
      sections.push({id: 'inputs', title: '시선 입력 방식', enough, need: `보정을 ${Math.max(0, NEED.calibrations - inputs.logs)}번 더 해 주세요.`,
        result: inputs, choice: better ? {gaze_input: best.kind} : null,
        verdict: !enough ? null : better ? `${best.kind} 방식이 지금(${now.kind})보다 오차가 ${Math.round(now.score - best.score)}px 작아요.`
          : `지금 쓰는 ${current.gaze_input} 방식이 가장 낫거나 차이가 작아요.`});
    }
    const poses = comparePose(calibrations, current.gaze_input);
    const used = compareClicks(calibrations, clicks, current.gaze_input);
    {
      // 실제 클릭이 넉넉하면 그걸로, 아니면 자세 바꾸기 표본으로 고른다(클릭이 실제 쓰임에 더 가깝다)
      const byClicks = used.clicks >= NEED.clicks;
      const enough = byClicks || poses.logs >= NEED.poseCalibrations;
      const score = byClicks ? {plain: used.plain, pose: used.pose} : {plain: poses.moved.plain, pose: poses.moved.pose};
      const poseWins = enough && score.pose < score.plain * .9, plainWins = enough && score.plain < score.pose * .9;
      const choice = poseWins && current.model !== 'pose' ? {model: 'pose'} : plainWins && current.model === 'pose' ? {model: 'plain'} : null;
      const where = byClicks ? '실제 클릭 위치에서' : '자세를 바꾼 장면에서';
      sections.push({id: 'pose', title: '자세가 바뀌어도', enough,
        need: `자세 보정 모델로 보정을 ${Math.max(0, NEED.poseCalibrations - poses.logs)}번 더 해 주세요(9점 뒤 자세 바꾸기까지).`,
        result: {poses, clicks: used, metric: byClicks ? 'clicks' : 'moved'}, choice,
        verdict: !enough ? null : poseWins ? `${where} 자세 보정 모델 오차가 ${Math.round(score.plain)}px에서 ${Math.round(score.pose)}px로 줄어요(${(score.plain / score.pose).toFixed(1)}배).`
          : plainWins ? `${where} 예전 방식이 오히려 ${Math.round(score.pose - score.plain)}px 작아요.` : `${where} 두 방식 차이가 작아요.`});
    }
    const selectors = compareSelectors(calibrations);
    {
      const enough = selectors.logs >= NEED.calibrations;
      const [nearest, bayes] = ['nearest', 'bayes'].map(m => selectors.rows.find(r => r.method === m));
      const best = bayes.right > nearest.right + .05 ? bayes : nearest.right > bayes.right + .05 ? nearest : null;
      const choice = enough && best && best.method !== current.select_method ? {select_method: best.method} : null;
      const name = m => (m === 'bayes' ? '증거 누적' : '가까운 순');
      sections.push({id: 'select', title: '대상 고르기', enough, need: `보정을 ${Math.max(0, NEED.calibrations - selectors.logs)}번 더 해 주세요.`,
        result: selectors, choice,
        verdict: !enough ? null : best ? `${name(best.method)}이 ${selectors.size}px 버튼을 더 자주 맞게 골라요(${Math.round(best.right * 100)}% 대 ${Math.round((best === bayes ? nearest : bayes).right * 100)}%).`
          : '두 방식 차이가 작아요.'});
    }
    const filters = compareFilters(calibrations);
    {
      const enough = filters.logs >= NEED.calibrations;
      const scored = filters.rows.filter(r => Number.isFinite(r.jitter) && Number.isFinite(r.lag)).map(r => ({...r, score: r.jitter + r.lag * LAG_PX_PER_MS}));
      const now = scored.find(r => r.name === current.filter);
      const best = scored.reduce((a, b) => (!a || b.score < a.score ? b : a), null);
      const better = enough && best && now && best.name !== now.name && best.score < now.score * .85;
      sections.push({id: 'filter', title: '떨림 필터', enough, need: `보정을 ${Math.max(0, NEED.calibrations - filters.logs)}번 더 해 주세요.`,
        result: filters, choice: better ? {filter: best.name} : null,
        verdict: !enough ? null : better ? `${best.name} 필터가 지금(${now.name})보다 커서가 덜 떨리거나 덜 늦어요.` : `지금 쓰는 ${current.filter} 필터가 가장 낫거나 차이가 작아요.`});
    }
    return sections;
  }

  globalThis.GazeMeasure = {KINDS, NEED, parseLines, compareInputs, comparePose, compareClicks, compareSelectors, compareFilters, report, median};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeMeasure;
})();
