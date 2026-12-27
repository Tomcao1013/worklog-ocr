import hashlib
import importlib.util
import io
import json
import re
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
    monkeypatch.setattr("builtins.input", lambda prompt: pytest.fail(prompt))
    monkeypatch.setattr("getpass.getpass", lambda prompt: pytest.fail(prompt))
    instance.init()
    return instance


@pytest.fixture()
def online(server):
    config = server.env_file.read_text(encoding="utf-8")
    config = config.replace("GITHUB_REPO=", "GITHUB_REPO=example/worklog-ocr")
    server.env_file.write_text(config.replace("GITHUB_TOKEN=", "GITHUB_TOKEN=test-only-token"), encoding="utf-8")


@pytest.fixture()
def release(tmp_path):
    path = tmp_path / "worklog-ocr-v2.zip"
    with zipfile.ZipFile(path, "w") as package:
        for name in (*manage.REQUIRED_FILES, BAT):
            package.writestr(name, "v2")
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    Path(f"{path}.sha256").write_text(f"{digest}  {path.name}\n")
    return path


@pytest.mark.parametrize("prefixed", [True, False])
def test_root_version_matches_release_tag(server, online, monkeypatch, prefixed):
    tag = (SCRIPT.parents[1] / "VERSION").read_text().rstrip("\n")
    assert re.fullmatch(r"v[A-Za-z0-9._+-]+", tag)  # facfd6b check_package
    version = tag if prefixed else tag.removeprefix("v")
    (server.current / "VERSION").write_text(version + "\n")
    assert server.version() == version
    with zipfile.ZipFile(io.BytesIO(), "w") as archive:
        for name in manage.REQUIRED_FILES:
            archive.writestr(name, version)
        assert manage.check_package(archive) == version
    github = Mock(return_value=json.dumps({"tag_name": tag}).encode())
    monkeypatch.setattr(manage, "github", github)
    server.update()
    github.assert_called_once()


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
    assert cfg["GITHUB_REPO"] == cfg["GITHUB_TOKEN"] == ""
    for key in ("SECRET_KEY", "APP_CONFIG_ENC_KEY", "INIT_ADMIN_PASSWORD"):
        assert cfg[key] not in out + err


def test_firewall_requests_uac_for_private_profile_only(server, monkeypatch):
    server.env_file.write_text("WORKLOG_PORT=9123\n")
    monkeypatch.setattr(manage.os, "name", "nt")
    manage.subprocess.run.return_value.returncode = 0
    server.firewall()
    script = manage.subprocess.run.call_args.args[0][-1]
    assert "Start-Process" in script and "-Verb RunAs" in script
    assert "New-NetFirewallRule" in script and "-LocalPort 9123" in script
    assert re.findall(r"-Profile (\S+)", script) == ["Private"]
    assert "Public" not in script


@pytest.mark.parametrize("delta", [-1, 0, 1])
def test_start_rotates_three_server_logs_at_5_mib(server, monkeypatch, delta):
    server.python.parent.mkdir(parents=True)
    server.python.touch()
    log = server.run / "server.log"
    size = 5 * 1024 * 1024 + delta
    with log.open("wb") as stream:
        stream.truncate(size)
    for index in (1, 2, 3):
        (server.run / f"server.log.{index}").write_text(str(index))
    probe = MagicMock()
    probe.return_value.__enter__.return_value.connect_ex.return_value = 1
    monkeypatch.setattr(manage.socket, "socket", probe)
    monkeypatch.setattr(manage.subprocess, "Popen", Mock(return_value=Mock(pid=123, **{"poll.return_value": None})))
    monkeypatch.setattr(manage, "health", lambda *_: {"status": "ok"})
    monkeypatch.setattr(manage, "show_access", Mock())
    server.start()
    args = manage.subprocess.Popen.call_args.args[0]
    config_path = Path(args[args.index("--log-config") + 1])
    assert config_path == server.run / "uvicorn-logging.json"
    config = json.loads(config_path.read_text(encoding="utf-8"))
    handler = config["handlers"]["file"]
    assert handler["class"] == "logging.handlers.RotatingFileHandler"
    assert handler["filename"] == str(log)
    assert handler["maxBytes"] == 5 * 1024 * 1024
    assert handler["backupCount"] == 3
    assert handler["encoding"] == "utf-8"
    assert config["root"]["handlers"] == ["file"]
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        assert config["loggers"][name]["handlers"] == ["file"]
    monkeypatch.setattr(manage, "process_command", lambda pid: " ".join(args))
    assert server.running_pid() == 123
    assert log.stat().st_size == (size if delta < 0 else 0)
    backups = sorted(server.run.glob("server.log.*"))
    assert len(backups) == 3
    if delta < 0:
        assert [p.read_text() for p in backups] == ["1", "2", "3"]
    else:
        assert backups[0].stat().st_size == size
        assert [p.read_text() for p in backups[1:]] == ["1", "2"]


