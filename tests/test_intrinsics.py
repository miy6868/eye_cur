import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

os.environ.setdefault('MPLCONFIGDIR', str(Path(__file__).resolve().parents[1] / '.cache/matplotlib'))
import cv2
import numpy as np

from backend.intrinsics import (ROOT, Undistorter, board_image, board_points, calibrate, estimate_camera_matrix,
                                find_corners, intrinsics_path, is_new_view, load_intrinsics, scaled_camera)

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

    def test_new_view_needs_a_different_position_or_size(self):
        corners = np.array([[[100, 100]], [[200, 100]], [[100, 200]], [[200, 200]]], np.float32)
        self.assertTrue(is_new_view(corners, [], SIZE))
        self.assertFalse(is_new_view(corners + 5, [corners], SIZE))
        self.assertTrue(is_new_view(corners + 300, [corners], SIZE))


class CameraFileTests(unittest.TestCase):
    def test_relative_path_is_from_the_repository(self):
        self.assertEqual(intrinsics_path('camera_intrinsics.json'), ROOT / 'camera_intrinsics.json')
        self.assertIsNone(load_intrinsics(''))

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


class AutoLoadTests(unittest.TestCase):
    """camera_intrinsics = "auto": 저장소 폴더(ROOT)의 camera_intrinsics.json을 자동으로 읽는다. 항상 임시 폴더로 ROOT를 바꿔 쓴다."""

    def run_auto(self, raw=None, value='auto'):
        """임시 ROOT에 raw 바이트를 camera_intrinsics.json으로 쓰고(None이면 파일 없음) load_intrinsics(value) 결과와 출력을 돌려준다."""
        with tempfile.TemporaryDirectory() as folder:
            if raw is not None:
                (Path(folder) / 'camera_intrinsics.json').write_bytes(raw)
            output = io.StringIO()
            with mock.patch('backend.intrinsics.ROOT', Path(folder)), contextlib.redirect_stdout(output):
                result = load_intrinsics(value)
        return result, output.getvalue()

    @staticmethod
    def valid(**override):
        data = {'camera_matrix': CAMERA.tolist(), 'dist_coefficients': [-.1, .02, 0, 0, 0], 'image_size': list(SIZE)}
        data.update(override)
        return json.dumps(data).encode()

    def test_auto_reads_valid_file(self):
        for value in ('auto', '  AUTO  ', 'Auto'):
            with self.subTest(value=value):
                data, output = self.run_auto(self.valid(), value)
                self.assertEqual(output, '')
                self.assertEqual(data['camera_matrix'].shape, (3, 3))
                self.assertEqual(data['camera_matrix'].dtype, np.float64)
                self.assertEqual(data['dist_coefficients'].shape, (5,))
                self.assertEqual(data['dist_coefficients'].dtype, np.float64)
                np.testing.assert_allclose(data['camera_matrix'], CAMERA)
                self.assertEqual(data['image_size'], list(SIZE))

    def test_auto_reads_file_with_bom_and_missing_distortion(self):
        raw = '﻿'.encode() + json.dumps({'camera_matrix': CAMERA.tolist()}).encode()
        data, output = self.run_auto(raw)
        self.assertEqual(output, '')
        np.testing.assert_allclose(data['camera_matrix'], CAMERA)
        self.assertEqual(data['dist_coefficients'].shape, (0,))
        self.assertEqual(data['dist_coefficients'].dtype, np.float64)

    def test_auto_without_file_is_silent_none(self):
        data, output = self.run_auto(None)
        self.assertIsNone(data)
        self.assertEqual(output, '')

    def test_auto_with_broken_file_warns_in_korean_and_returns_none(self):
        bad_matrix = [[1000, 0, 640], [0, 1000, 360], [0, 0, 1]]
        cases = {
            '깨진 JSON': b'{"camera_matrix": [[1000,',
            '빈 파일': b'',
            'UTF-8 아님': b'\xff\xfe\x00\x80\x81',
            '객체 아님': b'[1, 2, 3]',
            'camera_matrix 없음': b'{"dist_coefficients": [0, 0, 0, 0, 0]}',
            '2×2': json.dumps({'camera_matrix': [[1, 0], [0, 1]]}).encode(),
            '숫자 아님': json.dumps({'camera_matrix': [['a', 0, 640], [0, 'b', 360], [0, 0, 1]]}).encode(),
            '들쭉날쭉': json.dumps({'camera_matrix': [[1000, 0], [0, 1000, 360], [0, 0, 1]]}).encode(),
            'NaN': b'{"camera_matrix": [[NaN, 0, 640], [0, 1000, 360], [0, 0, 1]]}',
            'Infinity': b'{"camera_matrix": [[Infinity, 0, 640], [0, 1000, 360], [0, 0, 1]]}',
            '초점거리 0': json.dumps({'camera_matrix': [[0, 0, 640], [0, 1000, 360], [0, 0, 1]]}).encode(),
            '초점거리 음수': json.dumps({'camera_matrix': [[1000, 0, 640], [0, -1000, 360], [0, 0, 1]]}).encode(),
            '아랫줄 NaN': b'{"camera_matrix": [[1000, 0, 640], [0, 1000, 360], [0, 0, NaN]]}',
            '왜곡 NaN': json.dumps({'camera_matrix': bad_matrix}).encode().replace(b'}', b', "dist_coefficients": [NaN, 0]}'),
            '왜곡 숫자 아님': json.dumps({'camera_matrix': bad_matrix, 'dist_coefficients': ['x']}).encode(),
        }
        for name, raw in cases.items():
            with self.subTest(name):
                data, output = self.run_auto(raw)
                self.assertIsNone(data)
                self.assertIn('camera_intrinsics.json', output)
                self.assertIn('추정값', output)

    def test_auto_with_directory_in_place_of_file_is_silent_none(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'camera_intrinsics.json').mkdir()
            with mock.patch('backend.intrinsics.ROOT', Path(folder)):
                self.assertIsNone(load_intrinsics('auto'))

    def test_empty_values_are_none(self):
        self.assertIsNone(load_intrinsics(''))
        self.assertIsNone(load_intrinsics(None))
        data, output = self.run_auto(self.valid(), '')  # 파일이 있어도 빈 값은 읽지 않는다
        self.assertIsNone(data)
        self.assertEqual(output, '')
        data, output = self.run_auto(self.valid(), None)
        self.assertIsNone(data)

    def test_explicit_path_is_unchanged(self):
        with tempfile.TemporaryDirectory() as folder:
            good = Path(folder) / 'good.json'
            good.write_bytes(self.valid())
            data = load_intrinsics(str(good))
            np.testing.assert_allclose(data['camera_matrix'], CAMERA)
            self.assertEqual(data['dist_coefficients'].dtype, np.float64)
            np.testing.assert_allclose(load_intrinsics(good)['camera_matrix'], CAMERA)  # Path도 된다
            # 상대 경로는 ROOT 기준(자동 읽기와 달리 파일이 없으면 그대로 예외)
            with mock.patch('backend.intrinsics.ROOT', Path(folder)):
                np.testing.assert_allclose(load_intrinsics('good.json')['camera_matrix'], CAMERA)
                with self.assertRaises(FileNotFoundError):
                    load_intrinsics('camera_intrinsics.json')
            wrong = Path(folder) / 'wrong.json'
            wrong.write_text(json.dumps({'camera_matrix': [[1, 0], [0, 1]]}))
            with self.assertRaises(ValueError):
                load_intrinsics(str(wrong))
            broken = Path(folder) / 'broken.json'
            broken.write_text('{')
            with self.assertRaises(ValueError):
                load_intrinsics(str(broken))
            with self.assertRaises(FileNotFoundError):
                load_intrinsics(str(Path(folder) / 'missing.json'))

    def test_explicit_path_that_looks_like_auto_is_not_special_without_the_word(self):
        # "auto.json"은 "auto"가 아니므로 파일 경로로 읽는다
        with tempfile.TemporaryDirectory() as folder, mock.patch('backend.intrinsics.ROOT', Path(folder)):
            with self.assertRaises(FileNotFoundError):
                load_intrinsics('auto.json')


