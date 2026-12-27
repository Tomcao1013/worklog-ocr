@echo off
chcp 65001 >nul
setlocal DisableDelayedExpansion
echo 正在安装，请保持联网。首次安装无需配置在线更新。
set "WORKLOG_SERVER_ROOT=%~dp0"
set "UV_PYTHON=3.12"
(
    if exist "%~dp0.venv\Scripts\python.exe" (
        "%~dp0.venv\Scripts\python.exe" "%~dp0current\deploy\manage.py" init %*
    ) else (
        where uv >nul 2>&1 || (
            echo 请先在 PowerShell 安装 uv，重新打开窗口后再试。
            echo powershell -ExecutionPolicy ByPass -c "Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression"
            pause
            exit /b 1
        )
        uv run --no-project python "%~dp0current\deploy\manage.py" init %*
    )
    if errorlevel 1 (
        pause
        exit /b 1
    )
    echo 请先记下管理员初始密码。仅本机使用请选 N。
    choice /C YN /N /M "是否允许同一专用网络的财务电脑和手机访问？[Y/N] "
    if errorlevel 2 goto ready
    if errorlevel 1 (
        echo 请在 Windows 管理员授权窗口中选择“是”。不会放行公用网络。
        uv run --no-project python "%~dp0current\deploy\manage.py" firewall
        if errorlevel 1 (
            echo 安装已完成，仍可在本机使用。需要局域网访问时请停服后重新运行初始化安装。
            pause
            exit /b 1
        )
    )
)
:ready
echo 请双击“启动服务.bat”，使用 admin 登录并修改密码。
pause
exit /b 0
