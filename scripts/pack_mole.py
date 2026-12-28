"""두더지 게임 그림 묶기: 구운 PNG → demo/img/mole/{small,large}/*.webp + atlas.json
사용: uv run --with pillow --with numpy python scripts/pack_mole.py 두더지폴더 배경폴더 fx폴더 [--out 폴더]
두 벌을 만드는 이유: 작은 화면(1366x768)에서 큰 그림을 쓰면 예전 게임보다 메모리를 더 쓴다. 게임은 무대 크기에 맞는 한 벌만 읽는다.
좌표 규칙: atlas.json의 mole/gold는 ppr(구멍 반지름당 픽셀)과 ax, ay(칸 안에서 구멍 중심), front는 구멍마다 조각 위치 [x, y, w, h, dx, dy](d = 구멍 중심에서 조각 왼쪽 위까지, back 픽셀)."""
import argparse, json, sys
from pathlib import Path
import numpy as np
from PIL import Image

LAYOUT = [(.25, .47, .78), (.5, .47, .78), (.75, .47, .78), (.2, .8, 1), (.5, .8, 1), (.8, .8, 1)]  # mole.html LAYOUT과 같아야 한다
SIDE, AX, AY = 3.2, .5, .8     # 구운 틀: 한 변 = 반지름 3.2배, 구멍 중심 위치
OVER = (.1, .15)               # 배경이 16:9 밖으로 더 있는 비율(왼쪽·오른쪽 각각, 아래). env.py OX, OY
FRAMES, COLS = 16, 4
SIZES = {'small': (1152, 648, 90, 11), 'large': (1920, 1080, 160, 32)}  # 배경 가운데 16:9의 크기, 구멍 반지름당 픽셀, 디코드 상한 MB
MAX_FILES = 2.5e6
PAD = 2


def resize(image, size):
    """투명 가장자리에 검은 테가 안 생기게 알파를 곱한 채로 줄인다"""
    return image.convert('RGBa').resize(size, Image.LANCZOS).convert('RGBA')


