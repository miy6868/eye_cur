// 효과 비교 화면: 서버의 기록(/logs)을 읽어 measure.js로 비교하고, 추천을 버튼 하나로 적용한다.
// 적용한 값은 chrome.storage.local choices에 두고, 워커가 config.toml 값 위에 얹어 페이지에 넘긴다(withChoices).
const {configure, FILTERS, DEFAULT_FILTER} = globalThis.GazeCore;
const {report} = globalThis.GazeMeasure;
const $ = selector => document.querySelector(selector);
const px = value => (Number.isFinite(value) ? `${Math.round(value)}px` : '-');
const ms = value => (Number.isFinite(value) ? `${Math.round(value)}ms` : '-');
const pct = value => (Number.isFinite(value) ? `${Math.round(value * 100)}%` : '-');
const METHOD_NAMES = {nearest: '가까운 순', bayes: '증거 누적'};
let pending = null; // 추천 값(choices 모양)

function escape(text) {
  return String(text).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
}
function table(headers, rows, isNow) {
  return `<table><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr>${rows.map(row =>
    `<tr class="${isNow(row) ? 'now' : ''}">${row.cells.map(c => `<td>${escape(c)}</td>`).join('')}</tr>`).join('')}</table>`;
}
function details(section, current) {
  const r = section.result;
  if (section.id === 'inputs') {
    return table(['방식', '점 빼고 맞히기', '바퀴 사이', '기록 수'],
      r.rows.map(row => ({kind: row.kind, cells: [row.kind, px(row.leaveOne), px(row.between), String(row.count)]})),
      row => row.kind === current.gaze_input) + '<small>작을수록 정확합니다. 바퀴 사이는 보정 두 바퀴 사이에 자세가 조금 달라져도 버티는지를 봅니다.</small>';
  }
  if (section.id === 'pose') {
    const {poses, clicks} = r;
    const now = key => (key === 'pose') === (current.model === 'pose');
    return table(['', '자세 바꾼 장면', '자세 그대로(점 빼고)', '실제 클릭 위치'], [
      {key: 'plain', cells: [`예전 방식(${current.gaze_input}, 9점)`, px(poses.moved.plain), px(poses.rest.plain), px(clicks.plain)]},
      {key: 'pose9', cells: ['자세 보정 모델(9점만)', px(poses.moved.pose9), '-', '-']},
      {key: 'pose', cells: ['자세 보정 모델(+자세 바꾸기)', px(poses.moved.pose), px(poses.rest.pose), px(clicks.pose)]},
    ], row => row.key !== 'pose9' && now(row.key)) +
      `<small>오차 중앙값, 작을수록 정확합니다. 자세 바꾸기가 있는 보정 ${poses.logs}개, 작은 요소 클릭 ${clicks.clicks}개로 쟀습니다.
      자세 바꾼 장면 = 보정 끝의 자세 바꾸기 표본을 0.5초 조각으로 나눠, 맞출 때 쓰지 않은 조각을 맞혀 본 오차입니다.
      실제 클릭 위치 = 쓰는 동안 클릭한 작은 요소 가운데와의 거리(클릭은 재기만 하고 보정에는 쓰지 않습니다).</small>`;
  }
  if (section.id === 'select') {
    return table(['방식', '맞게 고름', '고름', '맞음', '바뀜(점마다)', '첫 선택'],
      r.rows.map(row => ({method: row.method, cells: [METHOD_NAMES[row.method], pct(row.right), pct(row.picked), pct(row.hit), row.switches.toFixed(2), ms(row.first)]})),
      row => row.method === current.select_method) + `<small>${r.size}px 버튼을 바둑판처럼 깔고 기록된 시선을 흘려 봅니다. 맞게 고름 = 보는 버튼이 골라져 있던 시간 비율.</small>`;
  }
  return table(['필터', '떨림', '따라감'],
    r.rows.map(row => ({name: row.name, cells: [row.name, px(row.jitter), ms(row.lag) + (row.missed ? ` (못 따라간 점 ${row.missed})` : '')]})),
    row => row.name === current.filter) + '<small>떨림이 작을수록 커서가 덜 떨고, 따라감이 작을수록 눈을 옮겼을 때 덜 늦습니다.</small>';
}
// 추천 → storage에 넣을 choices 모양
function toChoices(choice, choices = {}) {
  const next = {calibration: {...choices.calibration}, select: {...choices.select}, filter: choices.filter};
  if ('gaze_input' in choice) next.calibration.gaze_input = choice.gaze_input;
  if ('model' in choice) next.calibration.model = choice.model;
  if ('select_method' in choice) next.select.method = choice.select_method;
  if ('filter' in choice) next.filter = choice.filter;
  return next;
}

