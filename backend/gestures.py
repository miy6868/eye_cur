"""개인별 평소 뜬 눈 기준선과 문턱값(히스테리시스) 판정. 시선 추정과는 독립이다."""
from collections import deque
import math

from backend.config import CONFIG

# 입 벌림 비율(MAR) 문턱값: config.toml [mouth]. 두 값을 다르게 둬야 경계 근처에서 상태가 왔다 갔다 하지 않는다
# 처음엔 0.30/0.20이었는데 입을 꽤 크게 벌려야 해서 0.20/0.12로 낮췄다. 말할 때 잠깐 벌어지는 입은
# 확장의 MouthClick이 짧은 벌림을 무시해서 걸러진다
MOUTH_OPEN_MAR = CONFIG["mouth"]["open_mar"]
MOUTH_CLOSED_MAR = CONFIG["mouth"]["closed_mar"]

# 눈 열림 문턱값: config.toml [eyes]. 평소 뜬 눈(기준) 대비 비율이고, 두 눈이 모두 넘어야 한다(한쪽 윙크는 무시)
# 처음엔 감는 중 0.78 / 감음 0.70 / 다시 뜸 0.80이었다. 보정 기록을 보니 아래쪽을 볼 때 눈꺼풀이 내려와
# 평소에도 0.66~0.8까지 내려가서, 눈을 뜨고 있는데 '감는 중'으로 시선이 자주 멈췄다. 그래서 낮췄다
# 값의 순서가 뒤집히면(감는 중 < 감음, 다시 뜸 <= 감음) 상태가 영원히 '감음'에 갇히거나 아예 감지가 안 되므로,
# 순서가 틀렸거나 범위(0~1) 밖이거나 숫자가 아니면 아래 안전 기본값으로 되돌린다
_DEFAULT_EYE_THRESHOLDS = (0.58, 0.48, 0.62)


def _valid_ratio(value):
    """0 초과 1 미만의 유한한 실수인가(bool·문자열·None·NaN은 아니다)."""
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(value) and 0 < value < 1)


def _sanitize_eye_thresholds(closing, closed, reopen):
    """(감는 중, 감음, 다시 뜸) 문턱값을 검사한다. 올바르면 그대로, 아니면 안전 기본값 (0.58, 0.48, 0.62)을 돌려준다.

    올바른 조건: 셋 다 (0, 1) 안의 유한한 수, closing >= closed, reopen > closed.
    """
    if (all(map(_valid_ratio, (closing, closed, reopen)))
            and closing >= closed and reopen > closed):
        return float(closing), float(closed), float(reopen)
    return _DEFAULT_EYE_THRESHOLDS


_eyes_config = CONFIG.get("eyes", {})
EYE_CLOSING, EYE_CLOSED, EYE_REOPEN = _sanitize_eye_thresholds(
    _eyes_config.get("closing"), _eyes_config.get("closed"), _eyes_config.get("reopen"))

# MediaPipe FaceMesh 번호: 13 = 윗입술 안쪽 가운데, 14 = 아랫입술 안쪽 가운데, 61·291 = 양쪽 입꼬리
LIP_TOP, LIP_BOTTOM, MOUTH_LEFT, MOUTH_RIGHT = 13, 14, 61, 291

# ── 눈 기준선 학습 ──
EYE_SAMPLE_MAX = 180        # 눈마다 기억하는 '뜬 눈' 표본 수(최근 것만 남는다)
EYE_WARMUP = 12             # 이만큼 모이면 판정을 시작한다(보정 화면을 볼 때 모은다)
# 기준선 하한. 예전 0.06은 EAR 0.07~0.14인 작은 눈에서 기준이 사실상 고정돼 개인 비율이 무의미했다
EYE_BASELINE_FLOOR = 0.025
EYE_STABLE_FRAMES = 10      # 프레임 간 변화가 작은 상태가 이만큼 이어져야 뜬 눈으로 배운다
EYE_STABLE_DELTA = 0.12     # 이 비율 이상 한 프레임에 변하면 '안정'이 끊긴다
EYE_LEARN_MIN, EYE_LEARN_MAX = 0.55, 1.5   # 기준 대비 이 범위의 값만 뜬 눈으로 배운다(위아래 양방향 적응)
EYE_ABS_CLOSED = 0.03       # 이보다 작은 절대 EAR은 감은 눈이므로 절대 배우지 않는다
CLOSED_FLOOR_MIN = 0.015    # 작은 눈의 '감았을 때 EAR' 하한
CLOSED_FLOOR_MAX = 0.45     # 감았을 때 EAR 상한(기준선 대비 비율)
CLOSED_FLOOR_RATE = 0.3     # 감은 동안 감은 EAR을 따라가는 속도(지수 평균)
CLOSED_FLOOR_DOWN_SPAN = 0.18   # rad. 아래를 볼 때 감은 EAR 보정을 이만큼에 걸쳐 0까지 줄인다(눈꺼풀이 내려와도 감은 것이 아니다)

