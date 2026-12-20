from math import ceil

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.rate_limit import extract_client_ip, login_rate_limiter
from app.core.security import create_access_token, hash_password, verify_password
from app.models import User, utc_now
from app.schemas import ChangePasswordRequest, LoginRequest, TokenResponse, UserOut
from app.services.audit import log_audit

router = APIRouter(prefix="/auth", tags=["auth"])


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
    return TokenResponse(access_token=token, user=UserOut.model_validate(user))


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
    return TokenResponse(access_token=token, user=UserOut.model_validate(current_user))


@router.get("/me", response_model=UserOut)
def get_me(current_user: User = Depends(get_current_user)) -> UserOut:
    return UserOut.model_validate(current_user)
