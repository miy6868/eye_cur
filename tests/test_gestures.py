import math
import unittest
from backend import gestures
from backend.gestures import (EYE_CLOSED, EYE_CLOSING, EYE_REOPEN, EyeState, MouthState, mouth_ratio,
                              _sanitize_eye_thresholds)

DEFAULT_THRESHOLDS = (0.58, 0.48, 0.62)
PAYLOAD_KEYS = {"eyesReady", "closing", "closed", "openness", "smallEye", "blinkTransient"}


def warm(value=.3, frames=16, iris=None, **kwargs):
    """평소 뜬 눈을 value로 frames프레임 보여 준 EyeState. iris를 주면 lid_to_iris도 같이 준다."""
    eyes = EyeState(**kwargs)
    for _ in range(frames):
        eyes.update([value, value], **({} if iris is None else {"lid_to_iris": [iris, iris]}))
    return eyes


class EyeStateTests(unittest.TestCase):
    def ready(self, value=.3):
        eyes = EyeState()
        for _ in range(16): eyes.update([value, value])
        return eyes

    def test_closing_precedes_closed_and_reopening_has_hysteresis(self):
        eyes = self.ready()
        self.assertTrue(eyes.update([.17, .17])['closing'])
        self.assertFalse(eyes.update([.17, .17])['closed'])
        self.assertTrue(eyes.update([.14, .14])['closed'])
        self.assertTrue(eyes.update([.18, .18])['closed'])
        self.assertFalse(eyes.update([.3, .3])['closed'])

    def test_looking_down_with_lowered_lids_is_not_closing(self):
        eyes = self.ready()
        # 아래쪽을 보면 눈꺼풀이 내려와 평소의 약 0.7이 된다: 시선을 멈추면 안 된다
        self.assertFalse(eyes.update([.21, .21])['closing'])
        # 깜빡인 뒤 아래쪽을 계속 봐도(0.67) 다시 뜬 것으로 본다
        self.assertTrue(eyes.update([.1, .1])['closed'])
        self.assertFalse(eyes.update([.20, .20])['closing'])

    def test_long_closure_does_not_relearn_closed_eyes_as_open(self):
        eyes = self.ready()
        for _ in range(300): self.assertTrue(eyes.update([.1, .1])['closed'])
        self.assertFalse(eyes.update([.3, .3])['closed'])

    def test_partial_landmark_closure_is_detected_without_accepting_a_wink(self):
        eyes = self.ready()
        self.assertFalse(eyes.update([.14, .30])['closed'])
        self.assertTrue(eyes.update([.14, .14])['closed'])
        self.assertFalse(eyes.update([.30, .30])['closed'])

    def test_small_eyes_use_their_own_baseline_and_wink_is_not_two_eye_gesture(self):
        eyes = self.ready(.14)
        self.assertFalse(eyes.update([.13, .13])['closed'])
        self.assertFalse(eyes.update([.06, .14])['closed'])
        self.assertTrue(eyes.update([.06, .06])['closed'])

    def test_initial_observation_and_face_loss_do_not_claim_a_gesture(self):
        eyes = EyeState()
        self.assertFalse(eyes.update([.3, .3])['eyesReady'])
        eyes = self.ready()
        eyes.update([.1, .1]); eyes.lost()
        self.assertFalse(eyes.closed)


