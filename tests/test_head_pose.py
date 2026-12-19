import os
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ.setdefault('MPLCONFIGDIR', str(Path(__file__).resolve().parents[1] / '.cache/matplotlib'))
import cv2
import numpy as np

from backend import head_pose
from backend.head_pose import (EYE_DEPTH_OFFSET_MM, FACE_3D_6, FACE_3D_EXT, FACE_IDS_6, FACE_IDS_EXT,
                               HeadPoseEstimator, PersonalFaceModel, PoseSmoother, extended_available,
                               head_angles, huber_loss, pose_quality, refine_pose_irls, solve_head_pose,
                               visibility_weights)
from backend.tracker import FACE_3D, FACE_IDS, face_warp

CAMERA = np.array([[640., 0, 320], [0, 640., 240], [0, 0, 1.]])
ZERO = np.zeros(5)
TVEC = np.array([15., 5., 620.])
HEAD_KEYS = {"headRoll", "headDistance", "headPitch", "headYaw", "normRotation", "faceCenter",
             "eyeCenter", "leftEyeCenter", "rightEyeCenter", "headRotation", "poseQuality", "faceAngle"}


def rotation(yaw=0., pitch=0., roll=0.):
    """headYaw/headPitch/headRoll(도)이 그 값으로 나오는 회전 행렬(tracker 규약: yaw는 y축 회전의 반대 부호)"""
    ry, rx, rz = np.radians(-yaw), np.radians(pitch), np.radians(roll)
    r_y = cv2.Rodrigues(np.array([0, ry, 0.]))[0]
    r_x = cv2.Rodrigues(np.array([rx, 0, 0.]))[0]
    r_z = cv2.Rodrigues(np.array([0, 0, rz]))[0]
    return r_z @ r_x @ r_y


def rotation_error_deg(a, b):
    """두 회전 사이 각도(도). arccos보다 반올림에 덜 민감한 atan2 방식"""
    d = a.T @ b
    v = np.array([d[2, 1] - d[1, 2], d[0, 2] - d[2, 0], d[1, 0] - d[0, 1]]) / 2
    return float(np.degrees(np.arctan2(np.linalg.norm(v), (np.trace(d) - 1) / 2)))


def make_points(rot, tvec=TVEC, model=FACE_3D_EXT, extended=True, size=478):
    """모델 점을 투영해 MediaPipe식 점 배열을 만든다. extended=False면 6점만 채운다(나머지는 0)."""
    projected, _ = cv2.projectPoints(model, cv2.Rodrigues(rot)[0], tvec, CAMERA, ZERO)
    points = np.zeros((size, 2))
    ids = FACE_IDS_EXT if extended else FACE_IDS_6
    points[ids] = projected.reshape(-1, 2)[:len(ids)]
    return points


def true_center(rot, tvec=TVEC, model=FACE_3D_EXT):
    face = (rot @ model[:6].T).T + tvec
    return (face[:4].mean(axis=0) + face[4:].mean(axis=0)) / 2


def head_rotation(head):
    return np.array(head["headRotation"]).reshape(3, 3)


def personal_face(nose_y=1.10, nose_x=0.92, inner_x=0.95):
    """공식 비율에서 코·안쪽 눈 구석이 달라진 가상의 사람(바깥 눈 구석은 그대로)"""
    model = FACE_3D_EXT.copy()
    eye_y = (model[0, 1] + model[3, 1]) / 2
    for i in (4, 5):
        model[i, 1] = eye_y + (model[i, 1] - eye_y) * nose_y
        model[i, 0] *= nose_x
    for i in (1, 2):
        model[i, 0] *= inner_x
    for i in (6, 7, 8, 9):
        model[i, 1] = eye_y + (model[i, 1] - eye_y) * nose_y
    return model


class TemplateTests(unittest.TestCase):
    def test_six_point_template_is_identical_to_tracker(self):
        np.testing.assert_array_equal(FACE_3D_6, FACE_3D)
        self.assertEqual(FACE_IDS_6, FACE_IDS)

    def test_extended_template_keeps_core_points_first_in_order(self):
        self.assertEqual(FACE_IDS_EXT, [33, 133, 362, 263, 98, 327, 168, 6, 1, 10, 234, 454])
        self.assertEqual(FACE_3D_EXT.shape, (12, 3))
        np.testing.assert_array_equal(FACE_3D_EXT[:6], FACE_3D_6)
        self.assertEqual(EYE_DEPTH_OFFSET_MM, 12.0)

    def test_extended_template_is_anatomically_plausible(self):
        pts = dict(zip(FACE_IDS_EXT, FACE_3D_EXT))
        nose_corner_z = pts[98][2]
        # 코끝은 코 구석보다 앞(z 작음), 콧대는 눈 구석보다 앞, 가운데선은 x=0
        self.assertLess(pts[1][2], nose_corner_z - 8)
        self.assertLess(pts[6][2], pts[133][2])
        self.assertLess(pts[168][2], pts[133][2])
        for index in (168, 6, 1, 10):
            self.assertEqual(pts[index][0], 0.0)
        # 위에서 아래로: 이마 < 콧대 < 코끝
        self.assertLess(pts[10][1], pts[168][1])
        self.assertLess(pts[168][1], pts[6][1] + 10)
        self.assertLess(pts[6][1], pts[1][1])
        # 이마는 눈 높이보다 위(y 더 음수)
        self.assertLess(pts[10][1], min(pts[33][1], pts[263][1]) - 30)
        # 관자·광대는 눈 바깥 구석보다 훨씬 넓고 뒤쪽
        for index, side in ((234, -1), (454, 1)):
            self.assertGreaterEqual(abs(pts[index][0]), 70)
            self.assertLessEqual(abs(pts[index][0]), 76)
            self.assertEqual(np.sign(pts[index][0]), side)
            self.assertTrue(78 <= pts[index][2] <= 92)
            self.assertGreater(abs(pts[index][0]), abs(pts[33][0]) + 20)


