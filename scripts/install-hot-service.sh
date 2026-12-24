#!/bin/bash
set -euo pipefail
project="$(cd "$(dirname "$0")/.." && pwd)"
node="$(command -v node)"
if [[ -x /opt/homebrew/bin/node ]]; then node=/opt/homebrew/bin/node; fi
"$node" -e 'if (+process.versions.node.split(".")[0] < 20) process.exit(1)'
label=com.freehub.aggregator
domain="gui/$(id -u)"
state="$HOME/Library/Application Support/FreeHub"
plist="$HOME/Library/LaunchAgents/$label.plist"
umask 077
mkdir -p "$state" "$HOME/Library/LaunchAgents"
if ! launchctl print "$domain/$label" >/dev/null 2>&1 &&
   lsof -nP -iTCP:8790 -sTCP:LISTEN >/dev/null 2>&1; then
  echo '8790 已有监听，请先停止旧网关进程。' >&2
  exit 1
fi
install -m 600 "$project/server/static.mjs" "$state/static.mjs"
install -m 600 "$project/scripts/hot-service.mjs" "$state/hot-service.mjs"
python3 - "$plist" "$label" "$node" "$project" "$state" <<'PY'
import os, plistlib, sys
path, label, node, project, state = sys.argv[1:]
with open(path + '.tmp', 'wb') as file:
    plistlib.dump(dict(
        Label=label,
        ProgramArguments=[node, os.path.join(state, 'hot-service.mjs'), project, state],
        WorkingDirectory=state, RunAtLoad=True, KeepAlive=True,
        StandardOutPath=os.path.join(state, 'service.log'),
        StandardErrorPath=os.path.join(state, 'service.log'),
    ), file)
os.replace(path + '.tmp', path)
PY
if launchctl print "$domain/$label" >/dev/null 2>&1; then
  launchctl kickstart -k "$domain/$label"
else
  launchctl bootstrap "$domain" "$plist"
fi
for ((attempt=0; attempt<30; attempt++)); do
  if curl --noproxy '*' -fsS --max-time 1 http://127.0.0.1:8790/api/health >/dev/null 2>&1; then
    echo 'FreeHub 已启动：http://127.0.0.1:8790'
    exit 0
  fi
  sleep 1
done
echo "启动未通过健康检查，请查看 $state/service.log" >&2
exit 1
