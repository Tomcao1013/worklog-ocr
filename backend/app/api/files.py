import mimetypes
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.models import Submission, SubmissionImage, User

router = APIRouter(prefix="/files", tags=["files"])


@router.get("/images/{image_id}")
def get_image_file(
    image_id: int,
    variant: Literal["proc", "orig"] = Query(default="proc"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> FileResponse:
    img = db.get(SubmissionImage, image_id)
    if img is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片不存在")

    submission = db.get(Submission, img.submission_id)
    if submission is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="所属提交单不存在")

    if current_user.role != "admin" and submission.uploader_id != current_user.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权查看该原图")

    rel_path = img.proc_file_path if variant == "proc" else img.orig_file_path
    upload_root = settings.resolved_upload_dir
    full_path = (upload_root / rel_path).resolve()
    if not full_path.is_relative_to(upload_root) or not full_path.is_file():
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="图片文件不存在")

    media_type, _ = mimetypes.guess_type(str(full_path))
    return FileResponse(
        path=full_path,
        media_type=media_type or "application/octet-stream",
        headers={"Cache-Control": "private, max-age=3600"},
    )
