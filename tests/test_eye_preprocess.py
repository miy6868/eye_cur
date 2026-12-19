import math
import unittest

import numpy as np

from backend.eye_preprocess import (
    eye_quality_metrics,
    lid_to_iris_ratio,
    multi_point_ear,
    yaw_compensated_ear,
    yaw_eye_weights,
)

LEFT_PAIRS = ((160, 144), (159, 145), (158, 153))
RIGHT_PAIRS = ((385, 380), (386, 374), (387, 373))


def put_eye(points, corners, pairs, x0, y, width, heights):
    """눈 하나를 만든다: 구석 두 점은 x0 ~ x0+width(영상 +x 방향 a→b), 세로 쌍 3개는 앞·가운데·뒤"""
    points[corners[0]] = [x0, y]
    points[corners[1]] = [x0 + width, y]
    for (upper, lower), fraction, h in zip(pairs, (0.3, 0.5, 0.7), heights):
        x = x0 + width * fraction
        points[upper] = [x, y - h / 2]
        points[lower] = [x, y + h / 2]


def put_iris(points, center_id, center, diameter):
    """홍채 중심 + 둘레 4점(오른쪽·위·왼쪽·아래)"""
    r = diameter / 2
    points[center_id] = center
    for offset, (dx, dy) in zip(range(1, 5), ((r, 0), (0, -r), (-r, 0), (0, r))):
        points[center_id + offset] = [center[0] + dx, center[1] + dy]


def make_face(count=478, width=40.0, heights=(4.0, 4.0, 4.0), gap=40.0, x0=100.0, y=200.0,
              iris=((1.0, 2.0), (1.0, 2.0)), diameters=(16.0, 16.0), swap_iris=False,
              left_width=None, right_width=None):
    """왼쪽 눈 x0..x0+width, 오른쪽 눈은 gap만큼 떨어진 곳. iris는 눈마다 (가로, 세로) px 오프셋.
    swap_iris=True면 468 클러스터를 오른쪽 눈에, 473 클러스터를 왼쪽 눈에 둔다"""
    points = np.zeros((count, 2))
    lw = width if left_width is None else left_width
    rw = width if right_width is None else right_width
    put_eye(points, (33, 133), LEFT_PAIRS, x0, y, lw, heights)
    rx = x0 + lw + gap
    put_eye(points, (362, 263), RIGHT_PAIRS, rx, y, rw, heights)
    if count >= 478:
        centers = [(x0 + lw / 2 + iris[0][0], y + iris[0][1]), (rx + rw / 2 + iris[1][0], y + iris[1][1])]
        order = (1, 0) if swap_iris else (0, 1)
        put_iris(points, 468, centers[order[0]], diameters[order[0]])
        put_iris(points, 473, centers[order[1]], diameters[order[1]])
    return points


def foreshorten(points, factor):
    """고개를 돌려 가로가 factor배로 줄어든 영상을 흉내: 눈 구석·눈꺼풀·홍채의 x를 같은 비율로 줄인다.
    각 눈을 자기 눈 가운데 기준으로 줄여서 눈 너비만 변하고 높이는 그대로가 되게 한다"""
    out = points.copy()
    for ids in (list(LEFT_PAIRS[0] + LEFT_PAIRS[1] + LEFT_PAIRS[2]) + [33, 133],
                list(RIGHT_PAIRS[0] + RIGHT_PAIRS[1] + RIGHT_PAIRS[2]) + [362, 263]):
        mid = out[[33, 133] if 33 in ids else [362, 263]][:, 0].mean()
        out[ids, 0] = mid + (out[ids, 0] - mid) * factor
    return out