class ThresholdSanitizeTests(unittest.TestCase):
    def test_inverted_config_values_fall_back_to_safe_defaults(self):
        # 예전 config.toml 값(감는 중 0.20 < 감음 0.30, 다시 뜸 0.42)이 그대로 들어와도 안전 기본값을 쓴다
        self.assertEqual(_sanitize_eye_thresholds(.20, .30, .42), DEFAULT_THRESHOLDS)

    def test_valid_thresholds_pass_through_and_equal_closing_is_allowed(self):
        self.assertEqual(_sanitize_eye_thresholds(.55, .40, .60), (.55, .40, .60))
        self.assertEqual(_sanitize_eye_thresholds(.48, .48, .62), (.48, .48, .62))

    def test_invalid_values_fall_back(self):
        for bad in [(.58, .48, .48), (.58, .48, .40), (0, .48, .62), (1.0, .48, .62), (.58, -.1, .62),
                    (1.2, .48, 1.5), (math.nan, .48, .62), (.58, math.inf, .62), (None, .48, .62),
                    ("0.58", .48, .62), (True, .48, .62)]:
            self.assertEqual(_sanitize_eye_thresholds(*bad), DEFAULT_THRESHOLDS, bad)

    def test_module_constants_are_always_sane(self):
        self.assertGreaterEqual(EYE_CLOSING, EYE_CLOSED)
        self.assertGreater(EYE_REOPEN, EYE_CLOSED)
        for value in (EYE_CLOSING, EYE_CLOSED, EYE_REOPEN):
            self.assertTrue(0 < value < 1)

    def test_constructor_overrides_are_sanitized(self):
        eyes = EyeState(closing=.20, closed=.30, reopen=.42)
        self.assertEqual((eyes.closing_threshold, eyes.closed_threshold, eyes.reopen_threshold), DEFAULT_THRESHOLDS)
        # 뒤집힌 값 그대로라면 0.567은 '감는 중'이 아니다. 기본값으로 돌아갔으니 감기 시작으로 본다
        eyes = warm(.3, closing=.20, closed=.30, reopen=.42)
        self.assertTrue(eyes.update([.17, .17])['closing'])
        eyes = EyeState(closing=.55, closed=.40, reopen=.60)
        self.assertEqual((eyes.closing_threshold, eyes.closed_threshold, eyes.reopen_threshold), (.55, .40, .60))

    def test_zero_argument_constructor_and_payload_keys_stay_compatible(self):
        eyes = EyeState()
        self.assertEqual(eyes.update([.3, .3]).keys() >= {"eyesReady", "closing", "closed", "openness"}, True)
        self.assertEqual(set(warm().update([.3, .3])), PAYLOAD_KEYS)
        self.assertEqual(gestures.EYE_CLOSING, EYE_CLOSING)

    def test_invalid_ratios_are_not_a_gesture(self):
        eyes = warm()
        for bad in ([.3], [math.nan, .3], [0, .3], [-.1, .3], [.3, math.inf]):
            payload = eyes.update(bad)
            self.assertFalse(payload['eyesReady'])
            self.assertFalse(payload['closing'] or payload['closed'])
        self.assertTrue(eyes.update([.3, .3])['eyesReady'])


