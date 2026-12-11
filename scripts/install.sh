#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${AGY_MESH_REPO:-https://github.com/Wq5881898/agy-mesh.git}"
BRANCH="${AGY_MESH_BRANCH:-main}"
INSTALL_DIR="${AGY_MESH_DIR:-$HOME/.local/share/agy-mesh}"
BIN_DIR="$HOME/.local/bin"

require_cmd() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "[agy-mesh] Error: required command '$1' not found in PATH." >&2
    exit 1
  fi
}

require_cmd git
require_cmd node
require_cmd npm

NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[agy-mesh] Error: Node.js >= 22 LTS is required (found v$NODE_MAJOR)." >&2
  exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"

if [ -d "$INSTALL_DIR/.git" ]; then
  echo "[agy-mesh] Updating existing installation in $INSTALL_DIR ..."
  git -C "$INSTALL_DIR" fetch origin "$BRANCH"
  git -C "$INSTALL_DIR" checkout "$BRANCH"
  git -C "$INSTALL_DIR" pull --ff-only origin "$BRANCH"
else
  echo "[agy-mesh] Cloning $REPO_URL into $INSTALL_DIR ..."
  git clone --branch "$BRANCH" --single-branch "$REPO_URL" "$INSTALL_DIR"
fi

cd "$INSTALL_DIR"
echo "[agy-mesh] Installing dependencies and building..."
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi
npm run build

chmod +x "$INSTALL_DIR/dist/src/cli.js"
ln -sf "$INSTALL_DIR/dist/src/cli.js" "$BIN_DIR/agy-mesh"

echo "[agy-mesh] Installed to $BIN_DIR/agy-mesh"
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo "[agy-mesh] Note: add '$BIN_DIR' to your PATH (e.g., export PATH=\"\$HOME/.local/bin:\$PATH\")."
fi

if [[ "${AGY_MESH_NO_UP:-0}" == "1" ]]; then
  echo "[agy-mesh] Installed successfully! (Skipped auto 'up' because AGY_MESH_NO_UP=1)"
  "$BIN_DIR/agy-mesh" doctor || true
else
  echo "[agy-mesh] Bringing node up and joining mesh..."
  "$BIN_DIR/agy-mesh" up
fi
