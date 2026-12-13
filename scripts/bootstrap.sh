#!/bin/bash
set -e

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
FRONTEND_BIND_HOST="${DENOVA_FRONTEND_HOST:-${NOVA_FRONTEND_HOST:-}}"

cd "${ROOT_DIR}"

read_config_value() {
    local path="$1"
    local key="$2"
    if [ ! -f "${path}" ]; then
        return
    fi
    awk -v key="${key}" '
        /^[[:space:]]*#/ { next }
        $0 ~ "^[[:space:]]*" key "[[:space:]]*=" {
            sub(/^[^=]*=/, "", $0)
            sub(/[[:space:]]*#.*/, "", $0)
            gsub(/^[[:space:]]+|[[:space:]]+$/, "", $0)
            gsub(/^"|"$/, "", $0)
            print $0
            exit
        }
    ' "${path}"
}

is_valid_port() {
    [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

expand_path() {
    local path="$1"
    case "${path}" in
      "~")
        echo "${HOME:-~}"
        ;;
      "~/"*)
        echo "${HOME:-~}/${path#~/}"
        ;;
      *)
        echo "${path}"
        ;;
    esac
}

default_data_dir() {
    if [ -d ".nova" ] && [ ! -d ".denova" ]; then
        echo "./.nova"
        return
    fi
    echo "./.denova"
}

startup_data_dir() {
    if [ -n "${DENOVA_DIR:-}" ]; then
        expand_path "${DENOVA_DIR}"
        return
    fi
    if [ -n "${NOVA_DIR:-}" ]; then
        expand_path "${NOVA_DIR}"
        return
    fi

    local configured
    configured="$(read_config_value "config.toml" "denova_dir")"
    if [ -z "${configured}" ]; then
        configured="$(read_config_value "config.toml" "nova_dir")"
    fi
    if [ -n "${configured}" ]; then
        expand_path "${configured}"
        return
    fi

    default_data_dir
}

resolve_port() {
    local current_env_value="$1"
    local legacy_env_value="$2"
    local key="$3"
    local fallback="$4"
    local port="${fallback}"
    local value

    value="$(read_config_value "config.toml" "${key}")"
    if is_valid_port "${value}"; then
        port="${value}"
    fi

    value="$(read_config_value "$(startup_data_dir)/config.toml" "${key}")"
    if is_valid_port "${value}"; then
        port="${value}"
    fi

    if is_valid_port "${legacy_env_value}"; then
        port="${legacy_env_value}"
    fi
    if is_valid_port "${current_env_value}"; then
        port="${current_env_value}"
    fi

    echo "${port}"
}

BACKEND_PORT="$(resolve_port "${DENOVA_BACKEND_PORT:-}" "${NOVA_BACKEND_PORT:-}" "backend_port" "7789")"
FRONTEND_PORT="$(resolve_port "${DENOVA_FRONTEND_PORT:-}" "${NOVA_FRONTEND_PORT:-}" "frontend_port" "7788")"
FRONTEND_URL="http://localhost:${FRONTEND_PORT}"
BACKEND_URL="http://localhost:${BACKEND_PORT}"