class SmallEyeTests(unittest.TestCase):
    def test_very_small_eyes_detect_blink_and_reopen(self):
        eyes = warm(.09)
        opened = eyes.update([.09, .09])
        self.assertTrue(opened['smallEye'])
        self.assertTrue(opened['eyesReady'])
        self.assertFalse(opened['closing'] or opened['closed'])
        self.assertAlmostEqual(opened['openness'], 1.0, places=2)
        blink = eyes.update([.04, .04])
        self.assertTrue(blink['closed'])
        self.assertTrue(blink['closing'])
        self.assertTrue(blink['blinkTransient'])
        self.assertTrue(eyes.update([.05, .05])['closed'])
        self.assertFalse(eyes.update([.09, .09])['closed'])

    def test_normal_eyes_are_not_small_eyes(self):
        self.assertFalse(warm(.3).update([.3, .3])['smallEye'])
        self.assertTrue(warm(.14).update([.14, .14])['smallEye'])
        self.assertFalse(warm(.14, small_eye_ear=.10).update([.14, .14])['smallEye'])

    def test_natural_variation_between_009_and_014_is_open_then_blink_works(self):
        eyes = EyeState()
        pattern = [.11, .12, .13, .14, .13, .12]
        for value in pattern * 4: eyes.update([value, value])
        for value in pattern * 3:
            state = eyes.update([value, value])
            self.assertFalse(state['closing'] or state['closed'], value)
        self.assertTrue(state['smallEye'])
        self.assertTrue(eyes.update([.045, .045])['closed'])
        self.assertFalse(eyes.update([.12, .12])['closed'])

    def test_small_baseline_is_not_pinned_to_old_floor(self):
        # 예전 하한 0.06이면 기준이 0.06으로 고정돼 EAR 0.045가 비율 0.75(뜬 눈)로 보였다
        eyes = warm(.045)
        self.assertAlmostEqual(eyes.update([.045, .045])['openness'], 1.0, places=2)
        self.assertTrue(eyes.update([.015, .015])['closed'])

    def test_closed_floor_amplifies_contrast_after_first_blink(self):
        fresh = warm(.13)
        # 감은 적이 없으면 기준 대비 0.58: 감는 중 근처이지만 감음은 아니다
        self.assertFalse(fresh.update([.075, .075])['closed'])
        eyes = warm(.13)
        self.assertTrue(eyes.update([.05, .05])['closed'])
        self.assertAlmostEqual(eyes.closed_floor[0], .05)
        self.assertFalse(eyes.update([.13, .13])['closed'])
        # 감았을 때 EAR(0.05)을 0으로 놓고 다시 재면 같은 0.075가 이제 확실한 감음이다
        self.assertTrue(eyes.update([.075, .075])['closed'])

    def test_closed_floor_is_not_learned_while_open_and_is_clamped(self):
        eyes = warm(.13)
        for _ in range(30): eyes.update([.12, .12])
        self.assertEqual(eyes.closed_floor, [None, None])
        eyes.update([.001, .001])
        self.assertGreaterEqual(eyes.closed_floor[0], .015)
        self.assertLessEqual(eyes.closed_floor[0], .45 * .13)

    def test_single_wink_stays_open_with_a_learned_floor(self):
        eyes = warm(.13)
        eyes.update([.05, .05]); eyes.update([.13, .13])
        self.assertFalse(eyes.update([.05, .13])['closed'])
        self.assertFalse(eyes.update([.13, .05])['closed'])


class LookingDownTests(unittest.TestCase):
    def test_downward_gaze_relaxes_closing_for_small_eyes_but_not_closure(self):
        # 기준 0.12에서 0.068은 0.567: 아래를 안 볼 때는 감기 시작으로 본다
        self.assertTrue(warm(.12).update([.068, .068])['closing'])
        eyes = warm(.12)
        drooped = eyes.update([.068, .068], gaze_pitch=.3)
        self.assertTrue(drooped['smallEye'])
        self.assertFalse(drooped['closing'])
        self.assertFalse(drooped['closed'])
        for _ in range(20):
            self.assertFalse(eyes.update([.068, .068], gaze_pitch=.3)['closing'])
        # 진짜로 감으면 아래를 보고 있어도 감음
        shut = eyes.update([.04, .04], gaze_pitch=.3)
        self.assertTrue(shut['closed'])
        self.assertTrue(shut['closing'])
        self.assertFalse(eyes.update([.12, .12], gaze_pitch=.3)['closed'])

    def test_relaxation_is_capped_above_the_closed_threshold(self):
        eyes = warm(.3)
        # 매우 큰 pitch여도 감음 문턱값(0.48)보다 0.02 위까지만 내려간다: 0.49는 여전히 감는 중이 아닌 쪽, 0.45는 감음
        self.assertAlmostEqual(eyes._effective_closing(10.0), .50)
        self.assertEqual(eyes._effective_closing(.12), .58)
        self.assertEqual(eyes._effective_closing(-1.0), .58)
        self.assertTrue(eyes.update([.135, .135], gaze_pitch=10.0)['closed'])

    def test_non_finite_pitch_is_ignored(self):
        self.assertTrue(warm(.3).update([.17, .17], gaze_pitch=math.nan)['closing'])