class SixPointModeTests(unittest.TestCase):
    """점 6개만 채워진 입력(tests/test_normalization.py와 같은 형태)"""

    def fixture(self, rvec):
        rot = cv2.Rodrigues(np.array(rvec, dtype=np.float64))[0]
        return make_points(rot, TVEC, FACE_3D, extended=False, size=468), true_center(rot, TVEC, FACE_3D)

    def test_not_detected_as_extended(self):
        points, _ = self.fixture([0, 0, 0])
        self.assertFalse(extended_available(points))

    def test_official_eye_nose_center_maps_to_crop_center(self):
        for pose in ([0, 0, 0], [.08, -.15, .03], [-.1, .12, -.06]):
            points, center = self.fixture(pose)
            warp, _ = solve_head_pose(points, CAMERA, ZERO)
            uv = CAMERA @ center
            out = warp @ (uv / uv[2])
            np.testing.assert_allclose(out[:2] / out[2], [112, 112], atol=.01)

    def test_head_angles_and_distance_follow_tracker_conventions(self):
        points, center = self.fixture([0, 0, .1])
        head = solve_head_pose(points, CAMERA, ZERO)[1]
        self.assertAlmostEqual(head["headRoll"], 5.7, delta=.1)
        self.assertAlmostEqual(head["headDistance"], np.linalg.norm(center), delta=1)
        self.assertAlmostEqual(solve_head_pose(self.fixture([.1, 0, 0])[0], CAMERA, ZERO)[1]["headPitch"], 5.7, delta=.1)
        self.assertAlmostEqual(solve_head_pose(self.fixture([0, .1, 0])[0], CAMERA, ZERO)[1]["headYaw"], -5.7, delta=.1)

    def test_matches_tracker_face_warp_on_shared_keys(self):
        for pose in ([0, 0, 0], [.08, -.15, .03], [-.1, .12, -.06]):
            points, _ = self.fixture(pose)
            old_warp, old_head = face_warp(points, CAMERA, ZERO)
            new_warp, new_head = solve_head_pose(points, CAMERA, ZERO)
            np.testing.assert_allclose(new_warp, old_warp, rtol=1e-7, atol=1e-7)
            for key in old_head:
                np.testing.assert_allclose(new_head[key], old_head[key], atol=1e-4, err_msg=key)

    def test_head_dictionary_has_all_keys_with_rounding(self):
        points, _ = self.fixture([.05, -.1, .04])
        _, head = solve_head_pose(points, CAMERA, ZERO)
        self.assertEqual(set(head), HEAD_KEYS)
        self.assertEqual(len(head["normRotation"]), 9)
        self.assertEqual(len(head["headRotation"]), 9)
        for key in ("faceCenter", "eyeCenter", "leftEyeCenter", "rightEyeCenter"):
            self.assertEqual(len(head[key]), 3)
            self.assertTrue(all(round(v, 1) == v for v in head[key]), key)
        self.assertEqual(len(head["faceAngle"]), 2)
        self.assertTrue(all(round(v, 2) == v for v in head["faceAngle"]))
        self.assertTrue(0.0 <= head["poseQuality"] <= 1.0)
        self.assertEqual(round(head["poseQuality"], 3), head["poseQuality"])
        self.assertEqual(head["headDistance"], round(head["headDistance"]))
        self.assertEqual(round(head["headYaw"], 1), head["headYaw"])
        # headRotation은 회전 행렬(직교), normRotation의 맨 아래 행은 카메라→얼굴 방향 단위벡터
        rot = head_rotation(head)
        np.testing.assert_allclose(rot @ rot.T, np.eye(3), atol=1e-4)
        np.testing.assert_allclose(np.array(head["normRotation"]).reshape(3, 3)[2],
                                   np.array(head["faceCenter"]) / np.linalg.norm(head["faceCenter"]), atol=2e-3)

    def test_face_angle_is_direction_to_face_center(self):
        points, center = self.fixture([0, 0, 0])
        head = solve_head_pose(points, CAMERA, ZERO)[1]
        self.assertAlmostEqual(head["faceAngle"][0], np.degrees(np.arctan2(center[0], center[2])), places=1)
        self.assertAlmostEqual(head["faceAngle"][1], np.degrees(np.arctan2(center[1], center[2])), places=1)

    def test_mouth_motion_does_not_change_crop(self):
        points, _ = self.fixture([0.02, 0.05, 0])
        before, _ = solve_head_pose(points, CAMERA, ZERO)
        points[[61, 291]] = [[100, 300], [500, 400]]
        np.testing.assert_allclose(solve_head_pose(points, CAMERA, ZERO)[0], before)

    def test_distortion_coefficients_are_undistorted_first(self):
        # 방사 왜곡이 있는 카메라에서 찍힌 점도 같은 자세로 풀린다
        distortion = np.array([-0.2, 0.05, 0, 0, 0])
        rot = rotation(10, -5, 3)
        projected, _ = cv2.projectPoints(FACE_3D_EXT, cv2.Rodrigues(rot)[0], TVEC, CAMERA, distortion)
        points = np.zeros((478, 2))
        points[FACE_IDS_EXT] = projected.reshape(-1, 2)
        head = solve_head_pose(points, CAMERA, distortion)[1]
        self.assertLess(rotation_error_deg(rot, head_rotation(head)), .1)


