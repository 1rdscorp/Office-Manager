"""Draws the Office Manager app icon (build/icon.png and build/icon.ico).

Run from the repository root:  python build/make_icon.py   (needs Pillow)
"""
from PIL import Image, ImageDraw, ImageFont

SIZE = 1024
BLUE = (34, 87, 214)
DARK = (17, 27, 44)


def draw(size):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    pad = size * 0.06
    d.rounded_rectangle([pad, pad, size - pad, size - pad], radius=size * 0.2, fill=DARK)
    # A briefcase: handle, body, and the band across it.
    s = size
    d.rounded_rectangle([s * 0.36, s * 0.22, s * 0.64, s * 0.36], radius=s * 0.05, outline=BLUE, width=max(2, int(s * 0.045)))
    d.rounded_rectangle([s * 0.18, s * 0.31, s * 0.82, s * 0.78], radius=s * 0.08, fill=BLUE)
    d.rectangle([s * 0.18, s * 0.47, s * 0.82, s * 0.53], fill=DARK)
    d.rounded_rectangle([s * 0.45, s * 0.43, s * 0.55, s * 0.57], radius=s * 0.02, fill=(255, 255, 255))
    return img


big = draw(SIZE)
big.save("build/icon.png")
big.save("build/icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("wrote build/icon.png and build/icon.ico")
