// 확장 팝업의 '효과 비교 보기'와 같은 비교를 터미널에서 본다(브라우저 없이 기록만 있을 때, 개발용).
// 쓰는 법: node scripts/measure.cjs [보정 기록] [클릭 기록]   (기본 logs/pursuit.jsonl, logs/clicks.jsonl)
// config.toml을 읽지 않으므로 core.js 기본값(gaze_input plane, 자세 보정 모델, nearest, 기본 필터)을 지금 설정으로 본다.
const fs = require('node:fs');
const path = require('node:path');
const core = require('../extension/core.js');
const {report, parseLines} = require('../extension/measure.js');

const read = file => (fs.existsSync(file) ? parseLines(fs.readFileSync(file, 'utf8')) : []);
const calibrations = read(process.argv[2] || path.join(__dirname, '..', 'logs', 'pursuit.jsonl'));
const clicks = read(process.argv[3] || path.join(__dirname, '..', 'logs', 'clicks.jsonl'));
const current = {gaze_input: core.SETTINGS.calibration.gaze_input, model: core.SETTINGS.calibration.model,
  select_method: core.SETTINGS.select.method, filter: core.FILTERS[core.DEFAULT_FILTER].name};
const round = value => (Number.isFinite(value) ? Math.round(value) : '-');
console.log(`보정 기록 ${calibrations.length}개, 클릭 기록 ${clicks.length}개\n`);
for (const section of report(calibrations, clicks, current)) {
  console.log(`[${section.title}] ${section.enough ? section.verdict : `기록 부족: ${section.need}`}`);
  const r = section.result;
  if (section.id === 'inputs') r.rows.forEach(row => console.log(`  ${row.kind}\t점빼기 ${round(row.leaveOne)}px\t바퀴 사이 ${round(row.between)}px\t(${row.count}개)`));
  if (section.id === 'pose') {
    console.log(`  자세 바꾼 장면\t예전 ${round(r.poses.moved.plain)}px\t자세(9점만) ${round(r.poses.moved.pose9)}px\t자세 ${round(r.poses.moved.pose)}px\t(보정 ${r.poses.logs}개)`);
    console.log(`  자세 그대로\t예전 ${round(r.poses.rest.plain)}px\t자세 ${round(r.poses.rest.pose)}px`);
    console.log(`  실제 클릭\t예전 ${round(r.clicks.plain)}px\t자세 ${round(r.clicks.pose)}px\t(클릭 ${r.clicks.clicks}개)`);
  }
  if (section.id === 'select') r.rows.forEach(row => console.log(`  ${row.method}\t맞게 고름 ${round(row.right * 100)}%\t고름 ${round(row.picked * 100)}%\t맞음 ${round(row.hit * 100)}%\t바뀜 ${row.switches.toFixed(2)}\t첫 선택 ${round(row.first)}ms`));
  if (section.id === 'filter') r.rows.forEach(row => console.log(`  ${row.name.padEnd(14)}\t떨림 ${round(row.jitter)}px\t따라감 ${round(row.lag)}ms`));
  if (section.choice) console.log(`  → 추천: ${JSON.stringify(section.choice)}`);
  console.log('');
}
