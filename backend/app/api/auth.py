import json
from math import ceil

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import case, select
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.rate_limit import extract_client_ip, login_rate_limiter
from app.core.security import create_access_token, hash_password, verify_password
from app.core.seed import ADMIN_PASSWORD_CHANGED
from app.models import AppSetting, User, UserGuideProgress, utc_now
from app.schemas import ChangePasswordRequest, LoginRequest, TokenResponse, UserOut
from app.schemas.schemas import GuideStep, UserGuideEventRequest, UserGuideOut
from app.services.audit import log_audit
from app.services.settings_service import SettingsService

router = APIRouter(prefix="/auth", tags=["auth"])


def _user_out(user: User, db: Session) -> UserOut:
    result = UserOut.model_validate(user)
    result.ocr_provider = SettingsService.get_effective(db).ocr_provider
    result.is_mock_mode = result.ocr_provider == "mock"
    return result


def _raise_if_locked(retry_after: int | None) -> None:
    if retry_after is not None:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"登录失败次数过多，请 {ceil(retry_after / 60)} 分钟后再试",
            headers={"Retry-After": str(retry_after)},
        )


@router.post("/login", response_model=TokenResponse)
def login(
    payload: LoginRequest,
    request: Request,
    db: Session = Depends(get_db),
) -> TokenResponse:
    username = payload.username.strip()
    client_ip = extract_client_ip(request, settings.TRUST_PROXY_HEADERS)
    _raise_if_locked(login_rate_limiter.check(client_ip, username))

    user = db.scalar(select(User).where(User.username == username))
    if user is None or not verify_password(payload.password, user.password_hash):
        retry_after = login_rate_limiter.record_failure(
            client_ip,
            username,
            max_attempts=settings.LOGIN_RATE_LIMIT_MAX_ATTEMPTS,
            window_seconds=settings.LOGIN_RATE_LIMIT_WINDOW_SECONDS,
            lockout_seconds=settings.LOGIN_RATE_LIMIT_LOCKOUT_SECONDS,
        )
        _raise_if_locked(retry_after)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="账号或密码错误",
        )
    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="该账号已被停用，请联系管理员",
        )
    user.last_login_at = utc_now()
    log_audit(
        db,
        actor_id=user.id,
        action="auth.login",
        resource_type="user",
        resource_id=user.id,
        summary=f"用户 {user.username} 登录",
        request=request,
    )
    db.commit()
    db.refresh(user)
    token = create_access_token(
        user_id=user.id,
        role=user.role,
        token_version=user.token_version,
    )
    login_rate_limiter.record_success(client_ip, username)
    return TokenResponse(access_token=token, user=_user_out(user, db))


@router.post("/change-password", response_model=TokenResponse)
def change_password(
    body: ChangePasswordRequest,
    request: Request,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
) -> TokenResponse:
    if not verify_password(body.current_password, current_user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="当前密码不正确",
        )
    if body.new_password == body.current_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="新密码不能与当前密码相同",
        )

    current_user.password_hash = hash_password(body.new_password)
    current_user.token_version += 1
    if current_user.username == "admin":
        marker = db.get(AppSetting, ADMIN_PASSWORD_CHANGED)
        if marker is None:
            marker = AppSetting(key=ADMIN_PASSWORD_CHANGED)
            db.add(marker)
        else:
            marker.version += 1
        marker.value_json = json.dumps(True)
        marker.updated_by = current_user.id
    log_audit(
        db,
        actor_id=current_user.id,
        action="auth.change_password",
        resource_type="user",
        resource_id=current_user.id,
        summary=f"用户 {current_user.username} 修改密码",
        request=request,
    )
    db.commit()
    db.refresh(current_user)
    token = create_access_token(
        user_id=current_user.id,
        role=current_user.role,
        token_version=current_user.token_version,
    )
    return TokenResponse(access_token=token, user=_user_out(current_user, db))


_GUIDE_ORDER = {"new": 0, "started": 1, "uploaded": 2, "completed": 3}


def advance_user_guide_progress(db: Session, user_id: int, role: str, target_step: GuideStep) -> None:
    if role == "admin" and target_step == "uploaded":
        raise ValueError("管理员没有上传引导步骤")
    stmt = sqlite_insert(UserGuideProgress).values(user_id=user_id, role=role, step=target_step)
    db.execute(stmt.on_conflict_do_update(
        index_elements=[UserGuideProgress.user_id, UserGuideProgress.role],
        set_={"step": target_step, "updated_at": utc_now()},
        where=case(_GUIDE_ORDER, value=UserGuideProgress.step) < _GUIDE_ORDER[target_step],
    ))


@router.get("/guide", response_model=UserGuideOut)
def get_guide(
    current_user: User = Depends(get_current_user), db: Session = Depends(get_db),
) -> UserGuideOut:
    progress = db.get(UserGuideProgress, (current_user.id, current_user.role))
    if progress is None:
        return UserGuideOut(step="new", skipped=False)
    return UserGuideOut.model_validate(progress, from_attributes=True)


@router.post("/guide", response_model=UserGuideOut)
def update_guide(
    body: UserGuideEventRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> UserGuideOut:
    if body.event == "start":
        advance_user_guide_progress(db, current_user.id, current_user.role, "started")
    else:
        stmt = sqlite_insert(UserGuideProgress).values(
            user_id=current_user.id, role=current_user.role, skipped=True,
        )
        db.execute(stmt.on_conflict_do_update(
            index_elements=[UserGuideProgress.user_id, UserGuideProgress.role],
            set_={"skipped": True, "updated_at": utc_now()},
            where=UserGuideProgress.skipped.is_(False),
        ))
    result = get_guide(current_user, db)
    db.commit()
    return result


@router.get("/me", response_model=UserOut)
def get_me(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> UserOut:
    return _user_out(current_user, db)