class MultiPointEarTests(unittest.TestCase):
    def test_ear_matches_exact_geometry_for_both_eyes(self):
        heights = (6.0, 8.0, 7.0)
        points = make_face(width=40.0, heights=heights)
        expected = sum(heights) / (3 * 40.0)
        for eye in ("left", 0, np.int64(0)):
            self.assertAlmostEqual(multi_point_ear(points, eye), expected, places=12)
        for eye in ("right", 1, np.int64(1)):
            self.assertAlmostEqual(multi_point_ear(points, eye), expected, places=12)

    def test_each_eye_uses_its_own_landmarks(self):
        points = make_face(width=40.0)
        put_eye(points, (33, 133), LEFT_PAIRS, 100.0, 200.0, 40.0, (10.0, 10.0, 10.0))
        put_eye(points, (362, 263), RIGHT_PAIRS, 180.0, 200.0, 40.0, (4.0, 4.0, 4.0))
        self.assertAlmostEqual(multi_point_ear(points, "left"), 0.25)
        self.assertAlmostEqual(multi_point_ear(points, "right"), 0.10)

    def test_accepts_lists_tuples_and_xyz_arrays(self):
        points = make_face()
        expected = multi_point_ear(points, "left")
        self.assertAlmostEqual(multi_point_ear(points.tolist(), "left"), expected)
        self.assertAlmostEqual(multi_point_ear(tuple(map(tuple, points)), "left"), expected)
        xyz = np.hstack([points, np.full((len(points), 1), 7.0)])
        self.assertAlmostEqual(multi_point_ear(xyz, "left"), expected)

    def test_468_points_are_enough_for_ear(self):
        points = make_face(count=468, heights=(5.0, 5.0, 5.0))
        self.assertAlmostEqual(multi_point_ear(points, 0), 5.0 / 40.0)
        self.assertAlmostEqual(multi_point_ear(points, 1), 5.0 / 40.0)

    def test_input_is_not_modified(self):
        points = make_face()
        before = points.copy()
        eye_quality_metrics(points, 20.0, 5.0)
        np.testing.assert_array_equal(points, before)

    def test_invalid_eye_raises_value_error(self):
        points = make_face()
        for eye in ("both", "", 2, -1, None, 1.5, True, False, [0]):
            with self.subTest(eye=eye):
                with self.assertRaises(ValueError):
                    multi_point_ear(points, eye)

    def test_degenerate_inputs_return_zero(self):
        good = make_face()
        zero_width = good.copy(); zero_width[133] = zero_width[33]
        near_zero = good.copy(); near_zero[133] = near_zero[33] + [1e-9, 0]
        nan_point = good.copy(); nan_point[159] = [np.nan, 1.0]
        inf_point = good.copy(); inf_point[145] = [np.inf, 1.0]
        for name, points in (("zero", zero_width), ("near", near_zero), ("nan", nan_point),
                             ("inf", inf_point), ("short", good[:100]), ("empty", []),
                             ("empty array", np.zeros((0, 2))), ("1d", np.zeros(10)),
                             ("one column", np.zeros((478, 1))), ("none", None),
                             ("ragged", [[1, 2], [3]]), ("text", "abc")):
            with self.subTest(case=name):
                self.assertEqual(multi_point_ear(points, "left"), 0.0)
        # 오른쪽 눈의 NaN이 왼쪽 눈 값을 지우지는 않는다
        self.assertGreater(multi_point_ear(inf_point, "right"), 0.0)


