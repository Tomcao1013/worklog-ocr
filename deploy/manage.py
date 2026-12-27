"""WorklogServer 控制台。仅用 Python 3.11+ 标准库，首次安装无需虚拟环境。"""

import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import webbrowser
import zipfile
from contextlib import closing, contextmanager
from logging.handlers import RotatingFileHandler
from pathlib import Path

PACKAGE = Path(__file__).resolve().parents[1]
SERVER_ROOT = Path(os.environ.get("WORKLOG_SERVER_ROOT") or (
    PACKAGE.parent if PACKAGE.name == "current" else PACKAGE
)).resolve()
INSTALL_UV = (
    'powershell -ExecutionPolicy ByPass -c '
    '"Invoke-RestMethod https://astral.sh/uv/install.ps1 | Invoke-Expression"'
)
REQUIRED_FILES = {
    "VERSION", "backend/app/main.py", "backend/pyproject.toml", "backend/uv.lock",
    "frontend_dist/index.html", "deploy/manage.py",
}


class ManageError(RuntimeError):
    """可直接显示给操作者的错误，不包含密钥或远端响应正文。"""


def require_uv() -> None:
    if not shutil.which("uv"):
        raise ManageError(f"请在 PowerShell 中安装 uv，重新打开窗口后再试。\n{INSTALL_UV}")


def read_env(path: Path) -> dict[str, str]:
    if not path.is_file():
        raise ManageError("缺少外层 .env，请先运行初始化安装。")
    values = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        key, sep, value = line.partition("=")
        if sep and not key.lstrip().startswith("#"):
            values[key.strip()] = value.split(" #", 1)[0].strip().strip("\"'")
    return values


def lan_ip() -> str:
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            return sock.getsockname()[0]
    except OSError:
        try:
            return socket.gethostbyname(socket.gethostname())
        except OSError:
            return socket.gethostname()


def health(port: int, version: str) -> dict:
    # 系统代理只用于下载，绝不能将本地健康检查发给代理。
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/api/health", timeout=1) as response:
            body = json.load(response)
        if body.get("status") == "ok" and body.get("version") == version:
            return body
    except (OSError, ValueError, AttributeError):
        return {}
    return {}


def show_access(port: int, info: dict) -> None:
    local = f"http://127.0.0.1:{port}"
    print(f"本机网址：{local}")
    print(f"局域网 IP：http://{lan_ip()}:{port}")
    print(f"主机名：http://{socket.gethostname()}:{port}")
    mode = {True: "体验模拟", False: "正式"}.get(info.get("is_mock_mode"), "未知，请检查服务")
    print(f"OCR 模式：{mode}")
    if info and os.name == "nt" and os.getenv("WORKLOG_NO_OPEN") != "1":
        try:
            if webbrowser.open(local):
                return
        except (OSError, webbrowser.Error):
            pass
        print("请手动打开本机网址。")


def port_owner(port: int) -> str:
    if os.name == "nt":
        query = (
            f"Get-NetTCPConnection -LocalPort {port} -State Listen | "
            "ForEach-Object { (Get-Process -Id $_.OwningProcess).ProcessName }"
        )
        args = ["powershell.exe", "-NoProfile", "-Command", query]
    else:
        args = ["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-Fc"]
    try:
        lines = subprocess.run(args, capture_output=True, text=True, timeout=5, check=False).stdout.splitlines()
        for line in lines:
            if os.name == "nt" or line.startswith("c"):
                return line if os.name == "nt" else line[1:]
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        pass
    return "未知进程"


class ShutdownBusy(ManageError):
    pass


