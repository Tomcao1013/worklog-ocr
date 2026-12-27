@echo off
chcp 65001 >nul
setlocal
echo 正在进行停服体检，请等待服务安全关闭。
set "WORKLOG_SERVER_ROOT=%~dp0"
set "UV_PYTHON=3.12"
(
    if exist "%~dp0.venv\Scripts\python.exe" (
        "%~dp0.venv\Scripts\python.exe" "%~dp0current\deploy\manage.py" stop %*
    ) else (
        where uv >nul 2>&1 || (
            echo 请先在 PowerShell 安装 uv，重新打开窗口后再试。
            echo powershell -ExecutionPolicy ByPass -c "Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression"
            pause
            exit /b 1
        )
        uv run --no-project python "%~dp0current\deploy\manage.py" stop %*
    )
    if errorlevel 1 (
        pause
        exit /b 1
    )
    pause
    exit /b 0
)