# ── 고개·시선 보정 ──
YAW_LIMIT = 18.0            # 도. 이보다 많이 돌리면 먼 쪽 눈은 원근·코에 가려 좁아 보인다
FAR_EYE_OPEN = 0.85         # 먼 쪽 눈이 이만큼 이상 떠 있으면 확실히 뜬 것이므로 감음(윙크)으로 보지 않는다
GAZE_DOWN_PITCH = 0.12      # rad. 이보다 아래를 보면 윗눈꺼풀이 내려온다
GAZE_DOWN_GAIN = 0.5        # 초과한 각도 1rad당 '감는 중' 문턱값을 낮추는 양
GAZE_DOWN_MAX_RELAX = 0.12  # 낮추는 양의 상한
IRIS_WEIGHT = 0.4           # 홍채 대비 눈꺼풀 비율을 섞는 비중(나머지 0.6은 EAR)
IRIS_RELATIVE_MAX = 1.3     # 홍채 상대값이 튀어서 감음을 가리지 않도록 자르는 상한

# ── 깜빡임 시작 감지 ──
BLINK_DROP = 0.12           # 한 프레임에 열림이 이만큼 이상 줄면 깜빡임 시작
BLINK_VELOCITY = 0.07       # 열림 변화 속도(지수 평균)가 -이 값 이하여도 깜빡임 시작
BLINK_VELOCITY_KEEP = 0.4   # 속도 지수 평균에서 이전 값이 차지하는 비중
BLINK_HOLD = 10             # 깜빡임 시작 뒤 '깜빡이는 중'으로 보는 프레임 수


def _finite(value, default=0.0):
    """유한한 실수면 그 값, 아니면 default."""
    try:
        value = float(value)
    except (TypeError, ValueError):
        return default
    return value if math.isfinite(value) else default


def _positive_pair(values):
    """유한한 양수 두 개로 된 목록이면 float 목록으로, 아니면 None."""
    try:
        pair = [float(v) for v in values]
    except (TypeError, ValueError):
        return None
    if len(pair) == 2 and all(math.isfinite(v) and v > 0 for v in pair):
        return pair
    return None


def _percentile80(samples, fallback):
    """표본의 80분위. 표본이 없으면 fallback."""
    if not samples:
        return fallback
    return sorted(samples)[int((len(samples) - 1) * .8)]


