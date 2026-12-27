@echo off
chcp 65001 >nul
setlocal DisableDelayedExpansion
echo 将先校验更新包，请核对版本和在途任务后再确认。
set "WORKLOG_SERVER_ROOT=%~dp0"
set "UV_PYTHON=3.12"
(
    where uv >nul 2>&1 || (
        echo 请先在 PowerShell 安装 uv，重新打开窗口后再试。
        echo powershell -ExecutionPolicy ByPass -c "Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression"
        pause
        exit /b 1
    )
    if not "%~1"=="" (
        uv run --no-project python "%~dp0current\deploy\manage.py" upgrade --from-zip "%~1"
    ) else (
        uv run --no-project python "%~dp0current\deploy\manage.py" upgrade
    )
    if errorlevel 1 (
        pause
        exit /b 1
    )
    pause
    exit /b 0
)