@pytest.mark.parametrize("flags", [[], ["--from-zip"]])
def test_upgrade_cli_installs_relative_zip(server, release, monkeypatch, flags):
    monkeypatch.chdir(release.parent)
    monkeypatch.setattr(manage, "SERVER_ROOT", server.root)
    monkeypatch.setattr(manage.sys, "argv", ["manage.py", "upgrade", *flags, release.name, "--yes"])
    monkeypatch.setattr(manage.Server, "start", Mock())
    assert manage.main() == 0
    assert server.version() == "v2"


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
    server.update(from_zip=release, yes=True)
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
    health = Mock(side_effect=lambda port, version: {"is_mock_mode": False} if version == "v1" else {})
    monkeypatch.setenv("WORKLOG_NO_OPEN", "1")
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
        server.update(from_zip=release, yes=True)
    if failure == "health":
        assert health.call_args_list == [call(8000, "v2"), call(8000, "v1")]
    assert server.version() == "v1" and server.pid_file.read_text() == "111"
    args, kwargs = spawn.call_args
    assert args[0] == [
        str(server.python), "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0",
        "--port", "8000", "--workers", "1", "--no-proxy-headers",
        "--log-config", str(server.run / "uvicorn-logging.json"),
    ]
    assert kwargs["cwd"] == server.current / "backend"
    env = kwargs["env"]
    assert env["WORKLOG_ENV_FILE"] == str(server.env_file)
    assert env["WORKLOG_SHUTDOWN_TOKEN_PATH"] == str(server.run / "shutdown.token")
    assert env["DATABASE_URL"] == f"sqlite:///{server.db.as_posix()}"
    assert Path(env["FRONTEND_DIST_DIR"]) == server.current / "frontend_dist"
    assert Path(env["UPLOAD_DIR"]) == server.storage / "uploads"


def test_private_repo_download_uses_authenticated_asset_api(server, online, release, monkeypatch, capsys):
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
    server.update(yes=True)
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
    [("初始化安装.bat", "init"), ("更新版本.bat", "upgrade"), ("回滚版本.bat", "rollback"), ("关闭服务.bat", "stop"),
     ("启动服务.bat", "start"), ("备份全部数据.bat", "full-backup")],
)
def test_desktop_bats_use_utf8_crlf_and_manage_entrypoint(filename, action):
    bat_path = SCRIPT.parent / "win" / filename
    raw = bat_path.read_bytes()
    assert b"\r\n" in raw
    assert b"\n" not in raw.replace(b"\r\n", b"")
    text = raw.decode("utf-8")
    command = f'uv run --no-project python "%~dp0current\\deploy\\manage.py" {action}'
    if action == "upgrade":
        assert 'if not "%~1"==""' in text
        assert f'{command} --from-zip "%~1"' in text
        assert f"{command}\r\n" in text
    else:
        assert f"{command} %*" in text
    if action == "init":
        assert 'manage.py" firewall' in text and "choice /C YN" in text
    assert "chcp 65001" in text and "pause" in text
    if action in ("upgrade", "rollback"):
        assert r".venv\Scripts\python.exe" not in text