class UpwardRatchetTests(unittest.TestCase):
    def test_brief_wide_eyed_spike_does_not_trap_normal_eyes(self):
        eyes = warm(.3)
        for _ in range(4): eyes.update([.45, .45])
        for _ in range(40):
            state = eyes.update([.3, .3])
            self.assertFalse(state['closing'] or state['closed'])
        self.assertEqual(state['openness'], 1.0)

    def test_spike_is_never_learned_as_baseline(self):
        eyes = warm(.3)
        sizes = [len(s) for s in eyes.samples]
        for _ in range(5): eyes.update([.45, .45])
        self.assertEqual([len(s) for s in eyes.samples], sizes)

    def test_baseline_adapts_down_from_inflated_start(self):
        # 처음에 눈을 크게 뜬 채 모은 기준(0.45) 때문에 평소 눈(0.25, 비율 0.556)이 '감는 중'에 갇히던 문제
        eyes = warm(.45, frames=13)
        first = eyes.update([.25, .25], click_mode="eyes")
        self.assertTrue(first['closing'])
        self.assertFalse(first['closed'])
        for _ in range(100):
            state = eyes.update([.25, .25], click_mode="eyes")
            self.assertFalse(state['closed'])
        self.assertFalse(state['closing'])
        self.assertAlmostEqual(state['openness'], 1.0, places=2)

    def test_baseline_also_adapts_upward_when_eyes_open_wider(self):
        eyes = warm(.2)
        for _ in range(100): state = eyes.update([.3, .3])
        self.assertAlmostEqual(state['openness'], 1.0, places=1)
        self.assertGreater(len(eyes.samples[0]), 16)

    def test_samples_are_capped_at_180(self):
        eyes = warm(.3)
        for _ in range(400): eyes.update([.3, .3])
        self.assertEqual([len(s) for s in eyes.samples], [180, 180])

    def test_closed_eyes_are_never_appended(self):
        eyes = warm(.3)
        sizes = [len(s) for s in eyes.samples]
        for _ in range(100): eyes.update([.1, .1])
        self.assertEqual([len(s) for s in eyes.samples], sizes)
        self.assertTrue(eyes.closed)


