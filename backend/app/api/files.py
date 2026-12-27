import mimetypes
import os
import uuid
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from PIL import Image
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.models import Submission, SubmissionImage, User

router = APIRouter(prefix="/files", tags=["files"])


def _resolve_existing_image(upload_root: Path, rel_path: str | None) -> Path | None:
    if not rel_path:
        return None
    full_path = (upload_root / rel_path).resolve()
    if not full_path.is_relative_to(upload_root) or not full_path.is_file():
        return None
    return full_path


def _ensure_thumbnail(upload_root: Path, image_id: int, source_path: Path) -> Path:
    thumbs_dir = (upload_root / "thumbs").resolve()
    thumb_path = (thumbs_dir / f"{image_id}.jpg").resolve()
    if not thumbs_dir.is_relative_to(upload_root) or not thumb_path.is_relative_to(upload_root):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片文件不存在")

    needs_generate = True
    if thumb_path.is_file():
        try:
            needs_generate = source_path.stat().st_mtime > thumb_path.stat().st_mtime
        except OSError:
            needs_generate = True

    if needs_generate:
        thumbs_dir.mkdir(parents=True, exist_ok=True)
        tmp_path = thumbs_dir / f".{image_id}.{uuid.uuid4().hex}.tmp.jpg"
        try:
            with Image.open(source_path) as src_img:
                rgb_img = src_img.convert("RGB")
                rgb_img.thumbnail((480, 480))
                rgb_img.save(tmp_path, format="JPEG", quality=82)
            os.replace(tmp_path, thumb_path)
        except Exception:
            if tmp_path.exists():
                tmp_path.unlink(missing_ok=True)
            raise

    return thumb_path


@router.get("/images/{image_id}")
def get_image_file(
    image_id: int,
    variant: Literal["proc", "orig", "thumb"] = Query(default="proc"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> FileResponse:
    img = db.get(SubmissionImage, image_id)
    if img is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片不存在")

    submission = db.get(Submission, img.submission_id)
    if submission is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="所属提交单不存在")

    if submission.uploader_id != current_user.id and (
        current_user.role != "admin" or submission.status == "draft"
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看该原图")

    upload_root = settings.resolved_upload_dir

    if variant == "thumb":
        source_path = _resolve_existing_image(upload_root, img.proc_file_path) or _resolve_existing_image(
            upload_root, img.orig_file_path
        )
        if source_path is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片文件不存在")

        thumb_path = _ensure_thumbnail(upload_root, image_id, source_path)
        return FileResponse(
            path=thumb_path,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, max-age=3600"},
        )

    rel_path = img.proc_file_path if variant == "proc" else img.orig_file_path
    full_path = _resolve_existing_image(upload_root, rel_path)
    if full_path is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片文件不存在")

    media_type, _ = mimetypes.guess_type(str(full_path))
    return FileResponse(
        path=full_path,
        media_type=media_type or "application/octet-stream",
        headers={"Cache-Control": "private, max-age=3600"},
    )