def sheet(folder, name, ppr):
    frames = [Image.open(folder / f'{name}_{i:02}.png').convert('RGBA') for i in range(FRAMES)]
    src = frames[0].width
    size = round(SIDE * ppr)
    ppr = size / SIDE
    alpha = np.max([np.asarray(f)[..., 3] for f in frames], axis=0)
    ys, xs = np.nonzero(alpha > 4)
    k = size / src
    x0, y0 = max(0, int(xs.min() * k) - 1), max(0, int(ys.min() * k) - 1)
    x1, y1 = min(size, int(xs.max() * k) + 3), min(size, int(ys.max() * k) + 3)
    w, h = x1 - x0, y1 - y0
    cw, ch = w + PAD * 2, h + PAD * 2  # 옆 칸이 번져 나오지 않게 띄운다
    out = Image.new('RGBA', (cw * COLS, ch * (FRAMES // COLS)))
    for i, f in enumerate(frames):
        out.paste(resize(f, (size, size)).crop((x0, y0, x1, y1)), (i % COLS * cw + PAD, i // COLS * ch + PAD))
    return out, {'w': w, 'h': h, 'cols': COLS, 'cw': cw, 'ch': ch, 'pad': PAD, 'ppr': ppr, 'ax': AX * size - x0, 'ay': AY * size - y0}


def shrink_fx(image, frames, k):
    """게임이 쓰는 것만 남기고 오른쪽·아래 빈 곳을 잘라 k배로 줄인다. 좌표도 같이"""
    frames = {name: frames[name] for name in ('clod', 'puff', 'blade', 'petal')}
    rects = [r for list_ in frames.values() for r in list_]
    w, h = max(x + w for x, _, w, _ in rects), max(y + h for _, y, _, h in rects)
    image = image.crop((0, 0, w, h))
    if k != 1:
        image = resize(image, (round(w * k), round(h * k)))
        frames = {name: [[round(v * k, 2) for v in r] for r in list_] for name, list_ in frames.items()}
    return image, frames


def front(back, mask):
    """두더지가 닿을 수 있는 곳(구멍 둘레)의 앞 조각만 모은다"""
    W, H = back.size
    RX = min(W * .1, H * .15)
    rgba = np.dstack([np.asarray(back), np.asarray(mask)])
    pieces = []
    for fx, fy, s in LAYOUT:
        x, y, r = fx * W, fy * H, RX * s
        x0, x1 = max(0, int(x - 1.65 * r)), min(W, int(x + 1.65 * r))
        y0, y1 = max(0, int(y - 1.2 * r)), min(H, int(y + .5 * r))
        ys, xs = np.nonzero(rgba[y0:y1, x0:x1, 3] > 4)
        if not len(xs):
            sys.exit(f'front_mask에 구멍({fx}, {fy}) 앞 조각이 없습니다')
        x0, x1, y0, y1 = x0 + xs.min(), x0 + xs.max() + 1, y0 + ys.min(), y0 + ys.max() + 1
        pieces.append((rgba[y0:y1, x0:x1], x0 - x, y0 - y))
    width = max(sum(p.shape[1] + PAD for p, *_ in pieces[i:i + 3]) for i in (0, 3))
    rows = [max(p.shape[0] for p, *_ in pieces[i:i + 3]) + PAD for i in (0, 3)]
    out, rects = np.zeros((sum(rows), width, 4), np.uint8), []
    for i, (p, dx, dy) in enumerate(pieces):
        px = sum(q.shape[1] + PAD for q, *_ in pieces[i // 3 * 3:i])
        py = rows[0] * (i // 3)
        h, w = p.shape[:2]
        out[py:py + h, px:px + w] = p
        rects.append([px, py, w, h, round(float(dx), 2), round(float(dy), 2)])
    return Image.fromarray(out, 'RGBA'), rects


def pack(a, name, back, mask):
    w, h, ppr, limit = SIZES[name]
    wide, mask = back.resize((round(w * (1 + 2 * OVER[0])), round(h * (1 + OVER[1]))), Image.LANCZOS), mask.resize((w, h), Image.LANCZOS)
    left = round(w * OVER[0])
    back = wide.crop((left, 0, left + w, h))  # 가운데 16:9
    images, atlas = {'back': wide}, {'rx': min(w * .1, h * .15), 'over': OVER}
    images['front'], atlas['front'] = front(back, mask)
    for key, prefix in (('mole', 'normal'), ('gold', 'gold')):
        images[key], atlas[key] = sheet(a.mole, prefix, ppr)
    images['fx'], atlas['fx'] = shrink_fx(Image.open(a.fx / 'fx.png').convert('RGBA'), json.loads((a.fx / 'fx.json').read_text()), 1 if name == 'large' else .5)

    decoded = {k: v.width * v.height * 4 / 2**20 for k, v in images.items()}
    total = sum(decoded.values())
    print(name, ' '.join(f'{k} {v.width}x{v.height} {decoded[k]:.2f}' for k, v in images.items()), f'= {total:.2f} MB (상한 {limit})')
    if total > limit:
        sys.exit('디코드 메모리가 상한을 넘습니다')
    out = a.out / name
    out.mkdir(parents=True, exist_ok=True)
    for quality in range(92, 49, -4):
        for k, v in images.items():
            v.save(out / f'{k}.webp', quality=quality, alpha_quality=95, method=6)
        size = sum((out / f'{k}.webp').stat().st_size for k in images)
        if size <= MAX_FILES:
            break
    (out / 'atlas.json').write_text(json.dumps(atlas, separators=(',', ':')))
    print(f'  파일 {size / 1e6:.2f} MB (webp 품질 {quality}) → {out}')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('mole', type=Path); ap.add_argument('back', type=Path); ap.add_argument('fx', type=Path)
    ap.add_argument('--out', type=Path, default=Path(__file__).resolve().parent.parent / 'demo/img/mole')
    a = ap.parse_args()
    back = Image.open(a.back / 'back.png').convert('RGB')
    mask = Image.open(a.back / 'front_mask.png').convert('L')
    if abs(back.width / back.height - 16 / 9 * (1 + 2 * OVER[0]) / (1 + OVER[1])) > .01:
        sys.exit('배경이 여백까지 구워지지 않았습니다. env.py -- over를 먼저 돌리세요')
    for name in SIZES:
        pack(a, name, back, mask)


if __name__ == '__main__':
    main()
