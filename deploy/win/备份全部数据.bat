@echo off
chcp 65001 >nul
setlocal
set "WORKLOG_SERVER_ROOT=%~dp0"
set "UV_PYTHON=3.12"
echo 正在备份数据库、原图和 .env 密钥，请妥善保管备份。
if exist "%~dp0.venv\Scripts\python.exe" (
    "%~dp0.venv\Scripts\python.exe" "%~dp0current\deploy\manage.py" full-backup %*
) else (
    uv run --no-project python "%~dp0current\deploy\manage.py" full-backup %*
)
set "result=%errorlevel%"
pause
exit /b %result%