class ExtendedModeTests(unittest.TestCase):
    def test_detects_populated_extended_landmarks(self):
        rot = rotation(10, 5, 0)
        self.assertTrue(extended_available(make_points(rot)))
        self.assertTrue(extended_available(make_points(rot, size=468)))
        self.assertFalse(extended_available(make_points(rot, extended=False)))
        short = make_points(rot)[:400]
        self.assertFalse(extended_available(short))
        nan = make_points(rot)
        nan[454] = np.nan
        self.assertFalse(extended_available(nan))
        collapsed = make_points(rot)
        collapsed[FACE_IDS_EXT[6:]] = [321., 111.]
        self.assertFalse(extended_available(collapsed))
        partly_zero = make_points(rot)
        partly_zero[234] = 0
        self.assertFalse(extended_available(partly_zero))

    def test_recovers_large_yaw_pitch_roll_without_error(self):
        for yaw in (-35, 0, 35):
            for pitch in (-25, 0, 25):
                for roll in (-25, 0, 25):
                    rot = rotation(yaw, pitch, roll)
                    warp, head = solve_head_pose(make_points(rot), CAMERA, ZERO)
                    label = (yaw, pitch, roll)
                    self.assertLess(rotation_error_deg(rot, head_rotation(head)), .02, label)
                    center = true_center(rot)
                    self.assertAlmostEqual(head["headDistance"], np.linalg.norm(center), delta=1, msg=label)
                    np.testing.assert_allclose(head["faceCenter"], center, atol=.06, err_msg=str(label))
                    self.assertTrue(0.0 <= head["poseQuality"] <= 1.0, label)
                    self.assertGreater(head["poseQuality"], .7, label)
                    uv = CAMERA @ center
                    out = warp @ (uv / uv[2])
                    np.testing.assert_allclose(out[:2] / out[2], [112, 112], atol=.01, err_msg=str(label))

    def test_head_angles_match_requested_angles(self):
        for yaw, pitch, roll in ((30, 0, 0), (-30, 0, 0), (0, 20, 0), (0, -20, 0), (0, 0, 20), (0, 0, -20)):
            head = solve_head_pose(make_points(rotation(yaw, pitch, roll)), CAMERA, ZERO)[1]
            np.testing.assert_allclose([head["headYaw"], head["headPitch"], head["headRoll"]],
                                       [yaw, pitch, roll], atol=.15)
        self.assertEqual(head_angles(np.eye(3)), (0.0, 0.0, 0.0))

    def test_realistic_one_pixel_noise_keeps_pose_accurate(self):
        rng = np.random.default_rng(7)
        for yaw, pitch, roll in ((35, 20, -15), (-35, -20, 15), (0, 0, 0)):
            rot = rotation(yaw, pitch, roll)
            clean = make_points(rot)
            errors = []
            for _ in range(15):
                noisy = clean.copy()
                noisy[FACE_IDS_EXT] += rng.normal(0, 1.0, (12, 2))
                errors.append(rotation_error_deg(rot, head_rotation(solve_head_pose(noisy, CAMERA, ZERO)[1])))
            self.assertLess(np.mean(errors), 2.0, (yaw, pitch, roll))

    def test_visibility_weights_cut_far_side_only_beyond_fifteen_degrees(self):
        base = visibility_weights(0)
        np.testing.assert_array_equal(visibility_weights(15), base)
        np.testing.assert_array_equal(visibility_weights(-10), base)
        left_far = visibility_weights(-35)    # headYaw < 0 → 영상 왼쪽(모델 x < 0)이 멀어진다
        right_far = visibility_weights(35)
        for index in (0, 1, 10):               # 33, 133, 234
            self.assertLess(left_far[index], base[index] * .5)
            self.assertEqual(right_far[index], base[index])
        for index in (2, 3, 11):               # 362, 263, 454
            self.assertLess(right_far[index], base[index] * .5)
            self.assertEqual(left_far[index], base[index])
        # 가운데선·코 점은 건드리지 않는다
        for index in (4, 5, 6, 7, 8, 9):
            self.assertEqual(left_far[index], base[index])
        # 부드럽게 줄어든다: 20, 25, 35도에서 단조 감소하고 0이 되지는 않는다
        series = [visibility_weights(-a)[0] for a in (15, 20, 25, 30, 35, 60)]
        self.assertTrue(all(a >= b for a, b in zip(series, series[1:])))
        self.assertGreater(series[-1], 0.05)
        self.assertEqual(len(visibility_weights(20, 6)), 6)

    def test_far_eye_noise_hurts_less_than_unweighted_pnp(self):
        rng = np.random.default_rng(3)
        for yaw, pitch, roll in ((-35, 10, 0), (35, -10, 10), (30, 25, -25), (-30, -25, 25)):
            rot = rotation(yaw, pitch, roll)
            clean = make_points(rot)
            far_eye = [33, 133] if yaw < 0 else [362, 263]
            ours, plain = [], []
            for _ in range(30):
                noisy = clean.copy()
                noise = rng.normal(0, 10, (2, 2))     # 8~12px 안팎의 큰 흔들림
                noisy[far_eye] += noise
                ours.append(rotation_error_deg(rot, head_rotation(solve_head_pose(noisy, CAMERA, ZERO)[1])))
                image = noisy[FACE_IDS_EXT]
                _, rvec, tvec = cv2.solvePnP(FACE_3D_EXT, image, CAMERA, ZERO, flags=cv2.SOLVEPNP_EPNP)
                _, rvec, tvec = cv2.solvePnP(FACE_3D_EXT, image, CAMERA, ZERO, rvec, tvec, True,
                                             flags=cv2.SOLVEPNP_ITERATIVE)
                plain.append(rotation_error_deg(rot, cv2.Rodrigues(rvec)[0]))
            label = (yaw, pitch, roll)
            self.assertLess(np.mean(ours), .5 * np.mean(plain), label)
            self.assertLess(np.max(ours), 2.5, label)

    def test_irls_never_worsens_loss_and_converges_in_few_iterations(self):
        rng = np.random.default_rng(11)
        rot = rotation(-35, 15, 10)
        points = make_points(rot)
        image = points[FACE_IDS_EXT]
        image[[0, 1]] += [[9, -7], [-8, 6]]         # 멀리 있는 눈 구석이 튄 프레임
        weights = visibility_weights(-35)
        delta = 3.0
        for _ in range(10):
            # 일부러 어긋나게 잡은 시작 자세에서도 손실이 늘지 않고, 10번 안에 끝난다
            rvec0 = cv2.Rodrigues(rot)[0].reshape(3) + rng.normal(0, .04, 3)
            tvec0 = TVEC + rng.normal(0, 10, 3)
            start = huber_loss(head_pose._project(FACE_3D_EXT, cv2.Rodrigues(rvec0)[0], tvec0, CAMERA)[1] - image,
                               weights, delta)
            rvec, tvec, info = refine_pose_irls(FACE_3D_EXT, image, CAMERA, rvec0, tvec0, weights, delta)
            self.assertAlmostEqual(info["loss0"], start, places=6)
            self.assertLessEqual(info["loss"], info["loss0"])
            self.assertLessEqual(info["iterations"], 10)
            self.assertLess(rotation_error_deg(rot, cv2.Rodrigues(rvec)[0]), 2.0)
        # 처음 값이 이미 최적이면 그대로 둔다
        rvec, tvec, info = refine_pose_irls(FACE_3D_EXT, make_points(rot)[FACE_IDS_EXT], CAMERA,
                                            cv2.Rodrigues(rot)[0].reshape(3), TVEC, np.ones(12), delta)
        np.testing.assert_allclose(tvec, TVEC, atol=1e-6)

    def test_broken_extended_points_fall_back_to_core_six(self):
        rot = rotation(12, 6, -4)
        points = make_points(rot)
        points[[168, 6, 1, 10, 234, 454]] = [[10., 400.], [600., 30.], [20., 20.], [300., 450.], [5., 300.], [620., 100.]]
        head = solve_head_pose(points, CAMERA, ZERO)[1]
        self.assertLess(rotation_error_deg(rot, head_rotation(head)), .05)

    def test_pose_quality_is_one_when_clean_frontal_and_drops_with_noise_and_angle(self):
        frontal = solve_head_pose(make_points(rotation()), CAMERA, ZERO)[1]["poseQuality"]
        self.assertGreaterEqual(frontal, .999)
        turned = solve_head_pose(make_points(rotation(35, 0, 0)), CAMERA, ZERO)[1]["poseQuality"]
        self.assertLess(turned, frontal)
        self.assertGreater(turned, .8)
        rng = np.random.default_rng(5)
        noisy = make_points(rotation())
        noisy[FACE_IDS_EXT] += rng.normal(0, 2.5, (12, 2))
        self.assertLess(solve_head_pose(noisy, CAMERA, ZERO)[1]["poseQuality"], frontal - .1)
        # 함수 자체: 단조 감소, 0~1 범위
        self.assertEqual(pose_quality(0, 100, 0, 0), 1.0)
        self.assertGreater(pose_quality(1, 100, 0, 0), pose_quality(4, 100, 0, 0))
        self.assertGreater(pose_quality(0, 100, 20, 0), pose_quality(0, 100, 60, 0))
        self.assertGreater(pose_quality(0, 100, 0, 20), pose_quality(0, 100, 0, 70))
        self.assertTrue(0.0 <= pose_quality(1e6, 100, 90, 90) <= 1.0)