class LidToIrisTests(unittest.TestCase):
    def test_ratio_is_mean_opening_over_iris_diameter(self):
        points = make_face(heights=(6.0, 8.0, 7.0), diameters=(16.0, 12.0))
        ratios = lid_to_iris_ratio(points)
        self.assertAlmostEqual(ratios[0], 7.0 / 16.0, places=12)
        self.assertAlmostEqual(ratios[1], 7.0 / 12.0, places=12)

    def test_diameter_estimators_agree_for_a_circle(self):
        # 원이면 (가로 지름 + 세로 지름) / 2 와 2 · 평균(둘레~중심 거리)가 같다
        points = make_face(diameters=(14.0, 14.0))
        ring = points[[469, 470, 471, 472]]
        center = points[468]
        by_chords = (np.linalg.norm(ring[0] - ring[2]) + np.linalg.norm(ring[1] - ring[3])) / 2
        by_radius = 2 * np.mean(np.linalg.norm(ring - center, axis=1))
        self.assertAlmostEqual(by_chords, by_radius)
        self.assertAlmostEqual(by_chords, 14.0)
        # 그래서 비율은 열림 / 14
        self.assertAlmostEqual(lid_to_iris_ratio(points)[0], 4.0 / 14.0)

    def test_ratio_survives_horizontal_foreshortening_better_than_width_ear(self):
        # 홍채 지름 기준 비율은 가로 단축이 없는 세로 열림 / 세로 지름이라 yaw에 둔감하다
        points = make_face(heights=(4.0, 4.0, 4.0))
        squeezed = points.copy()
        for center in (468, 473):
            squeezed[center:center + 5, 0] = squeezed[center, 0] + (squeezed[center:center + 5, 0] - squeezed[center, 0]) * 0.8
        # 홍채 가로 지름만 줄었어도 평균 지름이라 비율 변화는 10% 안팎
        before = lid_to_iris_ratio(points)[0]
        after = lid_to_iris_ratio(squeezed)[0]
        self.assertLess(abs(after / before - 1.0), 0.12)

    def test_small_narrow_eye_has_valid_ratio(self):
        points = make_face(width=38.0, heights=(3.0, 4.0, 3.0), diameters=(15.0, 15.0))
        ratios = lid_to_iris_ratio(points)
        for ratio in ratios:
            self.assertAlmostEqual(ratio, (10.0 / 3) / 15.0)
            self.assertTrue(0.1 < ratio < 0.5)

    def test_returns_none_without_iris_points(self):
        self.assertIsNone(lid_to_iris_ratio(make_face(count=468)))

    def test_both_iris_cluster_orderings_give_identical_results(self):
        kwargs = dict(heights=(5.0, 6.0, 5.0), iris=((3.0, 1.0), (-2.0, 2.0)), diameters=(16.0, 12.0))
        normal = make_face(**kwargs)
        swapped = make_face(swap_iris=True, **kwargs)
        # 클러스터 번호가 정말 바뀌었는지 확인
        self.assertFalse(np.allclose(normal[468], swapped[468]))
        np.testing.assert_allclose(lid_to_iris_ratio(swapped), lid_to_iris_ratio(normal))
        a = eye_quality_metrics(normal)
        b = eye_quality_metrics(swapped)
        np.testing.assert_allclose(a["iris3dOffset"], b["iris3dOffset"])
        np.testing.assert_allclose(a["lidToIris"], b["lidToIris"])
        self.assertAlmostEqual(a["eyeQuality"], b["eyeQuality"])
        # 왼쪽 눈 지름 16, 오른쪽 12로 짝이 맞았는지
        self.assertAlmostEqual(lid_to_iris_ratio(swapped)[0], (16.0 / 3) / 16.0)
        self.assertAlmostEqual(lid_to_iris_ratio(swapped)[1], (16.0 / 3) / 12.0)

    def test_degenerate_inputs_return_none(self):
        good = make_face()
        nan_iris = good.copy(); nan_iris[470] = [np.nan, np.nan]
        inf_corner = good.copy(); inf_corner[133] = [np.inf, 200.0]
        flat_iris = good.copy(); flat_iris[469:473] = flat_iris[468]
        flat_one = good.copy(); flat_one[474:478] = flat_one[473]
        zero_width = good.copy(); zero_width[133] = zero_width[33]
        for name, points in (("nan", nan_iris), ("inf", inf_corner), ("flat iris", flat_iris),
                             ("one flat iris", flat_one), ("zero width", zero_width),
                             ("short", good[:477]), ("empty", []), ("none", None),
                             ("1d", np.zeros(500))):
            with self.subTest(case=name):
                self.assertIsNone(lid_to_iris_ratio(points))


