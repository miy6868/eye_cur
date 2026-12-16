#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export MPLCONFIGDIR="$PWD/.cache/matplotlib"
[ -x .venv/bin/python ] || { echo './setup.sh를 먼저 실행하세요.'; exit 1; }
# ./start.sh camera: 휴대폰·태블릿에 띄운 체스판으로 카메라를 잰다(한 번만 하면 된다. 서버는 끄고 실행)
if [ "${1:-}" = camera ]; then exec .venv/bin/python scripts/calibrate_camera.py "${@:2}"; fi
exec .venv/bin/python -m backend.server