class Shutdown:
    def __init__(self, run: Path, port: int):
        self.port = port
        token_file = run / "shutdown.token"
        if not token_file.is_file():
            raise ManageError("未找到 shutdown.token，请核实服务版本和运行目录。")
        self.token = token_file.read_text(encoding="utf-8").strip()
        if not self.token:
            raise ManageError("shutdown.token 为空，已取消停服。")

    def request(self, action: str, *, body: dict | None = None) -> dict:
        # 直连回环地址，不走代理，也不跟随重定向转发令牌。
        method = "GET" if action == "shutdown-check" else "POST"
        with closing(http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)) as conn:
            headers = {"X-Shutdown-Token": self.token}
            if body is not None:
                headers["Content-Type"] = "application/json"
            conn.request(method, f"/api/system/{action}", json.dumps(body) if body is not None else None, headers)
            response = conn.getresponse()
            if action == "shutdown" and response.status == 409:
                raise ShutdownBusy("仍有在途写请求或识别任务未完成，暂无法停服")
            if not 200 <= response.status < 300:
                raise ManageError(f"停服接口 {action} 返回 HTTP {response.status}，已中止。")
            return json.load(response) if method == "GET" else {}

    def check(self, *, display: bool = True) -> tuple[bool, bool]:
        state = self.request("shutdown-check")
        jobs = state.get("active_ocr_count")
        users = state.get("active_users_count")
        safe = state.get("can_shutdown_safely")
        if (type(jobs) is not int or type(users) is not int
                or min(jobs, users) < 0 or type(safe) is not bool):
            raise ManageError("停服体检结果无效，已中止。")
        requests = state.get("in_flight_requests")
        if type(requests) is not int or requests < 0:
            raise ManageError("停服体检缺少有效的 in_flight_requests，无法确认排水完成。")
        idle = jobs == 0 and requests == 0
        safe = safe and idle and not users
        if display:
            print(f"在途请求：{requests}")
            print(f"在途 OCR：{jobs}")
            print(f"活跃同事：{users}")
            print(f"可安全关闭：{'是' if safe else '否'}")
        return idle, safe

    def begin(self, force: bool = False) -> None:
        if force:
            self.request("shutdown?force=true")
            return
        _, safe = self.check()
        try:
            timeout = int(os.getenv("WORKLOG_DRAIN_TIMEOUT", "120"))
        except ValueError as exc:
            raise ManageError("WORKLOG_DRAIN_TIMEOUT 必须为正整数秒。") from exc
        if timeout <= 0:
            raise ManageError("WORKLOG_DRAIN_TIMEOUT 必须为正整数秒。")
        try:
            self.request("drain")
            if not safe and sys.stdin.isatty():
                choice = input("1 等待在途请求和识别完成 / 2 暂不关闭 / 3 强制关闭 [2]：").strip()
                if choice not in ("1", "3"):
                    raise ManageError("已取消关闭，服务继续运行。")
                force = choice == "3"
            if force:
                try:
                    self.request("shutdown")
                except ShutdownBusy:
                    self.request("shutdown?force=true")
                return
            print(f"正在等待在途请求和 OCR 完成（最多 {timeout} 秒）…")
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                idle, _ = self.check(display=False)
                if idle and time.monotonic() < deadline:
                    try:
                        self.request("shutdown")
                        return
                    except ShutdownBusy:
                        pass  # 体检后又有保存进入，沿用原截止时间继续排水。
                time.sleep(max(0, min(1, deadline - time.monotonic())))
            raise ManageError(f"排水等待超时（{timeout} 秒），已取消关闭。")
        except BaseException:
            try:
                self.request("drain", body={"enabled": False})
            except Exception:
                print("无法确认已解除排水，请立即检查服务维护状态。", file=sys.stderr)
            raise


def github(url: str, token: str, *, asset: bool = False) -> bytes:
    if not url.startswith("https://api.github.com/"):
        raise ManageError("Release 附件 API 地址无效。")
    request = urllib.request.Request(url, headers={
        "Accept": "application/octet-stream" if asset else "application/vnd.github+json",
        "User-Agent": "worklog-ocr-updater",
    })
    if token:
        # 私有附件会跳转到临时下载地址，不能把 PAT 交给重定向目标。
        request.add_unredirected_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()
    except urllib.error.HTTPError as exc:
        raise ManageError(f"GitHub HTTP {exc.code}，请检查仓库、Release 和只读 PAT。") from None
    except OSError:
        raise ManageError("无法连接 GitHub，请检查网络、代理或使用 update --from-zip。") from None