class YawWeightTests(unittest.TestCase):
    def test_equal_weights_inside_free_zone(self):
        for yaw in (0.0, 5.0, -5.0, 15.0, -15.0):
            self.assertEqual(yaw_eye_weights(yaw), [1.0, 1.0])

    def test_sign_convention_reduces_the_far_eye(self):
        left, right = yaw_eye_weights(-35.0)
        self.assertLess(left, 1.0)
        self.assertEqual(right, 1.0)
        left, right = yaw_eye_weights(35.0)
        self.assertEqual(left, 1.0)
        self.assertLess(right, 1.0)
        # 좌우 대칭
        self.assertAlmostEqual(yaw_eye_weights(-35.0)[0], yaw_eye_weights(35.0)[1])

    def test_weights_clamp_at_quarter(self):
        for yaw in (40.0, 50.0, 90.0, 400.0):
            self.assertAlmostEqual(yaw_eye_weights(yaw)[1], 0.25)
            self.assertAlmostEqual(yaw_eye_weights(-yaw)[0], 0.25)

    def test_weights_decrease_monotonically_and_smoothly(self):
        values = [yaw_eye_weights(y)[1] for y in np.arange(15, 41, 1.0)]
        self.assertTrue(all(a >= b for a, b in zip(values, values[1:])))
        self.assertTrue(all(0.25 <= v <= 1.0 for v in values))
        # 구간 중간(27.5°)은 smoothstep이라 정확히 0.625
        self.assertAlmostEqual(yaw_eye_weights(27.5)[1], 0.625)

    def test_non_finite_or_bad_input_is_balanced(self):
        for value in (float("nan"), float("inf"), float("-inf"), None, "x"):
            self.assertEqual(yaw_eye_weights(value), [1.0, 1.0])

    def test_matches_tracker_head_yaw_sign_convention(self):
        # tracker.face_warp: rvec = [0, +t, 0] → headYaw = -t (도). 이때 FACE_3D의 영상 왼쪽 눈(X<0)이
        # 카메라에서 멀어진다. 회전 행렬을 손으로 풀어서 같은 결론이 나오는지 확인한다
        t = 0.6
        rotation = np.array([[math.cos(t), 0, math.sin(t)], [0, 1, 0], [-math.sin(t), 0, math.cos(t)]])
        face_dir = -rotation[:, 2]
        head_yaw = math.degrees(math.atan2(face_dir[0], -face_dir[2]))
        self.assertLess(head_yaw, 0)
        left_eye = np.array([-46.509499, -38.327095, 36.416004])  # FACE_3D 행 0 (눈 구석 33)
        right_eye = np.array([44.737587, -34.107872, 36.732437])  # FACE_3D 행 3 (눈 구석 263)
        depth_left = (rotation @ left_eye)[2]
        depth_right = (rotation @ right_eye)[2]
        self.assertGreater(depth_left, depth_right)  # 왼쪽 눈이 더 멀다
        weights = yaw_eye_weights(head_yaw)
        self.assertLess(weights[0], weights[1])


class YawCompensatedEarTests(unittest.TestCase):
    def test_zero_yaw_returns_raw_ears_exactly(self):
        points = make_face(heights=(5.0, 6.0, 7.0))
        raw = [multi_point_ear(points, "left"), multi_point_ear(points, "right")]
        self.assertEqual(yaw_compensated_ear(points), raw)
        self.assertEqual(yaw_compensated_ear(points, 0.0), raw)

    def test_foreshortening_is_undone_at_both_yaw_signs(self):
        true_points = make_face(heights=(4.0, 5.0, 4.0))
        true_ear = [multi_point_ear(true_points, "left"), multi_point_ear(true_points, "right")]
        for yaw in (35.0, -35.0):
            squeezed = foreshorten(true_points, math.cos(math.radians(yaw)))
            raw = [multi_point_ear(squeezed, "left"), multi_point_ear(squeezed, "right")]
            # 돌리면 너비가 줄어서 raw EAR은 오히려 커 보인다
            self.assertGreater(raw[0], true_ear[0] * 1.15)
            compensated = yaw_compensated_ear(squeezed, yaw)
            np.testing.assert_allclose(compensated, true_ear, rtol=1e-9)

    def test_correction_is_clamped_for_extreme_yaw(self):
        points = make_face()
        raw = multi_point_ear(points, "left")
        for yaw in (60.0, -60.0, 80.0, 179.0):
            self.assertAlmostEqual(yaw_compensated_ear(points, yaw)[0], raw * 0.72)
        # 43°는 아직 cos(43°) = 0.731 > 0.72 라 클램프 전
        self.assertAlmostEqual(yaw_compensated_ear(points, 43.0)[0], raw * math.cos(math.radians(43.0)))

    def test_non_finite_yaw_is_treated_as_zero(self):
        points = make_face()
        raw = yaw_compensated_ear(points, 0.0)
        for yaw in (float("nan"), float("inf"), None, "bad"):
            self.assertEqual(yaw_compensated_ear(points, yaw), raw)

    def test_degenerate_points_give_zero_pair(self):
        self.assertEqual(yaw_compensated_ear([], 30.0), [0.0, 0.0])
        self.assertEqual(yaw_compensated_ear(np.full((478, 2), np.nan), 30.0), [0.0, 0.0])


