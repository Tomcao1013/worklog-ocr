import runpy
import sys
from unittest.mock import Mock

import pytest
from PIL import Image, ImageDraw, JpegImagePlugin

from app.services.ocr import preprocess
from app.services.ocr.preprocess import preprocess_image


def test_heic_opener_transposes_and_converts_to_rgb(tmp_path, monkeypatch):
    orig = tmp_path / "photo.HEIC"
    orig.write_bytes(b"\x00\x00\x00\x18ftypheic")
    proc = tmp_path / "out.jpg"
    decoded = Image.new("L", (80, 40), 128)
    decoded.getexif()[274] = 6
    plugin = Mock()
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "pillow_heif", plugin)
        patch.setattr(Image, "open", Mock(return_value=decoded))
        process = runpy.run_path(preprocess.__file__)["preprocess_image"]
        process(orig, proc, max_edge=40)

    plugin.register_heif_opener.assert_called_once_with()
    with Image.open(proc) as out:
        assert (out.format, out.mode, out.size) == ("JPEG", "RGB", (20, 40))


@pytest.mark.parametrize(
    ("name", "data"),
    [("photo.HEIF", b""), ("photo.heic", b"")]
    + [("upload.bin", b"\x00\x00\x00\x18ftyp" + brand)
       for brand in (b"heic", b"heix", b"mif1", b"msf1", b"hevc", b"hevx")],
)
def test_heif_without_plugin_gives_conversion_advice(tmp_path, monkeypatch, name, data):
    monkeypatch.setattr(preprocess, "pillow_heif", None)
    orig = tmp_path / name
    orig.write_bytes(data)
    with pytest.raises(ValueError, match="无法直接解码 HEIC/HEIF.*JPG.*PNG"):
        preprocess_image(orig, tmp_path / "out.jpg")


def test_heif_decode_failure_gives_conversion_advice(tmp_path, monkeypatch):
    monkeypatch.setattr(preprocess, "pillow_heif", Mock())
    orig = tmp_path / "broken.heic"
    orig.write_bytes(b"broken")
    with pytest.raises(ValueError, match="无法直接解码 HEIC/HEIF.*JPG.*PNG"):
        preprocess_image(orig, tmp_path / "out.jpg")


def test_exif_transpose_and_resize_and_444_subsampling(tmp_path):
    # Create 4000x3000 landscape image with EXIF Orientation=6 (90° CW -> portrait 3000x4000, scaled to max_edge=2560)
    orig = tmp_path / "sample_orig.jpg"
    proc = tmp_path / "sample_proc.jpg"
    img = Image.new("RGB", (4000, 3000), color=(255, 255, 255))
    draw = ImageDraw.Draw(img)
    draw.rectangle([100, 100, 400, 300], fill=(220, 20, 20))
    exif = img.getexif()
    exif[274] = 6  # Orientation=6
    img.save(orig, format="JPEG", exif=exif)

    res = preprocess_image(orig, proc, max_edge=2560)

    assert res.orig_width == 4000
    assert res.orig_height == 3000
    assert res.exif_orientation == 6
    assert res.applied_extra_rotate_cw == 0
    assert res.proc_width == 1920
    assert res.proc_height == 2560
    assert res.low_resolution is False
    with Image.open(proc) as out:
        assert out.mode == "RGB"
        assert out.size == (1920, 2560)
        assert out.getexif().get(274) is None
        # Verify 4:4:4 chroma subsampling (all 3 components 1x1, sampling=0)
        assert all(comp[1:3] == (1, 1) for comp in out.layer)
        assert JpegImagePlugin.get_sampling(out) == 0


def test_extra_rotate_no_upscale_and_low_resolution_flag(tmp_path):
    orig = tmp_path / "small_orig.png"
    proc = tmp_path / "nested" / "small_proc.jpg"
    # Fully transparent pixel in RGBA should flatten onto white RGB background
    img = Image.new("RGBA", (600, 400), color=(0, 0, 0, 0))
    img.save(orig)

    res = preprocess_image(orig, proc, max_edge=2560, extra_rotate_cw=90)

    assert res.orig_width == 600
    assert res.orig_height == 400
    assert res.exif_orientation is None
    assert res.applied_extra_rotate_cw == 90
    assert res.proc_width == 400
    assert res.proc_height == 600
    assert res.low_resolution is True
    with Image.open(proc) as out:
        assert out.mode == "RGB"
        assert out.size == (400, 600)
        r, g, b = out.getpixel((200, 300))
        assert (r, g, b) == (255, 255, 255)


def test_palette_transparency_and_non_rgb_converted_to_rgb(tmp_path):
    orig_p = tmp_path / "palette.png"
    proc_p = tmp_path / "palette_proc.jpg"
    img_p = Image.new("P", (1000, 800))
    img_p.putpalette([0, 0, 0] + [200, 0, 0] * 255)
    img_p.info["transparency"] = 0
    img_p.save(orig_p)

    res_p = preprocess_image(orig_p, proc_p, max_edge=2560)
    assert res_p.low_resolution is True  # short edge 800 < default LOW_RES_SHORT_EDGE (900)
    with Image.open(proc_p) as out:
        assert out.mode == "RGB"
        assert out.size == (1000, 800)
        # Transparent index 0 should flatten to white (allowing JPEG rounding)
        r, g, b = out.getpixel((500, 400))
        assert min(r, g, b) >= 250

    orig_l = tmp_path / "gray.png"
    proc_l = tmp_path / "gray_proc.jpg"
    Image.new("L", (900, 900), color=128).save(orig_l)
    res_l = preprocess_image(orig_l, proc_l, max_edge=2560)
    assert res_l.low_resolution is False
    with Image.open(proc_l) as out:
        assert out.mode == "RGB"
        assert out.size == (900, 900)


def test_invalid_extra_rotate_cw_raises(tmp_path):
    orig = tmp_path / "img.png"
    proc = tmp_path / "out.jpg"
    Image.new("RGB", (100, 100), color=(255, 255, 255)).save(orig)

    with pytest.raises(ValueError, match="extra_rotate_cw"):
        preprocess_image(orig, proc, extra_rotate_cw=45)