def test_release_includes_quick_start_card():
    assert (SCRIPT.parent / "快速上手卡片.md").is_file()
    workflow = (SCRIPT.parents[1] / ".github/workflows/release.yml").read_text(encoding="utf-8")
    assert "cp deploy/快速上手卡片.md release_stage/快速上手卡片.md" in workflow


@pytest.mark.parametrize("choice,timeout", [("1", False), ("3", True), ("2", False)])
def test_stop_checks_token_drains_or_cancels_before_timeout_fallback(server, monkeypatch, choice, timeout):
    (server.run / "shutdown.token").write_text("local-secret\n")
    conn = Mock()
    connect = Mock(return_value=conn)
    monkeypatch.setattr(manage.http.client, "HTTPConnection", connect)
    monkeypatch.setattr(manage.sys, "stdin", Mock(isatty=lambda: True))
    monkeypatch.setattr("builtins.input", lambda prompt: choice)
    server.pid_file.write_text("123")
    command = (f'"{server.python}" -m uvicorn app.main:app '
               '--host 0.0.0.0 --port 8123 --workers 1 --no-proxy-headers')
    monkeypatch.setattr(manage, "process_command", Mock(side_effect=[command, command if timeout else ""]))
    monkeypatch.setattr(server, "terminate", Mock())
    monkeypatch.setattr(manage.time, "monotonic", Mock(side_effect=[0, 31]) if timeout else lambda: 0)
    monkeypatch.setattr(manage.time, "sleep", Mock())

    def response(jobs, pending=0):
        data = {"active_ocr_count": jobs, "active_users_count": 1, "can_shutdown_safely": False,
                "in_flight_requests": pending}
        return Mock(status=200, read=lambda: json.dumps(data).encode())

    conn.getresponse.side_effect = [response(1), response(1), response(0, 1), response(1), response(0), response(0)]
    if choice == "2":
        with pytest.raises(manage.ManageError, match="已取消"):
            server.stop()
    else:
        assert server.stop()
    actions = ["shutdown-check", "drain"]
    if choice == "1":
        actions += ["shutdown-check"] * 3
    actions.append("drain" if choice == "2" else "shutdown")
    assert connect.call_args_list == [call("127.0.0.1", 8123, timeout=5)] * len(actions)
    headers = {"X-Shutdown-Token": "local-secret"}
    expected = [call("GET" if action == "shutdown-check" else "POST", f"/api/system/{action}", None, headers)
                for action in actions]
    if choice == "2":
        expected[-1] = call("POST", "/api/system/drain", '{"enabled": false}',
                            {**headers, "Content-Type": "application/json"})
    assert conn.request.call_args_list == expected
    assert server.terminate.call_args_list == ([call(123)] if timeout else [])


@pytest.mark.parametrize("outcome", ["idle", "timeout", "interrupt", "missing"])
def test_initially_idle_still_drains_and_recovers_on_failure(server, monkeypatch, outcome):
    (server.run / "shutdown.token").write_text("secret")
    stop = manage.Shutdown(server.run, 8000)
    idle = {"active_ocr_count": 0, "active_users_count": 0, "in_flight_requests": 0, "can_shutdown_safely": True}
    busy = {**idle, "in_flight_requests": 1}
    if outcome == "missing":
        del busy["in_flight_requests"]
    stop.request = Mock(side_effect=[idle, {}, KeyboardInterrupt() if outcome == "interrupt" else busy, idle, {}])
    monkeypatch.setenv("WORKLOG_DRAIN_TIMEOUT", "1" if outcome == "timeout" else "10")
    clock = Mock(return_value=0)
    monkeypatch.setattr(manage.time, "monotonic", clock)
    monkeypatch.setattr(manage.time, "sleep", lambda seconds: setattr(clock, "return_value", 1))
    expected = [call("shutdown-check"), call("drain"), call("shutdown-check")]
    if outcome == "idle":
        stop.begin()
        expected += [call("shutdown-check"), call("shutdown")]
    else:
        with pytest.raises(KeyboardInterrupt if outcome == "interrupt" else manage.ManageError,
                           match={"timeout": "超时", "missing": "in_flight_requests"}.get(outcome)):
            stop.begin()
        expected.append(call("drain", body={"enabled": False}))
    assert stop.request.call_args_list == expected