class EyeQualityTests(unittest.TestCase):
    KEYS = {"earPairs", "lidToIris", "eyeWeights", "eyeQuality", "iris3dOffset"}

    def test_payload_keys_and_types(self):
        metrics = eye_quality_metrics(make_face(), 3.0, -2.0)
        self.assertEqual(set(metrics), self.KEYS)
        self.assertEqual(len(metrics["earPairs"]), 2)
        self.assertEqual(len(metrics["lidToIris"]), 2)
        self.assertEqual(len(metrics["eyeWeights"]), 2)
        self.assertEqual(len(metrics["iris3dOffset"]), 2)
        self.assertTrue(0.0 <= metrics["eyeQuality"] <= 1.0)
        self.assertIsInstance(metrics["eyeQuality"], float)

    def test_small_narrow_eyes_keep_high_quality(self):
        # 눈 너비 35~45px, 열림 3~6px → EAR 약 0.07~0.17. 작은 눈이라고 깎으면 안 된다
        for width, height in ((35.0, 3.0), (38.0, 4.0), (40.0, 4.0), (42.0, 5.0), (45.0, 6.0)):
            with self.subTest(width=width, height=height):
                points = make_face(width=width, heights=(height,) * 3, diameters=(width * 0.4,) * 2)
                metrics = eye_quality_metrics(points)
                ear = height / width
                self.assertTrue(0.07 < ear < 0.14)
                np.testing.assert_allclose(metrics["earPairs"], [ear, ear])
                self.assertGreaterEqual(metrics["eyeQuality"], 0.7)
                self.assertGreaterEqual(metrics["eyeQuality"], 0.9)
                self.assertIsNotNone(metrics["lidToIris"])

    def test_small_eyes_are_not_much_worse_than_large_eyes(self):
        small = eye_quality_metrics(make_face(heights=(4.0,) * 3))["eyeQuality"]
        large = eye_quality_metrics(make_face(heights=(12.0,) * 3, diameters=(16.0, 16.0)))["eyeQuality"]
        self.assertLess(abs(large - small), 0.1)

    def test_fallback_468_points(self):
        metrics = eye_quality_metrics(make_face(count=468, heights=(4.0,) * 3), 10.0, 5.0)
        self.assertIsNone(metrics["lidToIris"])
        self.assertIsNone(metrics["iris3dOffset"])
        # yaw 10°이므로 raw EAR 0.1에 cos(10°) 보정이 곱해진다
        expected = 0.1 * math.cos(math.radians(10.0))
        np.testing.assert_allclose(metrics["earPairs"], [expected, expected], atol=1e-12)
        self.assertEqual(metrics["eyeWeights"], [1.0, 1.0])
        self.assertGreaterEqual(metrics["eyeQuality"], 0.7)
        self.assertLessEqual(metrics["eyeQuality"], 1.0)

    def test_quality_drops_for_extreme_pose_but_stays_in_range(self):
        points = make_face()
        frontal = eye_quality_metrics(points, 0.0, 0.0)["eyeQuality"]
        turned = eye_quality_metrics(points, 60.0, 0.0)["eyeQuality"]
        nodding = eye_quality_metrics(points, 0.0, 50.0)["eyeQuality"]
        both = eye_quality_metrics(points, -70.0, 60.0)["eyeQuality"]
        self.assertGreater(frontal, turned)
        self.assertGreater(frontal, nodding)
        self.assertGreater(turned, both)
        for value in (frontal, turned, nodding, both):
            self.assertTrue(0.0 <= value <= 1.0)
        # 약한 돌림(±15° 이내)은 거의 영향이 없다
        self.assertAlmostEqual(eye_quality_metrics(points, 12.0, 8.0)["eyeQuality"], frontal)

    def test_tiny_or_degenerate_eyes_get_low_quality(self):
        tiny = eye_quality_metrics(make_face(width=5.0, heights=(1.0,) * 3, diameters=(2.0, 2.0)))
        self.assertLess(tiny["eyeQuality"], 0.2)
        zero = make_face(); zero[[133, 263]] = zero[[33, 362]]
        self.assertEqual(eye_quality_metrics(zero)["eyeQuality"], 0.0)

    def test_one_closed_eye_and_one_unusable_eye_lower_quality(self):
        good = eye_quality_metrics(make_face())["eyeQuality"]
        both_closed = eye_quality_metrics(make_face(heights=(0.0,) * 3))["eyeQuality"]
        self.assertLess(both_closed, good)
        self.assertGreater(both_closed, 0.0)
        wink = make_face()
        put_eye(wink, (362, 263), RIGHT_PAIRS, 180.0, 200.0, 40.0, (0.0, 0.0, 0.0))
        self.assertLess(eye_quality_metrics(wink)["eyeQuality"], good)
        one_eye = make_face(); one_eye[362] = [np.nan, np.nan]
        metrics = eye_quality_metrics(one_eye)
        self.assertLess(metrics["eyeQuality"], good)
        self.assertGreater(metrics["eyeQuality"], 0.0)
        self.assertEqual(metrics["earPairs"][1], 0.0)

    def test_iris_outside_eye_lowers_quality(self):
        inside = eye_quality_metrics(make_face())["eyeQuality"]
        outside = eye_quality_metrics(make_face(iris=((30.0, 0.0), (30.0, 0.0))))["eyeQuality"]
        self.assertLess(outside, inside)

    def test_far_eye_asymmetry_is_tolerated_under_yaw(self):
        # 먼 눈이 좁아 보이는 건 돌림의 정상 결과이므로 정면에서의 같은 비대칭보다 덜 깎는다
        points = make_face(left_width=28.0, right_width=40.0)
        frontal = eye_quality_metrics(points, 0.0)["eyeQuality"]
        turned = eye_quality_metrics(points, -35.0)["eyeQuality"]
        symmetric_turned = eye_quality_metrics(make_face(), -35.0)["eyeQuality"]
        self.assertGreater(turned / symmetric_turned, frontal / eye_quality_metrics(make_face(), 0.0)["eyeQuality"])

    def test_degenerate_inputs_are_handled_without_exceptions(self):
        nan_all = np.full((478, 2), np.nan)
        inf_all = np.full((478, 2), np.inf)
        for name, points in (("empty list", []), ("empty array", np.zeros((0, 2))), ("nan", nan_all),
                             ("inf", inf_all), ("zeros", np.zeros((478, 2))), ("none", None),
                             ("1d", np.zeros(20)), ("short", make_face()[:50])):
            for yaw, pitch in ((0.0, 0.0), (float("nan"), float("inf")), (None, "x")):
                with self.subTest(case=name, yaw=yaw):
                    metrics = eye_quality_metrics(points, yaw, pitch)
                    self.assertEqual(set(metrics), self.KEYS)
                    self.assertEqual(metrics["earPairs"], [0.0, 0.0])
                    self.assertIsNone(metrics["lidToIris"])
                    self.assertIsNone(metrics["iris3dOffset"])
                    self.assertEqual(metrics["eyeQuality"], 0.0)
                    self.assertEqual(metrics["eyeWeights"], [1.0, 1.0])

    def test_non_finite_pose_angles_are_treated_as_frontal(self):
        points = make_face()
        frontal = eye_quality_metrics(points, 0.0, 0.0)
        for yaw, pitch in ((float("nan"), 0.0), (0.0, float("inf")), (None, None)):
            self.assertEqual(eye_quality_metrics(points, yaw, pitch), frontal)


