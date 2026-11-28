#!/bin/sh
# Install Pi from this fork's GitHub releases (prebuilt standalone binaries).
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/mizorewww/pi/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/mizorewww/pi/main/install.sh | sh -s -- --version v1.7.0-fork.1
#
# Environment overrides:
#   PI_INSTALL_DIR   install root   (default: $HOME/.pi/agent/install)
#   PI_BIN_DIR       symlink dir    (default: $HOME/.pi/agent/bin)
#   PI_RELEASE_REPO  GitHub repo    (default: mizorewww/pi)
#
# The install is a plain file copy plus a small launcher script. Remove it with:
#   rm -rf "$HOME/.pi/agent/install" "$HOME/.pi/agent/bin/pi"

set -eu

PI_RELEASE_REPO="${PI_RELEASE_REPO:-mizorewww/pi}"
PI_INSTALL_DIR="${PI_INSTALL_DIR:-$HOME/.pi/agent/install}"
PI_BIN_DIR="${PI_BIN_DIR:-$HOME/.pi/agent/bin}"

err() {
  printf 'pi-install: %s\n' "$1" >&2
  exit 1
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || err "missing required command: $1"
}

# ---------------------------------------------------------------------------
# Parse arguments
# ---------------------------------------------------------------------------
REQUESTED_TAG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || err "--version requires a tag argument"
      REQUESTED_TAG="$2"
      shift 2
      ;;
    *)
      err "unknown argument: $1"
      ;;
  esac
done

need_cmd curl
need_cmd tar
need_cmd uname

# ---------------------------------------------------------------------------
# Detect platform
# ---------------------------------------------------------------------------
os=$(uname -s)
arch=$(uname -m)
case "$os" in
  Darwin) platform_os="darwin" ;;
  Linux) platform_os="linux" ;;
  *) err "unsupported operating system: $os (Windows users: download pi-windows-*.zip from https://github.com/$PI_RELEASE_REPO/releases)" ;;
esac
case "$arch" in
  arm64|aarch64) platform_arch="arm64" ;;
  x86_64|amd64) platform_arch="x64" ;;
  *) err "unsupported architecture: $arch" ;;
esac
PLATFORM="${platform_os}-${platform_arch}"
ASSET="pi-${PLATFORM}.tar.gz"

# ---------------------------------------------------------------------------
# Resolve release tag
# ---------------------------------------------------------------------------
if [ -n "$REQUESTED_TAG" ]; then
  TAG="$REQUESTED_TAG"
else
  api="https://api.github.com/repos/$PI_RELEASE_REPO/releases/latest"
  TAG=$(curl -fsSL "$api" | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$TAG" ] || err "could not determine the latest release tag from $api"
fi
printf 'pi-install: installing Pi %s (%s) from https://github.com/%s\n' "$TAG" "$PLATFORM" "$PI_RELEASE_REPO"

# ---------------------------------------------------------------------------
# Download and verify
# ---------------------------------------------------------------------------
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/pi-install.XXXXXX")
trap 'rm -rf "$work_dir"' EXIT

base_url="https://github.com/$PI_RELEASE_REPO/releases/download/$TAG"
curl -fsSL "$base_url/$ASSET" -o "$work_dir/$ASSET" || err "download failed: $base_url/$ASSET"
curl -fsSL "$base_url/SHA256SUMS" -o "$work_dir/SHA256SUMS" || err "download failed: $base_url/SHA256SUMS"

expected=$(awk -v f="$ASSET" '$2 == f { print $1 }' "$work_dir/SHA256SUMS")
[ -n "$expected" ] || err "SHA256SUMS does not list $ASSET"
if command -v shasum >/dev/null 2>&1; then
  actual=$(shasum -a 256 "$work_dir/$ASSET" | awk '{ print $1 }')
elif command -v sha256sum >/dev/null 2>&1; then
  actual=$(sha256sum "$work_dir/$ASSET" | awk '{ print $1 }')
else
  err "need shasum or sha256sum to verify the download"
fi
[ "$actual" = "$expected" ] || err "checksum mismatch for $ASSET (expected $expected, got $actual)"

# ---------------------------------------------------------------------------
# Extract and install
# ---------------------------------------------------------------------------
mkdir -p "$work_dir/extract"
tar -xzf "$work_dir/$ASSET" -C "$work_dir/extract"
# The archive holds a single top-level "pi" directory with the binary and its
# runtime assets; the binary must stay next to those assets.
[ -f "$work_dir/extract/pi/pi" ] || err "archive layout unexpected: pi/pi not found"

if [ -d "$PI_INSTALL_DIR" ]; then
  rm -rf "$PI_INSTALL_DIR.old" 2>/dev/null || true
  mv "$PI_INSTALL_DIR" "$PI_INSTALL_DIR.old"
fi
mkdir -p "$PI_INSTALL_DIR"
cp -R "$work_dir/extract/pi/." "$PI_INSTALL_DIR/"
rm -rf "$PI_INSTALL_DIR.old" 2>/dev/null || true

mkdir -p "$PI_BIN_DIR"

# A launcher (not a bare symlink) so the version check against pi.dev stays off:
# the check tracks upstream releases, which do not include this fork's changes,
# and `pi update` would overwrite this install with an upstream build.
cat > "$PI_BIN_DIR/pi" <<EOF
#!/bin/sh
PI_SKIP_VERSION_CHECK=1 exec "$PI_INSTALL_DIR/pi" "\$@"
EOF
chmod +x "$PI_BIN_DIR/pi" "$PI_INSTALL_DIR/pi" 2>/dev/null || chmod +x "$PI_BIN_DIR/pi"

# ---------------------------------------------------------------------------
# Verify and finish
# ---------------------------------------------------------------------------
if "$PI_BIN_DIR/pi" --version >/dev/null 2>&1; then
  printf 'pi-install: installed %s\n' "$("$PI_BIN_DIR/pi" --version 2>/dev/null | head -n 1)"
else
  err "the installed binary failed to run; see $PI_INSTALL_DIR"
fi

printf 'pi-install: binary at %s\n' "$PI_INSTALL_DIR/pi"
printf 'pi-install: launcher at %s\n' "$PI_BIN_DIR/pi"

case ":${PATH}:" in
  *":$PI_BIN_DIR:"*) ;;
  *)
    printf '\npi-install: %s is not on your PATH. Add it, e.g.:\n' "$PI_BIN_DIR"
    printf '  export PATH="%s:$PATH"\n' "$PI_BIN_DIR"
    ;;
esac

printf 'pi-install: done. Restart any running pi sessions to use the new build.\n'
