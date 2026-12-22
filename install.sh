#!/bin/bash
# TwinSetup installer for Mac (and Linux). One line:
#   curl -fsSL https://raw.githubusercontent.com/jatsrahul/twinsetup/main/install.sh | bash
# Everything goes in ~/.twinsetup. No admin password is needed.
set -euo pipefail

TOOL="twinsetup"
CMD="twinsetup"
REPO="jatsrahul/$TOOL"
HOME_DIR="$HOME/.$TOOL"
APP="$HOME_DIR/app"
NODE_VERSION="v22.21.1"

say()  { printf '==> %s\n' "$1"; }
fail() { printf '\n%s install stopped: %s\n' "TwinSetup" "$1" >&2; exit 1; }

main() {
  case "$(uname -s)" in
    Darwin) OS=darwin ;;
    Linux)  OS=linux ;;
    *) fail "this installer is for Mac and Linux. On Windows use install.ps1 (see the README)." ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) ARCH=arm64 ;;
    x86_64|amd64)  ARCH=x64 ;;
    *) fail "unsupported processor: $(uname -m)" ;;
  esac

  mkdir -p "$HOME_DIR/bin"

  # 1. Node.js: use the one on this machine if it is recent, else a private copy.
  NODE=""
  if command -v node >/dev/null 2>&1; then
    CANDIDATE="$(command -v node)"
    if "$CANDIDATE" -e 'process.exit(+process.versions.node.split(".")[0] >= 18 ? 0 : 1)' >/dev/null 2>&1; then
      NODE="$CANDIDATE"
    fi
  fi
  if [ -z "$NODE" ] && [ -x "$HOME_DIR/node/bin/node" ]; then NODE="$HOME_DIR/node/bin/node"; fi
  if [ -z "$NODE" ]; then
    say "Getting a private copy of Node.js (nothing else on this machine changes)"
    PKG="node-$NODE_VERSION-$OS-$ARCH.tar.gz"
    TMP="$(mktemp -d)"
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/$PKG" -o "$TMP/$PKG" || fail "could not download Node.js."
    curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$TMP/sums" || fail "could not download the Node.js checksums."
    WANT="$(grep " $PKG\$" "$TMP/sums" | cut -d' ' -f1)"
    if command -v shasum >/dev/null 2>&1; then GOT="$(shasum -a 256 "$TMP/$PKG" | cut -d' ' -f1)"
    else GOT="$(sha256sum "$TMP/$PKG" | cut -d' ' -f1)"; fi
    [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || fail "the Node.js download did not match its checksum."
    mkdir -p "$HOME_DIR/node"
    tar -xzf "$TMP/$PKG" -C "$HOME_DIR/node" --strip-components 1
    NODE="$HOME_DIR/node/bin/node"
  fi

  # 2. The app: from this folder when run inside a clone, else from GitHub.
  SRC=""
  SELF="${BASH_SOURCE[0]:-}"
  if [ -n "$SELF" ] && [ -f "$(dirname "$SELF")/cli.mjs" ]; then
    SRC="$(cd "$(dirname "$SELF")" && pwd)"
  else
    say "Downloading TwinSetup"
    TMP2="$(mktemp -d)"
    curl -fsSL "https://codeload.github.com/$REPO/tar.gz/refs/heads/main" -o "$TMP2/app.tgz" || fail "could not download from GitHub."
    mkdir -p "$TMP2/src"
    tar -xzf "$TMP2/app.tgz" -C "$TMP2/src" --strip-components 1
    SRC="$TMP2/src"
  fi
  if [ "$SRC" != "$APP" ]; then
    mkdir -p "$APP"
    (cd "$SRC" && tar -cf - --exclude .git --exclude node_modules .) | (cd "$APP" && tar -xf -)
  fi

  # 3. The command.
  cat > "$HOME_DIR/bin/$CMD" <<SHIM
#!/bin/bash
exec "$NODE" "$APP/cli.mjs" "\$@"
SHIM
  chmod +x "$HOME_DIR/bin/$CMD"
  LINE="export PATH=\"\$HOME/.$TOOL/bin:\$PATH\""
  RCS="$HOME/.zshrc"
  [ "$OS" = linux ] && RCS="$HOME/.bashrc"
  [ -f "$HOME/.bash_profile" ] && RCS="$RCS
$HOME/.bash_profile"
  while IFS= read -r RC; do
    grep -qsF "$LINE" "$RC" || printf '\n# %s\n%s\n' "TwinSetup" "$LINE" >> "$RC"
  done <<< "$RCS"

  # 4. Hand over to the app. Reading from the terminal keeps questions working
  #    when this script itself came through a pipe.
  "$NODE" "$APP/cli.mjs" install "$@"
}

main "$@"