class EyeCenterTests(unittest.TestCase):
    def test_eye_centers_lie_behind_eye_corners_along_head_z(self):
        for yaw, pitch, roll in ((0, 0, 0), (-30, 15, 10), (20, -20, -15), (35, 25, 25)):
            rot = rotation(yaw, pitch, roll)
            head = solve_head_pose(make_points(rot), CAMERA, ZERO)[1]
            corners = (rot @ FACE_3D_EXT[:4].T).T + TVEC
            truth_left = corners[0:2].mean(axis=0) + EYE_DEPTH_OFFSET_MM * rot[:, 2]
            truth_right = corners[2:4].mean(axis=0) + EYE_DEPTH_OFFSET_MM * rot[:, 2]
            label = (yaw, pitch, roll)
            np.testing.assert_allclose(head["leftEyeCenter"], truth_left, atol=.08, err_msg=str(label))
            np.testing.assert_allclose(head["rightEyeCenter"], truth_right, atol=.08, err_msg=str(label))
            np.testing.assert_allclose(head["eyeCenter"], (truth_left + truth_right) / 2, atol=.08,
                                       err_msg=str(label))
            # 눈 구석 네 점 평균에서 정확히 12mm, 방향은 +rotation[:, 2](머리 안쪽)
            offset = np.array(head["eyeCenter"]) - corners.mean(axis=0)
            self.assertAlmostEqual(float(np.linalg.norm(offset)), EYE_DEPTH_OFFSET_MM, delta=.15)
            np.testing.assert_allclose(offset / np.linalg.norm(offset), rot[:, 2], atol=.01)
            # 얼굴이 향하는 방향(-rotation[:, 2])의 반대, 즉 머리 안쪽
            self.assertLess(float(offset @ (-rot[:, 2])), 0)

    def test_frontal_eye_center_is_deeper_than_corners(self):
        head = solve_head_pose(make_points(rotation()), CAMERA, ZERO)[1]
        corners = (FACE_3D_EXT[:4]).mean(axis=0) + TVEC
        self.assertAlmostEqual(head["eyeCenter"][2] - corners[2], EYE_DEPTH_OFFSET_MM, delta=.1)


