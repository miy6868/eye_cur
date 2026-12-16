"""휴대폰·태블릿 화면에 띄운 체스판으로 웹캠의 내부 파라미터(초점거리·중심·렌즈 왜곡)를 잰다.

1) 체스판 그림 만들기:   python scripts/calibrate_camera.py --make-board
   → checkerboard.png를 휴대폰이나 태블릿으로 옮겨 전체 화면으로 띄운다(밝기 최대, 자동 회전·확대 끄기).
2) 재기:                 python scripts/calibrate_camera.py
   → 화면에 보이는 체스판 가로 길이(검은·흰 칸 끝에서 끝, mm)를 자로 재서 입력한다.
   → 카메라 앞에서 판을 여러 자리·거리·기울기로 천천히 움직인다. 꼭짓점이 잡히고 새 자세면 저절로 담긴다(스페이스로 직접 담기).
   → 15장쯤 모이면 Q(또는 Esc). 결과를 camera_intrinsics.json에 저장하고 config.toml에 넣을 줄을 알려 준다.
서버가 카메라를 쓰고 있으면 먼저 끈다. 카메라 영상은 화면에만 보이고 저장하지 않는다.
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
os.environ.setdefault('MPLCONFIGDIR', str(root / '.cache/matplotlib'))

import cv2
import numpy as np

from backend.intrinsics import board_image, board_points, calibrate, find_corners, intrinsics_json, is_new_view

WINDOW = 'eye_cur camera calibration (Q: finish, Space: capture)'


def make_board(args):
    image = board_image(args.columns, args.rows, square_px=args.square_px)
    path = Path(args.board)
    cv2.imwrite(str(path), image)
    print(f'체스판 그림을 만들었습니다: {path.resolve()}')
    print(f'칸 {args.columns}×{args.rows}개(안쪽 꼭짓점 {args.columns - 1}×{args.rows - 1}개). 휴대폰·태블릿에서 전체 화면으로 띄우세요.')
    print('그다음: python scripts/calibrate_camera.py')


def ask_square_mm(args):
    if args.square_mm:
        return args.square_mm
    print(f'화면에 띄운 체스판의 가로 길이(칸 {args.columns}개, 맨 왼쪽 칸 끝에서 맨 오른쪽 칸 끝까지)를 자로 재 주세요.')
    print('흰 여백은 빼고 칸만 잽니다. 칸 하나보다 전체를 재는 편이 더 정확합니다.')
    while True:
        text = input('가로 길이(mm): ').strip().replace(',', '.')
        try:
            width = float(text)
        except ValueError:
            print('숫자로 입력해 주세요. 예: 92.5'); continue
        if width > 0:
            return width / args.columns
        print('0보다 커야 합니다.')


def open_camera():
    from backend.camera import LatestCamera
    from backend.config import CONFIG
    return LatestCamera(CONFIG['camera_index'])


def capture(args, square_mm):
    camera = open_camera()
    objects, images, size = [], [], None
    reference = board_points(args.columns, args.rows, square_mm)
    steady, last_corners = 0, None
    try:
        while True:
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
                print(f'{len(images)}장 담음')
            text = f'{len(images)}/{args.views}  ' + ('board found' if corners is not None else 'looking for board')
            cv2.putText(view, text, (20, 40), cv2.FONT_HERSHEY_SIMPLEX, 1.0, (0, 200, 0) if corners is not None else (0, 0, 255), 2)
            cv2.imshow(WINDOW, view)
            if key in (ord('q'), 27):
                break
    finally:
        camera.close()
        cv2.destroyAllWindows()
    return objects, images, size


def main():
    parser = argparse.ArgumentParser(description='화면에 띄운 체스판으로 웹캠 내부 파라미터 재기')
    parser.add_argument('--make-board', action='store_true', help='체스판 그림(PNG)만 만들고 끝낸다')
    parser.add_argument('--board', default='checkerboard.png', help='만들 체스판 그림 파일')
    parser.add_argument('--columns', type=int, default=10, help='가로 칸 수(안쪽 꼭짓점은 하나 적다)')
    parser.add_argument('--rows', type=int, default=7, help='세로 칸 수')
    parser.add_argument('--square-px', type=int, default=160, help='그림에서 칸 하나 크기(px)')
    parser.add_argument('--square-mm', type=float, help='화면에 보이는 칸 하나 크기(mm). 없으면 가로 길이를 물어본다')
    parser.add_argument('--views', type=int, default=15, help='목표 장면 수(최소 10)')
    parser.add_argument('--output', default='camera_intrinsics.json', help='저장할 파일(저장소 폴더 기준)')
    args = parser.parse_args()
    if args.make_board:
        make_board(args); return
    square_mm = ask_square_mm(args)
    print(f'칸 하나 {square_mm:.2f}mm. 카메라 창이 뜨면 판을 화면 가운데·구석·가까이·멀리·기울여 가며 천천히 움직이세요.')
    objects, images, size = capture(args, square_mm)
    if len(images) < 10:
        print(f'{len(images)}장뿐이라 계산하지 않습니다. 10장 이상(권장 {args.views}장) 담아 주세요.'); sys.exit(1)
    error, camera, distortion = calibrate(objects, images, size)
    fx, fy, cx, cy = camera[0, 0], camera[1, 1], camera[0, 2], camera[1, 2]
    fov = np.degrees(2 * np.arctan(size[0] / (2 * fx)))
    print(f'다시 투영한 오차 {error:.2f}px (1px 아래면 좋음) · 초점거리 {fx:.0f}/{fy:.0f}px · 중심 {cx:.0f},{cy:.0f} · 가로 화각 {fov:.0f}°')
    print(f'지금 쓰는 추정값은 초점거리 {max(size)}px, 중심 {size[0] / 2:.0f},{size[1] / 2:.0f}')
    if error > 1.0:
        print('오차가 큽니다. 화면 반사를 줄이고, 판을 더 다양한 자세로 담아 다시 재 보세요.')
    output = Path(args.output)
    output = output if output.is_absolute() else root / output
    output.write_text(json.dumps(intrinsics_json(camera, distortion, size, rms_px=round(error, 3), views=len(images),
                                                 square_mm=round(square_mm, 3), measured=time.strftime('%Y-%m-%d')),
                                 ensure_ascii=False, indent=2), encoding='utf-8')
    print(f'저장: {output}')
    print(f'config.toml에서 camera_intrinsics = "{args.output}" 로 바꾸고 서버를 다시 켠 뒤 시선 보정을 다시 하세요.')


if __name__ == '__main__':
    main()