class EstimateCameraMatrixTests(unittest.TestCase):
    def test_default_factor_for_landscape_and_portrait(self):
        landscape = estimate_camera_matrix(1280, 720)
        self.assertEqual(landscape.shape, (3, 3))
        self.assertEqual(landscape.dtype, np.float64)
        np.testing.assert_allclose(landscape, [[0.82 * 1280, 0, 640], [0, 0.82 * 1280, 360], [0, 0, 1]])
        portrait = estimate_camera_matrix(720, 1280)
        np.testing.assert_allclose(portrait, [[0.82 * 1280, 0, 360], [0, 0.82 * 1280, 640], [0, 0, 1]])

    def test_optical_center_is_image_center(self):
        for width, height in ((1280, 720), (641, 481), (1920, 1080)):
            camera = estimate_camera_matrix(width, height)
            self.assertEqual((camera[0, 2], camera[1, 2]), (width / 2.0, height / 2.0))

    def test_custom_factor(self):
        self.assertEqual(estimate_camera_matrix(1280, 720, 0.75)[0, 0], 0.75 * 1280)
        self.assertEqual(estimate_camera_matrix(1280, 720, hfov_factor=1.0)[1, 1], 1280.0)
        np.testing.assert_allclose(estimate_camera_matrix(640, 480, 1.0), [[640, 0, 320], [0, 640, 240], [0, 0, 1]])


if __name__ == '__main__':
    unittest.main()
