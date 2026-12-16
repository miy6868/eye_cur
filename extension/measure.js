// 쌓인 기록(logs/pursuit.jsonl 보정 기록, logs/clicks.jsonl 클릭 기록)으로 개선 방법들의 효과를 같은 자료에서 비교한다.
// 확장 프로그램의 '효과 비교' 화면(report.html)과 node scripts/measure.cjs가 같이 쓴다. 계산은 모두 core.js(GazeCore) 함수를 그대로 쓴다.
// 보정 회귀를 같은 기록으로 맞추므로 절대 정확도가 아니라 같은 기록에서 방법끼리의 차이를 보는 용도다.
(() => {
  if (globalThis.GazeMeasure) return;
  const core = globalThis.GazeCore || (typeof require !== 'undefined' ? require('./core.js') : null);
  const KINDS = ['normalized', 'camera', 'plane'];
  // 비교에 필요한 최소 기록 수. 이보다 적으면 결과를 보여 주되 추천은 하지 않는다
  const NEED = {calibrations: 3, clicks: 30};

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

  // 2. 클릭 연속 보정: 보정마다 클릭을 시간 순서로 다시 돌리며, 클릭 하나를 맞힐 때는 그 앞의 클릭만 쓴다(실제로 쓸 때와 같다)
  function replayClicks(lines) {
    lines = lines.filter(line => Array.isArray(line.base) && Array.isArray(line.input) && line.used);
    const groups = new Map();
    for (const line of lines) {
      const key = `${line.calibratedAt ?? 'unknown'}|${line.gazeInput ?? ''}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(line);
    }
    const errors = {base: [], refit: [], live: []};
    let accepted = 0;
    const smoothing = core.SETTINGS.calibration.smoothing;
    try {
      for (const group of groups.values()) {
        group.sort((a, b) => a.time - b.time);
        core.SETTINGS.calibration.smoothing = group[0].smoothing ?? smoothing;
        let baseModel;
        try { baseModel = core.fitPoints(group[0].base.map(s => ({target: s.target, medians: [s.gaze]}))); } catch { continue; }
        const clicks = [];
        for (const line of group) {
          const sample = core.clickSample(line.input, line.rect, line.screen);
          if (!sample) continue;
          const distance = model => Math.hypot(...core.predict(model, sample.gaze).map((v, k) => (v - sample.target[k]) * line.screen[k]));
          const refit = core.refitWithClicks(baseModel, clicks);
          if (refit.accepted) accepted++;
          errors.base.push(distance(baseModel));
          errors.refit.push(distance(refit.model));
          if (Array.isArray(line.predicted)) errors.live.push(Math.hypot(line.predicted[0] - sample.target[0] * line.screen[0], line.predicted[1] - sample.target[1] * line.screen[1]));
          clicks.push(sample);
        }
      }
    } finally { core.SETTINGS.calibration.smoothing = smoothing; }
    const summary = values => ({median: median(values), mean: mean(values)});
    return {clicks: errors.base.length, accepted, base: summary(errors.base), refit: summary(errors.refit), live: summary(errors.live)};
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
  // current = {gaze_input, click_refit, select_method, filter(이름)}. 추천은 지금보다 뚜렷이 나을 때만 한다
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
    const replay = replayClicks(clicks);
    {
      const enough = replay.clicks >= NEED.clicks;
      const gain = replay.base.median - replay.refit.median;
      const on = enough && gain > replay.base.median * .05, off = enough && -gain > replay.base.median * .05;
      const choice = on && !current.click_refit ? {click_refit: true} : off && current.click_refit ? {click_refit: false} : null;
      sections.push({id: 'clicks', title: '클릭 연속 보정', enough, need: `작은 버튼이나 링크를 ${Math.max(0, NEED.clicks - replay.clicks)}번 더 클릭해 주세요.`,
        result: replay, choice,
        verdict: !enough ? null : on ? `켜면 클릭 위치 오차가 ${Math.round(gain)}px 줄어요.` : off ? `켜면 오히려 ${Math.round(-gain)}px 늘어요.` : '켜든 끄든 차이가 거의 없어요.'});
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

  globalThis.GazeMeasure = {KINDS, NEED, parseLines, compareInputs, replayClicks, compareSelectors, compareFilters, report, median};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeMeasure;
})();
