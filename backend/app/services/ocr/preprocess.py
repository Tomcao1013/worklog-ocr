from pathlib import Path

from PIL import Image, ImageOps
from pydantic import BaseModel

EXIF_ORIENTATION_TAG = 274
LOW_RES_SHORT_EDGE = 900
VALID_ROTATIONS = {0, 90, 180, 270}


class PreprocessResult(BaseModel):
    orig_width: int
    orig_height: int
    proc_width: int
    proc_height: int
    exif_orientation: int | None = None
    applied_extra_rotate_cw: int = 0
    low_resolution: bool = False


def preprocess_image(
    orig_path: Path,
    proc_path: Path,
    max_edge: int = 2560,
    extra_rotate_cw: int = 0,
    low_res_short_edge: int = 900,
) -> PreprocessResult:
    if extra_rotate_cw not in VALID_ROTATIONS:
        raise ValueError(f"Unsupported extra_rotate_cw: {extra_rotate_cw}")

    with Image.open(orig_path) as raw:
        orig_w, orig_h = raw.size
        exif_orientation = raw.getexif().get(EXIF_ORIENTATION_TAG)
        img = ImageOps.exif_transpose(raw)

        if extra_rotate_cw:
            img = img.rotate(-extra_rotate_cw, expand=True)

        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            rgba = img.convert("RGBA")
            bg = Image.new("RGB", rgba.size, (255, 255, 255))
            bg.paste(rgba, mask=rgba.split()[-1])
            img = bg
        elif img.mode != "RGB":
            img = img.convert("RGB")

        w, h = img.size
        long_edge = max(w, h)
        if max_edge > 0 and long_edge > max_edge:
            scale = max_edge / long_edge
            img = img.resize((round(w * scale), round(h * scale)), Image.Resampling.LANCZOS)

        proc_w, proc_h = img.size
        proc_path.parent.mkdir(parents=True, exist_ok=True)
        img.save(proc_path, format="JPEG", quality=92, subsampling=0, optimize=True)

    return PreprocessResult(
        orig_width=orig_w,
        orig_height=orig_h,
        proc_width=proc_w,
        proc_height=proc_h,
        exif_orientation=int(exif_orientation) if exif_orientation is not None else None,
        applied_extra_rotate_cw=extra_rotate_cw,
        low_resolution=min(proc_w, proc_h) < low_res_short_edge,
    )
