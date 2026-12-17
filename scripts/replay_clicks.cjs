// 클릭 기록(logs/clicks.jsonl)으로 클릭 연속 보정을 켰을 때와 껐을 때를 같은 자료에서 비교한다.
// 쓰는 법: node scripts/replay_clicks.cjs [기록 파일]   (기본 logs/clicks.jsonl)
// 보정(calibratedAt)마다 클릭을 시간 순서로 다시 돌리며, 클릭 하나를 맞힐 때는 그 앞의 클릭만 쓴다(실제로 쓸 때와 같다).
// 오차 = 예측 위치와 클릭한 요소 가운데 사이 거리(px). 작은 요소(click_max_px 이하) 클릭만 센다.
// 클릭 설정(click_samples 등)은 core.js 기본값을 쓴다. config.toml을 바꿨으면 아래 SETTINGS에 맞춰 넣는다
const fs = require('node:fs');
const path = require('node:path');
const core = require('../extension/core.js');

const file = process.argv[2] || path.join(__dirname, '..', 'logs', 'clicks.jsonl');
if (!fs.existsSync(file)) { console.error(`기록이 없습니다: ${file}`); process.exit(1); }
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
  .filter(line => Array.isArray(line.base) && Array.isArray(line.input) && line.used);
if (!lines.length) { console.error('쓸 수 있는 클릭 기록이 없습니다. 작은 버튼·링크를 몇십 번 클릭한 뒤 다시 돌려 주세요.'); process.exit(1); }

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}
const groups = new Map();
for (const line of lines) {
  const key = `${line.calibratedAt ?? 'unknown'}|${line.gazeInput ?? ''}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(line);
}
const errors = {base: [], refit: [], live: []};
let accepted = 0;
console.log('보정\t클릭 수\t9점만\t클릭 보정\t(중앙 px)');
for (const [key, group] of groups) {
  group.sort((a, b) => a.time - b.time);
  core.SETTINGS.calibration.smoothing = group[0].smoothing ?? core.SETTINGS.calibration.smoothing;
  const baseModel = {...core.fitPoints(group[0].base.map(s => ({target: s.target, medians: [s.gaze]})))};
  const mine = {base: [], refit: []};
  const clicks = [];
  for (const line of group) {
    const sample = core.clickSample(line.input, line.rect, line.screen);
    if (!sample) continue;
    const distance = model => Math.hypot(...core.predict(model, sample.gaze).map((v, k) => (v - sample.target[k]) * line.screen[k]));
    const refit = core.refitWithClicks(baseModel, clicks);
    if (refit.accepted) accepted++;
    mine.base.push(distance(baseModel));
    mine.refit.push(distance(refit.model));
    if (Array.isArray(line.predicted)) errors.live.push(Math.hypot(line.predicted[0] - sample.target[0] * line.screen[0], line.predicted[1] - sample.target[1] * line.screen[1]));
    clicks.push(sample);
  }
  if (!mine.base.length) continue;
  errors.base.push(...mine.base); errors.refit.push(...mine.refit);
  const when = Number(key.split('|')[0]) ? new Date(Number(key.split('|')[0])).toLocaleString() : key;
  console.log(`${when}\t${mine.base.length}\t${Math.round(median(mine.base))}\t${Math.round(median(mine.refit))}`);
}
const summary = values => values.length ? `중앙 ${Math.round(median(values))}px · 평균 ${Math.round(values.reduce((a, b) => a + b, 0) / values.length)}px` : '-';
console.log(`\n클릭 ${errors.base.length}개`);
console.log(`9점 보정만:      ${summary(errors.base)}`);
console.log(`클릭 연속 보정:  ${summary(errors.refit)}  (다시 맞춘 것을 받아들인 클릭 ${accepted}개)`);
console.log(`실제로 쓴 예측:  ${summary(errors.live)}  (그때 켜져 있던 설정 그대로, 클릭 드리프트 오프셋 포함)`);
console.log('\n작을수록 좋습니다. 처음 몇 번은 클릭 표본이 적어 둘이 같습니다.');