class HeadYawTests(unittest.TestCase):
    def test_positive_yaw_protects_the_far_right_image_eye(self):
        # headYaw > 0: 얼굴이 영상 오른쪽으로 돌아 1번(영상 오른쪽) 눈이 먼 눈
        for weights in (None, [1.0, .2]):
            eyes = warm(.3)
            state = eyes.update([.3, .12], head_yaw=30, eye_weights=weights)
            self.assertFalse(state['closing'], weights)
            self.assertFalse(state['closed'], weights)
            # 먼 눈은 안 믿으므로(가중치를 줘도 비중이 작다) 열림이 먼 눈 때문에 크게 떨어지지 않는다
            self.assertGreater(state['openness'], .85)

    def test_negative_yaw_protects_the_far_left_image_eye(self):
        for weights in (None, [.2, 1.0]):
            eyes = warm(.3)
            state = eyes.update([.12, .3], head_yaw=-30, eye_weights=weights)
            self.assertFalse(state['closing'], weights)
            self.assertFalse(state['closed'], weights)

    def test_camera_facing_eye_closing_still_registers_when_turned(self):
        for yaw, ratios, weights in [(30, [.12, .15], None), (-30, [.15, .12], None),
                                     (30, [.12, .15], [1.0, .2]), (-30, [.15, .12], [.2, 1.0]),
                                     (30, [.12, .15], [1.0, .514]), (-30, [.15, .12], [.514, 1.0])]:
            eyes = warm(.3)
            state = eyes.update(ratios, head_yaw=yaw, eye_weights=weights)
            self.assertTrue(state['closed'], (yaw, weights))
            self.assertTrue(state['closing'], (yaw, weights))
            self.assertFalse(eyes.update([.3, .3], head_yaw=yaw)['closed'])

    def test_eye_weights_override_sign_when_turned(self):
        eyes = warm(.3)
        # 가중치가 1번 눈을 믿으라고 하면, 1번이 낮고 0번이 멀쩡히 떠 있어도 한쪽만 감은 것(윙크)이다
        self.assertFalse(eyes.update([.3, .12], head_yaw=30, eye_weights=[.2, 1.0])['closed'])
        self.assertTrue(eyes.update([.12, .12], head_yaw=30, eye_weights=[.2, 1.0])['closed'])

    def test_invalid_eye_weights_fall_back_to_yaw_sign(self):
        for weights in ([0, 1], [-1, 1], [math.nan, 1], [1], "ab", [1, 2, 3]):
            eyes = warm(.3)
            self.assertFalse(eyes.update([.3, .12], head_yaw=30, eye_weights=weights)['closed'], weights)

    def test_frontal_pose_still_rejects_a_single_eye_wink(self):
        for yaw in (0, 10, -10, 18, -18):
            eyes = warm(.3)
            self.assertFalse(eyes.update([.12, .3], head_yaw=yaw)['closed'], yaw)
            self.assertFalse(eyes.update([.3, .12], head_yaw=yaw)['closed'], yaw)
            self.assertFalse(eyes.update([.12, .3], head_yaw=yaw)['closing'], yaw)
            self.assertTrue(eyes.update([.12, .12], head_yaw=yaw)['closed'], yaw)

    def test_eye_weights_are_ignored_at_frontal_pose(self):
        eyes = warm(.3)
        self.assertFalse(eyes.update([.3, .12], head_yaw=0, eye_weights=[1.0, .05])['closed'])
        self.assertFalse(eyes.update([.12, .3], head_yaw=5, eye_weights=[.05, 1.0])['closed'])

    def test_far_eye_does_not_contaminate_its_baseline(self):
        eyes = warm(.3)
        for _ in range(100):
            state = eyes.update([.3, .18], head_yaw=30)   # 먼 눈이 0.6으로 좁아 보임(안정적)
            self.assertFalse(state['closing'] or state['closed'])
        # 정면으로 돌아오면 1번 눈 기준은 그대로 0.3이어야 한다
        self.assertEqual(eyes.update([.3, .3])['openness'], 1.0)
        self.assertFalse(eyes.update([.3, .3])['closing'])
        # 반대쪽도 마찬가지
        eyes = warm(.3)
        for _ in range(100): eyes.update([.18, .3], head_yaw=-30)
        self.assertEqual(eyes.update([.3, .3])['openness'], 1.0)

    def test_turning_head_does_not_look_like_a_blink(self):
        eyes = warm(.3)
        eyes.update([.3, .3], head_yaw=10)
        state = eyes.update([.3, .15], head_yaw=30)
        self.assertFalse(state['blinkTransient'])
        self.assertFalse(state['closing'])
        # 얼굴을 다시 정면으로 돌려도 먼 눈 값 때문에 평균이 갑자기 떨어져 깜빡임으로 보이면 안 된다
        state = eyes.update([.3, .3], head_yaw=0)
        self.assertFalse(state['blinkTransient'])

    def test_yaw_noise_inputs_are_safe(self):
        self.assertFalse(warm(.3).update([.3, .12], head_yaw=math.nan)['closed'])
        self.assertTrue(warm(.3).update([.12, .12], head_yaw=None)['closed'])