def verify_checksum(archive: Path, checksum: bytes) -> None:
    fields = checksum.split()
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    if not fields or fields[0].lower() != digest.encode("ascii"):
        raise ManageError("SHA-256 校验失败，已取消更新。")


def check_package(archive: zipfile.ZipFile) -> str:
    names = set(archive.namelist())
    if not REQUIRED_FILES <= names:
        raise ManageError("压缩包缺少必需文件，请使用完整的 Release 附件。")
    for name in names:
        parts = name.removesuffix("/").split("/")
        if "\\" in name or ":" in name or any(
            not p or p.endswith((".", " ")) or p.lower() == ".env" for p in parts
        ):
            raise ManageError("压缩包中存在不安全的文件路径。")
    tag = archive.read("VERSION").decode().strip()
    if not re.fullmatch(r"(?:v[A-Za-z0-9._+-]+|[0-9][A-Za-z0-9._+-]*)", tag):
        raise ManageError("压缩包中的 VERSION 无效。")
    return tag


def rename(source: Path, target: Path) -> None:
    for attempt in range(5):
        try:
            source.rename(target)
            return
        except PermissionError:
            if attempt == 4:
                raise ManageError("版本目录被占用，请关闭相关窗口或程序后重试。") from None
            time.sleep(0.5)


def process_command(pid: int) -> str:
    # 核实 PID 对应的完整命令，避免重启后 PID 被无关进程复用。
    if os.name == "nt":
        query = (
            "[Console]::OutputEncoding = [Text.Encoding]::UTF8; "
            "$ErrorActionPreference = 'Stop'; "
            f"(Get-CimInstance Win32_Process -Filter 'ProcessId = {pid}').CommandLine"
        )
        args = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", query]
    else:
        args = ["ps", "-ww", "-p", str(pid), "-o", "command="]
    result = subprocess.run(
        args, check=False, capture_output=True, encoding="utf-8", errors="replace", timeout=5
    )
    if result.returncode and (os.name == "nt" or result.returncode != 1):
        raise ManageError("无法核实服务进程，已取消操作。")
    return result.stdout.strip()


def checked_upload(root: Path, path: Path) -> int:
    info = path.lstat()
    if (os.path.islink(path)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            or not path.resolve(strict=True).is_relative_to(root)):
        raise ManageError(f"拒绝 uploads 符号链接、重解析点或越界路径：{path}")
    return info.st_mode


def image_digest(path: Path) -> tuple[int, bytes]:
    with path.open("rb") as stream:
        before = os.fstat(stream.fileno())
        digest = hashlib.file_digest(stream, "sha256").digest()
    after = path.lstat()
    if (not os.path.samestat(before, after) or before.st_size != after.st_size
            or before.st_mtime_ns != after.st_mtime_ns):
        raise ManageError(f"校验期间图片发生变化：{path}")
    return before.st_size, digest


def verify_image(root: Path, target: Path, relative: Path, *, optional: bool = False) -> None:
    if relative.anchor or '..' in relative.parts or not relative.parts:
        raise ManageError(f"数据库图片路径越界：{relative}")
    dest = target / relative

    def checked_source() -> Path:
        source = root
        checked_upload(root, source)
        for part in relative.parts:
            source /= part
            mode = checked_upload(root, source)
        if not stat.S_ISREG(mode):
            raise ManageError(f"uploads 中存在非常规文件：{source}")
        return source

    try:
        saved = image_digest(dest) if dest.is_file() else None
        try:
            source = checked_source()
        except FileNotFoundError:
            if optional and saved is None:
                return
            raise
        expected = image_digest(source)
        if saved == expected:
            return
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
            pending = Path(tmp.name)
        shutil.copy2(checked_source(), pending)
        if image_digest(pending) != expected or image_digest(checked_source()) != expected:
            raise ManageError(f"补拷期间图片发生变化或校验失败：{relative}")
        pending.replace(dest)
    except FileNotFoundError as exc:
        raise ManageError(f"备份缺少数据库引用的图片：{relative}") from exc


