#!/bin/sh
# tgmux installer.
#
#   curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash
#
# Installs (or updates) tgmux into $TGMUX_DIR (default ~/.tgmux/app), builds it, links the
# `tgmux` command into ~/.local/bin and runs `tgmux setup`. Safe to run again: an existing
# copy is updated in place and your settings in $TGMUX_HOME are kept.
#
# Options (with curl: ... | bash -s -- --no-setup):
#   --no-setup        install only; do not run `tgmux setup`
#   --with-mtproto    also keep the optional MTProto package (`telegram`, /g real groups)
#   --with-optional   keep every optional package (same as --with-mtproto today)
#   --no-screenshots  drop @napi-rs/canvas: terminal screenshots are sent as text, not PNG
#   --uninstall       stop tgmux, remove the boot service, the command link and $TGMUX_DIR
#                     (settings and history in $TGMUX_HOME are kept)
#   -h, --help        show this help
#
# Environment:
#   TGMUX_HOME     data directory (default ~/.tgmux)
#   TGMUX_DIR      where the code goes (default $TGMUX_HOME/app)
#   TGMUX_REF      branch, tag or commit to install (default main)
#   TGMUX_REPO     git URL to clone (default https://github.com/TITOCHAN2023/tgmux.git)
#   TGMUX_BIN_DIR  where to link the tgmux command (default ~/.local/bin)
#   HTTPS_PROXY    used by git, npm and tgmux itself
set -eu

TGMUX_HOME=${TGMUX_HOME:-$HOME/.tgmux}
TGMUX_DIR=${TGMUX_DIR:-$TGMUX_HOME/app}
TGMUX_REF=${TGMUX_REF:-main}
TGMUX_REPO=${TGMUX_REPO:-https://github.com/TITOCHAN2023/tgmux.git}
TGMUX_BIN_DIR=${TGMUX_BIN_DIR:-$HOME/.local/bin}
export TGMUX_HOME

usage() {
  cat <<'EOF'
Usage: install.sh [--no-setup] [--with-mtproto|--with-optional] [--no-screenshots] [--uninstall]
  --no-setup        install only; do not run `tgmux setup`
  --with-mtproto    also keep the optional MTProto package (`telegram`, /g real groups)
  --with-optional   keep every optional package
  --no-screenshots  drop @napi-rs/canvas (terminal screenshots as text instead of PNG)
  --uninstall       stop tgmux, remove the boot service, the command link and $TGMUX_DIR
Environment: TGMUX_HOME (~/.tgmux), TGMUX_DIR ($TGMUX_HOME/app), TGMUX_REF (main),
             TGMUX_REPO (git URL), TGMUX_BIN_DIR (~/.local/bin), HTTPS_PROXY
EOF
}

SETUP=1
MTPROTO=0
SCREENSHOTS=1
ACTION=install
for arg in "$@"; do
  case "$arg" in
    --no-setup) SETUP=0 ;;
    --with-optional|--with-mtproto) MTPROTO=1 ;;
    --no-screenshots) SCREENSHOTS=0 ;;
    --uninstall) ACTION=uninstall ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# git and npm read the lower-case variable too; npm also reads npm_config_*.
if [ -n "${HTTPS_PROXY:-}" ]; then
  https_proxy=${https_proxy:-$HTTPS_PROXY}
  npm_config_https_proxy=${npm_config_https_proxy:-$HTTPS_PROXY}
  npm_config_proxy=${npm_config_proxy:-$HTTPS_PROXY}
  export HTTPS_PROXY https_proxy npm_config_https_proxy npm_config_proxy
fi

# Our own copy (and not some other directory) before anything is deleted.
is_tgmux_dir() {
  [ -f "$1/bin/tgmux" ] && [ -f "$1/package.json" ] && grep -q '"name": *"tgmux"' "$1/package.json"
}

daemon_running() {
  pidfile="$TGMUX_HOME/run/tgmux.pid"
  [ -f "$pidfile" ] && kill -0 "$(cat "$pidfile")" 2>/dev/null
}

