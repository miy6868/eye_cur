// 보정 기록(logs/pursuit.jsonl)의 실제 시선 떨림으로 대상 고르기 방식(가까운 순 / 증거 누적)을 비교한다.
// 쓰는 법: node scripts/compare_selectors.cjs [기록 파일] [--size 40] [--gap 8] [--dwell 50]
// 보정 점마다 그 점을 가운데로 작은 버튼을 바둑판처럼 깔고(크기 size px, 간격 gap px), 기록된 시선을 시간 순서대로 흘려
// 응시 고정 필터(content.js 기본값) → 고르기 방식을 거친 결과를 잰다.
//   고름 %   = 무언가 골라진 프레임 비율(낮으면 고르지 못하고 기다린다)
//   맞음 %   = 무언가 골라진 프레임 중 가운데 버튼이 골라진 비율
//   바뀜     = 한 점을 보는 동안 선택이 바뀐 횟수(평균). 적을수록 덜 튄다
//   첫 선택  = 점이 나타난 뒤 가운데 버튼이 처음 골라지기까지(ms, 눈이 옮겨 가는 시간 포함)
// 보정 회귀를 같은 기록으로 맞추므로 절대 정확도가 아니라 같은 떨림에서 두 방식의 차이를 보는 용도다.
const fs = require('node:fs');
const path = require('node:path');
const core = require('../extension/core.js');

const args = process.argv.slice(2);
const option = (name, fallback) => { const i = args.indexOf(`--${name}`); return i >= 0 ? Number(args[i + 1]) : fallback; };
const file = args.find((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')) || path.join(__dirname, '..', 'logs', 'pursuit.jsonl');
const size = option('size', 40), gap = option('gap', 8);
core.SETTINGS.select.dwell_ms = option('dwell', 50); // config.toml [select] dwell_ms와 맞춘다

if (!fs.existsSync(file)) { console.error(`기록이 없습니다: ${file}`); process.exit(1); }
const logs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(log => log.records?.length);

function buttons(center) {
  const items = [];
  for (let i = -3; i <= 3; i++) for (let j = -3; j <= 3; j++) {
    const x = center[0] + i * (size + gap) - size / 2, y = center[1] + j * (size + gap) - size / 2;
    items.push({id: `${i},${j}`, rect: [x, y, size, size]});
  }
  return items;
}
const methods = {nearest: () => new core.NearestSelector(), bayes: () => new core.BayesSelector()};
const totals = Object.fromEntries(Object.keys(methods).map(m => [m, {hit: 0, picked: 0, frames: 0, switches: 0, points: 0, first: []}]));
let used = 0;
for (const log of logs) {
  const screen = log.screen || [1920, 1080];
  let model;
  try { model = core.fitPoints(log.points); } catch { continue; }
  used++;
  for (let step = 0; step < 18; step++) {
    const records = log.records.filter(r => r.step === step).sort((a, b) => a.time - b.time);
    if (!records.length) continue;
    const center = core.CALIBRATION_POINTS[records[0].point].map((v, k) => v * screen[k]);
    const grid = buttons(center);
    for (const [method, create] of Object.entries(methods)) {
      const selector = create(), filter = new core.FixationFilter(120, 3, 15), total = totals[method];
      let last = null, first = null;
      for (const record of records) {
        const point = core.predict(model, record.gaze).map((v, k) => v * screen[k]);
        const [x, y] = filter.update(point);
        const items = grid.map(item => ({...item, distance: Math.round(core.distanceToRect(x, y, item.rect))}))
          .filter(item => item.distance <= 240).sort((a, b) => a.distance - b.distance).slice(0, 8);
        const chosen = selector.update(items, record.time, [x, y]);
        total.frames++;
        if (!chosen) continue;
        total.picked++;
        if (chosen.id === '0,0') { total.hit++; if (first === null) first = record.time; }
        if (last !== null && chosen.id !== last) total.switches++;
        last = chosen.id;
      }
      total.points++;
      if (first !== null) total.first.push(first);
    }
  }
}
if (!used) { console.error('쓸 수 있는 보정 기록이 없습니다.'); process.exit(1); }
const median = v => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
console.log(`보정 기록 ${used}개 · 버튼 ${size}px, 간격 ${gap}px · 가까운 순 머무름 ${core.SETTINGS.select.dwell_ms}ms`);
for (const [method, t] of Object.entries(totals)) {
  const name = method === 'bayes' ? '증거 누적' : '가까운 순';
  console.log(`${name}\t고름 ${Math.round(t.picked / Math.max(1, t.frames) * 100)}%\t맞음 ${Math.round(t.hit / Math.max(1, t.picked) * 100)}%\t바뀜 ${(t.switches / Math.max(1, t.points)).toFixed(2)}회/점\t첫 선택 중앙 ${Math.round(median(t.first))}ms (${t.first.length}/${t.points}점)`);
}