class Server:
    def __init__(self, root: Path):
        self.root = root.resolve()
        self.current = self.root / "current"
        self.previous = self.root / "previous"
        self.env_file = self.root / ".env"
        self.venv = self.root / ".venv"
        self.python = self.venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        self.storage = self.root / "storage"
        self.db = self.storage / "data/worklog.db"
        self.run = self.storage / "run"
        self.pid_file = self.run / "server.pid"

    @contextmanager
    def control_lock(self):
        """互斥双击操作。退出时由系统随文件关闭释放锁。"""
        self.run.mkdir(parents=True, exist_ok=True)
        with (self.run / "manage.lock").open("a+b") as lock:
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                raise ManageError("已有运维操作正在执行，请稍后再试。") from None
            yield

    def version(self) -> str:
        return (self.current / "VERSION").read_text(encoding="utf-8").strip()

    def port(self) -> int:
        value = read_env(self.env_file).get("WORKLOG_PORT", "8000")
        if not re.fullmatch(r"[0-9]{1,5}", value) or not 1 <= int(value) <= 65535:
            raise ManageError("WORKLOG_PORT 必须是 1 到 65535 之间的整数。")
        return int(value)

    def paths(self) -> dict[str, str]:
        return {
            "DATABASE_URL": f"sqlite:///{self.db.as_posix()}",
            "UPLOAD_DIR": (self.storage / "uploads").as_posix(),
            "FRONTEND_DIST_DIR": (self.current / "frontend_dist").as_posix(),
        }

    def sync(self) -> None:
        subprocess.run(
            ["uv", "sync", "--frozen", "--no-dev"],
            cwd=self.current / "backend",
            env={**os.environ, "UV_PROJECT_ENVIRONMENT": str(self.venv)},
            check=True,
        )

    def init(self) -> None:
        require_uv()
        if not all((self.current / name).is_file() for name in REQUIRED_FILES):
            raise ManageError("请将首个 Release 的内容解压到 WorklogServer/current/。")
        if self.running_pid():
            raise ManageError("请先关闭服务，再运行初始化安装。")
        for folder in ("data", "uploads", "backups", "run"):
            (self.storage / folder).mkdir(parents=True, exist_ok=True)
        password = None
        if not self.env_file.exists():
            password = secrets.token_urlsafe(12)
            values = {
                "APP_ENV": "production", "SEED_DEMO": "0", "WORKLOG_PORT": "8000",
                "SECRET_KEY": secrets.token_urlsafe(48),
                "APP_CONFIG_ENC_KEY": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
                "INIT_ADMIN_PASSWORD": password,
                **self.paths(), "GITHUB_REPO": "", "GITHUB_TOKEN": "",
            }
            fd = os.open(self.env_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                for key, value in values.items():
                    stream.write(f"{key}={value}\n")
        else:
            print("保留已有 .env，不重置密钥或密码。")
        self.sync()
        if password:
            if sys.stdout.isatty():
                print(f"admin 初始密码（仅显示一次） {password}")
            else:
                print("请从外层 .env 中查看 admin 初始密码。")
            print("首次登录后请立即修改密码，妥善保管 .env。")
        print("安装完成。仅本机使用无需放行防火墙。")

    def firewall(self) -> None:
        port = self.port()
        rule = (f"New-NetFirewallRule -DisplayName Worklog-OCR-{port} -Direction Inbound "
                f"-Action Allow -Protocol TCP -LocalPort {port} -Profile Private -ErrorAction Stop")
        if os.name != "nt":
            print(f"请在 Windows 管理员 PowerShell 中执行：\n{rule}")
            return
        script = (
            "$ErrorActionPreference = 'Stop'; "
            "$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru "
            f"-ArgumentList '-NoProfile -NonInteractive -Command {rule}'; exit $p.ExitCode"
        )
        result = subprocess.run(["powershell.exe", "-NoProfile", "-Command", script], check=False)
        if result.returncode:
            raise ManageError("防火墙放行已取消或失败。可稍后重新运行 firewall。")
        print(f"已放行专用网络 TCP 端口 {port}。")

    def running_pid(self) -> int | None:
        service = self.running_service()
        return service[0] if service else None

    def running_service(self) -> tuple[int, int] | None:
        if not self.pid_file.exists():
            return None
        pid = int(self.pid_file.read_text(encoding="ascii").strip())
        if pid <= 1:
            raise ManageError("server.pid 无效，请先核实服务进程。")
        command = process_command(pid)
        if not command or "<defunct>" in command:
            self.pid_file.unlink(missing_ok=True)
            return None
        match = re.fullmatch(
            rf'"?{re.escape(str(self.python))}"? -m uvicorn app\.main:app '
            r'--host 0\.0\.0\.0 --port ([0-9]+) --workers 1 --no-proxy-headers'
            rf'(?: --log-config "?{re.escape(str(self.run / "uvicorn-logging.json"))}"?)?',
            command,
            flags=re.IGNORECASE if os.name == "nt" else 0,
        )
        if not match or not 1 <= int(match[1]) <= 65535:
            raise ManageError("PID 对应的命令不匹配，未停止进程。请核实 storage/run/server.pid。")
        return pid, int(match[1])

    def start(self) -> None:
        port = self.port()
        version = self.version()
        if self.running_pid():
            print(f"服务已在运行 {version}")
            show_access(port, health(port, version))
            return
        if not self.python.is_file():
            raise ManageError("缺少虚拟环境，请先运行初始化安装。")
        with socket.socket() as probe:
            probe.settimeout(1)
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise ManageError(f"端口 {port} 已被占用（{port_owner(port)}），请关闭占用程序或修改 .env 的 WORKLOG_PORT。")

        options = {"start_new_session": True}
        if os.name == "nt":
            options = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS}
        # 外层 .env 持有生产配置，避免继承开发终端中的演示开关和密钥。
        config = read_env(self.env_file)
        child_env = {
            **os.environ, **self.paths(),
            "APP_ENV": config.get("APP_ENV", "production"),
            "SEED_DEMO": config.get("SEED_DEMO", "0"),
            "WORKLOG_ENV_FILE": str(self.env_file),
            "WORKLOG_SHUTDOWN_TOKEN_PATH": str(self.run / "shutdown.token"),
            "UV_PROJECT_ENVIRONMENT": str(self.venv),
            "PYTHONUTF8": "1",
        }
        for key in ("GITHUB_TOKEN", "SECRET_KEY", "APP_CONFIG_ENC_KEY", "INIT_ADMIN_PASSWORD"):
            child_env.pop(key, None)
        log_path = self.run / "server.log"
        # An inherited stdout/stderr handle would prevent renaming server.log on Windows.
        crash_path = self.run / "server-crash.log"
        max_bytes = 5 * 1024 * 1024
        for path in (log_path, crash_path):
            if path.exists() and path.stat().st_size >= max_bytes:
                with closing(RotatingFileHandler(path, backupCount=3, encoding="utf-8")) as handler:
                    handler.doRollover()
        log_config = self.run / "uvicorn-logging.json"
        log_config.write_text(json.dumps({
            "version": 1,
            "disable_existing_loggers": False,
            "formatters": {"default": {"format": "%(asctime)s %(levelname)s %(name)s: %(message)s"}},
            "handlers": {"file": {
                "class": "logging.handlers.RotatingFileHandler", "formatter": "default",
                "filename": str(log_path), "maxBytes": max_bytes, "backupCount": 3, "encoding": "utf-8",
            }},
            "root": {"level": "INFO", "handlers": ["file"]},
            "loggers": {
                name: {"level": "INFO", "handlers": ["file"], "propagate": False}
                for name in ("uvicorn", "uvicorn.error", "uvicorn.access")
            },
        }), encoding="utf-8")
        with crash_path.open("ab") as log:
            proc = subprocess.Popen(
                [str(self.python), "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0",
                 "--port", str(port), "--workers", "1", "--no-proxy-headers", "--log-config", str(log_config)],
                cwd=self.current / "backend", env=child_env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, **options,
            )
        try:
            self.pid_file.write_text(str(proc.pid), encoding="ascii")
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and proc.poll() is None:
                if info := health(port, version):
                    print(f"服务已就绪 {version}，PID {proc.pid}")
                    break
                time.sleep(0.5)
            else:
                raise ManageError("启动或健康检查失败，请查看 storage/run/server.log 和 server-crash.log。")
        except BaseException:
            if proc.poll() is None:
                self.terminate(proc.pid, proc)
            self.pid_file.unlink(missing_ok=True)
            raise

        show_access(port, info)

    def terminate(self, pid: int, child: subprocess.Popen | None = None) -> None:
        deadline = time.monotonic() + 10
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=8,
                check=False,
            )
        else:
            os.kill(pid, signal.SIGTERM)
        while time.monotonic() < deadline:
            exited = child.poll() is not None if child else not self.running_pid()
            if exited:
                return
            if os.name != "nt" and time.monotonic() >= deadline - 2:
                os.kill(pid, signal.SIGKILL)
            time.sleep(0.2)
        raise ManageError("服务未能在 10 秒内退出，已中止操作。")

    def stop(self, *, force: bool = False) -> bool:
        service = self.running_service()
        if service:
            pid, port = service
            Shutdown(self.run, port).begin(force)
            deadline = time.monotonic() + 30
            while self.running_pid() == pid:
                if time.monotonic() >= deadline:
                    print("优雅关闭超时，正在终止已核实的服务进程。")
                    self.terminate(pid)
                    break
                time.sleep(0.5)
            print("服务已关闭。")
        else:
            print("服务未运行。")
        return bool(service)

    def status(self) -> None:
        pid, port, version = self.running_pid(), self.port(), self.version()
        state = "运行中" if pid else "已停止"
        result = "正常" if pid and health(port, version) else "不可用"
        print(f"{state} | PID {pid or '-'} | 端口 {port} | 版本 {version} | 健康检查 {result}")

    def snapshot(self, path: Path) -> None:
        with (
            closing(sqlite3.connect(self.db.as_uri() + "?mode=ro", uri=True)) as src,
            closing(sqlite3.connect(path)) as dst,
        ):
            src.backup(dst)

    def copy_uploads(self, target: Path) -> None:
        root = self.storage / "uploads"

        def copy(path: Path) -> None:
            mode = checked_upload(root, path)
            dest = target / path.relative_to(root)
            if stat.S_ISDIR(mode):
                dest.mkdir()
                for child in path.iterdir():
                    try:
                        copy(child)
                    except FileNotFoundError:
                        # 热备期间可能删除文件，稍后以数据库快照的引用为准。
                        continue
            elif stat.S_ISREG(mode):
                shutil.copy2(path, dest)
            else:
                raise ManageError(f"uploads 中存在非常规文件：{path}")

        copy(root)

    def verify_snapshot(self, database: Path, target: Path) -> None:
        root = self.storage / "uploads"
        # SQLite 只读连接可能跳过 CHECK 约束检查；仅对 staging 副本使用读写连接。
        with closing(sqlite3.connect(database.as_uri() + "?mode=rw", uri=True)) as db:
            if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
                raise ManageError("备份数据库完整性校验失败。")
            columns = {row[1] for row in db.execute("PRAGMA table_info(submission_images)")}
            paths = [c for c in ("orig_file_path", "proc_file_path", "file_path") if c in columns]
            if not paths:
                raise ManageError("备份数据库缺少 submission_images 图片路径字段。")
            image_id = "id" if "id" in columns else "NULL"
            for ident, *row in db.execute(f"SELECT {image_id}, {', '.join(paths)} FROM submission_images"):
                references = {Path(value) for value in row if value}
                for relative in references:
                    verify_image(root, target, relative)
                if isinstance(ident, int):
                    verify_image(root, target, Path("thumbs") / f"{ident}.jpg", optional=True)
                for column, value in zip(paths, row):
                    if not value or column == "proc_file_path":
                        continue
                    original = Path(value)
                    stem = original.stem.removesuffix("_orig")
                    for suffix in ("_proc.jpg", "_thumb.jpg"):
                        sibling = original.with_name(stem + suffix)
                        if sibling not in references:
                            verify_image(root, target, sibling, optional=True)

    def full_backup(self) -> Path:
        uploads = self.storage / "uploads"
        if not (self.db.is_file() and uploads.is_dir() and self.env_file.is_file()):
            raise ManageError("缺少数据库、storage/uploads 或 .env，无法生成完整备份。")
        folder = self.storage / "backups"
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / time.strftime("full-%Y%m%d-%H%M%S")
        if dest.exists():
            raise ManageError("本秒已有完整备份，请稍后重试。")
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            stage = Path(tmp) / "full"
            (stage / "storage/data").mkdir(parents=True)
            stage.chmod(0o700)
            target = stage / "storage/uploads"
            self.copy_uploads(target)
            database = stage / "storage/data/worklog.db"
            try:
                self.snapshot(database)
                self.verify_snapshot(database, target)
            except sqlite3.DatabaseError as exc:
                raise ManageError("SQLite 热备或完整性校验失败。") from exc
            shutil.copy2(self.env_file, stage / ".env")
            (stage / ".env").chmod(0o600)
            (stage / "恢复说明.txt").write_text(
                "1. 关闭服务，将现有 storage/data、storage/uploads 和 .env 移到安全位置留存。\n"
                "2. 将本备份的 storage 和 .env 复制到 WorklogServer 根目录（不是 current），保留目录结构。\n"
                "3. 双击启动服务，登录核对单据及原图。备份含 .env 密钥，请离线妥善保管，勿外传。\n",
                encoding="utf-8",
            )
            stage.rename(dest)
        print(f"完整备份：{dest}\n含 .env 密钥及原始单据，请离线妥善保管，勿外传。")
        return dest

    def backup(self) -> Path | None:
        if not self.db.is_file():
            print("尚无 worklog.db，跳过备份。")
            return None
        folder = self.storage / "backups"
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / time.strftime("worklog-%Y%m%d-%H%M%S.db")
        while dest.exists():
            time.sleep(0.1)
            dest = folder / time.strftime("worklog-%Y%m%d-%H%M%S.db")
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            path = Path(tmp) / "backup.db"
            self.snapshot(path)
            path.rename(dest)
        copies = sorted(
            p for p in folder.iterdir()
            if p.is_file() and re.fullmatch(r"worklog-\d{8}-\d{6}\.db", p.name)
        )
        for old in copies[:-30]:
            old.unlink()
        print(f"仅数据库热备份（不含原图和 .env）：{dest}")
        return dest

    def download(self, dest: Path, force: bool) -> tuple[str, str] | None:
        config = read_env(self.env_file)
        repo, token = config.get("GITHUB_REPO", ""), config.get("GITHUB_TOKEN", "")
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII):
            raise ManageError("在线更新请在外层 .env 填写 GITHUB_REPO=owner/repo（私有库另填只读 GITHUB_TOKEN），或将 ZIP 拖到更新版本.bat。")
        release = json.loads(github(f"https://api.github.com/repos/{repo}/releases/latest", token))
        tag = release["tag_name"]
        if not force and self.version().removeprefix("v") == tag.removeprefix("v"):
            print("已是最新版本。")
            return None
        assets = {item["name"]: item["url"] for item in release["assets"]}
        name = f"worklog-ocr-{tag}.zip"
        if name not in assets or name + ".sha256" not in assets:
            raise ManageError("Release 缺少 ZIP 或对应的 .sha256 附件。")
        dest.write_bytes(github(assets[name], token, asset=True))
        verify_checksum(dest, github(assets[name + ".sha256"], token, asset=True))
        return tag, release.get("body") or ""

    def rotate(self, source: Path, old: Path) -> None:
        rename(self.current, old)
        try:
            rename(source, self.current)
        except BaseException:
            rename(old, self.current)
            raise

    def activate(self) -> None:
        for script in (self.current / "deploy/win").glob("*.bat"):
            shutil.copyfile(script, self.root / script.name)
        self.sync()
        self.start()

    def rollback(self) -> None:
        if not (self.previous / "VERSION").is_file():
            raise ManageError("没有可回滚的 previous 版本。")
        require_uv()
        print("回滚仅切换程序版本，全部数据库与原始单据图片均完整保留，不会被覆盖。")
        self.stop()
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            self.rotate(self.previous, Path(tmp) / "failed")
        self.activate()

    def update(self, *, from_zip: Path | None = None, force: bool = False, yes: bool = False) -> None:
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            path = Path(tmp) / "release.zip"
            if from_zip is None:
                release = self.download(path, force)
                if release is None:
                    return
                expected, notes = release
            else:
                expected, notes = None, ""
                shutil.copyfile(from_zip, path)
                digest = Path(f"{from_zip}.sha256")
                if not digest.is_file():
                    raise ManageError("请在本地 ZIP 旁放置同名 .zip.sha256 校验文件。")
                verify_checksum(path, digest.read_bytes())

            with zipfile.ZipFile(path) as archive:
                version = check_package(archive)
                if expected is not None and expected.removeprefix("v") != version.removeprefix("v"):
                    raise ManageError("压缩包 VERSION 与 Release 标签不一致。")
                if not force and self.version().removeprefix("v") == version.removeprefix("v"):
                    print("已是当前版本。")
                    return
                require_uv()
                stage = Path(tmp) / "stage"
                archive.extractall(stage)
                changelog = stage / "CHANGELOG.md"
                if not notes and changelog.is_file():
                    notes = changelog.read_text(encoding="utf-8-sig")
                print(f"当前版本 {self.version()} → 目标版本 {version}")
                summary = ' '.join(notes.split())[:600]
                print("更新摘要：", ''.join(c for c in summary if c.isprintable()) or "未提供，请核对发布说明。")
                if service := self.running_service():
                    Shutdown(self.run, service[1]).check()
                else:
                    print("服务未运行，无在途任务。")
                if not yes:
                    answer = input("确认停服、备份数据库并更新？[y/N]：").strip().lower()
                    if answer not in ("y", "yes", "是"):
                        print("已取消更新。")
                        return
                was_running = self.stop()
                try:
                    self.backup()
                    if self.previous.exists():
                        shutil.rmtree(self.previous)
                    self.rotate(stage, self.previous)
                except BaseException:
                    if was_running and self.current.exists():
                        self.start()
                    raise
            try:
                self.activate()
            except (Exception, KeyboardInterrupt) as exc:
                print("新版本启动失败，正在自动回滚。", file=sys.stderr)
                self.rollback()
                raise ManageError("更新失败，已恢复上一版本。") from exc


