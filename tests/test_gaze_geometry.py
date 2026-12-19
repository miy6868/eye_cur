import unittest

import numpy as np

from backend.gaze_geometry import (
    MIN_FORWARD,
    apply_head_kappa,
    denormalize,
    gaze_inputs,
    pitchyaw_to_vector,
    plane_point,
    plane_point_tilted,
    project_pose_gaze,
    vector_to_yaw_pitch,
)


def normalization(center, roll):
    """tracker.face_warp와 같은 방식의 정규화 회전: forward = 얼굴 중심 방향, right = 고개 기울기를 따른 머리 x축."""
    forward = center / np.linalg.norm(center)
    head_x = np.array([np.cos(roll), np.sin(roll), 0.])
    down = np.cross(forward, head_x)
    down /= np.linalg.norm(down)
    right = np.cross(down, forward)
    return np.stack([right, down / np.linalg.norm(down), forward])


def observe(center, target, roll):
    """얼굴 중심 center(mm)가 카메라 평면 위 target(mm)을 볼 때, 모델이 내야 할 정규화 공간 [yaw, pitch]와 정규화 회전."""
    rotation = normalization(center, roll)
    direction = np.array([*target, 0.]) - center
    vector = -direction / np.linalg.norm(direction)  # UniGaze 벡터는 실제 시선의 반대 방향
    return vector_to_yaw_pitch(rotation @ vector), rotation


def rot_x(angle):
    c, s = np.cos(angle), np.sin(angle)
    return np.array([[1., 0., 0.], [0., c, -s], [0., s, c]])


def rot_y(angle):
    c, s = np.cos(angle), np.sin(angle)
    return np.array([[c, 0., s], [0., 1., 0.], [-s, 0., c]])


def rot_z(angle):
    c, s = np.cos(angle), np.sin(angle)
    return np.array([[c, -s, 0.], [s, c, 0.], [0., 0., 1.]])


def head_rotation(yaw, pitch, roll):
    """머리 자세(카메라 기준 열 = 머리 right/down/back 축)의 역: 카메라 → 머리 좌표계 회전(행 = 머리 축)."""
    return (rot_y(yaw) @ rot_x(pitch) @ rot_z(roll)).T


def visual_gaze(rotation, eye, target):
    """눈 eye(카메라 기준 mm)에서 3D 점 target을 볼 때의 머리(정규화) 공간 시선 [yaw, pitch]."""
    direction = np.asarray(target, dtype=float) - np.asarray(eye, dtype=float)
    vector = -direction / np.linalg.norm(direction)  # UniGaze 벡터는 실제 시선의 반대 방향
    return vector_to_yaw_pitch(rotation @ vector)


