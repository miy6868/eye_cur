// 보정 기록(logs/pursuit.jsonl)으로 시선 입력 방식(normalized / camera / plane)의 오차를 같은 자료에서 비교한다.
// 쓰는 법: node scripts/compare_inputs.cjs [기록 파일]   (기본 logs/pursuit.jsonl)
// 기록마다 점 하나씩 빼고 맞히기(점빼기)와 한 바퀴로 맞추고 다른 바퀴 맞히기(바퀴 사이) 픽셀 RMS를 낸다.
// 세 입력이 모두 남은 기록(records[].inputs가 있는 것, 2026-12 이후)만 쓴다.
const fs = require('node:fs');
const path = require('node:path');
const core = require('../extension/core.js');

const KINDS = ['normalized', 'camera', 'plane'];
const file = process.argv[2] || path.join(__dirname, '..', 'logs', 'pursuit.jsonl');

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
// 한 기록 → 입력 방식별 점 표본. 바퀴(round)는 step < 9가 첫 바퀴
function points(log, kind, round = null) {
  return core.CALIBRATION_POINTS.map((target, index) => {
    const medians = [0, 1].filter(r => round === null || r === round).map(r => {
      const values = log.records.filter(rec => rec.point === index && (rec.step < 9 ? 0 : 1) === r)
        .map(rec => rec.inputs?.[kind]).filter(v => Array.isArray(v) && v.every(Number.isFinite));
      return values.length ? [0, 1].map(k => median(values.map(v => v[k]))) : null;
    }).filter(Boolean);
    return {target, medians};
  });
}
function pixels(error, screen) { return error * Math.hypot(...screen) / Math.SQRT2; }
function evaluate(log, kind) {
  const screen = log.screen || [1920, 1080];
  const all = points(log, kind);
  if (all.some(p => !p.medians.length)) return null;
  const leaveOne = pixels(core.fitPoints(all).crossError, screen);
  // 바퀴 사이: 첫 바퀴로 맞추고 둘째 바퀴를 맞혀 본다(반대도). 천천히 밀리는 값·머리 움직임에 얼마나 버티는지 본다
  const rounds = [0, 1].map(r => points(log, kind, r));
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

if (!fs.existsSync(file)) { console.error(`기록이 없습니다: ${file}`); process.exit(1); }
const logs = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  .filter(log => log.records?.some(r => r.inputs));
if (!logs.length) { console.error('세 입력이 모두 남은 보정 기록이 없습니다. 새 버전으로 보정을 몇 번 해 주세요.'); process.exit(1); }
const results = {leaveOne: Object.fromEntries(KINDS.map(k => [k, []])), between: Object.fromEntries(KINDS.map(k => [k, []]))};
console.log('기록\t' + KINDS.map(k => `${k}(점빼기/바퀴사이)`).join('\t'));
logs.forEach((log, i) => {
  const row = KINDS.map(kind => {
    try {
      const r = evaluate(log, kind);
      if (!r) return '-';
      results.leaveOne[kind].push(r.leaveOne);
      if (r.between !== null) results.between[kind].push(r.between);
      return `${Math.round(r.leaveOne)}/${r.between === null ? '-' : Math.round(r.between)}px`;
    } catch (error) { return `실패(${error.message})`; }
  });
  console.log(`${i + 1} ${log.gazeInput || log.method || ''}\t${row.join('\t')}`);
});
console.log('\n중앙/평균 픽셀 RMS (작을수록 좋음)');
for (const kind of KINDS) {
  const fmt = values => values.length ? `${Math.round(median(values))}/${Math.round(values.reduce((a, b) => a + b, 0) / values.length)}px (${values.length}개)` : '-';
  console.log(`${kind}\t점빼기 ${fmt(results.leaveOne[kind])}\t바퀴 사이 ${fmt(results.between[kind])}`);
}
console.log('\n머리를 움직이며 쓰는 효과는 바퀴 사이 값에 더 잘 드러납니다. 보정 때 일부러 자세를 조금 바꿔 보면 차이가 커집니다.');