def main() -> int:
    parser = argparse.ArgumentParser(description="WorklogServer 运维工具")
    commands = parser.add_subparsers(dest="command", required=True)
    for name in ("init", "firewall", "start", "status", "backup", "full-backup", "rollback"):
        commands.add_parser(name)
    commands.add_parser("stop").add_argument("--force", action="store_true", help="跳过排水确认，仍先请求优雅关闭")
    update = commands.add_parser("update", aliases=["upgrade"])
    update.add_argument("--yes", action="store_true", help="跳过更新确认")
    source = update.add_mutually_exclusive_group()
    source.add_argument("archive", nargs="?", type=Path, help="本地 Release ZIP")
    source.add_argument("--from-zip", type=Path, help="本地 Release ZIP，需同名 .zip.sha256")
    update.add_argument("--force", action="store_true", help="即使版本相同也重新部署")
    args = parser.parse_args()
    server = Server(SERVER_ROOT)
    try:
        if args.command in ("update", "upgrade"):
            archive = args.from_zip or args.archive
            args.from_zip = archive.resolve() if archive else None
        os.chdir(server.root)  # Windows 不能重命名当前工作目录所在的版本树。
        with server.control_lock():
            if args.command in ("update", "upgrade"):
                server.update(from_zip=args.from_zip, force=args.force, yes=args.yes)
            elif args.command == "stop":
                server.stop(force=args.force)
            else:
                getattr(server, args.command.replace("-", "_"))()
        return 0
    except ManageError as exc:
        print(f"操作失败：{exc}", file=sys.stderr)
    except (Exception, KeyboardInterrupt) as exc:  # noqa: BLE001
        # 原始网络响应、参数和异常正文可能含有敏感数据。
        print(f"操作失败（{type(exc).__name__}），请检查文件、网络及服务日志。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
