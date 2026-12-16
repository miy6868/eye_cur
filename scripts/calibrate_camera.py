"""휴대폰·태블릿 화면에 띄운 체스판으로 웹캠의 내부 파라미터(초점거리·중심·렌즈 왜곡)를 잰다.

쓰는 법: ./start.sh camera   (Windows: start.ps1 camera)   서버가 켜져 있으면 먼저 끈다(카메라를 같이 못 쓴다).
1) 카메라 창 오른쪽 위의 QR을 휴대폰으로 찍으면 체스판 페이지가 열린다(노트북과 같은 와이파이). 화면을 한 번 누르면 전체 화면.
   QR이 안 되면 터미널에 나온 주소를 직접 열거나, 저장소 폴더에 생긴 checkerboard.png를 휴대폰으로 옮겨 띄운다.
2) 휴대폰 밝기를 올리고 카메라 앞에서 판을 화면 가운데·구석·가까이·멀리·기울여 가며 천천히 움직인다.
   꼭짓점이 잡히고 새 자세면 저절로 담기고(스페이스로 직접 담기), 목표 장 수가 모이면 저절로 끝난다(Q·Esc로 일찍 끝내기).
3) 결과를 config.toml camera_intrinsics 파일(기본 camera_intrinsics.json)에 저장한다. 서버를 다시 켜면 그 값을 쓰고,
   확장 프로그램이 예전 보정을 버리고 한 번 새로 보정한다. 설정 파일은 고칠 필요가 없다.
칸 크기(mm)는 재지 않는다: 초점거리·중심·왜곡은 칸 크기와 상관없이 같게 나온다(칸 크기는 판까지 거리만 바꾼다).
카메라 영상은 화면에만 보이고 저장하지 않는다. 휴대폰용 페이지는 체스판 그림 하나뿐이고, 끝나면 닫는다.
"""
import argparse
import json
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
os.environ.setdefault('MPLCONFIGDIR', str(root / '.cache/matplotlib'))

import cv2
import numpy as np

from backend.intrinsics import board_image, board_points, calibrate, find_corners, intrinsics_json, intrinsics_path, is_new_view

WINDOW = 'eye_cur camera (Q: finish, Space: capture)'

# 휴대폰에 띄우는 체스판 페이지. 화면 크기에 맞춰 칸을 정사각형으로 그리고, 둘레에 칸 하나만큼 흰 여백을 둔다
BOARD_PAGE = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>eye_cur 체스판</title>
<style>html,body{margin:0;height:100%;background:#fff;overflow:hidden}canvas{display:block}
#tip{position:fixed;left:0;right:0;bottom:8px;text-align:center;font:14px system-ui;color:#555}</style>
<canvas id="board"></canvas><div id="tip">화면을 누르면 전체 화면 · 밝기를 올리고 가로로 들어 주세요</div>
<script>
const COLUMNS = __COLUMNS__, ROWS = __ROWS__;
const canvas = document.getElementById('board'), tip = document.getElementById('tip');
function draw() {
  const ratio = devicePixelRatio || 1, w = innerWidth, h = innerHeight;
  canvas.width = w * ratio; canvas.height = h * ratio; canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
  const g = canvas.getContext('2d'); g.scale(ratio, ratio); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  const square = Math.floor(Math.min(w / (COLUMNS + 2), h / (ROWS + 2)));
  const left = (w - COLUMNS * square) / 2, top = (h - ROWS * square) / 2;
  g.fillStyle = '#000';
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLUMNS; c++) if ((r + c) % 2 === 0) g.fillRect(left + c * square, top + r * square, square, square);
}
addEventListener('resize', draw); draw();
document.body.addEventListener('click', () => { document.documentElement.requestFullscreen?.().catch(() => {}); tip.hidden = true; });
</script></html>"""


def local_address():
    """같은 와이파이의 휴대폰이 열 수 있는 이 컴퓨터 주소. UDP connect는 경로만 정하고 아무것도 보내지 않는다."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        try:
            probe.connect(('10.255.255.255', 1))
            return probe.getsockname()[0]
        except OSError:
            return None


def serve_board(columns, rows, port):
    """체스판 페이지를 같은 네트워크에 잠시 연다. (서버, 주소) 또는 열지 못하면 (None, None)."""
    page = BOARD_PAGE.replace('__COLUMNS__', str(columns)).replace('__ROWS__', str(rows)).encode()

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(page)

        def log_message(self, *args):
            pass  # 휴대폰이 열 때마다 터미널에 찍지 않는다

    address = local_address()
    if not address or address.startswith('127.'):
        return None, None
    for candidate in (port, 0):
        try:
            server = ThreadingHTTPServer(('0.0.0.0', candidate), Handler)
        except OSError:
            continue
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server, f'http://{address}:{server.server_address[1]}/'
    return None, None


def qr_image(url, size=220):
    """주소 → 카메라 창 구석에 붙일 QR(흰 테두리 포함, BGR)."""
    code = cv2.QRCodeEncoder.create().encode(url)
    code = cv2.copyMakeBorder(code, 4, 4, 4, 4, cv2.BORDER_CONSTANT, value=255)
    code = cv2.resize(code, (size, size), interpolation=cv2.INTER_NEAREST)
    return cv2.cvtColor(code, cv2.COLOR_GRAY2BGR)


def open_camera():
    from backend.camera import LatestCamera
    from backend.config import CONFIG
    return LatestCamera(CONFIG['camera_index'])