class IrisFusionTests(unittest.TestCase):
    def test_iris_ratio_stabilizes_a_dipping_outer_corner_ear(self):
        eyes = warm(.3, iris=.5)
        fused = eyes.update([.17, .17], lid_to_iris=[.5, .5])
        self.assertFalse(fused['closing'])
        self.assertFalse(fused['closed'])
        self.assertAlmostEqual(fused['openness'], .6 * (.17 / .3) + .4, places=2)
        # 홍채 값이 없으면 같은 EAR은 감기 시작이다
        self.assertTrue(warm(.3, iris=.5).update([.17, .17])['closing'])
        # 흔들리는 EAR(0.18~0.27) 열 프레임 동안에도 열림은 0.7 위에서 안정적이다
        jitter = warm(.3, iris=.5)
        for value in [.2, .24, .19, .27, .21, .18, .25, .2, .23, .19]:
            state = jitter.update([value, value], lid_to_iris=[.5, .5])
            self.assertGreater(state['openness'], .7)
            self.assertFalse(state['closing'] or state['closed'])

    def test_real_blink_drops_both_ear_and_iris_ratio(self):
        eyes = warm(.3, iris=.5)
        state = eyes.update([.1, .1], lid_to_iris=[.12, .12])
        self.assertTrue(state['closed'])
        self.assertAlmostEqual(state['openness'], .6 * (.1 / .3) + .4 * (.12 / .5), places=2)
        self.assertFalse(eyes.update([.3, .3], lid_to_iris=[.5, .5])['closed'])

    def test_missing_or_invalid_iris_falls_back_to_ear_only(self):
        for bad in (None, [math.nan, .5], [-1, .5], [0, .5], [.5], [.5, .5, .5], "ab", [None, .5]):
            eyes = warm(.3, iris=.5)
            state = eyes.update([.17, .17], lid_to_iris=bad)
            self.assertTrue(state['closing'], bad)
            self.assertAlmostEqual(state['openness'], .17 / .3, places=2)

    def test_iris_ignored_until_it_has_its_own_baseline(self):
        eyes = warm(.3)   # 홍채 값 없이 준비됨
        state = eyes.update([.17, .17], lid_to_iris=[.5, .5])
        self.assertAlmostEqual(state['openness'], .17 / .3, places=2)
        self.assertEqual([len(s) for s in eyes.iris_samples], [0, 0])

    def test_iris_baseline_is_learned_while_stably_open(self):
        eyes = warm(.3)
        for _ in range(40): eyes.update([.3, .3], lid_to_iris=[.5, .5])
        self.assertGreaterEqual(min(len(s) for s in eyes.iris_samples), 12)
        state = eyes.update([.17, .17], lid_to_iris=[.5, .5])
        self.assertFalse(state['closing'])


