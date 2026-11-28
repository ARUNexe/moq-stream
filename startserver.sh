
#!/usr/bin/env bash

set -e

# Navigate to the project root
cd "$(dirname "$0")"
ROOT_DIR="$(pwd)"

# Load Node.js from NVM
export NVM_DIR="$HOME/.nvm"
[ -s "$NVM_DIR/nvm.sh" ] && source "$NVM_DIR/nvm.sh"

# Load Rust environment
[ -f "$HOME/.cargo/env" ] && source "$HOME/.cargo/env"

# Build TypeScript frontend
echo "Building frontend..."
cd "$ROOT_DIR/webapp"
npm ci
npm run build

# Build Rust backend
echo "Building backend..."
cd "$ROOT_DIR/backend"
cargo build --release --locked -j 1

# Start server
echo "Starting server..."
./target/release/backend &
echo "Backend started in the background (PID $!)."
