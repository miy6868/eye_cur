import unittest

import numpy as np

from backend.gaze_geometry import denormalize, gaze_inputs, pitchyaw_to_vector, plane_point, vector_to_yaw_pitch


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


if __name__ == "__main__":
    unittest.main()
