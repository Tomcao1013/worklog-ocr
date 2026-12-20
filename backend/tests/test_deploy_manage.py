import hashlib
import importlib.util
import io
import json
import sqlite3
import zipfile
from contextlib import closing
from pathlib import Path
from unittest.mock import MagicMock, Mock, call

import pytest
from cryptography.fernet import Fernet

SCRIPT = Path(__file__).resolve().parents[2] / "deploy/manage.py"
spec = importlib.util.spec_from_file_location("manage", SCRIPT)
manage = importlib.util.module_from_spec(spec)
spec.loader.exec_module(manage)

BAT = "deploy/win/启动服务.bat"


@pytest.fixture()
def server(tmp_path, monkeypatch):
    instance = manage.Server(tmp_path / "WorklogServer")
    for name in (*manage.REQUIRED_FILES, BAT):
        target = instance.current / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("v1")
    monkeypatch.setattr(manage.shutil, "which", lambda name: "uv")
    monkeypatch.setattr(manage.subprocess, "run", Mock())
    monkeypatch.setattr("builtins.input", lambda prompt: "example/worklog-ocr")
    monkeypatch.setattr(manage.getpass, "getpass", lambda prompt: "test-only-token")
    instance.init()
    return instance


@pytest.fixture()
def release(tmp_path):
    path = tmp_path / "worklog-ocr-v2.zip"
    with zipfile.ZipFile(path, "w") as package:
        for name in (*manage.REQUIRED_FILES, BAT):
            package.writestr(name, "v2")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    Path(f"{path}.sha256").write_text(f"{digest}  {path.name}\n")
    return path


def test_initialization_preserves_external_secrets_and_syncs_outside_current(server, capsys):
    cfg = manage.read_env(server.env_file)
    assert cfg["APP_ENV"] == "production" and cfg["SEED_DEMO"] == "0"
    assert server.port() == 8000
    assert len(cfg["SECRET_KEY"]) >= 32
    Fernet(cfg["APP_CONFIG_ENC_KEY"].encode())
    assert len(cfg["INIT_ADMIN_PASSWORD"]) >= 8
    assert cfg["DATABASE_URL"] == f"sqlite:///{server.db.as_posix()}"
    assert Path(cfg["UPLOAD_DIR"]) == server.storage / "uploads"
    for directory in ("data", "uploads", "backups", "run"):
        assert (server.storage / directory).is_dir()
    sync = manage.subprocess.run.call_args
    assert sync.args[0] == ["uv", "sync", "--frozen", "--no-dev"]
    assert sync.kwargs["cwd"] == server.current / "backend"
    assert Path(sync.kwargs["env"]["UV_PROJECT_ENVIRONMENT"]) == server.root / ".venv"
    server.init()
    assert manage.read_env(server.env_file) == cfg
    out, err = capsys.readouterr()
    assert "-LocalPort 8000 -Profile Private" in out
    for key in ("SECRET_KEY", "APP_CONFIG_ENC_KEY", "INIT_ADMIN_PASSWORD", "GITHUB_TOKEN"):
        assert cfg[key] not in out + err


def test_backup_captures_wal_and_retains_30_copies(server):
    assert server.backup() is None
    folder = server.storage / "backups"
    for day in range(1, 31):
        (folder / f"worklog-200001{day:02d}-000000.db").touch()
    with closing(sqlite3.connect(server.db)) as live:
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("CREATE TABLE records(value)")
        live.execute("INSERT INTO records VALUES (42)")
        live.commit()
        saved = server.backup()
        with closing(sqlite3.connect(saved)) as backup:
            assert backup.execute("PRAGMA integrity_check").fetchone() == ("ok",)
            assert backup.execute("SELECT value FROM records").fetchone() == (42,)
    assert len(list(folder.glob("worklog-*.db"))) == 30
    assert not (folder / "worklog-20000101-000000.db").exists()


@pytest.mark.parametrize("problem", ["tampered", "missing_checksum", "unsafe_path"])
def test_invalid_package_never_stops_service(server, release, monkeypatch, problem):
    stop = Mock()
    monkeypatch.setattr(server, "stop", stop)
    checksum = Path(f"{release}.sha256")
    if problem == "tampered":
        release.write_bytes(release.read_bytes() + b"tampered")
    elif problem == "missing_checksum":
        checksum.unlink()
    else:
        with zipfile.ZipFile(release, "a") as package:
            package.writestr("../outside.txt", "bad")
        checksum.write_text(hashlib.sha256(release.read_bytes()).hexdigest())
    with pytest.raises(manage.ManageError):
        server.update(from_zip=release)
    stop.assert_not_called()
    assert server.version() == "v1" and not server.previous.exists()


def test_offline_update_and_manual_rollback(server, release, monkeypatch):
    events = []
    for action in ("stop", "backup", "sync", "start"):
        monkeypatch.setattr(server, action, lambda step=action: events.append((step, server.version())))
    before = server.env_file.read_bytes()
    server.update(from_zip=release)
    assert events == [("stop", "v1"), ("backup", "v1"), ("sync", "v2"), ("start", "v2")]
    assert (server.previous / "VERSION").read_text() == "v1"
    assert (server.root / "启动服务.bat").read_text() == "v2"
    server.rollback()
    assert events[-3:] == [("stop", "v2"), ("sync", "v1"), ("start", "v1")]
    assert server.version() == "v1" and not server.previous.exists()
    assert (server.root / "启动服务.bat").read_text() == "v1"
    assert server.env_file.read_bytes() == before