class EyeState:
    """두 눈의 열림 상태. update(ratios)는 눈마다 EAR 비율 두 개(왼쪽 눈, 오른쪽 눈 순서, 영상 기준)를 받는다.

    선택 인자(update 참고)를 주지 않으면 예전과 같이 두 눈의 EAR만으로 판정한다.
    """

    def __init__(self, closing=None, closed=None, reopen=None, small_eye_ear=0.19):
        # None이면 config.toml 값(이미 검사됨). 순서가 틀리거나 범위 밖이면 세 값 모두 안전 기본값으로 돌아간다
        self.closing_threshold, self.closed_threshold, self.reopen_threshold = _sanitize_eye_thresholds(
            EYE_CLOSING if closing is None else closing,
            EYE_CLOSED if closed is None else closed,
            EYE_REOPEN if reopen is None else reopen)
        # 두 눈 기준선 평균이 이보다 작으면 '작은 눈'으로 본다
        small_eye_ear = _finite(small_eye_ear, 0.19)
        self.small_eye_ear = small_eye_ear if small_eye_ear > 0 else 0.19
        self.samples = [deque(maxlen=EYE_SAMPLE_MAX), deque(maxlen=EYE_SAMPLE_MAX)]
        # 눈꺼풀-홍채 비율(lid_to_iris)의 개인 기준선용 표본
        self.iris_samples = [deque(maxlen=EYE_SAMPLE_MAX), deque(maxlen=EYE_SAMPLE_MAX)]
        self.closed = False
        # 눈마다 관찰한 '감았을 때 EAR'. 눈을 실제로 감기 전에는 None
        self.closed_floor = [None, None]
        self.small_eye = False
        self._reset_motion()

    def _reset_motion(self):
        """프레임 사이에 이어지는 움직임 상태(속도·안정 횟수)를 비운다. 기준선 표본은 그대로 둔다."""
        self.prev_relative = [None, None]
        self.stable = [0, 0]
        self.prev_openness = None
        self.prev_trusted = None
        self.velocity = 0.0
        self.transient = 0

    def _eye_weights(self, head_yaw, eye_weights):
        """눈마다 믿는 정도(가장 큰 값이 1). 정면이면 두 눈 모두 1.

        고개를 YAW_LIMIT보다 많이 돌렸을 때만 카메라 쪽 눈을 믿는다. tracker.py 기준으로 ratios[0]은 영상 왼쪽 눈,
        ratios[1]은 영상 오른쪽 눈이고, headYaw < 0이면 얼굴이 영상 왼쪽으로 돌아 0번 눈이 먼 눈(가려짐),
        headYaw > 0이면 1번 눈이 먼 눈이다. eye_weights(양수 두 개)가 있으면 그 값을 따른다.
        """
        if abs(head_yaw) <= YAW_LIMIT:
            return [1.0, 1.0]
        weights = _positive_pair(eye_weights) if eye_weights is not None else None
        if weights is None:
            weights = [1.0, 0.0] if head_yaw > 0 else [0.0, 1.0]
        top = max(weights)
        return [w / top for w in weights]

    def _effective_closing(self, gaze_pitch):
        """아래를 볼 때 눈꺼풀이 내려오는 만큼 '감는 중' 문턱값을 낮춘다(감음 문턱값보다 0.02 위까지만)."""
        excess = gaze_pitch - GAZE_DOWN_PITCH
        if excess <= 0:
            return self.closing_threshold
        relax = min(GAZE_DOWN_MAX_RELAX, GAZE_DOWN_GAIN * excess)
        lowered = max(self.closing_threshold - relax, self.closed_threshold + 0.02)
        return min(self.closing_threshold, lowered)

    def _floor(self, index, baseline):
        """눈 하나의 '감았을 때 EAR'. 아직 관찰한 적이 없으면 None."""
        floor = self.closed_floor[index]
        if floor is None:
            return None
        return min(max(floor, CLOSED_FLOOR_MIN), CLOSED_FLOOR_MAX * baseline)

    def update(self, ratios, *, head_yaw=0.0, gaze_pitch=0.0, lid_to_iris=None, eye_weights=None,
               click_mode="mouth"):
        """눈 상태를 한 프레임 갱신한다.

        ratios: 눈 두 개의 EAR 비율(영상 왼쪽 눈, 영상 오른쪽 눈).
        head_yaw: 도. tracker.py의 headYaw. YAW_LIMIT보다 크면 카메라 쪽 눈만 믿는다.
        gaze_pitch: rad. 양수가 아래쪽. 아래를 볼 때 '감는 중' 문턱값을 낮춘다.
        lid_to_iris: 눈마다 눈꺼풀 열림 ÷ 홍채 크기(양수 두 개). 있으면 EAR과 섞어 열림을 안정시킨다.
        eye_weights: 눈마다 믿는 정도(양수 두 개). 고개를 많이 돌렸을 때만 쓴다.
        click_mode: "mouth"면 완만하게 오래 가는 눈 찡그림은 '감는 중'으로 보지 않고, 깜빡임이 시작될 때만 본다.
                    "eyes"면 문턱값만 넘으면 '감는 중'이다.
        반환: eyesReady, closing, closed, openness, smallEye, blinkTransient
        """
        if len(ratios) != 2 or not all(math.isfinite(r) and r > 0 for r in ratios):
            self.closed = False
            self.small_eye = False
            self._reset_motion()
            return {"eyesReady": False, "closing": False, "closed": False,
                    "smallEye": False, "blinkTransient": False}
        ratios = [float(r) for r in ratios]
        head_yaw = _finite(head_yaw)
        gaze_pitch = _finite(gaze_pitch)
        iris = _positive_pair(lid_to_iris) if lid_to_iris is not None else None
        weights = self._eye_weights(head_yaw, eye_weights)
        # 고개를 돌렸을 때 eye_preprocess.yaw_eye_weights(±19~40°)가 내려 주는 먼 눈 가중치(0.25~0.95 미만)도
        # 일관되게 먼 눈으로 분류해 기준선 오염과 오탐을 막는다
        trusted = [w >= 0.95 for w in weights]
        # 안 믿는 눈(먼 눈)은 기준선에도 섞지 않는다
        used = [i for i in (0, 1) if trusted[i]]
        far = [i for i in (0, 1) if not trusted[i]]

        ready = min(map(len, self.samples)) >= EYE_WARMUP
        # 처음 관찰은 사용자가 보정 점을 보는 동안 모은다
        if not ready:
            for i in used:
                self.samples[i].append(ratios[i])
                if iris:
                    self.iris_samples[i].append(iris[i])
        baseline = [max(EYE_BASELINE_FLOOR, _percentile80(self.samples[i], ratios[i])) for i in (0, 1)]
        raw = [ratios[i] / baseline[i] for i in (0, 1)]
        self.small_eye = ready and sum(baseline) / 2 < self.small_eye_ear

        # 작은 눈은 뜬 눈과 감은 눈의 EAR 차이가 작아서, 관찰한 감은 EAR을 0으로 놓고 대비를 키운다
        relative = list(raw)
        if self.small_eye:
            # 아래를 볼 때는 윗눈꺼풀이 내려와 EAR이 줄 뿐 감은 게 아니므로, 감은 EAR 보정을 시선이 내려간 만큼 줄여
            # 아래 보기가 '감음' 문턱 아래로 눌리지 않게 한다. 정면(gaze_pitch <= GAZE_DOWN_PITCH)이면 보정이 그대로다
            down_scale = max(0.0, 1.0 - max(0.0, gaze_pitch - GAZE_DOWN_PITCH) / CLOSED_FLOOR_DOWN_SPAN)
            for i in (0, 1):
                floor = self._floor(i, baseline[i])
                if floor is not None:
                    floor *= down_scale
                    relative[i] = (ratios[i] - floor) / max(baseline[i] - floor, 1e-6)
        # 바깥 눈꼬리 EAR이 흔들려도 홍채 대비 눈꺼풀 비율이 안정적이면 섞어서 흔들림을 줄인다
        if ready and iris and all(len(s) >= EYE_WARMUP for s in self.iris_samples):
            for i in (0, 1):
                reference = max(1e-3, _percentile80(self.iris_samples[i], iris[i]))
                iris_relative = min(IRIS_RELATIVE_MAX, iris[i] / reference)
                relative[i] = (1 - IRIS_WEIGHT) * relative[i] + IRIS_WEIGHT * iris_relative
        openness = sum(w * r for w, r in zip(weights, relative)) / sum(weights)

        closing = False
        if ready:
            # 믿는 눈이 바뀌면(고개를 돌리기 시작/끝) 평균이 저절로 변하므로 속도 계산을 새로 시작한다
            if tuple(trusted) != self.prev_trusted:
                self.prev_openness = None
            self.prev_trusted = tuple(trusted)
            value = min(1.5, max(0.0, openness))
            delta = 0.0 if self.prev_openness is None else value - self.prev_openness
            self.prev_openness = value
            self.velocity = BLINK_VELOCITY_KEEP * self.velocity + (1 - BLINK_VELOCITY_KEEP) * delta
            if delta <= -BLINK_DROP or self.velocity <= -BLINK_VELOCITY:
                self.transient = BLINK_HOLD
            elif self.transient > 0:
                self.transient -= 1

            # 먼 눈이 분명히 떠 있으면 한쪽만 감은 것(윙크)이다
            vetoed = any(relative[i] >= FAR_EYE_OPEN for i in far)
            if self.closed:
                if all(relative[i] > self.reopen_threshold for i in used):
                    self.closed = False
            elif not vetoed and all(relative[i] < self.closed_threshold for i in used):
                # mouth 모드: 감은 EAR 보정으로 늘어난 값만 문턱 아래일 뿐 원래 비율은 문턱 위이고 깜빡임 시작도 없었다면
                # 천천히 내려온 눈꺼풀(아래 보기·가벼운 찡그림)이므로 '감음'으로 잠그지 않는다. 진짜 감으면 raw도 문턱 아래다
                genuine = click_mode == "eyes" or self.transient > 0 or all(raw[i] < self.closed_threshold for i in used)
                if genuine:
                    self.closed = True
            if self.closed:
                closing = True
            else:
                below = not vetoed and all(relative[i] < self._effective_closing(gaze_pitch) for i in used)
                # mouth 모드: 천천히 찡그린 눈은 시선을 멈출 이유가 없다. 깜빡임이 시작될 때만 '감는 중'
                closing = below if click_mode == "eyes" else below and self.transient > 0

            for i in (0, 1):
                if not trusted[i]:
                    self.stable[i] = 0
                elif self.prev_relative[i] is not None and abs(raw[i] - self.prev_relative[i]) < EYE_STABLE_DELTA:
                    self.stable[i] += 1
                else:
                    self.stable[i] = 0
                self.prev_relative[i] = raw[i]
                if self.closed and trusted[i] and raw[i] < self.closed_threshold:
                    # 눈을 실제로 감은 프레임만 감은 EAR을 배운다. 다시 뜨는 중(히스테리시스 구간)은 배우지 않아
                    # 감은 EAR이 뜬 눈 쪽으로 올라가는 일이 없다
                    previous = self.closed_floor[i]
                    floor = ratios[i] if previous is None else previous + CLOSED_FLOOR_RATE * (ratios[i] - previous)
                    self.closed_floor[i] = min(max(floor, CLOSED_FLOOR_MIN), CLOSED_FLOOR_MAX * baseline[i])
            # 감은 눈을 새 '뜬 눈' 기준으로 배우지 않는다. 안정적으로 뜬 눈이면 위로도 아래로도 서서히 따라가서,
            # 기준이 한 번 높아졌다고 평소 눈이 영영 '감는 중'에 갇히지 않는다
            if not self.closed and self.transient == 0:
                for i in used:
                    if (self.stable[i] >= EYE_STABLE_FRAMES and EYE_LEARN_MIN <= raw[i] <= EYE_LEARN_MAX
                            and ratios[i] > EYE_ABS_CLOSED):
                        self.samples[i].append(ratios[i])
                        if iris:
                            self.iris_samples[i].append(iris[i])
        return {"eyesReady": ready, "closing": closing, "closed": self.closed,
                "openness": round(min(1.2, max(0, openness)), 3),
                "smallEye": bool(self.small_eye), "blinkTransient": bool(ready and self.transient > 0)}

    def lost(self):
        """얼굴을 잃었거나 사람이 바뀜. 평소 눈 기준선은 두고 순간 상태와 속도만 비운다."""
        self.closed = False
        self.small_eye = False
        self._reset_motion()

    def reset(self):
        """다른 사람으로 바뀜. 이전 사람의 눈 기준선·감은 EAR까지 모두 잊고 처음부터 다시 배운다."""
        for samples in (*self.samples, *self.iris_samples):
            samples.clear()
        self.closed_floor = [None, None]
        self.lost()


def mouth_ratio(points):
    """입 벌림 비율 = 입술 안쪽 위·아래 거리 ÷ 입 너비. 얼굴이 멀어져도 비율은 그대로다."""
    height = math.dist(points[LIP_TOP], points[LIP_BOTTOM])
    width = math.dist(points[MOUTH_LEFT], points[MOUTH_RIGHT])
    return height / max(width, 1e-6)


class MouthState:
    def __init__(self):
        self.open = False

    def update(self, mar):
        # 두 문턱값 사이(0.12~0.20)에서는 이전 상태를 그대로 유지한다
        if self.open and mar < MOUTH_CLOSED_MAR:
            self.open = False
        elif not self.open and mar > MOUTH_OPEN_MAR:
            self.open = True
        return {"mouthOpen": self.open, "mar": round(mar, 3)}

    def lost(self):
        self.open = False