class BlinkTransientTests(unittest.TestCase):
    def squint(self, mode):
        eyes = warm(.3)
        states = []
        for k in range(1, 41):       # 열림 1.0 → 0.52로 천천히(프레임당 0.012)
            states.append(eyes.update([.3 * (1 - .012 * k)] * 2, click_mode=mode))
        return eyes, states

    def test_sustained_gentle_squint_is_not_closing_in_mouth_mode(self):
        eyes, states = self.squint("mouth")
        self.assertLess(states[-1]['openness'], .58)
        self.assertGreater(states[-1]['openness'], .48)
        for state in states:
            self.assertFalse(state['closing'])
            self.assertFalse(state['closed'])
            self.assertFalse(state['blinkTransient'])
        # 그 상태에서 실제로 감으면 바로 감음
        self.assertTrue(eyes.update([.1, .1])['closed'])

    def test_default_click_mode_is_mouth(self):
        eyes = warm(.3)
        for k in range(1, 41): state = eyes.update([.3 * (1 - .012 * k)] * 2)
        self.assertFalse(state['closing'])

    def test_same_squint_is_closing_in_eyes_mode(self):
        eyes, states = self.squint("eyes")
        self.assertTrue(states[-1]['closing'])
        self.assertFalse(any(s['closed'] for s in states))
        self.assertFalse(states[0]['closing'])
        self.assertFalse(states[-1]['blinkTransient'])

    def test_sharp_blink_onset_is_transient_and_closing(self):
        eyes = warm(.3)
        state = eyes.update([.17, .17])
        self.assertTrue(state['blinkTransient'])
        self.assertTrue(state['closing'])
        self.assertFalse(state['closed'])
        self.assertTrue(eyes.update([.17, .17])['closing'])

    def test_blink_that_stays_narrow_stops_blocking_in_mouth_mode_only(self):
        mouth, eyes_mode = warm(.3), warm(.3)
        mouth.update([.17, .17]); eyes_mode.update([.17, .17], click_mode="eyes")
        for _ in range(30):
            mouth_state = mouth.update([.17, .17])
            eyes_state = eyes_mode.update([.17, .17], click_mode="eyes")
        self.assertFalse(mouth_state['closing'])
        self.assertFalse(mouth_state['blinkTransient'])
        self.assertFalse(mouth_state['closed'])
        self.assertTrue(eyes_state['closing'])
        self.assertFalse(eyes_state['closed'])

    def test_closed_is_always_closing_even_after_transient_ends(self):
        eyes = warm(.3)
        for _ in range(60):
            state = eyes.update([.1, .1])
            self.assertTrue(state['closing'])
            self.assertTrue(state['closed'])
        self.assertFalse(state['blinkTransient'])
        self.assertFalse(eyes.update([.3, .3])['closing'])

    def test_blink_recovery_keeps_closing_until_open_again(self):
        eyes = warm(.3)
        eyes.update([.17, .17]); eyes.update([.1, .1])
        self.assertTrue(eyes.update([.15, .15])['closing'])
        self.assertTrue(eyes.update([.18, .18])['closed'])
        self.assertFalse(eyes.update([.3, .3])['closing'])

    def test_lost_resets_velocity_and_transient(self):
        eyes = warm(.3)
        self.assertTrue(eyes.update([.17, .17])['blinkTransient'])
        eyes.lost()
        self.assertEqual((eyes.velocity, eyes.transient, eyes.prev_openness), (0.0, 0, None))
        # 얼굴을 다시 찾은 첫 프레임이 이미 좁아 보여도 급강하로 오해하지 않는다
        state = eyes.update([.17, .17])
        self.assertFalse(state['blinkTransient'])
        self.assertFalse(state['closing'])
        self.assertTrue(state['eyesReady'])

    def test_unknown_click_mode_behaves_like_mouth(self):
        eyes = warm(.3)
        for k in range(1, 41): state = eyes.update([.3 * (1 - .012 * k)] * 2, click_mode="other")
        self.assertFalse(state['closing'])

    def test_payload_types(self):
        state = warm(.3).update([.3, .3])
        self.assertIs(type(state['smallEye']), bool)
        self.assertIs(type(state['blinkTransient']), bool)
        self.assertIs(type(state['closing']), bool)
        self.assertFalse(EyeState().update([.3, .3])['blinkTransient'])