async function load() {
  $('#error').hidden = true; $('#message').hidden = true;
  let data;
  try {
    const response = await fetch('http://127.0.0.1:8765/logs', {cache: 'no-store'});
    if (!response.ok) throw new Error(`서버 응답 ${response.status}`);
    data = await response.json();
  } catch {
    $('#summary').textContent = '';
    $('#error').textContent = '서버에 연결하지 못했습니다. start 스크립트로 서버를 켠 뒤 다시 계산을 누르세요.';
    $('#error').hidden = false; return;
  }
  const {choices = null} = await chrome.storage.local.get('choices');
  configure(data.settings); // 비교도 config.toml 값(머무름 시간 등)으로 한다
  const current = {
    gaze_input: choices?.calibration?.gaze_input ?? data.settings.calibration.gaze_input,
    model: choices?.calibration?.model ?? data.settings.calibration.model ?? 'pose',
    select_method: choices?.select?.method ?? data.settings.select.method,
    filter: choices?.filter ?? FILTERS[DEFAULT_FILTER].name,
  };
  const sections = report(data.calibrations, data.clicks, current);
  const camera = data.settings.calibration.camera === 'estimated'
    ? ' 카메라는 아직 재지 않아 추정값을 씁니다(재면 시선 입력이 더 정확해질 수 있어요: 터미널에서 ./start.sh camera).' : ' 카메라는 잰 값을 씁니다.';
  $('#summary').textContent = `보정 기록 ${data.calibrations.length}개, 클릭 기록 ${data.clicks.length}개로 비교했습니다.` +
    (data.saving ? '' : ' config.toml save_calibration_log가 false라 새 기록은 쌓이지 않습니다.') + camera;
  $('#sections').innerHTML = sections.map(section => `
    <section>
      <h2>${section.title} <span class="badge ${!section.enough ? 'wait' : section.choice ? 'good' : ''}">${!section.enough ? '기록 부족' : section.choice ? '바꾸면 나아짐' : '지금 설정 유지'}</span></h2>
      ${section.enough ? `<p class="verdict">${escape(section.verdict)}</p>` : `<p class="need">아직 비교하기엔 기록이 적어요. ${escape(section.need)}</p>`}
      ${details(section, current)}
    </section>`).join('');
  pending = sections.filter(s => s.choice).reduce((all, s) => toChoices(s.choice, all), choices || {});
  $('#apply').disabled = !sections.some(s => s.choice);
  $('#reset').hidden = !choices;
}

async function changed(text) {
  await chrome.runtime.sendMessage({type: 'choicesChanged'}).catch(() => {});
  $('#message').textContent = text; $('#message').hidden = false;
  await load();
  $('#message').hidden = false;
}
$('#apply').onclick = async () => {
  const before = (await chrome.storage.local.get('choices')).choices;
  await chrome.storage.local.set({choices: pending});
  const inputChanged = pending.calibration?.gaze_input !== (before?.calibration?.gaze_input) || pending.calibration?.model !== (before?.calibration?.model);
  await changed('적용했습니다. 웹페이지 탭으로 돌아가면 새 설정으로 계속합니다.' + (inputChanged ? ' 보정 방식이 바뀌어 보정을 한 번 다시 합니다.' : ''));
};
$('#reset').onclick = async () => {
  await chrome.storage.local.remove('choices');
  await changed('config.toml 값으로 되돌렸습니다. 웹페이지 탭으로 돌아가면 그 값으로 계속합니다.');
};
$('#refresh').onclick = load;
load();