class PersonalFaceModelTests(unittest.TestCase):
    def feed_frontal_frames(self, truth, estimator, count=250, extended=False, seed=1):
        rng = np.random.default_rng(seed)
        for k in range(count):
            rot = rotation(rng.uniform(-8, 8), rng.uniform(-8, 8), rng.uniform(-10, 10))
            tvec = np.array([rng.uniform(-30, 30), rng.uniform(-20, 20), rng.uniform(550, 700)])
            points = make_points(rot, tvec, truth, extended=extended)
            points[FACE_IDS_6] += rng.normal(0, .3, (6, 2))
            estimator.solve(points, CAMERA, ZERO, stamp_ms=k * 33)

    def test_starts_canonical_and_template_returns_copies(self):
        model = PersonalFaceModel()
        np.testing.assert_array_equal(model.template(), FACE_3D_6)
        np.testing.assert_array_equal(model.template(True), FACE_3D_EXT)
        model.template()[0, 0] = 999
        np.testing.assert_array_equal(model.template(), FACE_3D_6)
        self.assertEqual(model.template().shape, (6, 3))
        self.assertEqual(model.template(extended=True).shape, (12, 3))

    def test_adapts_to_different_face_proportions_within_clamp(self):
        for nose_y, nose_x, inner_x in ((1.10, .92, .95), (.90, 1.08, 1.05)):
            truth = personal_face(nose_y, nose_x, inner_x)
            for extended in (False, True):
                estimator = HeadPoseEstimator(smooth=False)
                self.feed_frontal_frames(truth, estimator, extended=extended)
                model = estimator.model
                self.assertGreater(model.updates, 100)
                # 코 구석 y(눈 높이 기준 거리)와 x가 진짜 얼굴 쪽으로 움직였다
                points = model.template()
                for row in (4, 5):
                    canonical_gap = abs(FACE_3D_6[row, 1] - truth[row, 1])
                    self.assertLess(abs(points[row, 1] - truth[row, 1]), canonical_gap * .6, (extended, row))
                    self.assertLess(abs(points[row, 0] - truth[row, 0]), abs(FACE_3D_6[row, 0] - truth[row, 0]) * .6)
                # 바깥 눈 구석과 z는 그대로: 두 눈 사이 크기(거리 눈금)가 유지된다
                np.testing.assert_array_equal(points[[0, 3]], FACE_3D_6[[0, 3]])
                np.testing.assert_array_equal(points[:, 2], FACE_3D_6[:, 2])
                self.assertEqual(np.linalg.norm(points[0] - points[3]), np.linalg.norm(FACE_3D_6[0] - FACE_3D_6[3]))

    def test_adaptation_is_bounded_to_fifteen_percent(self):
        # 한계를 훌쩍 넘는 얼굴을 오차 검사는 통과했다고 치고 계속 먹여도(reproj_error를 직접 작게 넘김) 템플릿은 ±15%에서 멈춘다
        truth = personal_face(1.5, .6, .6)
        rot = rotation(0, 0, 0)
        image = make_points(rot, TVEC, truth)[FACE_IDS_EXT]
        rvec = cv2.Rodrigues(rot)[0].reshape(3)
        model = PersonalFaceModel()
        for _ in range(400):
            self.assertTrue(model.update(image, CAMERA, ZERO, rvec, TVEC, 0.0, 0.0, .5, 94.0, extended=True))
        reference = np.array([0.0, (FACE_3D_EXT[0, 1] + FACE_3D_EXT[3, 1]) / 2])
        canonical = FACE_3D_EXT[:, :2] - reference
        adapted = model.points[:, :2] - reference
        for row in range(12):
            for axis in (0, 1):
                if abs(canonical[row, axis]) < 1e-9:
                    self.assertEqual(adapted[row, axis], canonical[row, axis], (row, axis))
                    continue
                ratio = adapted[row, axis] / canonical[row, axis]
                self.assertTrue(.85 - 1e-9 <= ratio <= 1.15 + 1e-9, (row, axis, ratio))
        # 한계에 실제로 닿았다(코 구석 y는 +15%, x는 -15%), 바깥 눈 구석·관자는 그대로
        self.assertAlmostEqual(adapted[4, 1] / canonical[4, 1], 1.15, places=6)
        self.assertAlmostEqual(adapted[4, 0] / canonical[4, 0], .85, places=6)
        np.testing.assert_array_equal(model.points[[0, 3, 10, 11]], FACE_3D_EXT[[0, 3, 10, 11]])
        self.assertEqual(model.points[6:10, 0].tolist(), [0.0] * 4)     # 가운데선 점 x는 0 유지
        # 두 눈 사이 크기 불변
        self.assertEqual(np.linalg.norm(model.points[0] - model.points[3]),
                         np.linalg.norm(FACE_3D_EXT[0] - FACE_3D_EXT[3]))

    def test_adapted_template_reduces_error_at_large_yaw(self):
        for nose_y, nose_x, inner_x in ((1.10, .92, .95), (.90, 1.08, 1.05)):
            truth = personal_face(nose_y, nose_x, inner_x)
            for extended in (False, True):
                estimator = HeadPoseEstimator(smooth=False)
                self.feed_frontal_frames(truth, estimator, extended=extended)
                frozen = HeadPoseEstimator(smooth=False, adapt=False, model=estimator.model)
                for yaw in (-35, -30, 30, 35):
                    rot = rotation(yaw, 10, 5)
                    points = make_points(rot, TVEC, truth, extended=extended)
                    canonical = rotation_error_deg(rot, head_rotation(solve_head_pose(points, CAMERA, ZERO)[1]))
                    personal = rotation_error_deg(rot, head_rotation(frozen.solve(points, CAMERA, ZERO)[1]))
                    self.assertLess(personal, .5 * canonical, (nose_y, extended, yaw, canonical, personal))
                    # 눈 바깥 구석 크기가 고정이라 거리 눈금도 유지된다(공식 템플릿보다 정확하고 6% 안)
                    truth_distance = np.linalg.norm(true_center(rot, TVEC, truth))
                    adapted_distance = frozen.solve(points, CAMERA, ZERO)[1]["headDistance"]
                    canonical_distance = solve_head_pose(points, CAMERA, ZERO)[1]["headDistance"]
                    self.assertLess(abs(adapted_distance - truth_distance), abs(canonical_distance - truth_distance))
                    self.assertLess(abs(adapted_distance - truth_distance), .06 * truth_distance)

    def test_ignores_large_angles_and_noisy_frames(self):
        truth = personal_face()
        rot = rotation(0, 0, 0)
        points = make_points(rot, TVEC, truth)
        rvec = cv2.Rodrigues(rot)[0].reshape(3)
        image = points[FACE_IDS_EXT]
        model = PersonalFaceModel()
        common = dict(camera=CAMERA, distortion=ZERO, rvec=rvec, tvec=TVEC, eye_span=94.0, extended=True)
        self.assertFalse(model.update(image, yaw_deg=13.0, pitch_deg=0.0, reproj_error=.5, **common))
        self.assertFalse(model.update(image, yaw_deg=-20.0, pitch_deg=0.0, reproj_error=.5, **common))
        self.assertFalse(model.update(image, yaw_deg=0.0, pitch_deg=16.0, reproj_error=.5, **common))
        self.assertFalse(model.update(image, yaw_deg=0.0, pitch_deg=0.0, reproj_error=94 * .05, **common))
        self.assertFalse(model.update(image[:5], yaw_deg=0.0, pitch_deg=0.0, reproj_error=.5, **common))
        self.assertFalse(model.update(np.full((12, 2), np.nan), yaw_deg=0.0, pitch_deg=0.0, reproj_error=.5, **common))
        self.assertEqual(model.updates, 0)
        np.testing.assert_array_equal(model.template(True), FACE_3D_EXT)
        self.assertTrue(model.update(image, yaw_deg=11.0, pitch_deg=14.0, reproj_error=.5, **common))
        self.assertEqual(model.updates, 1)
        self.assertFalse(np.array_equal(model.template(True), FACE_3D_EXT))
        # 추정기 경유: 고개를 25도 돌린 프레임만 들어오면 템플릿은 그대로다
        estimator = HeadPoseEstimator(smooth=False)
        for k in range(20):
            estimator.solve(make_points(rotation(25, 0, 0), TVEC, truth), CAMERA, ZERO, stamp_ms=k * 33)
        self.assertEqual(estimator.model.updates, 0)

    def test_reset_returns_to_canonical_and_adapt_flag_disables_learning(self):
        truth = personal_face()
        estimator = HeadPoseEstimator(smooth=False, adapt=False)
        self.feed_frontal_frames(truth, estimator, count=30)
        self.assertEqual(estimator.model.updates, 0)
        learner = HeadPoseEstimator(smooth=False)
        self.feed_frontal_frames(truth, learner, count=60)
        self.assertGreater(learner.model.updates, 0)
        learner.reset_tracking()
        self.assertGreater(learner.model.updates, 0)
        learner.reset()
        self.assertEqual(learner.model.updates, 0)
        np.testing.assert_array_equal(learner.model.template(True), FACE_3D_EXT)


