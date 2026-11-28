# Builds the tryout pictures in assets/ from web/public/email/moon-dawn-v2-*.jpg and sky-veil-v2-light.jpg.
# Run from emails/: python3 -I prototypes/make-assets.py
from pathlib import Path

from PIL import Image, ImageChops, ImageFilter, ImageStat

SRC = Path(__file__).resolve().parents[2] / "web/public/email"
OUT = Path(__file__).resolve().parent / "assets"
OUT.mkdir(exist_ok=True)
PAGE = {"night": (0x04, 0x05, 0x0F), "light": (0xF3, 0xF4, 0xFA)}


def load(field):
    return Image.open(SRC / f"moon-dawn-v2-{field}.jpg").convert("RGB")


def save(im, name, q=78):
    im.save(OUT / name, "JPEG", quality=q, optimize=True, progressive=True, subsampling=0)
    print(name, im.size, (OUT / name).stat().st_size, "bytes")


def mix(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def taller_light():
    """A: 1:1 instead of 2:1, by extending the sky upward, so 100% auto covers the figure at
    phone width; the foot fades into the sky's own colour, the figure's fallback, so a figure
    taller than the picture (narrow phones) runs on seamlessly."""
    src = load("light")
    w, h = src.size
    extra = w - h
    sky_tone = tuple(round(v) for v in ImageStat.Stat(src.crop((0, 0, w, 24))).mean)
    deep = tuple(round(v * 0.8) for v in sky_tone)
    # Each column continues its own top colour, blurred so the extension has no seam or banding.
    top = src.crop((0, 0, w, 24)).resize((w, 1), Image.Resampling.BOX).resize((w, extra))
    top = top.filter(ImageFilter.GaussianBlur(12))
    grad = Image.linear_gradient("L").resize((w, extra))  # 0 at the top, 255 at the seam
    sky = Image.composite(top, Image.new("RGB", (w, extra), deep), grad)
    # Faint grain, like the photo's own, so JPEG does not band the smooth extension into blocks.
    grain = Image.effect_noise((w, extra), 4).convert("RGB")
    sky = Image.blend(sky, ImageChops.add(sky, grain, 1.0, -128), 0.5)
    im = Image.new("RGB", (w, h + extra))
    im.paste(sky, (0, 0))
    im.paste(src, (0, extra))
    px = im.load()
    start = int(im.height * 0.84)
    for y in range(start, im.height):
        t = ((y - start) / (im.height - 1 - start)) ** 1.2
        for x in range(w):
            px[x, y] = mix(px[x, y], deep, t)
    save(im, "a-light-tall.jpg", 72)
    print("  fallback (sky, faded foot)", "#%02x%02x%02x" % deep)


def strip(field):
    """C: a 3.25:1 strip around the dawn arc and the ridge (~100 px tall on a phone)."""
    im = load(field).crop((0, 170, 1072, 500))
    save(im, f"c-strip-{field}.jpg")


def fade(field):
    """E: the picture fades into the page colour at the bottom, so text can follow on the page."""
    im = load(field)
    w, h = im.size
    start = int(h * 0.62)
    px = im.load()
    for y in range(start, h):
        t = ((y - start) / (h - 1 - start)) ** 1.4
        for x in range(w):
            px[x, y] = mix(px[x, y], PAGE[field], t)
    save(im, f"e-fade-{field}.jpg")


def bottom_night():
    """F: the unfaded picture fading into the night page at its top, sides and (briefly) foot, so
    it sits at the email's foot with no edge and the ground stays mostly whole."""
    im = load("light")
    w, h = im.size
    px = im.load()
    for y in range(h):
        # Mostly the top, where the sky rises out of the page; a short fade at the foot too.
        ty = max(max(0.0, 1 - y / (h * 0.42)) ** 1.6, max(0.0, (y - h * 0.86) / (h * 0.14)) ** 1.4)
        for x in range(w):
            tx = max(0.0, 1 - min(x, w - 1 - x) / (w * 0.12)) ** 1.6
            t = max(ty, tx)
            if t > 0:
                px[x, y] = mix(px[x, y], PAGE["night"], t)
    save(im, "f-bottom-night.jpg")


def footer_banner():
    """G: the sky plate under the footer text. Its top fades into one flat sky colour (light: the
    panel's own colour, the text's ground) or into the night page and its sides (dark), so the
    text sits on clean sky and the nebula only shows below it."""
    src = Image.open(SRC / "sky-veil-v2-light.jpg").convert("RGB")
    w, h = src.size
    band = tuple(round(c) for c in ImageStat.Stat(src.crop((0, 0, w, round(h * 0.06)))).mean)
    for field, ground, sides in (("light", band, False), ("night", PAGE["night"], True)):
        im = src.copy()
        px = im.load()
        for y in range(h):
            ty = max(0.0, 1 - y / (h * 0.45)) ** 1.5
            for x in range(w):
                tx = max(0.0, 1 - min(x, w - 1 - x) / (w * 0.12)) ** 1.6 if sides else 0.0
                t = max(ty, tx)
                if t > 0:
                    px[x, y] = mix(px[x, y], ground, t)
        save(im, f"g-banner-{field}.jpg")
    print("  light panel colour", "#%02x%02x%02x" % band)


taller_light()
bottom_night()
footer_banner()
for f in ("night", "light"):
    strip(f)
    fade(f)
