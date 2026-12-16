import json
import os
import tempfile
import unittest
from pathlib import Path

os.environ.setdefault('MPLCONFIGDIR', str(Path(__file__).resolve().parents[1] / '.cache/matplotlib'))
import cv2
import numpy as np

from backend.intrinsics import (ROOT, Undistorter, board_image, board_points, calibrate, find_corners, intrinsics_id,
                                intrinsics_path, is_new_view, load_intrinsics, scaled_camera)

CAMERA = np.array([[1000., 0, 640], [0, 1000., 360], [0, 0, 1]])
SIZE = (1280, 720)


class BoardTests(unittest.TestCase):
    def test_generated_board_is_found_with_all_inner_corners(self):
        image = board_image(10, 7, square_px=60)
        corners = find_corners(image, 10, 7)
        self.assertIsNotNone(corners)
        self.assertEqual(len(corners), 9 * 6)
        self.assertEqual(len(board_points(10, 7, 9.5)), 9 * 6)

    def test_calibration_recovers_a_known_camera(self):
        # 화면 속 판을 여러 자세로 본 장면을 알려진 카메라로 투영해 만든다
        distortion = np.array([-.12, .05, 0, 0, 0])
        objects, images = [], []
        rng = np.random.default_rng(1)
        points = board_points(10, 7, 9.0)
        for _ in range(15):
            rvec = rng.uniform(-.4, .4, 3)
            tvec = np.array([rng.uniform(-60, 0), rng.uniform(-40, 0), rng.uniform(250, 450)])
            projected, _ = cv2.projectPoints(points, rvec, tvec, CAMERA, distortion)
            objects.append(points); images.append(projected.astype(np.float32))
        error, camera, found = calibrate(objects, images, SIZE)
        self.assertLess(error, .01)
        np.testing.assert_allclose(camera[0, 0], 1000, rtol=.01)
        np.testing.assert_allclose(found[0], -.12, atol=.01)
        # 칸 크기를 모르고 1로 둬도(자로 재지 않아도) 초점거리·중심·왜곡은 같게 나온다: 칸 크기는 판까지 거리만 바꾼다
        unit = board_points(10, 7, 1.0)
        _, same, same_distortion = calibrate([unit] * len(images), images, SIZE)
        np.testing.assert_allclose(same, camera, rtol=1e-4, atol=1e-3)
        np.testing.assert_allclose(same_distortion, found, atol=1e-4)

    def test_new_view_needs_a_different_position_or_size(self):
        corners = np.array([[[100, 100]], [[200, 100]], [[100, 200]], [[200, 200]]], np.float32)
        self.assertTrue(is_new_view(corners, [], SIZE))
        self.assertFalse(is_new_view(corners + 5, [corners], SIZE))
        self.assertTrue(is_new_view(corners + 300, [corners], SIZE))


class CameraFileTests(unittest.TestCase):
    def test_relative_path_is_from_the_repository(self):
        self.assertEqual(intrinsics_path('camera_intrinsics.json'), ROOT / 'camera_intrinsics.json')
        self.assertIsNone(load_intrinsics(''))
        # 아직 재지 않아 파일이 없으면 추정값을 쓴다(config 기본값이 파일 이름이라 처음엔 늘 없다)
        self.assertIsNone(load_intrinsics('no_such_camera_file.json'))
        self.assertEqual(intrinsics_id('no_such_camera_file.json'), 'estimated')

    def test_file_with_bom_is_read(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'cam.json'
            path.write_bytes('﻿'.encode() + json.dumps({'camera_matrix': CAMERA.tolist(), 'dist_coefficients': [0, 0, 0, 0, 0],
                                                            'image_size': list(SIZE)}).encode())
            data = load_intrinsics(str(path))
            np.testing.assert_allclose(data['camera_matrix'], CAMERA)

    def test_camera_scales_with_frame_size_but_not_with_a_different_aspect(self):
        np.testing.assert_allclose(scaled_camera(CAMERA, SIZE, (1920, 1080))[0], [1500, 0, 960])
        np.testing.assert_allclose(scaled_camera(CAMERA, None, (1920, 1080)), CAMERA)
        self.assertIsNone(scaled_camera(CAMERA, SIZE, (640, 480)))

    def test_undistorter_reuses_maps_and_falls_back_on_wrong_aspect(self):
        intrinsics = {'camera_matrix': CAMERA, 'dist_coefficients': np.array([-.1, 0, 0, 0, 0]), 'image_size': list(SIZE)}
        undistorter = Undistorter(intrinsics)
        frame = np.zeros((720, 1280, 3), np.uint8)
        out, camera = undistorter.apply(frame)
        maps = undistorter.maps
        self.assertEqual(out.shape, frame.shape)
        undistorter.apply(frame)
        self.assertIs(undistorter.maps, maps)  # 같은 크기면 표를 다시 만들지 않는다
        out, camera = undistorter.apply(np.zeros((480, 640, 3), np.uint8))
        self.assertIsNone(camera)
        self.assertIn('다시 재', undistorter.warning)


if __name__ == '__main__':
    unittest.main()
