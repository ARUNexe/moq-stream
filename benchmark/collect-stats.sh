#!/usr/bin/env bash

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
INTERVAL=10
OUTPUT_FILE="$SCRIPT_DIR/server-stats.csv"
CSV_HEADER='timestamp_utc,cpu_percent,ram_percent,disk_used_percent,thread_count,open_fd_count'

usage() {
  cat <<'EOF'
Usage: sudo ./collect-stats.sh [--interval SECONDS] [--output FILE]

Collect system-wide CPU, RAM, root disk, thread, and open file descriptor
statistics. The script runs until you stop it with Ctrl+C.

Options:
  -i, --interval SECONDS  Time between samples (default: 10)
  -o, --output FILE       CSV output path (default: benchmark/server-stats.csv)
  -h, --help              Show this help

Run as root to read process data for the whole server. For example:
  sudo bash ./benchmark/collect-stats.sh --interval 10
EOF
}

while (($#)); do
  case "$1" in
    -i|--interval)
      if (($# < 2)) || [[ ! "$2" =~ ^[1-9][0-9]*$ ]]; then
        echo "Interval must be a positive whole number of seconds." >&2
        exit 2
      fi
      INTERVAL="$2"
      shift 2
      ;;
    -o|--output)
      if (($# < 2)) || [[ -z "$2" ]]; then
        echo "Output path is required after $1." >&2
        exit 2
      fi
      OUTPUT_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ "$EUID" -ne 0 ]]; then
  echo "Run this script with sudo to collect thread and file descriptor counts for the whole server." >&2
  exit 1
fi

OUTPUT_DIR="$(dirname -- "$OUTPUT_FILE")"
mkdir -p -- "$OUTPUT_DIR"

if [[ -s "$OUTPUT_FILE" ]]; then
  IFS= read -r existing_header < "$OUTPUT_FILE" || true
  if [[ "$existing_header" != "$CSV_HEADER" ]]; then
    echo "The output file has a different CSV header: $OUTPUT_FILE" >&2
    exit 1
  fi
else
  printf '%s\n' "$CSV_HEADER" > "$OUTPUT_FILE"
fi

read_cpu_times() {
  local label user nice system idle iowait irq softirq steal rest
  read -r label user nice system idle iowait irq softirq steal rest < /proc/stat
  printf '%s %s\n' "$((user + nice + system + idle + iowait + irq + softirq + steal))" "$((idle + iowait))"
}

read_ram_percent() {
  awk '
    /^MemTotal:/ { total = $2 }
    /^MemAvailable:/ { available = $2 }
    END {
      if (total > 0) printf "%.2f", (total - available) * 100 / total
      else print "0.00"
    }
  ' /proc/meminfo
}

read_disk_used_percent() {
  df -P / | awk 'NR == 2 { gsub(/%/, "", $5); print $5 }'
}

read_thread_count() {
  # Processes can exit after the shell expands this list. Keep the count from
  # readable status files and continue if awk encounters that normal race.
  awk '/^Threads:/ { total += $2 } END { print total + 0 }' /proc/[0-9]*/status 2>/dev/null || true
}

read_open_fd_count() {
  local fd_dir count=0
  local -a descriptors
  shopt -s nullglob
  for fd_dir in /proc/[0-9]*/fd; do
    descriptors=("$fd_dir"/*)
    count=$((count + ${#descriptors[@]}))
  done
  shopt -u nullglob
  printf '%s\n' "$count"
}

stop_collection() {
  printf '\nCollection stopped. CSV saved to %s\n' "$OUTPUT_FILE"
  exit 0
}
trap stop_collection INT TERM

read -r previous_total previous_idle < <(read_cpu_times)
printf 'Collecting whole-server statistics every %s seconds. Press Ctrl+C to stop.\n' "$INTERVAL"
printf 'CSV file: %s\n' "$OUTPUT_FILE"

while true; do
  sleep "$INTERVAL"

  read -r current_total current_idle < <(read_cpu_times)
  delta_total=$((current_total - previous_total))
  delta_idle=$((current_idle - previous_idle))
  if ((delta_total > 0)); then
    cpu_percent="$(awk -v total="$delta_total" -v idle="$delta_idle" 'BEGIN { printf "%.2f", (total - idle) * 100 / total }')"
  else
    cpu_percent='0.00'
  fi
  previous_total="$current_total"
  previous_idle="$current_idle"

  timestamp="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  ram_percent="$(read_ram_percent)"
  disk_used_percent="$(read_disk_used_percent)"
  thread_count="$(read_thread_count)"
  open_fd_count="$(read_open_fd_count)"

  printf '%s,%s,%s,%s,%s,%s\n' \
    "$timestamp" "$cpu_percent" "$ram_percent" "$disk_used_percent" \
    "$thread_count" "$open_fd_count" >> "$OUTPUT_FILE"
  printf '%s CPU %s%% RAM %s%% Disk %s%% Threads %s FDs %s\n' \
    "$timestamp" "$cpu_percent" "$ram_percent" "$disk_used_percent" \
    "$thread_count" "$open_fd_count"
done
