#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_DIR="${ROOT_DIR}/server/data/.run"
BACKEND_PORT="${LEARNING_PORT:-8787}"
FRONTEND_PORT="${VITE_PORT:-5178}"

BACKEND_PID_FILE="${RUN_DIR}/backend.pid"
FRONTEND_PID_FILE="${RUN_DIR}/frontend.pid"
BACKEND_LOG="${RUN_DIR}/backend.log"
FRONTEND_LOG="${RUN_DIR}/frontend.log"

mkdir -p "${RUN_DIR}"

is_pid_alive() {
  local pid="$1"
  [[ -n "${pid}" ]] && kill -0 "${pid}" 2>/dev/null
}

read_pid() {
  local file="$1"
  if [[ -f "${file}" ]]; then
    tr -d '[:space:]' < "${file}" 2>/dev/null || true
  fi
}

port_listener_pid() {
  local port="$1"
  lsof -tiTCP:"${port}" -sTCP:LISTEN 2>/dev/null | head -n 1 || true
}

is_pid_in_root() {
  local pid="$1"
  local cwd=""
  if command -v lsof >/dev/null 2>&1; then
    cwd="$(lsof -a -p "${pid}" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -n 1 || true)"
  fi
  if [[ -n "${cwd}" ]]; then
    [[ "${cwd}" == "${ROOT_DIR}" || "${cwd}" == "${ROOT_DIR}/"* ]]
    return $?
  fi
  return 0
}

is_own_backend_pid() {
  local pid="$1"
  local cmd
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  [[ "${cmd}" == *"server.import_server"* ]] && is_pid_in_root "${pid}"
}

is_own_frontend_pid() {
  local pid="$1"
  local cmd
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  [[ "${cmd}" == *"vite"* ]] && is_pid_in_root "${pid}"
}

# A supervisor may pass the project root explicitly while running from /.
# Recognize its listener for start/status, without taking ownership for stop.
is_project_frontend() {
  local pid="$1" cmd
  is_own_frontend_pid "${pid}" && return 0
  cmd="$(ps -p "${pid}" -o command= 2>/dev/null || true)"
  [[ " ${cmd} " == *" ${ROOT_DIR}/node_modules/vite/bin/vite.js ${ROOT_DIR} "* ]]
}

wait_http() {
  local url="$1"
  local tries="${2:-30}"
  local i
  for ((i = 1; i <= tries; i++)); do
    if curl -fsS --max-time 2 "${url}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 0.3
  done
  return 1
}

spawn_detached() {
  local pid_file="$1"
  local log_file="$2"
  shift 2
  python3 - "${ROOT_DIR}" "${pid_file}" "${log_file}" "$@" <<'PY'
import os, subprocess, sys

cwd, pid_file, log_file, *cmd = sys.argv[1:]
with open(os.devnull, "rb") as devnull, open(log_file, "ab") as log:
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        stdin=devnull,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        close_fds=True,
    )
with open(pid_file, "w", encoding="utf-8") as fh:
    fh.write(f"{proc.pid}\n")
PY
}

stop_service() {
  local name="$1"
  local pid_file="$2"
  local port="$3"
  local checker="$4"

  local pid=""
  pid="$(read_pid "${pid_file}")"
  if [[ -z "${pid}" ]] || ! is_pid_alive "${pid}"; then
    local listen_pid
    listen_pid="$(port_listener_pid "${port}")"
    if [[ -n "${listen_pid}" ]] && "${checker}" "${listen_pid}"; then
      pid="${listen_pid}"
    else
      rm -f "${pid_file}"
      echo "[${name}] 未在运行"
      return 0
    fi
  fi

  if ! "${checker}" "${pid}"; then
    echo "[${name}] 跳过：PID ${pid} 不是本项目进程，拒绝误杀"
    rm -f "${pid_file}"
    return 0
  fi

  echo "[${name}] 正在停止 (PID ${pid})..."
  # Send SIGTERM to process group if available, else process itself
  kill -TERM -- -"${pid}" 2>/dev/null || kill -TERM "${pid}" 2>/dev/null || true

  local i
  for ((i = 1; i <= 25; i++)); do
    if ! is_pid_alive "${pid}"; then
      rm -f "${pid_file}"
      echo "[${name}] 已停止"
      return 0
    fi
    sleep 0.2
  done

  echo "[${name}] 优雅停止超时，强制结束 (PID ${pid})"
  kill -KILL -- -"${pid}" 2>/dev/null || kill -KILL "${pid}" 2>/dev/null || true
  rm -f "${pid_file}"
}

