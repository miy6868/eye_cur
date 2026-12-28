"""풀잎은 풀밭 색(누런 올리브), 꽃잎은 들판의 노란 꽃 색으로 맞춘다: out/fx → out/fx_final"""
import json, numpy as np
from PIL import Image
from pathlib import Path
B = Path(__file__).resolve().parent / 'out'
im = np.asarray(Image.open(B/'fx/fx.png').convert('RGBA')).astype(float).copy()
frames = json.loads((B/'fx/fx.json').read_text())
for name, color, mid in (('blade', [128, 134, 44], 110), ('petal', [226, 184, 84], 190)):
    for x, y, w, h in frames[name]:
        c = im[y:y+h, x:x+w, :3]
        im[y:y+h, x:x+w, :3] = np.clip((c @ [.3, .59, .11])[..., None] / mid * np.array(color), 0, 255)
Image.fromarray(im.astype('uint8'), 'RGBA').save(B/'fx_final/fx.png')