@pytest.mark.parametrize("failure", ["sync", "health"])
def test_failed_update_restarts_previous_version(server, release, monkeypatch, failure):
    server.python.parent.mkdir(parents=True)
    server.python.touch()
    probe = MagicMock()
    probe.return_value.__enter__.return_value.connect_ex.return_value = 1
    monkeypatch.setattr(manage.socket, "socket", probe)
    monkeypatch.setattr(manage, "lan_ip", lambda: "192.0.2.1")
    monkeypatch.setattr(manage.time, "sleep", lambda delay: None)
    health = Mock(side_effect=lambda port, version: version == "v1")
    monkeypatch.setattr(manage, "health", health)
    old = Mock(pid=111)
    old.poll.return_value = None
    failed = Mock(pid=222)
    failed.poll.side_effect = [None, 1, 1]
    spawn = Mock(side_effect=[failed, old] if failure == "health" else [old])
    monkeypatch.setattr(manage.subprocess, "Popen", spawn)
    if failure == "sync":
        monkeypatch.setattr(server, "sync", Mock(side_effect=[RuntimeError("sync"), None]))
    with pytest.raises(manage.ManageError, match="已恢复"):
        server.update(from_zip=release)
    if failure == "health":
        assert health.call_args_list == [call(8000, "v2"), call(8000, "v1")]
    assert server.version() == "v1" and server.pid_file.read_text() == "111"
    args, kwargs = spawn.call_args
    assert args[0] == [
        str(server.python), "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0",
        "--port", "8000", "--workers", "1", "--no-proxy-headers",
    ]
    assert kwargs["cwd"] == server.current / "backend"
    env = kwargs["env"]
    assert env["WORKLOG_ENV_FILE"] == str(server.env_file)
    assert env["DATABASE_URL"] == f"sqlite:///{server.db.as_posix()}"
    assert Path(env["FRONTEND_DIST_DIR"]) == server.current / "frontend_dist"
    assert Path(env["UPLOAD_DIR"]) == server.storage / "uploads"


def test_private_repo_download_uses_authenticated_asset_api(server, release, monkeypatch, capsys):
    base = "https://api.github.com/repos/example/worklog-ocr/releases"
    metadata = {
        "tag_name": "v2",
        "assets": [
            {"name": release.name, "url": f"{base}/assets/1"},
            {"name": f"{release.name}.sha256", "url": f"{base}/assets/2"},
        ],
    }
    payloads = {
        f"{base}/latest": json.dumps(metadata).encode(),
        f"{base}/assets/1": release.read_bytes(),
        f"{base}/assets/2": Path(f"{release}.sha256").read_bytes(),
    }
    urls = []

    def urlopen(request, timeout):
        urls.append(request.full_url)
        assert request.get_header("User-agent") == "worklog-ocr-updater"
        assert request.get_header("Authorization") == "Bearer test-only-token"
        assert "Authorization" not in request.headers  # Don't forward the PAT on redirects.
        accept = "application/vnd.github+json" if urls[-1].endswith("/latest") else "application/octet-stream"
        assert request.get_header("Accept") == accept
        return io.BytesIO(payloads[urls[-1]])

    monkeypatch.setattr(manage.urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(server, "start", Mock())
    server.update()
    assert urls == list(payloads) and server.version() == "v2"
    urls.clear()
    server.update()
    assert urls == [f"{base}/latest"]
    assert "test-only-token" not in capsys.readouterr().out


def test_running_pid_matches_windows_path_case_insensitively(server, monkeypatch):
    server.pid_file.write_text("4321", encoding="ascii")
    monkeypatch.setattr(manage.os, "name", "nt")
    mixed_case_python = str(server.python).swapcase()
    command = (
        f'"{mixed_case_python}" -m uvicorn app.main:app '
        "--host 0.0.0.0 --port 8000 --workers 1 --no-proxy-headers"
    )
    monkeypatch.setattr(manage, "process_command", lambda pid: command)
    assert server.running_pid() == 4321


def test_terminate_on_windows_tolerates_already_exited_process(server, monkeypatch):
    monkeypatch.setattr(manage.os, "name", "nt")
    taskkill = Mock(return_value=manage.subprocess.CompletedProcess(["taskkill"], 128))
    monkeypatch.setattr(manage.subprocess, "run", taskkill)
    monkeypatch.setattr(server, "running_pid", lambda: None)

    server.terminate(4321)

    taskkill.assert_called_once_with(
        ["taskkill", "/PID", "4321", "/T", "/F"],
        capture_output=True,
        timeout=8,
        check=False,
    )


@pytest.mark.parametrize(
    ("filename", "action"),
    [("更新版本.bat", "update"), ("回滚版本.bat", "rollback")],
)
def test_update_and_rollback_bats_use_uv_without_venv_python_and_crlf(filename, action):
    bat_path = SCRIPT.parent / "win" / filename
    raw = bat_path.read_bytes()
    assert b"\r\n" in raw
    assert b"\n" not in raw.replace(b"\r\n", b"")
    text = raw.decode("utf-8")
    assert f'uv run --no-project python "%~dp0current\\deploy\\manage.py" {action} %*' in text
    assert r".venv\Scripts\python.exe" not in text
