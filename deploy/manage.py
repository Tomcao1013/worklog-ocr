"""WorklogServer 控制台。仅用 Python 3.11+ 标准库，首次安装无需虚拟环境。"""

import argparse
import base64
import getpass
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from contextlib import closing, contextmanager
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


def health(port: int, version: str) -> bool:
    # 系统代理只用于下载，绝不能将本地健康检查发给代理。
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f"http://127.0.0.1:{port}/api/health", timeout=1) as response:
            body = json.load(response)
        return body.get("status") == "ok" and body.get("version") == version
    except (OSError, ValueError, AttributeError):
        return False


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
    if not re.fullmatch(r"v[A-Za-z0-9._+-]+", tag):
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
            repo = input("GitHub 仓库 owner/repo（可留空）: ").strip()
            token = getpass.getpass("私有库只读 PAT（公开库留空）: ").strip() if repo else ""
            password = secrets.token_urlsafe(12)
            values = {
                "APP_ENV": "production", "SEED_DEMO": "0", "WORKLOG_PORT": "8000",
                "SECRET_KEY": secrets.token_urlsafe(48),
                "APP_CONFIG_ENC_KEY": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode(),
                "INIT_ADMIN_PASSWORD": password,
                **self.paths(), "GITHUB_REPO": repo, "GITHUB_TOKEN": token,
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
        print("安装完成。请在管理员 PowerShell 中仅对专用网络放行端口：")
        print(f'New-NetFirewallRule -DisplayName "Worklog OCR" -Direction Inbound '
              f'-Action Allow -Protocol TCP -LocalPort {self.port()} -Profile Private')

    def running_pid(self) -> int | None:
        if not self.pid_file.exists():
            return None
        pid = int(self.pid_file.read_text(encoding="ascii").strip())
        if pid <= 1:
            raise ManageError("server.pid 无效，请先核实服务进程。")
        command = process_command(pid)
        if not command or "<defunct>" in command:
            self.pid_file.unlink(missing_ok=True)
            return None
        if not re.fullmatch(
            rf'"?{re.escape(str(self.python))}"? -m uvicorn app\.main:app '
            r'--host 0\.0\.0\.0 --port [0-9]+ --workers 1 --no-proxy-headers',
            command,
            flags=re.IGNORECASE if os.name == "nt" else 0,
        ):
            raise ManageError("PID 对应的命令不匹配，未停止进程。请核实 storage/run/server.pid。")
        return pid

    def start(self) -> None:
        if self.running_pid():
            self.status()
            return
        port = self.port()
        version = self.version()
        if not self.python.is_file():
            raise ManageError("缺少虚拟环境，请先运行初始化安装。")
        with socket.socket() as probe:
            probe.settimeout(1)
            if probe.connect_ex(("127.0.0.1", port)) == 0:
                raise ManageError(f"端口 {port} 已被占用，请检查后重试。")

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
            "UV_PROJECT_ENVIRONMENT": str(self.venv),
            "PYTHONUTF8": "1",
        }
        for key in ("GITHUB_TOKEN", "SECRET_KEY", "APP_CONFIG_ENC_KEY", "INIT_ADMIN_PASSWORD"):
            child_env.pop(key, None)
        with (self.run / "server.log").open("ab") as log:
            proc = subprocess.Popen(
                [str(self.python), "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0",
                 "--port", str(port), "--workers", "1", "--no-proxy-headers"],
                cwd=self.current / "backend", env=child_env,
                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, **options,
            )
        try:
            self.pid_file.write_text(str(proc.pid), encoding="ascii")
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline and proc.poll() is None:
                if health(port, version):
                    print(f"服务已就绪 {version}，PID {proc.pid}")
                    print(f"本机 http://127.0.0.1:{port}")
                    print(f"局域网 http://{lan_ip()}:{port} 或 http://{socket.gethostname()}:{port}")
                    return
                time.sleep(0.5)
            raise ManageError("启动或健康检查失败，请查看 storage/run/server.log。")
        except BaseException:
            if proc.poll() is None:
                self.terminate(proc.pid, proc)
            self.pid_file.unlink(missing_ok=True)
            raise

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

    def stop(self) -> bool:
        pid = self.running_pid()
        if pid:
            self.terminate(pid)
            print("服务已关闭。")
        else:
            print("服务未运行。")
        return bool(pid)

    def status(self) -> None:
        pid, port, version = self.running_pid(), self.port(), self.version()
        state = "运行中" if pid else "已停止"
        result = "正常" if pid and health(port, version) else "不可用"
        print(f"{state} | PID {pid or '-'} | 端口 {port} | 版本 {version} | 健康检查 {result}")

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
            with closing(sqlite3.connect(self.db)) as src, closing(sqlite3.connect(path)) as dst:
                src.backup(dst)
            path.rename(dest)
        copies = sorted(
            p for p in folder.iterdir()
            if p.is_file() and re.fullmatch(r"worklog-\d{8}-\d{6}\.db", p.name)
        )
        for old in copies[:-30]:
            old.unlink()
        print(f"已备份 {dest}")
        return dest

    def download(self, dest: Path, force: bool) -> str | None:
        config = read_env(self.env_file)
        repo, token = config.get("GITHUB_REPO", ""), config.get("GITHUB_TOKEN", "")
        if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo, re.ASCII):
            raise ManageError("请在外层 .env 配置 GITHUB_REPO=owner/repo 或使用 --from-zip。")
        release = json.loads(github(f"https://api.github.com/repos/{repo}/releases/latest", token))
        tag = release["tag_name"]
        if not force and self.version() == tag:
            print("已是最新版本。")
            return None
        assets = {item["name"]: item["url"] for item in release["assets"]}
        name = f"worklog-ocr-{tag}.zip"
        if name not in assets or name + ".sha256" not in assets:
            raise ManageError("Release 缺少 ZIP 或对应的 .sha256 附件。")
        dest.write_bytes(github(assets[name], token, asset=True))
        verify_checksum(dest, github(assets[name + ".sha256"], token, asset=True))
        return tag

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
        self.stop()
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            self.rotate(self.previous, Path(tmp) / "failed")
        self.activate()

    def update(self, *, from_zip: Path | None = None, force: bool = False) -> None:
        with tempfile.TemporaryDirectory(dir=self.root) as tmp:
            path = Path(tmp) / "release.zip"
            if from_zip is None:
                expected = self.download(path, force)
                if expected is None:
                    return
            else:
                expected = None
                shutil.copyfile(from_zip, path)
                digest = Path(f"{from_zip}.sha256")
                if not digest.is_file():
                    raise ManageError("请在本地 ZIP 旁放置同名 .zip.sha256 校验文件。")
                verify_checksum(path, digest.read_bytes())

            with zipfile.ZipFile(path) as archive:
                version = check_package(archive)
                if expected is not None and expected != version:
                    raise ManageError("压缩包 VERSION 与 Release 标签不一致。")
                if not force and self.version() == version:
                    print("已是当前版本。")
                    return
                require_uv()
                was_running = self.stop()
                try:
                    self.backup()
                    stage = Path(tmp) / "stage"
                    archive.extractall(stage)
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
    for name in ("init", "start", "stop", "status", "backup", "rollback"):
        commands.add_parser(name)
    update = commands.add_parser("update")
    update.add_argument("--from-zip", type=Path, help="本地 Release ZIP，需同名 .zip.sha256")
    update.add_argument("--force", action="store_true", help="即使版本相同也重新部署")
    args = parser.parse_args()
    server = Server(SERVER_ROOT)
    try:
        if args.command == "update" and args.from_zip:
            args.from_zip = args.from_zip.resolve()
        os.chdir(server.root)  # Windows 不能重命名当前工作目录所在的版本树。
        with server.control_lock():
            if args.command == "update":
                server.update(from_zip=args.from_zip, force=args.force)
            else:
                getattr(server, args.command)()
        return 0
    except ManageError as exc:
        print(f"操作失败：{exc}", file=sys.stderr)
    except (Exception, KeyboardInterrupt) as exc:  # noqa: BLE001
        # 原始网络响应、参数和异常正文可能含有敏感数据。
        print(f"操作失败（{type(exc).__name__}），请检查文件、网络及服务日志。", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