@pytest.mark.parametrize("disabled", [True, False])
def test_repeat_start_windows_access_and_browser(server, monkeypatch, capsys, disabled):
    monkeypatch.setattr(server, "running_pid", lambda: 123)
    monkeypatch.setattr(manage, "health", lambda port, version: {"is_mock_mode": disabled})
    monkeypatch.setattr(manage, "lan_ip", lambda: "192.0.2.1")
    monkeypatch.setattr(manage.socket, "gethostname", lambda: "office")
    browser = Mock()
    monkeypatch.setattr(manage.webbrowser, "open", browser)
    monkeypatch.setenv("WORKLOG_NO_OPEN", "1" if disabled else "0")
    with monkeypatch.context() as patch:
        patch.setattr(manage.os, "name", "nt")
        server.start()
    out = capsys.readouterr().out
    for host in ("127.0.0.1", "192.0.2.1", "office"):
        assert f"http://{host}:8000" in out
    assert ("体验模拟" if disabled else "正式") in out
    assert browser.call_args_list == ([] if disabled else [call("http://127.0.0.1:8000")])


def test_full_backup_includes_wal_images_secrets_and_restore_steps(server, capsys):
    image = server.storage / "uploads/day/单据.jpg"
    image.parent.mkdir()
    image.write_bytes(b"original")
    with closing(sqlite3.connect(server.db)) as live:
        live.execute("PRAGMA journal_mode=WAL")
        live.execute("CREATE TABLE records AS SELECT 42 AS value")
        live.execute("CREATE TABLE submission_images AS SELECT 'day/单据.jpg' AS orig_file_path, NULL AS proc_file_path")
        saved = server.full_backup()
        with closing(sqlite3.connect(saved / "storage/data/worklog.db")) as copy:
            assert copy.execute("SELECT value FROM records").fetchone() == (42,)
    assert (saved / image.relative_to(server.root)).read_bytes() == image.read_bytes()
    assert (saved / ".env").read_bytes() == server.env_file.read_bytes()
    guide = (saved / "恢复说明.txt").read_text(encoding="utf-8")
    assert len(guide.splitlines()) == 3 and "关闭服务" in guide and "密钥" in guide
    output = capsys.readouterr().out
    assert str(saved) in output and "妥善保管" in output and "test-only-token" not in output


@pytest.mark.parametrize("problem, message", [("link", "符号链接"), ("missing", "缺少"), ("corrupt", "完整性")])
def test_bad_full_backup_never_publishes(server, problem, message):
    with closing(sqlite3.connect(server.db)) as db:
        db.execute("CREATE TABLE submission_images(orig_file_path TEXT CHECK(length(orig_file_path)>0))")
        if problem == "link":
            try:
                (server.storage / "uploads/escape").symlink_to(server.env_file)
            except OSError as exc:
                pytest.skip(f"无法创建符号链接：{exc}")
        elif problem == "missing":
            db.execute("INSERT INTO submission_images VALUES ('lost.jpg')")
        else:
            db.execute("PRAGMA ignore_check_constraints=ON")
            db.execute("INSERT INTO submission_images VALUES ('')")
        db.commit()
    with pytest.raises(manage.ManageError, match=message):
        server.full_backup()
    assert not list((server.storage / "backups").iterdir())