def capture(args, qr):
    camera = open_camera()
    objects, images, size = [], [], None
    reference = board_points(args.columns, args.rows, 1.0)  # 칸 하나 = 1(단위 없음)
    steady, last_corners = 0, None
    try:
        while len(images) < args.views:
            ok, frame, _ = camera.read()
            if not ok:
                time.sleep(.05); continue
            size = (frame.shape[1], frame.shape[0])
            gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
            corners = find_corners(gray, args.columns, args.rows)
            view = frame.copy()
            take = False
            if corners is not None:
                cv2.drawChessboardCorners(view, (args.columns - 1, args.rows - 1), corners, True)
                # 판이 멈춰 있을 때만 담는다: 움직이는 중에는 흐려져 꼭짓점이 어긋난다
                still = last_corners is not None and np.abs(corners - last_corners).max() < 2.0
                steady = steady + 1 if still else 0
                take = steady >= 3 and is_new_view(corners, images, size)
            else:
                steady = 0
            last_corners = corners
            key = cv2.waitKey(1) & 0xFF
            if key == ord(' ') and corners is not None:
                take = True
            if take:
                objects.append(reference.copy()); images.append(corners.copy()); steady = 0
                print(f'{len(images)}/{args.views}장 담음', flush=True)
            # 아직 한 장도 못 담았으면 휴대폰으로 찍을 QR을 오른쪽 위에 보여 준다
            if qr is not None and not images and view.shape[0] > qr.shape[0] + 20 and view.shape[1] > qr.shape[1] + 20:
                view[10:10 + qr.shape[0], -qr.shape[1] - 10:-10] = qr
            if corners is not None:
                text, color = f'{len(images)}/{args.views}  board found - new pose, then hold still', (0, 200, 0)
            else:
                text, color = f'{len(images)}/{args.views}  show the checkerboard on your phone', (0, 0, 255)
            cv2.putText(view, text, (20, 40), cv2.FONT_HERSHEY_SIMPLEX, .8, color, 2)
            cv2.imshow(WINDOW, view)
            if key in (ord('q'), 27):
                break
    finally:
        camera.close()
        cv2.destroyAllWindows()
    return objects, images, size


def output_path(args):
    """저장할 곳: --output, 아니면 config.toml camera_intrinsics(비었으면 camera_intrinsics.json). 서버가 같은 파일을 읽는다."""
    if args.output:
        return intrinsics_path(args.output)
    from backend.config import CONFIG
    return intrinsics_path(CONFIG.get('camera_intrinsics') or 'camera_intrinsics.json')


def main():
    parser = argparse.ArgumentParser(description='휴대폰·태블릿 화면의 체스판으로 웹캠 내부 파라미터 재기')
    parser.add_argument('--columns', type=int, default=10, help='가로 칸 수(안쪽 꼭짓점은 하나 적다)')
    parser.add_argument('--rows', type=int, default=7, help='세로 칸 수')
    parser.add_argument('--views', type=int, default=15, help='담을 장면 수(최소 10). 다 모이면 저절로 끝난다')
    parser.add_argument('--port', type=int, default=8766, help='휴대폰용 체스판 페이지 포트(쓰고 있으면 빈 포트)')
    parser.add_argument('--output', help='저장할 파일. 없으면 config.toml camera_intrinsics')
    args = parser.parse_args()
    args.views = max(10, args.views)

    board_file = root / 'checkerboard.png'
    cv2.imwrite(str(board_file), board_image(args.columns, args.rows))
    server, url = serve_board(args.columns, args.rows, args.port)
    if url:
        print(f'휴대폰으로 카메라 창의 QR을 찍거나 이 주소를 여세요(노트북과 같은 와이파이): {url}')
        print('Windows가 방화벽 허용을 물으면 개인 네트워크를 허용하세요.')
    else:
        print('네트워크 주소를 찾지 못해 휴대폰용 페이지를 열지 못했습니다.')
    print(f'주소가 안 열리면 이 그림을 휴대폰으로 옮겨 전체 화면으로 띄우세요: {board_file}')
    print('판을 화면 가운데·구석·가까이·멀리·기울여 가며 천천히 움직이세요. 자세마다 잠깐 멈추면 저절로 담깁니다.\n', flush=True)
    try:
        objects, images, size = capture(args, qr_image(url) if url else None)
    finally:
        if server:
            server.shutdown()
    if len(images) < 10:
        print(f'{len(images)}장뿐이라 계산하지 않습니다. 10장 이상 담아 주세요.'); sys.exit(1)
    error, camera, distortion = calibrate(objects, images, size)
    fx, fy, cx, cy = camera[0, 0], camera[1, 1], camera[0, 2], camera[1, 2]
    fov = np.degrees(2 * np.arctan(size[0] / (2 * fx)))
    print(f'다시 투영한 오차 {error:.2f}px (1px 아래면 좋음) · 초점거리 {fx:.0f}/{fy:.0f}px · 중심 {cx:.0f},{cy:.0f} · 가로 화각 {fov:.0f}°')
    print(f'재기 전 추정값은 초점거리 {max(size)}px, 중심 {size[0] / 2:.0f},{size[1] / 2:.0f}')
    if error > 1.0:
        print('오차가 큽니다. 화면 반사를 줄이고, 판을 더 다양한 자세로 담아 다시 재 보세요. 그래도 저장은 합니다.')
    output = output_path(args)
    output.write_text(json.dumps(intrinsics_json(camera, distortion, size, rms_px=round(error, 3), views=len(images),
                                                 measured=time.strftime('%Y-%m-%d %H:%M')),
                                 ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'저장: {output}')
    print('서버를 다시 켜면 이 값을 씁니다. 확장 프로그램이 예전 보정을 버리고 한 번 새로 보정합니다.')


if __name__ == '__main__':
    main()