class GazeGeometryTests(unittest.TestCase):
    def test_vector_round_trip(self):
        for yaw, pitch in ((0, 0), (.3, -.2), (-.4, .25)):
            self.assertTrue(np.allclose(vector_to_yaw_pitch(pitchyaw_to_vector(pitch, yaw)), [yaw, pitch]))

    def test_identity_rotation_keeps_gaze(self):
        _, camera = denormalize([.2, -.1], np.eye(3))
        self.assertTrue(np.allclose(camera, [.2, -.1]))

    def test_plane_point_finds_target_for_any_head_position(self):
        # 머리를 옮기고 기울여도 같은 화면 점을 보면 평면 교점이 같다: 정규화 각도만 쓰면 이 차이를 회귀가 떠안는다
        for center, roll in (([0, 0, 600], 0), ([80, -40, 520], .15), ([-120, 60, 700], -.2)):
            center = np.array(center, dtype=float)
            for target in ([0, 80], [-150, 150], [140, 30]):
                gaze, rotation = observe(center, target, roll)
                values = gaze_inputs(gaze, {"normRotation": rotation.reshape(-1).tolist(), "faceCenter": center.tolist()})
                self.assertTrue(np.allclose(values["gazePlane"], target, atol=1e-6), (center, roll, target, values))

    def test_camera_gaze_ignores_head_roll(self):
        center = np.array([30., 20., 600.])
        target = [100, 120]
        straight, r0 = observe(center, target, 0)
        tilted, r1 = observe(center, target, .3)
        self.assertGreater(np.abs(np.subtract(straight, tilted)).max(), .01)  # 정규화 공간 값은 기울기에 따라 달라진다
        self.assertTrue(np.allclose(denormalize(straight, r0)[1], denormalize(tilted, r1)[1]))

    def test_missing_head_or_backward_gaze(self):
        self.assertEqual(gaze_inputs([0, 0], {}), {})
        self.assertIsNone(plane_point([0, 0, 600], np.array([0, 0, -1.])))
        values = gaze_inputs([0, 0], {"normRotation": np.eye(3).reshape(-1).tolist(), "faceCenter": [0, 0, 600]})
        self.assertTrue(np.allclose(values["gazePlane"], [0, 0]))


    def test_apply_head_kappa_formula_and_defaults(self):
        self.assertEqual(apply_head_kappa([.1, -.2]), [.1, -.2])
        result = apply_head_kappa([.1, -.2], kappa=(.03, -.04), gain=(2., .5))
        self.assertTrue(np.allclose(result, [2 * .1 + .03, .5 * -.2 - .04]))  # [yaw, pitch] 순서
        self.assertTrue(all(isinstance(value, float) for value in result))

    def test_plane_point_tilted_reduces_to_plane_point(self):
        for center in ([0, 0, 600], [80, -40, 520], [-120, 60, 700]):
            for gaze in ([0, 0], [.2, -.1], [-.3, .25]):
                vector, _ = denormalize(gaze, np.eye(3))
                expected = plane_point(center, vector)
                actual = plane_point_tilted(center, vector)
                self.assertIsNotNone(expected)
                self.assertTrue(np.allclose(actual, expected, atol=1e-12), (center, gaze))

    def test_plane_point_tilted_none_cases(self):
        tilt = np.deg2rad(15)
        normal = np.array([0., np.sin(tilt), np.cos(tilt)])
        # 법선과의 내적이 MIN_FORWARD보다 작은 시선(평면과 거의 나란함)
        grazing = np.array([0., np.cos(tilt), -np.sin(tilt)]) * np.sqrt(1 - .1 ** 2) + normal * .1
        self.assertLess(float(np.dot(grazing, normal)), MIN_FORWARD)
        self.assertIsNone(plane_point_tilted([0, 0, 600], grazing, tilt_pitch_rad=tilt))
        self.assertIsNone(plane_point_tilted([0, 0, 600], np.array([0, 0, -1.])))  # 뒤를 봄
        self.assertIsNone(plane_point_tilted([0, 0, -100], np.array([0, 0, 1.])))  # 눈이 평면 뒤
        self.assertIsNone(plane_point_tilted([0, 0, 600], np.array([0, 0, 1.]), depth_scale=0.0))
        self.assertIsNone(plane_point_tilted([0, 0, 600], np.array([0, 0, 1.]), depth_scale=-1.0))
        self.assertIsNone(plane_point_tilted([0, 0, np.nan], np.array([0, 0, 1.])))
        self.assertIsNone(plane_point_tilted([0, 0, 600], np.array([0, 0, 1.]), plane_z=700))  # 평면이 눈 뒤
        self.assertIsNotNone(plane_point_tilted([0, 0, 600], np.array([0, 0, 1.]), plane_z=-50))

    def test_project_pose_gaze_matches_composition(self):
        rotation = head_rotation(.2, -.1, .3)
        gaze, origin = [.1, .05], [20., -30., 600.]
        kappa, gain = (.04, -.03), (1.1, .9)
        corrected = apply_head_kappa(gaze, kappa, gain)
        vector, _ = denormalize(corrected, rotation)
        expected = plane_point_tilted(origin, vector, .2, .9, -10.)
        actual = project_pose_gaze(gaze, rotation, origin, kappa, gain, .2, .9, -10.)
        self.assertTrue(np.allclose(actual, expected))

    def test_head_frame_kappa_is_invariant_to_head_yaw_pitch_roll(self):
        # 개인 kappa([yaw, pitch])는 머리에 붙어 있다: 머리 자세가 바뀌어도 머리 좌표계에서 늘 같다.
        # 모델이 내는 광학축 = 시각축 - kappa. 머리 기준 보정(project_pose_gaze)만 어느 자세에서나 같은 화면 점을 낸다.
        kappa = np.array([.06, -.05])
        eye = np.array([30., -20., 620.])
        target = np.array([60., 90., 0.])
        poses = [(0, 0, 0), (30, 0, 0), (-30, 0, 0), (0, 20, 0), (0, -20, 0), (0, 0, 25), (0, 0, -25),
                 (30, 20, 25), (-30, -20, -25), (30, -20, 25)]
        shift = None
        shifted_errors = []
        for yaw, pitch, roll in poses:
            rotation = head_rotation(*np.deg2rad([yaw, pitch, roll]))
            visual = np.array(visual_gaze(rotation, eye, target))
            model_out = visual - kappa
            corrected = project_pose_gaze(model_out, rotation, eye, kappa=kappa)
            self.assertTrue(np.allclose(corrected, target[:2], atol=1e-6), (yaw, pitch, roll, corrected))
            uncorrected = np.array(project_pose_gaze(model_out, rotation, eye))
            self.assertGreater(np.linalg.norm(uncorrected - target[:2]), 10., (yaw, pitch, roll))  # 보정 없으면 크게 어긋남
            # 화면 공간 고정 이동: 정면 자세에서 구한 어긋남을 모든 자세에 똑같이 더하는 방식
            if shift is None:
                shift = target[:2] - uncorrected
            shifted_errors.append(np.linalg.norm(uncorrected + shift - target[:2]))
        self.assertLess(shifted_errors[0], 1e-6)
        self.assertGreater(max(shifted_errors), 5.)  # yaw/roll이 들어가면 화면 공간 이동은 깨진다

    def test_eye_center_ray_beats_face_center_lever_arm(self):
        # 머리가 목(회전축) 둘레로 pitch해도 같은 화면 점을 본다. 눈 중심 원점은 불변, 얼굴 중심(눈 앞·아래 ~20mm)은 지렛대 오차.
        pivot = np.array([0., 60., 720.])
        eye_offset = np.array([0., -110., -90.])  # 머리 좌표계(right, down, back): 눈은 목 위·앞쪽
        face_offset = eye_offset + np.array([0., 20., -20.])  # 얼굴 중심은 눈보다 아래·앞쪽 ~20mm
        target = np.array([40., 70., 0.])
        face_errors = []
        for pitch in (-20, -10, 0, 10, 20):
            rotation = head_rotation(0., np.deg2rad(pitch), 0.)
            head_to_camera = rotation.T
            eye = pivot + head_to_camera @ eye_offset
            face = pivot + head_to_camera @ face_offset
            gaze = visual_gaze(rotation, eye, target)
            head = {"normRotation": rotation.reshape(-1).tolist(), "faceCenter": face.tolist(), "eyeCenter": eye.tolist()}
            values = gaze_inputs(gaze, head)
            self.assertTrue(np.allclose(values["gazeEyePlane"], target[:2], atol=1e-6), (pitch, values))
            face_errors.append(np.array(values["gazePlane"]) - target[:2])
        norms = [np.linalg.norm(error) for error in face_errors]
        self.assertGreater(min(norms), 5.)  # 지렛대 오차가 눈에 띄게 있다
        self.assertGreater(np.ptp([error[1] for error in face_errors]), 8.)  # 머리 pitch에 따라 계속 흔들린다
        # eyeCenter가 없으면 gazeEyePlane은 없고 gazePlane은 예전 그대로
        without_eye = gaze_inputs(gaze, {"normRotation": head["normRotation"], "faceCenter": head["faceCenter"]})
        self.assertNotIn("gazeEyePlane", without_eye)
        self.assertTrue(np.allclose(without_eye["gazePlane"], values["gazePlane"]))
        # faceCenter 없이 eyeCenter만 있어도 gazeCamera와 gazeEyePlane을 낸다
        eye_only = gaze_inputs(gaze, {"normRotation": head["normRotation"], "eyeCenter": head["eyeCenter"]})
        self.assertNotIn("gazePlane", eye_only)
        self.assertIn("gazeCamera", eye_only)
        self.assertTrue(np.allclose(eye_only["gazeEyePlane"], values["gazeEyePlane"]))
        # 둘 다 없으면 예전처럼 빈 dict
        self.assertEqual(gaze_inputs(gaze, {"normRotation": head["normRotation"]}), {})
        self.assertEqual(gaze_inputs(gaze, {"faceCenter": head["faceCenter"], "eyeCenter": head["eyeCenter"]}), {})

    def test_tilted_plane_and_depth_scale_invariance(self):
        # 화면이 X축 둘레로 15° 기울고 초점거리 추정이 25% 틀려 깊이가 z / depth_scale로 추정돼도,
        # depth_scale로 되돌리면 거리(400–800mm)·좌우 이동(±120mm)과 무관하게 화면 좌표 [px, py]가 같다.
        tilt = np.deg2rad(15)
        plane_z = -10.
        u = np.array([1., 0., 0.])
        v = np.array([0., np.cos(tilt), -np.sin(tilt)])
        plane_origin = np.array([0., 0., plane_z])
        for depth_scale in (.8, 1.25):
            for px, py in ((0., 0.), (90., 60.), (-120., 150.)):
                target = plane_origin + px * u + py * v
                for distance in (400., 500., 650., 800.):
                    for dx in (-120., 0., 120.):
                        eye = np.array([dx, -30., distance])  # 실제 눈 위치
                        rotation = head_rotation(.1, -.05, .2)
                        gaze = visual_gaze(rotation, eye, target)
                        estimated = [eye[0], eye[1], eye[2] / depth_scale]  # 카메라가 잘못 추정한 눈 위치
                        point = project_pose_gaze(gaze, rotation, estimated, tilt_pitch_rad=tilt,
                                                  depth_scale=depth_scale, plane_z=plane_z)
                        self.assertIsNotNone(point)
                        self.assertTrue(np.allclose(point, [px, py], atol=1e-6), (depth_scale, px, py, distance, dx, point))
                        # 보정하지 않으면 틀린다
                        raw = project_pose_gaze(gaze, rotation, estimated, tilt_pitch_rad=tilt, plane_z=plane_z)
                        self.assertGreater(np.linalg.norm(np.subtract(raw, [px, py])), 5.)


if __name__ == "__main__":
    unittest.main()