start_backend() {
  local existing_pid
  existing_pid="$(read_pid "${BACKEND_PID_FILE}")"
  if is_pid_alive "${existing_pid}" && is_own_backend_pid "${existing_pid}"; then
    echo "[backend] 已在运行 (PID ${existing_pid}, http://127.0.0.1:${BACKEND_PORT})"
    return 0
  fi

  local listen_pid
  listen_pid="$(port_listener_pid "${BACKEND_PORT}")"
  if [[ -n "${listen_pid}" ]]; then
    if is_own_backend_pid "${listen_pid}"; then
      echo "${listen_pid}" > "${BACKEND_PID_FILE}"
      echo "[backend] 已在运行 (PID ${listen_pid}, http://127.0.0.1:${BACKEND_PORT})"
      return 0
    else
      echo "[backend] 启动失败：端口 ${BACKEND_PORT} 已被其他进程 (PID ${listen_pid}) 占用" >&2
      return 1
    fi
  fi

  echo "[backend] 启动中 (端口 ${BACKEND_PORT})..."
  LEARNING_PORT="${BACKEND_PORT}" \
  LEARNING_DATA_DIR="${LEARNING_DATA_DIR:-${ROOT_DIR}/server/data}" \
  LEARNING_CONTENT_DIR="${LEARNING_CONTENT_DIR:-${ROOT_DIR}/public/content}" \
    spawn_detached "${BACKEND_PID_FILE}" "${BACKEND_LOG}" \
    python3 -m server.import_server

  local new_pid
  new_pid="$(read_pid "${BACKEND_PID_FILE}")"
  if wait_http "http://127.0.0.1:${BACKEND_PORT}/api/sources" 40; then
    echo "[backend] 就绪 (PID ${new_pid}, http://127.0.0.1:${BACKEND_PORT})"
  else
    echo "[backend] 启动超时，请检查日志：${BACKEND_LOG}" >&2
    return 1
  fi
}

start_frontend() {
  (cd "${ROOT_DIR}" && npm run prepare:drawio) || {
    echo "[frontend] 离线图表资源准备失败，请检查网络后重试" >&2
    return 1
  }
  local listen_pid
  listen_pid="$(port_listener_pid "${FRONTEND_PORT}")"
  if [[ -n "${listen_pid}" ]]; then
    if is_project_frontend "${listen_pid}"; then
      if ! wait_http "http://localhost:${FRONTEND_PORT}/vendor/drawio/index.html" 8; then
        echo "[frontend] 离线图表编辑器尚未就绪，请稍后重试" >&2
        return 1
      fi
      echo "[frontend] 已在运行 (PID ${listen_pid}, http://localhost:${FRONTEND_PORT})"
      return 0
    else
      echo "[frontend] 启动失败：端口 ${FRONTEND_PORT} 已被其他进程 (PID ${listen_pid}) 占用" >&2
      return 1
    fi
  fi

  echo "[frontend] 启动中 (端口 ${FRONTEND_PORT})..."
  if [[ -x "${ROOT_DIR}/node_modules/.bin/vite" ]]; then
    spawn_detached "${FRONTEND_PID_FILE}" "${FRONTEND_LOG}" \
      "${ROOT_DIR}/node_modules/.bin/vite" --port "${FRONTEND_PORT}" --strictPort
  else
    spawn_detached "${FRONTEND_PID_FILE}" "${FRONTEND_LOG}" \
      npx vite --port "${FRONTEND_PORT}" --strictPort
  fi

  local new_pid
  new_pid="$(read_pid "${FRONTEND_PID_FILE}")"
  if wait_http "http://localhost:${FRONTEND_PORT}/vendor/drawio/index.html" 40; then
    echo "[frontend] 就绪 (PID ${new_pid}, http://localhost:${FRONTEND_PORT})"
  else
    echo "[frontend] 启动超时，请检查日志：${FRONTEND_LOG}" >&2
    return 1
  fi
}

print_status() {
  local b_pid f_pid b_listen f_listen
  b_pid="$(read_pid "${BACKEND_PID_FILE}")"
  f_pid="$(read_pid "${FRONTEND_PID_FILE}")"
  b_listen="$(port_listener_pid "${BACKEND_PORT}")"
  f_listen="$(port_listener_pid "${FRONTEND_PORT}")"

  if [[ -n "${b_listen}" ]] && is_own_backend_pid "${b_listen}"; then
    echo "backend : RUNNING  PID=${b_listen}  URL=http://127.0.0.1:${BACKEND_PORT}  LOG=${BACKEND_LOG}"
  elif is_pid_alive "${b_pid}" && is_own_backend_pid "${b_pid}"; then
    echo "backend : STARTING PID=${b_pid}  PORT=${BACKEND_PORT}  LOG=${BACKEND_LOG}"
  else
    echo "backend : STOPPED  PORT=${BACKEND_PORT}  LOG=${BACKEND_LOG}"
  fi

  if [[ -n "${f_listen}" ]] && is_project_frontend "${f_listen}"; then
    echo "frontend: RUNNING  PID=${f_listen}  URL=http://localhost:${FRONTEND_PORT}  LOG=${FRONTEND_LOG}"
  elif is_pid_alive "${f_pid}" && is_own_frontend_pid "${f_pid}"; then
    echo "frontend: STARTING PID=${f_pid}  PORT=${FRONTEND_PORT}  LOG=${FRONTEND_LOG}"
  else
    echo "frontend: STOPPED  PORT=${FRONTEND_PORT}  LOG=${FRONTEND_LOG}"
  fi
}

cmd="${1:-status}"
case "${cmd}" in
  start)
    start_backend
    start_frontend
    ;;
  stop)
    stop_service "frontend" "${FRONTEND_PID_FILE}" "${FRONTEND_PORT}" is_own_frontend_pid
    stop_service "backend" "${BACKEND_PID_FILE}" "${BACKEND_PORT}" is_own_backend_pid
    ;;
  restart)
    stop_service "frontend" "${FRONTEND_PID_FILE}" "${FRONTEND_PORT}" is_own_frontend_pid
    stop_service "backend" "${BACKEND_PID_FILE}" "${BACKEND_PORT}" is_own_backend_pid
    start_backend
    start_frontend
    ;;
  status)
    print_status
    ;;
  *)
    echo "用法: $0 {start|stop|restart|status}" >&2
    exit 1
    ;;
esac