def test_full_backup_recopies_late_processed_file(server, monkeypatch):
    with closing(sqlite3.connect(server.db)) as db:
        db.execute("CREATE TABLE submission_images(orig_file_path, proc_file_path)")
    original = server.storage / "uploads/orig.jpg"
    original.write_bytes(b"orig")
    snapshot = server.snapshot

    def upload_before_snapshot(path):
        (original.parent / "proc.jpg").write_bytes(b"processed")
        with closing(sqlite3.connect(server.db)) as db:
            db.execute("INSERT INTO submission_images VALUES ('orig.jpg', 'proc.jpg')")
            db.commit()
        snapshot(path)

    monkeypatch.setattr(server, "snapshot", upload_before_snapshot)
    saved = server.full_backup() / "storage/uploads"
    assert (saved / "orig.jpg").read_bytes() == b"orig"
    assert (saved / "proc.jpg").read_bytes() == b"processed"


def test_full_backup_repairs_truncated_and_replaced_images(server, monkeypatch):
    with closing(sqlite3.connect(server.db)) as db:
        db.execute("CREATE TABLE submission_images AS SELECT 7 AS id, 'a_orig.png' AS file_path")
    uploads = server.storage / "uploads"
    (uploads / "thumbs").mkdir()
    images = [uploads / name for name in ("a_orig.png", "a_proc.jpg", "a_thumb.jpg", "thumbs/7.jpg")]
    for image in images:
        image.write_bytes(b"part")
    snapshot = server.snapshot

    def finish_writes(path):
        snapshot(path)
        images[0].write_bytes(b"part-complete")
        for image in images[1:]:
            image.write_bytes(b"full")  # 相同长度，必须比对哈希。

    monkeypatch.setattr(server, "snapshot", finish_writes)
    saved = server.full_backup()
    for image in images:
        backup = saved / image.relative_to(server.root)
        assert hashlib.sha256(backup.read_bytes()).digest() == hashlib.sha256(image.read_bytes()).digest()


@pytest.mark.parametrize("missing", [True, False])
def test_full_backup_rejects_missing_or_unstable_source(server, monkeypatch, missing):
    with closing(sqlite3.connect(server.db)) as db:
        db.execute("CREATE TABLE submission_images AS SELECT 'a.jpg' AS file_path")
    image = server.storage / "uploads/a.jpg"
    image.write_bytes(b"first")
    copy = manage.shutil.copy2

    def change_after_copy(src, dst):
        result = copy(src, dst)
        if src == image:
            if missing:
                image.unlink()
            else:
                image.write_bytes(image.read_bytes() + b"more")
        return result

    monkeypatch.setattr(manage.shutil, "copy2", change_after_copy)
    with pytest.raises(manage.ManageError, match="缺少" if missing else "发生变化"):
        server.full_backup()
    assert not list((server.storage / "backups").iterdir())


def test_upgrade_preflight_decline_keeps_service_running(server, release, monkeypatch, capsys):
    monkeypatch.setattr(server, "running_service", lambda: (123, 8123))
    (server.run / "shutdown.token").write_text("secret")
    check = Mock(return_value={"active_ocr_count": 2, "active_users_count": 1, "can_shutdown_safely": False,
                               "in_flight_requests": 0})
    monkeypatch.setattr(manage.Shutdown, "request", check)
    monkeypatch.setattr(server, "stop", Mock())

    def decline(prompt):
        out = capsys.readouterr().out
        assert "当前版本 v1 → 目标版本 v2" in out and "更新摘要" in out
        assert "在途 OCR：2" in out and "活跃同事：1" in out and "可安全关闭：否" in out
        return "n"

    monkeypatch.setattr("builtins.input", decline)
    server.update(from_zip=release)
    check.assert_called_once_with("shutdown-check")
    server.stop.assert_not_called()
    assert server.version() == "v1"