class PoseSmootherTests(unittest.TestCase):
    def test_suppresses_fixation_jitter(self):
        rng = np.random.default_rng(2)
        smoother = PoseSmoother()
        base_r, base_t = np.array([.1, -.2, .05]), np.array([10., 5., 600.])
        raw_r, raw_t, out_r, out_t = [], [], [], []
        for k in range(300):
            r = base_r + rng.normal(0, .004, 3)
            t = base_t + rng.normal(0, 1.0, 3)
            sr, st = smoother.update(r, t, stamp_ms=k * 33.3)
            if k >= 60:
                raw_r.append(r - base_r), raw_t.append(t - base_t), out_r.append(sr - base_r), out_t.append(st - base_t)
        self.assertLess(np.std(out_r), .45 * np.std(raw_r))
        self.assertLess(np.std(out_t), .45 * np.std(raw_t))

    def test_follows_step_head_turn_quickly(self):
        smoother = PoseSmoother()
        for k in range(30):
            smoother.update([0, 0, 0], [0, 0, 600], stamp_ms=k * 33.3)
        target = np.array([0, .5, 0])         # 약 29도 휙 돌림
        outputs = [smoother.update(target, [0, 0, 600], stamp_ms=(30 + k) * 33.3)[0] for k in range(6)]
        self.assertGreater(outputs[0][1], .25)            # 첫 프레임에 이미 절반 가까이
        self.assertGreater(outputs[2][1], .45)            # 3프레임(약 0.1초) 안에 90%
        self.assertGreater(outputs[5][1], .49)

    def test_fast_sweep_has_small_lag_but_still_smooth(self):
        smoother = PoseSmoother()
        lags = []
        for k in range(120):
            truth = np.array([0, 1.5 * k / 30, 0])       # 초당 1.5rad(86도/초) 훑기
            out = smoother.update(truth, [0, 0, 600], stamp_ms=k * 1000 / 30)[0]
            if k > 20:
                lags.append(abs(truth[1] - out[1]))
        self.assertLess(max(lags), .06)

    def test_reset_clears_state(self):
        smoother = PoseSmoother()
        for k in range(10):
            smoother.update([.3, 0, 0], [0, 0, 500], stamp_ms=k * 33)
        smoother.reset()
        r, t = smoother.update([-.2, .1, 0], [5, 5, 700], stamp_ms=1000)
        np.testing.assert_array_equal(r, [-.2, .1, 0])
        np.testing.assert_array_equal(t, [5, 5, 700])

    def test_handles_missing_repeated_and_huge_time_gaps(self):
        smoother = PoseSmoother()
        smoother.update([0, 0, 0], [0, 0, 600])
        r, t = smoother.update([.05, 0, 0], [0, 0, 601])                 # stamp 없음: dt = 1/30
        self.assertTrue(np.isfinite(r).all() and 0 < r[0] < .05)
        smoother.update([.05, 0, 0], [0, 0, 601], stamp_ms=1000)
        r, t = smoother.update([.06, 0, 0], [0, 0, 601], stamp_ms=1000)  # 같은 시각: dt <= 0
        self.assertTrue(np.isfinite(r).all() and np.isfinite(t).all())
        r, t = smoother.update([.07, 0, 0], [0, 0, 601], stamp_ms=900)   # 시각이 거꾸로
        self.assertTrue(np.isfinite(r).all() and np.isfinite(t).all())
        r, t = smoother.update([.9, 0, 0], [0, 0, 650], stamp_ms=60000)  # 한참 비었다 옴: 새로 시작
        np.testing.assert_array_equal(r, [.9, 0, 0])
        np.testing.assert_array_equal(t, [0, 0, 650])
        r, t = smoother.update([.9, 0, 0], [0, 0, 650], stamp_ms=60000.0001)   # 0에 가까운 dt도 안전
        self.assertTrue(np.isfinite(r).all() and np.isfinite(t).all())

    def test_keeps_rotation_vector_continuous_near_pi(self):
        smoother = PoseSmoother()
        axis = np.array([0, 1., 0])
        before = axis * (np.pi - .01)
        smoother.update(before, [0, 0, 600], stamp_ms=0)
        # 같은 방향으로 조금 더 돌았는데 OpenCV가 반대 축·π 이하 표현으로 돌려준 경우
        rot = cv2.Rodrigues(axis * (np.pi + .01))[0]
        flipped = cv2.Rodrigues(rot)[0].reshape(3)
        self.assertLess(flipped[1], 0)
        out, _ = smoother.update(flipped, [0, 0, 600], stamp_ms=33)
        self.assertGreater(np.linalg.norm(out), 3.0)
        self.assertLess(rotation_error_deg(cv2.Rodrigues(out)[0], rot), 1.0)

    def test_estimator_smoothing_reduces_head_pose_jitter(self):
        rng = np.random.default_rng(9)
        rot = rotation(5, -3, 2)
        clean = make_points(rot)
        smooth_estimator = HeadPoseEstimator(adapt=False)
        raw_yaw, smooth_yaw = [], []
        for k in range(150):
            noisy = clean.copy()
            noisy[FACE_IDS_EXT] += rng.normal(0, 1.0, (12, 2))
            raw_yaw.append(solve_head_pose(noisy, CAMERA, ZERO)[1]["headYaw"])
            smooth_yaw.append(smooth_estimator.solve(noisy, CAMERA, ZERO, stamp_ms=k * 33.3)[1]["headYaw"])
        self.assertLess(np.std(smooth_yaw[30:]), .6 * np.std(raw_yaw[30:]))
        # 정규화 warp도 부드러운 자세를 따라 얼굴 중심이 크롭 가운데에 온다
        warp, head = smooth_estimator.solve(clean, CAMERA, ZERO, stamp_ms=150 * 33.3)
        uv = CAMERA @ np.array(head["faceCenter"])
        out = warp @ (uv / uv[2])
        np.testing.assert_allclose(out[:2] / out[2], [112, 112], atol=.3)