class SmallEyeClosedFloorTests(unittest.TestCase):
    """작은 눈이 깜빡인 뒤 아래를 볼 때의 오탐과 사람 교체 시 기준선 초기화(W-REV 지적 2·3)."""

    def small_eyes_after_blinks(self, blinks=4):
        eyes = warm(.12)                       # 열린 EAR 0.12: 작은 눈
        for _ in range(blinks):
            for value in (.09, .05, .03, .03, .05, .07, .08, .10, .12, .12, .12):
                eyes.update([value, value], click_mode="mouth")
            for _ in range(8): eyes.update([.12, .12], click_mode="mouth")
        self.assertTrue(eyes.small_eye)
        self.assertIsNotNone(eyes.closed_floor[0])
        return eyes

    def test_looking_down_after_blinks_is_not_closing_for_small_eyes(self):
        eyes = self.small_eyes_after_blinks()
        for k in range(150):
            value = .075 + .01 * (k % 2)      # 아래 보기 EAR 0.075~0.085(뜬 눈의 0.62~0.71배)
            state = eyes.update([value, value], gaze_pitch=.3, click_mode="mouth")
            self.assertFalse(state['closing'], k)
            self.assertFalse(state['closed'], k)

    def test_frontal_blink_contrast_survives_after_floor_is_learned(self):
        eyes = self.small_eyes_after_blinks()
        # 정면: 보정이 그대로라 0.08(뜬 눈의 0.67배, 보정이 없으면 '감는 중'이 아님)도 감는 중으로 잡힌다
        self.assertTrue(eyes.update([.08, .08], click_mode="eyes")['closing'])
        self.assertTrue(eyes.update([.03, .03], click_mode="mouth")['closed'])   # 진짜 감음은 mouth 모드에서도 잠긴다

    def test_reopening_hysteresis_frames_do_not_raise_closed_floor(self):
        eyes = warm(.12)
        for _ in range(3): eyes.update([.12, .12])
        for value in (.05, .03, .03):
            eyes.update([value, value])
        self.assertTrue(eyes.closed)
        before = list(eyes.closed_floor)
        # 닫힘(0.48)과 다시 뜸(0.62) 사이: 0.065/0.12 = 0.54. 아직 closed지만 감은 프레임이 아니다
        for _ in range(5):
            self.assertTrue(eyes.update([.065, .065])['closed'])
        self.assertEqual(eyes.closed_floor, before)

    def test_slow_downward_droop_alone_does_not_latch_closed_in_mouth_mode(self):
        eyes = self.small_eyes_after_blinks()
        # 깜빡임 시작 없이 천천히 0.07(뜬 눈의 0.58배)까지: 감은 EAR 보정으로는 문턱 아래지만 원래 비율은 위
        for k in range(30):
            value = .12 - .0017 * k
            state = eyes.update([value, value], gaze_pitch=0.0, click_mode="mouth")
            self.assertFalse(state['closed'], k)

    def test_reset_forgets_previous_person_baseline(self):
        eyes = warm(.3, iris=.5)
        eyes.update([.1, .1])
        self.assertTrue(eyes.closed)
        eyes.reset()
        self.assertEqual(eyes.closed_floor, [None, None])
        self.assertEqual([len(s) for s in (*eyes.samples, *eyes.iris_samples)], [0, 0, 0, 0])
        self.assertFalse(eyes.closed)
        self.assertEqual((eyes.velocity, eyes.transient), (0.0, 0))

    def test_smaller_eyed_next_person_relearns_baseline_after_reset(self):
        eyes = warm(.30)                       # 사람 A
        eyes.reset()
        states = [eyes.update([.11, .11]) for _ in range(30)]   # 사람 B: EAR 0.11
        self.assertTrue(states[-1]['eyesReady'])
        for state in states:
            self.assertFalse(state['closed'])
            self.assertFalse(state['closing'])
        self.assertTrue(eyes.update([.03, .03])['closed'])      # 새 기준선에서 진짜 감음은 잡힌다

    def test_without_reset_previous_baseline_locks_out_smaller_eyes(self):
        eyes = warm(.30)
        self.assertTrue(eyes.update([.11, .11])['closed'])      # 이전 사람 기준선(0.30)에서는 영원히 감음처럼 보인다


class MouthStateTests(unittest.TestCase):
    def test_values_between_thresholds_keep_the_previous_state(self):
        mouth = MouthState()
        self.assertFalse(mouth.update(.16)['mouthOpen'])  # 다문 상태에서 0.16 → 그대로 다뭄
        self.assertTrue(mouth.update(.22)['mouthOpen'])   # 0.20 초과 → 벌림
        self.assertTrue(mouth.update(.16)['mouthOpen'])   # 벌린 상태에서 0.16 → 그대로 벌림
        self.assertFalse(mouth.update(.10)['mouthOpen'])  # 0.12 미만 → 다뭄

    def test_ratio_uses_inner_lips_over_mouth_corners(self):
        points = [(0, 0)] * 468
        points[13], points[14], points[61], points[291] = (50, 100), (50, 120), (0, 110), (100, 110)
        self.assertAlmostEqual(mouth_ratio(points), .2)
