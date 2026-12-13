#!/usr/bin/env bash
# Builds a self-contained macOS (Apple Silicon) release tarball:
#   release/cineharbor-<version>-darwin-arm64.tar.gz (+ .sha256)
# The tarball bundles its own Node.js runtime, so the user's Mac needs nothing installed.
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-24.22.2}"
ARCH="darwin-arm64"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${VERSION:-$(node -p "require('$ROOT/package.json').version")}"
VERSION="${VERSION#v}"
NAME="cineharbor-${VERSION}-${ARCH}"
OUT="$ROOT/release"
STAGE="$OUT/$NAME"

node -e "const c=require('$ROOT/changelog.json'); if(!c.some(e=>e.version==='$VERSION')){console.error('changelog.json has no entry for $VERSION — add one before releasing');process.exit(1)}"
echo "==> Building CineHarbor $VERSION"
cd "$ROOT"
npm run build

rm -rf "$STAGE" && mkdir -p "$STAGE/bin" "$STAGE/app"
cp core/dist/cineharbor.mjs "$STAGE/app/"
cp -R core/public "$STAGE/app/public"
echo "$VERSION" > "$STAGE/VERSION"
cp scripts/install.sh scripts/uninstall.sh "$STAGE/"
# Two packages from one code: a tree with a private site's folder
# builds the owner's package, from today's channels; the public copy has none, and its installer takes the public
# packages (Core decides the same way, from the sites it has: updater.ts, `packages`).
if compgen -G "$ROOT/core/src/sites/*/" > /dev/null; then PACKAGES="private"; else PACKAGES="public"; fi
if [[ "$PACKAGES" == public ]]; then
  sed -i.bak 's|^PACKAGES_ROOT=""$|PACKAGES_ROOT="public/"|' "$STAGE/install.sh" && rm -f "$STAGE/install.sh.bak"
  grep -qx 'PACKAGES_ROOT="public/"' "$STAGE/install.sh" || { echo "The public package's installer does not name the public packages" >&2; exit 1; }
elif [[ -n "${PRIVATE_ROOT:-}" ]]; then
  # The owner's packages under a name nobody can guess (the release makes it from its signing secret): written into
  # the package, where the launcher hands it to Core (updater.ts, `privateRoot`), and into its installer. Never printed.
  [[ "$PRIVATE_ROOT" =~ ^p-[0-9a-f]{32}/$ ]] || { echo "PRIVATE_ROOT is not of its shape (p- and 32 hex digits, then /)" >&2; exit 1; }
  printf '%s\n' "$PRIVATE_ROOT" > "$STAGE/PACKAGES_ROOT"
  sed -i.bak "s|^PACKAGES_ROOT=\"\"\$|PACKAGES_ROOT=\"$PRIVATE_ROOT\"|" "$STAGE/install.sh" && rm -f "$STAGE/install.sh.bak"
  grep -qx "PACKAGES_ROOT=\"$PRIVATE_ROOT\"" "$STAGE/install.sh" || { echo "The owner's installer does not name its root" >&2; exit 1; }
fi
echo "==> The $PACKAGES package"

# The menu bar icon, built and signed on a Mac (menubar/build.sh, the release's macOS job): MENUBAR_TAR names its
# menubar.tar.gz. Without it the package has no icon, and a Mac that updates to it keeps the icon it has.
if [[ -n "${MENUBAR_TAR:-}" ]]; then
  [[ -f "$MENUBAR_TAR" ]] || { echo "MENUBAR_TAR: no such file: $MENUBAR_TAR" >&2; exit 1; }
  mkdir -p "$STAGE/menubar"
  tar -xzf "$MENUBAR_TAR" -C "$STAGE/menubar"
  [[ -x "$STAGE/menubar/CineHarbor Menu.app/Contents/MacOS/CineHarborMenu" ]] || { echo "MENUBAR_TAR holds no CineHarbor Menu.app" >&2; exit 1; }
  echo "==> With the menu bar icon"
else
  echo "==> No menu bar icon in this package (MENUBAR_TAR not set)"
fi