MODE="all"
if [ $# -gt 0 ] && [[ "$1" != --* ]]; then
    MODE="$1"
    shift
fi

usage() {
    echo "Usage: ./scripts/bootstrap.sh [all|stop|restart|fe|be] [options]"
    echo "  all  - Start the frontend and backend (default)"
    echo "  stop - Stop this checkout's all session"
    echo "  restart - Build, stop the all session and start again"
    echo "  fe   - Start only the frontend (Vite development server)"
    echo "  be   - Start only the backend (Go server)"
    echo ""
    echo "Frontend options:"
    echo "  --backend-port <port>  Set Vite's backend proxy port when starting the frontend separately"
    echo "  --lan                  Allow LAN access to the frontend (IPv4 and IPv6 when available)"
    echo "  --host <host>          Set the Vite development server bind address"
}

detect_lan_address() {
    local addr

    if command -v ipconfig >/dev/null 2>&1; then
        for iface in en0 en1 en2 en3; do
            addr="$(ipconfig getifaddr "${iface}" 2>/dev/null || true)"
            if [ -n "${addr}" ]; then
                echo "${addr}"
                return
            fi
        done
    fi

    if command -v hostname >/dev/null 2>&1; then
        addr="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
        if [ -n "${addr}" ]; then
            echo "${addr}"
            return
        fi
    fi

    if command -v ifconfig >/dev/null 2>&1; then
        addr="$(ifconfig | awk '/inet / && $2 != "127.0.0.1" {print $2; exit}' || true)"
        if [ -n "${addr}" ]; then
            echo "${addr}"
            return
        fi
    fi
}

while [ $# -gt 0 ]; do
    case "$1" in
      --backend-port)
        if [ "${MODE}" != "fe" ] && [ "${MODE}" != "frontend" ]; then
            echo "Error: --backend-port is only supported in fe mode"
            exit 1
        fi
        if [ $# -lt 2 ] || ! is_valid_port "$2"; then
            echo "Error: --backend-port requires a port from 1 to 65535"
            exit 1
        fi
        BACKEND_PORT="$2"
        shift 2
        ;;
      --lan)
        FRONTEND_BIND_HOST="0.0.0.0"
        shift
        ;;
      --host)
        if [ $# -lt 2 ]; then
            echo "Error: --host requires a bind address"
            exit 1
        fi
        FRONTEND_BIND_HOST="$2"
        shift 2
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "Error: unknown argument $1"
        usage
        exit 1
        ;;
    esac
done

BACKEND_URL="http://localhost:${BACKEND_PORT}"

DEV_DIR="${ROOT_DIR}/output/dev"
PID_FILE="${DEV_DIR}/denova.pid"
DEV_BIN="${DEV_DIR}/denova"

stop_all() {
    local pid command_line group attempt
    if [ ! -f "$PID_FILE" ]; then
        echo "No managed Denova session."
        return
    fi
    read -r pid < "$PID_FILE" || pid=""
    if ! [[ "$pid" =~ ^[1-9][0-9]+$ ]] || [ "$pid" = 1 ]; then
        echo "Error: invalid PID in $PID_FILE" >&2
        return 1
    fi
    if ! ps -p "$pid" >/dev/null 2>&1; then
        echo "Removing stale PID $pid."
        rm -f "$PID_FILE"
        return
    fi
    group="$(ps -p "$pid" -o pgid= | tr -d ' ')"
    command_line="$(ps -ww -p "$pid" -o command=)"
    if [ "$group" != "$pid" ] || [ "$command_line" != "$DEV_BIN --dev --dev-mode --no-open" ]; then
        echo "Error: PID $pid is not this checkout's Denova process group." >&2
        return 1
    fi
    echo "Stopping Denova (PID $pid)..."
    kill -TERM -- "-$pid"
    for ((attempt=0; attempt<150; attempt++)); do
        if ! kill -0 -- "-$pid" 2>/dev/null; then
            if [ "$(cat "$PID_FILE" 2>/dev/null)" = "$pid" ]; then
                rm -f "$PID_FILE"
            fi
            return 0
        fi
        sleep 0.1
    done
    echo "Error: timed out stopping Denova (PID $pid)." >&2
    return 1
}

run_all() {
    local pid result=0
    # Keep the script in the foreground and isolate Denova and Vite in one group.
    set -m
    /bin/bash -c '
        set -C
        echo "$$" > "$1" || exit 1
        exec "$2" --dev --dev-mode --no-open
    ' denova "$PID_FILE" "$DEV_BIN" &
    pid=$!
    set +m
    trap 'kill -TERM -- "-$pid" 2>/dev/null || true' INT TERM HUP
    wait "$pid" || result=$?
    # A trapped signal interrupts wait. Reap the child and stop any remaining Vite workers.
    kill -TERM -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    trap - INT TERM HUP
    if [ "$(cat "$PID_FILE" 2>/dev/null)" = "$pid" ]; then
        rm -f "$PID_FILE"
    fi
    return "$result"
}

case "$MODE" in
  fe|frontend)
    echo "==> Starting the Denova frontend development server"
    echo "  Frontend URL: ${FRONTEND_URL}"
    echo "  Backend proxy: ${BACKEND_URL}"
    if [ "${FRONTEND_BIND_HOST}" = "0.0.0.0" ]; then
        LAN_ADDRESS="$(detect_lan_address)"
        if [ -n "${LAN_ADDRESS}" ]; then
            echo "  LAN URL: http://${LAN_ADDRESS}:${FRONTEND_PORT}"
        else
            echo "  LAN URL: http://<local-LAN-IP>:${FRONTEND_PORT}"
        fi
    elif [ -n "${FRONTEND_BIND_HOST}" ]; then
        echo "  Bind address: ${FRONTEND_BIND_HOST}"
    fi
    echo ""

    if ! command -v pnpm >/dev/null 2>&1; then
        echo "Error: pnpm was not found. Install pnpm first."
        exit 1
    fi

    if [ ! -d "web/node_modules" ]; then
        echo "==> Installing frontend dependencies"
        (cd web && pnpm install)
    fi

    echo "  Press Ctrl+C to stop"
    export DENOVA_BACKEND_PORT="${BACKEND_PORT}"
    export DENOVA_FRONTEND_PORT="${FRONTEND_PORT}"
    # An unspecified host lets Node use dual-stack networking when available,
    # avoiding localhost IPv6 fallback delays with an IPv4-only LAN listener.
    if [ "${FRONTEND_BIND_HOST}" = "0.0.0.0" ]; then
        cd web && exec pnpm dev --host --port "${FRONTEND_PORT}"
    fi
    if [ -n "${FRONTEND_BIND_HOST}" ]; then
        cd web && exec pnpm dev --host "${FRONTEND_BIND_HOST}" --port "${FRONTEND_PORT}"
    fi
    cd web && exec pnpm dev --port "${FRONTEND_PORT}"
    ;;

  be|backend)
    echo "==> Starting the Denova backend development server"
    echo "  The final URL will be shown after the server starts"
    echo ""

    echo "==> Resolving Go dependencies"
    go mod tidy

    echo "  Press Ctrl+C to stop"
    exec go run ./cmd/denova --dev-mode --no-open
    ;;

  stop)
    stop_all
    ;;

  all|restart)
    if [ "$MODE" = all ] && [ -f "$PID_FILE" ]; then
        echo "Error: Denova PID file exists. Use stop or restart: $PID_FILE" >&2
        exit 1
    fi
    echo "==> Starting Denova development services"
    echo "  The final URLs will be shown after the services start"
    echo ""

    if ! command -v pnpm >/dev/null 2>&1; then
        echo "Error: pnpm was not found. Install pnpm first."
        exit 1
    fi

    if [ ! -d "web/node_modules" ]; then
        echo "==> Installing frontend dependencies"
        (cd web && pnpm install)
    fi

    mkdir -p "$DEV_DIR"
    echo "==> Building Denova"
    go build -o "$DEV_BIN" ./cmd/denova
    if [ "$MODE" = restart ]; then
        stop_all
    fi
    echo "  Press Ctrl+C to stop"
    run_all
    ;;

  *)
    usage
    exit 1
    ;;
esac
