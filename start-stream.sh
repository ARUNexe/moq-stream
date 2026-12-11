#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
STREAMER="$ROOT_DIR/stream-headless-chrome.mjs"
VIDEO_FILE="${1:-$ROOT_DIR/public_domain_cartoons.mp4}"
SITE_URL="${2:-http://localhost:3000}"
SERVICE_NAME="moq-headless-stream"
SERVICE_FILE="/etc/systemd/system/$SERVICE_NAME.service"
WATCHDOG_NAME="$SERVICE_NAME-watchdog"
WATCHDOG_SERVICE_FILE="/etc/systemd/system/$WATCHDOG_NAME.service"
WATCHDOG_TIMER_FILE="/etc/systemd/system/$WATCHDOG_NAME.timer"
NVM_DIR="${NVM_DIR:-$HOME/.nvm}"

if [[ "$EUID" -eq 0 ]]; then
  echo "Run this script as the normal project user. It uses sudo to install the service." >&2
  exit 1
fi

if [[ "$VIDEO_FILE" != /* ]]; then
  VIDEO_FILE="$ROOT_DIR/$VIDEO_FILE"
fi

if [[ ! -f "$STREAMER" ]]; then
  echo "Could not find the streamer: $STREAMER" >&2
  exit 1
fi

if [[ ! -f "$VIDEO_FILE" ]]; then
  echo "Could not find the video file: $VIDEO_FILE" >&2
  exit 1
fi

if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # Load the user's Node version when this script runs outside an interactive shell.
  # shellcheck disable=SC1090
  source "$NVM_DIR/nvm.sh"
  if [[ -f "$NVM_DIR/alias/default" ]]; then
    nvm use --silent default >/dev/null
  fi
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js was not found. Install Node.js 22 or newer, or install it with NVM." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p 'Number(process.versions.node.split(".")[0])')"
if (( NODE_MAJOR < 22 )); then
  echo "Node.js 22 or newer is required; found $($NODE_BIN --version)." >&2
  exit 1
fi

CHROME_BIN="${CHROME_BIN:-$(command -v google-chrome || command -v chromium || command -v chromium-browser || true)}"
if [[ -z "$CHROME_BIN" ]]; then
  echo "Chrome or Chromium was not found. Set CHROME_BIN and try again." >&2
  exit 1
fi

# Quote a value for a systemd directive. Percent signs are escaped so systemd
# does not treat them as specifiers.
systemd_quote() {
  local value="$1"
  value="${value//\\/\\\\}"
  value="${value//\"/\\\"}"
  value="${value//%/%%}"
  printf '"%s"' "$value"
}

SERVICE_PATH="$(dirname -- "$NODE_BIN"):/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
EXEC_START="$(systemd_quote "$NODE_BIN") $(systemd_quote "$STREAMER") $(systemd_quote "$VIDEO_FILE") $(systemd_quote "$SITE_URL")"

UNIT_CONTENT="$(cat <<EOF
[Unit]
Description=MoQ headless Chrome stream
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$(systemd_quote "$ROOT_DIR")
Environment=HOME=$(systemd_quote "$HOME")
Environment=PATH=$(systemd_quote "$SERVICE_PATH")
Environment=CHROME_BIN=$(systemd_quote "$CHROME_BIN")
ExecStart=$EXEC_START
Restart=always
RestartSec=5
KillSignal=SIGTERM
TimeoutStopSec=30
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF
)"

WATCHDOG_SERVICE_CONTENT="$(cat <<EOF
[Unit]
Description=Ensure the MoQ headless stream service is running

[Service]
Type=oneshot
ExecStart=/usr/bin/systemctl start $SERVICE_NAME.service
EOF
)"

WATCHDOG_TIMER_CONTENT="$(cat <<EOF
[Unit]
Description=Check the MoQ headless stream service every 30 seconds

[Timer]
OnBootSec=30s
OnUnitActiveSec=30s
Unit=$WATCHDOG_NAME.service
Persistent=true

[Install]
WantedBy=timers.target
EOF
)"

printf '%s\n' "$UNIT_CONTENT" | sudo tee "$SERVICE_FILE" >/dev/null
printf '%s\n' "$WATCHDOG_SERVICE_CONTENT" | sudo tee "$WATCHDOG_SERVICE_FILE" >/dev/null
printf '%s\n' "$WATCHDOG_TIMER_CONTENT" | sudo tee "$WATCHDOG_TIMER_FILE" >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME.service" >/dev/null
sudo systemctl enable --now "$WATCHDOG_NAME.timer" >/dev/null

if sudo systemctl is-active --quiet "$SERVICE_NAME.service"; then
  echo "The stream service is already active. Leaving it running."
else
  sudo systemctl start "$SERVICE_NAME.service"
fi

sudo systemctl --no-pager --full status "$SERVICE_NAME.service"
echo
echo "Follow logs with: sudo journalctl -u $SERVICE_NAME.service -f"
echo "The watchdog checks every 30 seconds and starts the service if it is stopped."