class Iris3dOffsetTests(unittest.TestCase):
    def test_offset_matches_tracker_axes_at_frontal_pose(self):
        # tracker 시험(test_iris_offset_is_measured_in_eye_widths)과 같은 상황: 오른쪽 4px, 아래로 2px, 눈 너비 40px
        points = make_face(iris=((4.0, 2.0), (4.0, 2.0)))
        np.testing.assert_allclose(eye_quality_metrics(points)["iris3dOffset"], [0.1, 0.05])

    def test_matches_tracker_iris_offset_function_if_importable(self):
        try:
            from backend.tracker import iris_offset
        except Exception as error:  # mediapipe/cv2가 없는 환경에서는 건너뜀
            self.skipTest(f"tracker import unavailable: {error}")
        points = make_face(iris=((3.0, -1.5), (-2.0, 2.5)))
        np.testing.assert_allclose(eye_quality_metrics(points)["iris3dOffset"], iris_offset(points), atol=1e-4)

    def test_far_eye_is_downweighted_at_plus_and_minus_35_degrees(self):
        # 왼쪽 눈 홍채는 눈 너비의 +0.10, 오른쪽 눈은 +0.30
        points = make_face(iris=((4.0, 0.0), (12.0, 0.0)))
        balanced = eye_quality_metrics(points, 0.0)["iris3dOffset"][0]
        self.assertAlmostEqual(balanced, 0.2)
        stability = 0.5 + 0.5 * math.cos(math.radians(35.0))
        w = yaw_eye_weights(35.0)[1]
        # yaw +35°: 오른쪽 눈이 멀다 → 왼쪽 값(0.1) 쪽으로 끌려간다
        plus = eye_quality_metrics(points, 35.0)["iris3dOffset"][0]
        self.assertAlmostEqual(plus, (0.1 + w * 0.3) / (1 + w) / stability)
        self.assertLess(plus, balanced)
        # yaw -35°: 왼쪽 눈이 멀다 → 오른쪽 값(0.3) 쪽으로 끌려간다
        minus = eye_quality_metrics(points, -35.0)["iris3dOffset"][0]
        self.assertAlmostEqual(minus, (w * 0.1 + 0.3) / (1 + w) / stability)
        self.assertGreater(minus, balanced)

    def test_vertical_component_is_not_cos_scaled_but_is_weighted(self):
        points = make_face(iris=((0.0, 2.0), (0.0, 6.0)))
        gy0 = eye_quality_metrics(points, 0.0)["iris3dOffset"][1]
        self.assertAlmostEqual(gy0, (0.05 + 0.15) / 2)
        w = yaw_eye_weights(35.0)[1]
        gy = eye_quality_metrics(points, 35.0)["iris3dOffset"][1]
        self.assertAlmostEqual(gy, (0.05 + w * 0.15) / (1 + w))

    def test_equal_eyes_only_get_mild_stabilization(self):
        points = make_face(iris=((4.0, 0.0), (4.0, 0.0)))
        gx = eye_quality_metrics(points, 60.0)["iris3dOffset"][0]
        # 가중치가 같아도(둘 다 0.1) 보정 계수는 절반 강도: 0.1 / (0.5 + 0.5 · 0.72)
        self.assertAlmostEqual(gx, 0.1 / (0.5 + 0.5 * 0.72))
        self.assertLess(gx, 0.1 / 0.72)

    def test_returns_none_below_478_points_and_for_degenerate_iris(self):
        self.assertIsNone(eye_quality_metrics(make_face(count=468))["iris3dOffset"])
        flat = make_face(); flat[469:473] = flat[468]
        self.assertIsNone(eye_quality_metrics(flat)["iris3dOffset"])
        nan_iris = make_face(); nan_iris[473] = [np.nan, np.nan]
        self.assertIsNone(eye_quality_metrics(nan_iris)["iris3dOffset"])


if __name__ == "__main__":
    unittest.main()