# ------------------------------------------------------------------ uninstall
if [ "$ACTION" = uninstall ]; then
  if [ -f "$TGMUX_DIR/dist/cli.js" ] && have node; then
    step "Stopping tgmux and removing the boot service"
    # Refused inside a bot session: then nothing is deleted, or the boot service would stay behind.
    node "$TGMUX_DIR/dist/cli.js" service uninstall || die "could not remove the boot service; run this in a terminal of the host"
    node "$TGMUX_DIR/dist/cli.js" stop || true
  fi
  link="$TGMUX_BIN_DIR/tgmux"
  if [ -L "$link" ]; then
    case "$(readlink "$link")" in
      "$TGMUX_DIR"/*) rm -f "$link"; say "Removed $link" ;;
    esac
  fi
  if [ -d "$TGMUX_DIR" ]; then
    is_tgmux_dir "$TGMUX_DIR" || die "$TGMUX_DIR does not look like a tgmux install; not deleting it"
    rm -rf "$TGMUX_DIR"
    say "Removed $TGMUX_DIR"
  fi
  say ""
  say "tgmux is uninstalled. Your settings, secrets and history are still in $TGMUX_HOME."
  say "To delete them too:  rm -rf $TGMUX_HOME"
  exit 0
fi

# ------------------------------------------------------------------ requirements
step "Checking requirements"
os=$(uname -s 2>/dev/null || echo unknown)
node_hint() {
  say "  tgmux needs Node.js 20 or later. Ways to get it:"
  say "    nvm (no root):  install nvm (see https://nodejs.org/en/download), then: nvm install 20"
  case "$os" in
    Darwin) say "    Homebrew:       brew install node" ;;
    Linux)
      say "    Debian/Ubuntu:  the NodeSource packages for Node 20+ (see https://nodejs.org/en/download)"
      say "    Fedora:         sudo dnf install nodejs"
      say "    Arch:           sudo pacman -S nodejs npm" ;;
  esac
  say "  Then run this installer again."
}
if ! have node; then
  say "Node.js was not found."
  node_hint
  exit 1
fi
node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
if [ "$node_major" -lt 20 ] 2>/dev/null; then
  say "Node.js $(node -v) is too old."
  node_hint
  exit 1
fi
have npm || die "npm was not found (it normally comes with Node.js)"
have git || die "git was not found; install it with your package manager (e.g. apt install git, brew install git)"
say "  node $(node -v), npm $(npm -v), $(git --version)"
if have tmux; then
  say "  $(tmux -V)"
else
  warn "tmux was not found. The default agents (claude, codex, ...) run inside tmux."
  case "$os" in
    Darwin) warn "install it with: brew install tmux" ;;
    *) warn "install it with your package manager, e.g. sudo apt install tmux" ;;
  esac
fi

# ------------------------------------------------------------------ code
mkdir -p "$TGMUX_HOME"
chmod 700 "$TGMUX_HOME" 2>/dev/null || true
if [ -d "$TGMUX_DIR/.git" ]; then
  step "Updating $TGMUX_DIR ($TGMUX_REF)"
  git -C "$TGMUX_DIR" fetch --quiet origin
  if git -C "$TGMUX_DIR" rev-parse --verify --quiet "refs/remotes/origin/$TGMUX_REF" >/dev/null; then
    git -C "$TGMUX_DIR" checkout --quiet "$TGMUX_REF" 2>/dev/null || git -C "$TGMUX_DIR" checkout --quiet -b "$TGMUX_REF" "origin/$TGMUX_REF"
    git -C "$TGMUX_DIR" pull --quiet --ff-only origin "$TGMUX_REF"
  else
    git -C "$TGMUX_DIR" checkout --quiet --detach "$TGMUX_REF"
  fi
elif [ -e "$TGMUX_DIR" ] && [ -n "$(ls -A "$TGMUX_DIR" 2>/dev/null)" ]; then
  die "$TGMUX_DIR exists and is not a git checkout; move it away or set TGMUX_DIR"
else
  step "Downloading tgmux into $TGMUX_DIR"
  git clone --quiet "$TGMUX_REPO" "$TGMUX_DIR"
  if [ "$TGMUX_REF" != "$(git -C "$TGMUX_DIR" rev-parse --abbrev-ref HEAD)" ]; then
    if git -C "$TGMUX_DIR" rev-parse --verify --quiet "refs/remotes/origin/$TGMUX_REF" >/dev/null; then
      git -C "$TGMUX_DIR" checkout --quiet -b "$TGMUX_REF" "origin/$TGMUX_REF"
    else
      git -C "$TGMUX_DIR" checkout --quiet --detach "$TGMUX_REF"
    fi
  fi
fi
say "  at $(git -C "$TGMUX_DIR" log -1 --format='%h %s')"

step "Installing dependencies and building"
# PNG screenshots (@napi-rs/canvas) are kept by default; the MTProto package (`telegram`) only with
# --with-mtproto / --with-optional, or when an earlier install kept it.
keep_mtproto=$MTPROTO
if [ -d "$TGMUX_DIR/node_modules/telegram" ]; then keep_mtproto=1; fi
# The TypeScript 7 compiler is itself an optional (native) package, so the build needs a full
# `npm ci`; unwanted optional packages are removed afterwards (--no-save: package files untouched).
# --ignore-scripts: the build runs once, below, instead of again from "prepare".
(cd "$TGMUX_DIR" && npm ci --ignore-scripts --no-audit --no-fund --loglevel=error)
(cd "$TGMUX_DIR" && npm run --silent build)
[ -f "$TGMUX_DIR/dist/cli.js" ] || die "build did not produce dist/cli.js"
drop=""
if [ "$keep_mtproto" = 0 ]; then drop="telegram"; fi
if [ "$SCREENSHOTS" = 0 ]; then drop="$drop @napi-rs/canvas"; fi
if [ -n "$drop" ]; then
  # shellcheck disable=SC2086
  (cd "$TGMUX_DIR" && npm uninstall --no-save --no-audit --no-fund --loglevel=error $drop >/dev/null)
fi
if [ "$SCREENSHOTS" = 0 ]; then
  say "  screenshots: text snapshots (--no-screenshots)"
elif [ -d "$TGMUX_DIR/node_modules/@napi-rs/canvas" ]; then
  say "  screenshots: PNG (@napi-rs/canvas); \`tgmux doctor\` shows the fonts in use"
else
  warn "@napi-rs/canvas did not install: screenshots fall back to text (see \`tgmux doctor\`)"
fi
if [ "$keep_mtproto" = 0 ]; then say "  MTProto package skipped (rerun with --with-mtproto for /g real groups)"; fi

# ------------------------------------------------------------------ command
step "Linking the tgmux command"
mkdir -p "$TGMUX_BIN_DIR"
ln -sf "$TGMUX_DIR/bin/tgmux" "$TGMUX_BIN_DIR/tgmux"
say "  $TGMUX_BIN_DIR/tgmux -> $TGMUX_DIR/bin/tgmux"
on_path=1
case ":$PATH:" in
  *":$TGMUX_BIN_DIR:"*) ;;
  *)
    on_path=0
    rc="~/.profile"
    case "${SHELL:-}" in
      */zsh) rc="~/.zshrc" ;;
      */bash) rc="~/.bashrc" ;;
    esac
    shown=$TGMUX_BIN_DIR
    case "$shown" in "$HOME"/*) shown="\$HOME${shown#"$HOME"}" ;; esac
    say ""
    say "  $TGMUX_BIN_DIR is not on your PATH. Add it (then open a new terminal):"
    say "    echo 'export PATH=\"$shown:\$PATH\"' >> $rc"
    ;;
esac
PATH="$TGMUX_BIN_DIR:$PATH"
export PATH
if [ "$TGMUX_HOME" != "$HOME/.tgmux" ]; then
  say ""
  say "  Note: TGMUX_HOME is $TGMUX_HOME. Export it in your shell too, or tgmux will use ~/.tgmux."
fi

# ------------------------------------------------------------------ setup
configured=0
if [ -f "$TGMUX_HOME/config.json" ] && [ -f "$TGMUX_HOME/secrets.json" ]; then configured=1; fi

if [ "$configured" = 1 ]; then
  say ""
  say "tgmux is updated. Your existing settings in $TGMUX_HOME were kept."
  if daemon_running; then
    step "Restarting the daemon (waits for running turns)"
    tgmux restart
  fi
  say "To change settings: tgmux setup    Check the environment: tgmux doctor"
  exit 0
fi

next="tgmux setup"
[ "$on_path" = 1 ] || next="$TGMUX_BIN_DIR/tgmux setup"
if [ "$SETUP" = 0 ]; then
  say ""
  say "Installed. Next, connect your bot:  $next"
  exit 0
fi
if [ -t 0 ]; then
  step "Running tgmux setup"
  exec tgmux setup
fi
# Piped install (curl ... | sh): stdin is the script, so read answers from the terminal.
if [ -t 1 ] && (: </dev/tty) 2>/dev/null; then
  step "Running tgmux setup"
  exec tgmux setup </dev/tty
fi
say ""
say "Installed. No terminal to ask questions on, so run this next:  $next"
