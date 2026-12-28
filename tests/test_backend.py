import json
import unittest
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend import server


class SocketTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(server.app)

    def test_health_and_demo(self):
        self.assertEqual(self.client.get('/health').json()['device'], 'cpu')
        self.assertIn('테스트', self.client.get('/demo').text)  # /demo/로 넘어가 첫 화면
        page = self.client.get('/demo/test.html')
        self.assertIn('클릭 0회', page.text)
        self.assertEqual(page.headers['cache-control'], 'no-cache')
        for page in ('games.html', 'ghost.html', 'ship.html', 'mole.html', 'math.html', 'gaze.js', 'kit.js', 'style.css', 'img/ship.jpg'):
            self.assertEqual(self.client.get(f'/demo/{page}').status_code, 200, page)

    def test_game_settings(self):
        page = self.client.get('/demo/settings.js')
        self.assertIn('javascript', page.headers['content-type'])
        self.assertEqual(page.headers['cache-control'], 'no-cache')
        with patch.object(server, 'load', return_value={'game': {'side_margin': 7}}):  # 켜 둔 채 고친 값이 바로 나온다
            self.assertEqual(self.client.get('/demo/settings.js').text, 'window.gameSettings = {"side_margin": 7};')
        with patch.object(server, 'load', side_effect=ValueError):  # 고치는 중이라 형식이 틀리면 켤 때 값
            self.assertEqual(self.client.get('/demo/settings.js').text, page.text)

    def test_bad_origin_and_token(self):
        with self.assertRaises(WebSocketDisconnect):
            with self.client.websocket_connect('/ws', headers={'origin': 'https://example.com'}): pass
        with self.client.websocket_connect('/ws', headers={'origin': 'chrome-extension://test'}) as ws:
            ws.send_json({'token': 'bad'})
            with self.assertRaises(WebSocketDisconnect): ws.receive_json()

    def test_frames_and_camera_cleanup(self):
        closed = []
        class FakeTracker:
            def read(self): return {'type': 'frame', 'valid': False, 'time': 10}
            def close(self): closed.append(True)
        with patch.dict('sys.modules', {'backend.tracker': SimpleNamespace(Tracker=FakeTracker)}):
            with self.client.websocket_connect('/ws', headers={'origin': 'chrome-extension://test'}) as ws:
                ws.send_json({'token': server.TOKEN})
                settings = ws.receive_json()
                self.assertEqual(settings['type'], 'settings')
                self.assertEqual(settings['click']['mode'], 'mouth')
                self.assertTrue(all(url.startswith('http') for url in settings['shortcuts'].values()))
                self.assertIsInstance(settings['words'], list)
                self.assertEqual(ws.receive_json()['type'], 'status')
                self.assertEqual(ws.receive_json()['type'], 'status')
                self.assertEqual(ws.receive_json()['type'], 'frame')
                ws.send_json({'type': 'stop'})
                with self.assertRaises(WebSocketDisconnect):
                    while True: ws.receive_json()
        self.assertTrue(closed)
        self.assertFalse(server.active)

    def test_settings_forward_eyes_and_fast_calibration_fields(self):
        class FakeTracker:
            def read(self): return {'type': 'frame', 'valid': False, 'time': 10}
            def close(self): pass
        with patch.dict('sys.modules', {'backend.tracker': SimpleNamespace(Tracker=FakeTracker)}):
            with self.client.websocket_connect('/ws', headers={'origin': 'chrome-extension://test'}) as ws:
                ws.send_json({'token': server.TOKEN})
                settings = ws.receive_json()
                ws.send_json({'type': 'stop'})
                with self.assertRaises(WebSocketDisconnect):
                    while True: ws.receive_json()
        self.assertEqual(settings['type'], 'settings')
        eyes = settings['eyes']
        for key in ('closing', 'closed', 'reopen', 'small_eye_ear', 'gaze_unblock_ms', 'yaw_compensation'):
            self.assertIn(key, eyes)
        self.assertGreater(eyes['closing'], eyes['closed'])  # 문턱 순서가 맞아야 gestures가 기본값으로 되돌리지 않는다
        self.assertEqual(eyes['small_eye_ear'], .19)
        calibration = settings['calibration']
        for key in ('mode', 'lead_ms', 'settle_ms', 'bottom_settle_ms', 'collect_ms', 'min_collect_ms', 'min_records',
                    'timeout_ms', 'max_error', 'smoothing', 'gaze_input', 'click_refit', 'click_samples',
                    'click_max_px', 'click_guard'):
            self.assertIn(key, calibration)
        self.assertEqual((calibration['mode'], calibration['gaze_input']), ('fast', 'pose'))
        self.assertGreater(calibration['timeout_ms'], calibration['min_collect_ms'])
        # 예전에 보내던 값은 그대로
        for key in ('click', 'select', 'scroll', 'keyboard', 'shortcuts', 'words'):
            self.assertIn(key, settings)

    def test_config_values_the_backend_reads_are_sane(self):
        from backend.config import CONFIG
        from backend.gestures import EYE_CLOSED, EYE_CLOSING, EYE_REOPEN
        # config.toml [eyes]가 gestures의 검사를 통과해 기본값이 아닌 설정값으로 쓰인다
        self.assertEqual((EYE_CLOSING, EYE_CLOSED, EYE_REOPEN),
                         (CONFIG['eyes']['closing'], CONFIG['eyes']['closed'], CONFIG['eyes']['reopen']))
        self.assertEqual(CONFIG['camera_intrinsics'], 'auto')

    def test_my_words_skip_comments_blanks_and_duplicates(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'my_words.txt'
            path.write_text('\ufeff# 설명\n학교 축제\n\n  GitHub  # 영어\n학교 축제\n', encoding='utf-8')
            with patch.object(server, 'WORDS_FILE', path):
                self.assertEqual(server.my_words(), ['학교 축제', 'GitHub'])
            path.write_bytes('학교'.encode('cp949'))  # 메모장 ANSI 저장
            with patch.object(server, 'WORDS_FILE', path):
                self.assertEqual(server.my_words(), [])
            with patch.object(server, 'WORDS_FILE', Path(directory) / 'none.txt'):
                self.assertEqual(server.my_words(), [])

    def send_calibration_log(self, log_file, save, click_file=None):
        class FakeTracker:
            def read(self): return {'type': 'frame', 'valid': False, 'time': 10}
            def close(self): pass
        click_file = click_file or log_file.with_name('clicks.jsonl')
        with patch.object(server, 'LOG_FILE', log_file), patch.object(server, 'CLICK_LOG_FILE', click_file), patch.dict(server.CONFIG, {'save_calibration_log': save}), \
             patch.dict('sys.modules', {'backend.tracker': SimpleNamespace(Tracker=FakeTracker)}):
            with self.client.websocket_connect('/ws', headers={'origin': 'chrome-extension://test'}) as ws:
                ws.send_json({'token': server.TOKEN})
                ws.receive_json(); ws.receive_json(); ws.receive_json()
                ws.send_json({'type': 'calibrationLog', 'lag': 100})
                ws.send_json({'type': 'clickLog', 'used': True})
                ws.send_json({'type': 'stop'})
                with self.assertRaises(WebSocketDisconnect):
                    while True: ws.receive_json()

    def test_calibration_log_is_appended(self):
        with tempfile.TemporaryDirectory() as folder:
            log_file = Path(folder) / 'logs' / 'pursuit.jsonl'
            self.send_calibration_log(log_file, True)
            saved = json.loads(log_file.read_text(encoding='utf-8'))
            self.assertEqual(saved['lag'], 100)
            self.assertIn('savedAt', saved)
            click = json.loads((log_file.parent / 'clicks.jsonl').read_text(encoding='utf-8'))
            self.assertTrue(click['used'])

    def test_calibration_log_is_not_saved_when_turned_off(self):
        with tempfile.TemporaryDirectory() as folder:
            log_file = Path(folder) / 'logs' / 'pursuit.jsonl'
            self.send_calibration_log(log_file, False)
            self.assertFalse(log_file.exists())
            self.assertFalse((log_file.parent / 'clicks.jsonl').exists())


if __name__ == '__main__':
    unittest.main()