class QualityGateTests(unittest.TestCase):
    def test_tiny_face_is_rejected(self):
        for extended in (False, True):
            points = make_points(rotation(), extended=extended)
            ids = FACE_IDS_EXT if extended else FACE_IDS_6
            points[ids] = points[ids] * .2        # 눈 너비 약 19px
            with self.assertRaises(ValueError):
                solve_head_pose(points, CAMERA, ZERO)
        points = make_points(rotation(), TVEC, FACE_3D, extended=False, size=468)
        points[FACE_IDS_6] *= .01
        with self.assertRaises(ValueError):
            solve_head_pose(points, CAMERA, ZERO)

    def test_face_inside_one_meter_is_rejected_when_closer_than_100mm(self):
        for extended in (False, True):
            points = make_points(rotation(10, 5, 0), np.array([0., 0., 55.]), extended=extended)
            with self.assertRaises(ValueError):
                solve_head_pose(points, CAMERA, ZERO)

    def test_face_behind_camera_is_rejected(self):
        points = make_points(rotation(), extended=False)
        behind = (np.array([0.1, 0.2, 0.0]), np.array([0., 0., -500.]), np.ones(6), {"iterations": 0})
        with patch.object(head_pose, "_fit_core", return_value=behind):
            with self.assertRaisesRegex(ValueError, "Invalid"):
                solve_head_pose(points, CAMERA, ZERO)

    def test_pnp_failure_is_rejected(self):
        points = make_points(rotation(), extended=False)
        with patch.object(head_pose.cv2, "solvePnP", return_value=(False, None, None)):
            with self.assertRaises(ValueError):
                solve_head_pose(points, CAMERA, ZERO)

    def test_nonfinite_and_extreme_noise_are_rejected(self):
        rng = np.random.default_rng(4)
        points = make_points(rotation(), extended=False)
        points[98] = np.nan
        with self.assertRaises(ValueError):
            solve_head_pose(points, CAMERA, ZERO)
        for extended, sigma in ((False, 30.0), (True, 40.0)):
            noisy = make_points(rotation(10, 0, 0), extended=extended)
            ids = FACE_IDS_EXT if extended else FACE_IDS_6
            noisy[ids] += rng.normal(0, sigma, (len(ids), 2))
            with self.assertRaises(ValueError):
                solve_head_pose(noisy, CAMERA, ZERO)

    def test_moderate_noise_degrades_quality_instead_of_raising(self):
        rng = np.random.default_rng(8)
        clean = make_points(rotation(0, 0, 0), extended=False)
        qualities = []
        for sigma in (0.0, 1.0, 3.0):
            noisy = clean.copy()
            noisy[FACE_IDS_6] += rng.normal(0, sigma, (6, 2))
            qualities.append(solve_head_pose(noisy, CAMERA, ZERO)[1]["poseQuality"])
        self.assertGreaterEqual(qualities[0], .999)
        self.assertTrue(all(0.0 <= q <= 1.0 for q in qualities))
        self.assertLess(qualities[2], qualities[0])
        # 시선 입력으로 쓰는 6점 풀이는 옛 기준(0.08)보다 느슨한 0.18까지 받아들인다
        sloppy = clean.copy()
        sloppy[FACE_IDS_6] += rng.normal(0, 6.0, (6, 2))
        warp, head = solve_head_pose(sloppy, CAMERA, ZERO)
        self.assertTrue(0.0 <= head["poseQuality"] <= 1.0)


if __name__ == '__main__':
    unittest.main()
