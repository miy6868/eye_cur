(() => {
  if (globalThis.GazeSmallEye) return;
  // 작은 눈 대응 모듈: 순수 JS, 외부 의존성 없음 (브라우저 MV3 + Node CommonJS 겸용)
  // - adaptiveEyeRange: 보정 기록에서 눈 열림 범위와 '작은 눈' 여부를 뽑는다
  // - DebouncedEyeWarning: 경고가 깜빡이지 않도록 일정 시간 이어질 때만 알린다
  // - frameConfidence: 프레임 하나의 신뢰도(0.2~1.0)
  // - compensateSmallEyePitch: 눈이 가늘어질 때 생기는 세로(pitch) 치우침을 살짝 보정한다

  const SMALL_EYE_EAR = .19;     // 눈 종횡비(EAR) 중앙값이 이보다 작으면 작은 눈으로 본다
  const NORMAL_MARGIN = .05;     // 일반 눈: 범위를 이만큼 넘어야 경고 (core.js의 EYE_MARGIN과 같은 값)
  const SMALL_MARGIN = .12;      // 작은 눈: 열림 값이 원래 흔들리므로 더 넉넉하게 둔다
  const HOLD_MS = 900;           // 범위를 벗어난 상태가 이만큼 이어져야 경고
  const PITCH_LIMIT = .15;       // 세로 보정 최대치(rad): 보정이 시선을 크게 흔들지 않게
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  const finite = Number.isFinite;

  // 정렬된 배열에서 비율 위치 값: core.js의 eyeRange와 같은 인덱싱(반올림)
  function percentile(sorted, ratio) {
    return sorted[Math.round((sorted.length - 1) * ratio)];
  }
  // 표준 중앙값(짝수 개면 가운데 두 값의 평균). 빈 배열이면 null
  function median(values) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = sorted.length >> 1;
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  // 보정 기록 [{openness, ear?, smallEye?}]에서 눈 열림 범위를 만든다.
  // 열림 값이 유한한 기록만 쓰고, 하나도 없으면 null.
  // smallEye: ear 중앙값 < 0.19 이거나 유효 기록 중 하나라도 smallEye === true
  function adaptiveEyeRange(records) {
    if (!Array.isArray(records)) return null;
    const valid = records.filter(r => r && typeof r === 'object' && finite(r.openness));
    if (!valid.length) return null;
    const openness = valid.map(r => r.openness).sort((a, b) => a - b);
    const ears = valid.map(r => r.ear).filter(ear => finite(ear) && ear > 0);
    const medianEar = median(ears);
    const smallEye = (medianEar !== null && medianEar < SMALL_EYE_EAR) || valid.some(r => r.smallEye === true);
    return {
      range: [percentile(openness, .05), percentile(openness, .95)],
      smallEye,
      medianOpenness: median(openness),
      medianEar,
    };
  }

  // 눈 크기 경고 디바운스: 범위를 벗어난 상태가 holdMs 이상 이어질 때만 'big' | 'small'을 돌려준다.
  // 범위 안으로 돌아오면 즉시 해제하고, 다시 벗어나면 holdMs를 처음부터 센다
  class DebouncedEyeWarning {
    constructor({normalMargin = NORMAL_MARGIN, smallMargin = SMALL_MARGIN, holdMs = HOLD_MS} = {}) {
      this.normalMargin = normalMargin;
      this.smallMargin = smallMargin;
      this.holdMs = holdMs;
      this.reset();
    }
    // 대기 중인 이탈 상태와 현재 경고를 모두 지운다
    reset() {
      this.direction = null; // 대기 중인 방향 'big' | 'small'
      this.since = null;     // 그 방향이 시작된 시각(ms)
    }
    // info: 옛 형식 배열 [p05, p95] 또는 {range, smallEye}(adaptiveEyeRange 결과)
    update(openness, info, nowMs) {
      const range = Array.isArray(info) ? info : info?.range;
      const smallEye = Array.isArray(info) ? false : info?.smallEye === true;
      if (!Array.isArray(range) || !finite(range[0]) || !finite(range[1]) || !finite(openness) || !finite(nowMs)) {
        this.reset();
        return null;
      }
      const margin = smallEye ? this.smallMargin : this.normalMargin;
      const raw = openness > range[1] + margin ? 'big' : openness < range[0] - margin ? 'small' : null;
      // 범위 안으로 돌아오면 바로 해제
      if (!raw) {
        this.reset();
        return null;
      }
      // 방향이 바뀌었거나 처음이거나 시간이 거꾸로 갔으면 처음부터 센다
      if (raw !== this.direction || nowMs < this.since) {
        this.direction = raw;
        this.since = nowMs;
      }
      return nowMs - this.since >= this.holdMs ? raw : null;
    }
  }

  // 프레임 신뢰도 0.2~1.0: 값이 빠진 항목은 중립(1.0)으로 둬서 일부만 있는 프레임이 무너지지 않게 한다.
  // 네 요소(자세·눈 품질·눈 열림·캡처 나이)를 곱한 뒤 [0.2, 1.0]으로 자른다. 0이나 NaN은 절대 돌려주지 않는다
  function frameConfidence(frame) {
    const unit = value => finite(value) ? clamp(value, 0, 1) : 1;
    const f = frame && typeof frame === 'object' ? frame : {};
    const pose = unit(f.poseQuality);
    const eye = unit(f.eyeQuality);
    // 눈 열림: 0.75 이상이면 1.0, 그 아래로는 0.6 + 0.4 * (열림 / 0.75)로 완만하게 내려간다
    // (닫히기 직전 0.6까지: 원래 가는 눈이어도 크게 깎이지 않는다)
    const openness = finite(f.openness) ? .6 + .4 * clamp(f.openness / .75, 0, 1) : 1;
    // 캡처 나이: 100ms 이하면 1.0, 500ms까지 부드럽게(smoothstep) 0.4로 내려간다
    let age = 1;
    if (finite(f.captureAgeMs)) {
      const t = clamp((f.captureAgeMs - 100) / 400, 0, 1);
      age = 1 - .6 * t * t * (3 - 2 * t);
    }
    const confidence = pose * eye * openness * age;
    return finite(confidence) ? clamp(confidence, .2, 1) : .2;
  }

  // 작은 눈 세로 보정: 눈이 보정 때 기준(refOpenness)보다 가늘어지면 pitch 추정이 한쪽으로 쏠리므로 되돌린다.
  // 공식:
  //   delta = clamp((refOpenness - openness) / refOpenness, -1, 1)   // 상대 좁아짐, 가늘수록 양수
  //   shift = clamp(coeff * delta, -0.15, 0.15)                       // rad, 세로만
  //   결과  = [yaw, pitch + shift]                                    // yaw는 그대로
  // 입력 배열은 바꾸지 않고 항상 새 배열을 돌려준다.
  // coeff가 0이거나 값이 유한하지 않거나 refOpenness <= 0이면 그대로 복사해 돌려준다
  function compensateSmallEyePitch(gaze, openness, refOpenness, coeff = 0) {
    if (!Array.isArray(gaze) || gaze.length < 2 || !finite(gaze[0]) || !finite(gaze[1])) {
      return Array.isArray(gaze) ? gaze.slice() : gaze;
    }
    if (coeff === 0 || !finite(openness) || !finite(refOpenness) || !finite(coeff) || refOpenness <= 0) {
      return [gaze[0], gaze[1]];
    }
    const delta = clamp((refOpenness - openness) / refOpenness, -1, 1);
    const shift = clamp(coeff * delta, -PITCH_LIMIT, PITCH_LIMIT);
    return [gaze[0], gaze[1] + shift];
  }

  globalThis.GazeSmallEye = {adaptiveEyeRange, DebouncedEyeWarning, frameConfidence, compensateSmallEyePitch, SMALL_EYE_EAR, NORMAL_MARGIN, SMALL_MARGIN, HOLD_MS, PITCH_LIMIT};
  if (typeof module !== 'undefined') module.exports = globalThis.GazeSmallEye;
})();
