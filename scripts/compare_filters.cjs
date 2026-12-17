// 보정 기록(logs/pursuit.jsonl)의 실제 시선으로 떨림 제거 필터(core.js FILTERS, F 키 목록)를 비교한다.
// 쓰는 법: node scripts/compare_filters.cjs [기록 파일]
// 기록의 18개 점을 순서대로 이어 붙여(점 사이 눈이 옮겨 가는 시간은 기록이 없어 바로 이어진다) 필터에 흘린다.
//   떨림 = 한 점을 계속 볼 때 필터 결과의 표준편차(px). 작을수록 커서가 덜 떤다(정보 상자의 떨림 값과 같은 계산)
//   따라감 = 새 점으로 바뀐 뒤 필터 결과가 그 점 원본 중앙값의 50px 안에 처음 들어오기까지(ms). 작을수록 덜 늦다
// 보정 회귀를 같은 기록으로 맞추므로 두 값 모두 상대 비교용이다
const fs = require('node:fs');
const path = require('node:path');
const core = require('../extension/core.js');

const file = process.argv[2] || path.join(__dirname, '..', 'logs', 'pursuit.jsonl');
if (!fs.existsSync(file)) { console.error(`기록이 없습니다: ${file}`); process.exit(1); }
const logs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(log => log.records?.length);
const median = v => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

const results = core.FILTERS.map(() => ({jitter: [], lag: [], missed: 0}));
let used = 0;
for (const log of logs) {
  const screen = log.screen || [1920, 1080];
  let model;
  try { model = core.fitPoints(log.points); } catch { continue; }
  used++;
  const steps = [];
  for (let step = 0; step < 18; step++) {
    const records = log.records.filter(r => r.step === step).sort((a, b) => a.time - b.time);
    if (records.length) steps.push(records.map(r => ({time: r.time, xy: core.predict(model, r.gaze).map((v, k) => v * screen[k])})));
  }
  core.FILTERS.forEach((choice, index) => {
    const filter = choice.create();
    let clock = 0;
    for (const records of steps) {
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
      // 떨림: 같은 점을 계속 본다고 보고, 새 필터에 그 점 기록을 두 번 흘린 뒤 두 번째의 흩어짐을 잰다(옮겨 가는 동안은 빼려고)
      const fresh = choice.create();
      if (records.length >= 2) {
        const twice = [...records, ...records].map((r, i) => fresh ? fresh.update(r.xy, i * 110) : r.xy);
        results[index].jitter.push(core.jitter(twice.slice(records.length)));
      }
    }
  });
}
if (!used) { console.error('쓸 수 있는 보정 기록이 없습니다.'); process.exit(1); }
console.log(`보정 기록 ${used}개 (중앙값)`);
core.FILTERS.forEach((choice, index) => {
  const r = results[index];
  console.log(`${choice.name.padEnd(14)}\t떨림 ${Math.round(median(r.jitter))}px\t따라감 ${Math.round(median(r.lag))}ms${r.missed ? ` (못 따라간 점 ${r.missed}개)` : ''}`);
});
