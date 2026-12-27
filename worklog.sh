#!/bin/bash
# 本地工单核对网站。兼容 macOS 自带的 Bash 3.2。
set -euo pipefail
cd "$(dirname "$0")"
root=$(pwd -P)
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"
run="$root/storage/run"
api_port=8000
web_port=5173
url="http://localhost:$web_port"
python="$root/backend/.venv/bin/python"
vite="$root/frontend/node_modules/.bin/vite"
api=("$python" -m uvicorn app.main:app --host 127.0.0.1 --port "$api_port" --workers 1)
web=(node "$vite" --host localhost --port "$web_port" --strictPort)

fail() { echo "工单核对 · $*" >&2; exit 1; }

action=${1:-start}
case "$action" in
    start|stop|restart|status|logs) ;;
    help|-h|--help) echo "用法：./worklog.sh [start | stop | restart | status | logs]（默认启动并打开网站）"; exit 0 ;;
    *) fail "未知操作。运行 ./worklog.sh --help 查看用法。" ;;
esac

umask 077
mkdir -p "$run"
if [[ "$action" == logs ]]; then
    for log in "$run"/*.log; do
        [[ -f "$log" ]] || { echo "暂无脚本启动的服务日志。"; exit 0; }
        echo "—— $log ——"
        tail -n 40 "$log"
    done
    exit 0
fi

# 防止同时双击启动两份后端。后台服务不继承锁，脚本退出时自动解锁。
exec 9>"$run/control.lock"
if [[ "$OSTYPE" == darwin* ]]; then
    lockf -s -t 0 9 || fail "另一次操作还在进行，请稍后再试。"
else
    flock -n 9 || fail "另一次操作还在进行，请稍后再试。"
fi
command -v lsof >/dev/null || fail "需要 lsof 来核对服务进程。"
ps -p $$ >/dev/null || fail "无法读取本机进程，请在终端中运行。"

# 同时识别脚本和原教程启动的服务。只匹配本目录下的完整命令，
# 不按端口杀进程，也不把 uvicorn --reload 的子进程当成第二个实例。
find_service() {
    local dir=$1 port=$2 expected=$3 manual=$4 pid cmd
    for pid in $(lsof -nPt -a -d cwd "$root/$dir"); do
        cmd=$(ps -ww -p "$pid" -o command= 2>/dev/null) || continue
        if [[ "$cmd" != "$expected" ]]; then
            # 手动启动的 Vite 可能因端口冲突自动改到了其他端口。
            [[ "$cmd" == "$manual" ]] || continue
            lsof -nPt -a -p "$pid" -iTCP:"$port" -sTCP:LISTEN >/dev/null || continue
        fi
        echo "$pid"
        return
    done
}

api_pid=$(find_service backend "$api_port" "${api[*]}" "$python $root/backend/.venv/bin/uvicorn app.main:app --reload")
web_pid=$(find_service frontend "$web_port" "${web[*]}" "node $vite")

check_port() {
    if [[ -z "$2" ]] && lsof -nPt -iTCP:"$1" -sTCP:LISTEN >/dev/null; then
        lsof -nP -iTCP:"$1" -sTCP:LISTEN >&2 || true
        fail "端口 $1 已被占用，请核实上方进程并关闭占用程序后重试。"
    fi
}

ready() {
    curl -q -fs --noproxy '*' --max-time 2 "$url/" | grep -q 'id="root"' &&
    curl -q -fs --noproxy '*' --max-time 2 "$url/api/health" | grep -q '"status":"ok"'
}

stop_service() {
    local pid=$1 name=$2 deadline=$((SECONDS + 30))
    [[ -n "$pid" ]] || return 0
    echo "正在关闭${name}…"
    if [[ "$name" == 后端 ]]; then
        # 命令行已匹配固定端口；发令牌前再次确认监听者，避免误发给其他服务。
        lsof -nPt -a -p "$pid" -iTCP:"$api_port" -sTCP:LISTEN >/dev/null || fail "后端未监听端口 $api_port，已取消停服。"
        # 共用 shutdown.token、shutdown-check、排水及优雅关闭逻辑，不把令牌放入命令行。
        "$python" -c '
import sys
from pathlib import Path
from deploy.manage import ManageError, Shutdown
try:
    Shutdown(Path(sys.argv[1]), int(sys.argv[2])).begin()
except (ManageError, OSError) as exc:
    sys.exit(f"停服中止：{exc}")
' "$run" "$api_port"
        deadline=$((SECONDS + 30))
    else
        kill -TERM "$pid" || return 1
    fi
    while kill -0 "$pid" 2>/dev/null; do
        if (( SECONDS >= deadline )); then
            [[ "$name" == 后端 && "$(find_service backend "$api_port" "${api[*]}" "$python $root/backend/.venv/bin/uvicorn app.main:app --reload")" == "$pid" ]] || fail "$name 未退出或进程已变化，请核实。"
            echo "优雅关闭超时，正在终止已核实的后端进程。"
            kill -KILL "$pid"
            return
        fi
        sleep 0.2
    done
}

if [[ "$action" != stop ]]; then
    check_port "$api_port" "$api_pid"
    check_port "$web_port" "$web_pid"
fi
if [[ "$action" == stop || "$action" == restart ]]; then
    stop_service "$api_pid" 后端
    stop_service "$web_pid" 前端
    web_pid=''
    api_pid=''
    if [[ "$action" == stop ]]; then
        echo "工单核对已关闭。"
        exit 0
    fi
fi

if [[ "$action" == status ]]; then
    echo "后端 $api_port · ${api_pid:+运行中，PID }${api_pid:-已停止}"
    echo "前端 $web_port · ${web_pid:+运行中，PID }${web_pid:-已停止}"
    if [[ -n "$api_pid" && -n "$web_pid" ]]; then
        ready || fail "服务进程存在，网站或接口尚未就绪。"
        echo "网站可用  $url"
    fi
    exit 0
fi

# 仅在缺少本地运行环境时安装依赖。直接启动服务，避免留下 npm / uv 包装进程。
if [[ -z "$api_pid" && ! -x "$root/backend/.venv/bin/uvicorn" ]]; then
    command -v uv >/dev/null || fail "请先安装 uv。"
    (cd backend && uv sync --locked)
fi
if [[ -z "$web_pid" ]]; then
    command -v node >/dev/null || fail "请先安装 Node.js 和 npm。"
    if [[ ! -x "$vite" ]]; then (cd frontend && npm ci --no-audit --no-fund); fi
fi

# 脱离 Finder 启动的终端会话，关掉终端后前后端仍可用。exec 保留服务 PID。
launch() {
    local dir=$1
    shift
    (cd "$dir" && exec "$python" -c '
import os, sys
os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])
' "$@") 9>&- </dev/null >"$run/$dir.log" 2>&1 &
}

# 启动失败或中途取消时，只回收本次新建的进程。
new_api=''
new_web=''
rollback() {
    if [[ -n "$new_web" ]]; then kill -TERM "$new_web" 2>/dev/null || true; fi
    if [[ -n "$new_api" ]]; then kill -TERM "$new_api" 2>/dev/null || true; fi
}
trap rollback EXIT
if [[ -z "$api_pid" ]]; then
    echo "正在启动后端…"
    WORKLOG_SHUTDOWN_TOKEN_PATH="$run/shutdown.token" launch backend "${api[@]}"
    api_pid=$!
    new_api=$api_pid
fi
if [[ -z "$web_pid" ]]; then
    echo "正在启动前端…"
    CI=true launch frontend "${web[@]}"
    web_pid=$!
    new_web=$web_pid
fi

deadline=$((SECONDS + 30))
until ready; do
    if ! kill -0 "$api_pid" 2>/dev/null || ! kill -0 "$web_pid" 2>/dev/null; then
        fail "启动失败，请运行 ./worklog.sh logs 查看日志。"
    fi
    (( SECONDS < deadline )) || fail "网站未能在 30 秒内就绪，请运行 ./worklog.sh logs 查看日志。"
    sleep 0.3
done
trap - EXIT
echo "工单核对已就绪 · 本机网址：$url"
# Vite 代理会把远程请求变成本机请求，不能向局域网暴露开发服务器。
"$python" -c '
import socket, sys
from deploy.manage import PACKAGE, health, lan_ip
print(f"局域网网址（开发模式仅本机可用，未开放）：http://{lan_ip()}:{sys.argv[1]} 或 http://{socket.gethostname()}:{sys.argv[1]}")
info = health(int(sys.argv[2]), (PACKAGE / "VERSION").read_text().strip())
print("OCR 模式：", {True: "体验模拟", False: "正式"}.get(info.get("is_mock_mode"), "未知，请检查服务"))
' "$web_port" "$api_port"
if [[ "${WORKLOG_NO_OPEN:-0}" != 1 ]]; then
    if [[ "$OSTYPE" == darwin* ]]; then
        open "$url" || echo "请在浏览器中打开上方网址。"
    elif command -v xdg-open >/dev/null; then
        xdg-open "$url" || echo "请在浏览器中打开上方网址。"
    fi
fi