echo "==> Fetching Node.js v$NODE_VERSION ($ARCH)"
CACHE="$OUT/.cache"; mkdir -p "$CACHE"
NODE_TGZ="node-v${NODE_VERSION}-${ARCH}.tar.gz"
if [[ ! -f "$CACHE/$NODE_TGZ" ]]; then
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/${NODE_TGZ}" -o "$CACHE/$NODE_TGZ.part"
  curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o "$CACHE/SHASUMS256-${NODE_VERSION}.txt"
  expected="$(grep " ${NODE_TGZ}\$" "$CACHE/SHASUMS256-${NODE_VERSION}.txt" | cut -d' ' -f1)"
  actual="$( (sha256sum "$CACHE/$NODE_TGZ.part" 2>/dev/null || shasum -a 256 "$CACHE/$NODE_TGZ.part") | cut -d' ' -f1)"
  [[ "$expected" == "$actual" ]] || { echo "Node checksum mismatch" >&2; exit 1; }
  mv "$CACHE/$NODE_TGZ.part" "$CACHE/$NODE_TGZ"
fi
tar -xzf "$CACHE/$NODE_TGZ" -C "$CACHE" "node-v${NODE_VERSION}-${ARCH}/bin/node"
cp "$CACHE/node-v${NODE_VERSION}-${ARCH}/bin/node" "$STAGE/bin/node"

cat > "$STAGE/bin/cineharbor" <<'LAUNCHER'
#!/bin/sh
# CineHarbor launcher (started by launchd, which restarts it whenever it exits).
HERE="$(cd "$(dirname "$0")/.." && pwd -P)"
APP_DIR="$(dirname "$(dirname "$HERE")")"   # .../app (HERE = .../app/versions/<v>)

# After an update, "pending" holds: new version, previous version, failed start count.
# If the new version fails to stay up 3 times, switch back to the previous one.
PENDING="$APP_DIR/pending"
if [ -f "$PENDING" ]; then
  NEW="$(sed -n 1p "$PENDING")"; PREV="$(sed -n 2p "$PENDING")"; TRIES="$(sed -n 3p "$PENDING")"
  TRIES=$((${TRIES:-0} + 1))
  if [ "$TRIES" -gt 3 ] && [ -d "$APP_DIR/versions/$PREV" ]; then
    echo "CineHarbor $NEW failed to start; rolling back to $PREV" >&2
    ln -sfn "versions/$PREV" "$APP_DIR/current"
    rm -f "$PENDING"
    echo "$NEW" > "$APP_DIR/rolled-back"
    exec "$APP_DIR/versions/$PREV/bin/cineharbor" "$@"
  fi
  printf '%s\n%s\n%s\n' "$NEW" "$PREV" "$TRIES" > "$PENDING"
fi

# macOS remembers "access files on removable volumes" per executable *path* for command-line
# binaries. Running node from versions/<v>/ would ask again after every update, so the runtime
# lives at one fixed path and is only replaced when the bundled Node.js actually changes.
RUNTIME="$(dirname "$APP_DIR")/runtime"
NODE="$RUNTIME/CineHarbor"
if [ ! -x "$NODE" ] || ! cmp -s "$HERE/bin/node" "$NODE"; then
  mkdir -p "$RUNTIME"
  cp "$HERE/bin/node" "$NODE.tmp" && chmod +x "$NODE.tmp" && mv -f "$NODE.tmp" "$NODE"
fi

export CINEHARBOR_VERSION="$(cat "$HERE/VERSION")"
# The owner's root on the update server, when the package was built with one (updater.ts, `privateRoot`).
export CINEHARBOR_PACKAGES_ROOT="$(cat "$HERE/PACKAGES_ROOT" 2> /dev/null || true)"
export CINEHARBOR_PUBLIC_DIR="$HERE/app/public"
export CINEHARBOR_APP_DIR="$APP_DIR"
exec "$NODE" --disable-warning=ExperimentalWarning "$HERE/app/cineharbor.mjs" "$@"
LAUNCHER
chmod +x "$STAGE/bin/cineharbor" "$STAGE/bin/node"

echo "==> Packaging"
tar -czf "$OUT/$NAME.tar.gz" -C "$OUT" "$NAME"
( cd "$OUT" && (sha256sum "$NAME.tar.gz" 2>/dev/null || shasum -a 256 "$NAME.tar.gz") > "$NAME.tar.gz.sha256" )
rm -rf "$STAGE"
echo "==> $OUT/$NAME.tar.gz"
