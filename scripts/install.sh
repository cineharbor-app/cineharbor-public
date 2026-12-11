#!/bin/bash
# CineHarbor installer for macOS (Apple Silicon).
#
#   curl -fsSL https://<updates-host>/install.sh | bash
#
# From a downloaded release (one file), checked against its signed manifest (the setup guide's second way):
#   CINEHARBOR_TARBALL=./cineharbor-X.Y.Z-darwin-arm64.tar.gz bash <(curl -fsSL https://<updates-host>/install.sh)
# The install.sh inside an extracted release still works, but cannot check the package it came in.
#
# Docker Desktop must be installed first (docker.com): with no Docker running and no Docker Desktop to open, the
# installer stops before it installs anything and says so.
#
# Before anything is installed, the package is checked against its signed manifest on the update server: its sha256,
# and the maintainer's signature of "cineharbor:<version>:<sha256>", with the same key and in the same way as Core's
# updater checks every update (core/src/updater/key.ts, verifySignature in core/src/updater/updater.ts). A package that
# fails the check is not installed. A tarball you built yourself has no manifest: CINEHARBOR_UNSIGNED=1 installs it
# without the check. An installer run from inside an extracted package cannot check the package it came in.
#
# Everything below is one function, called on the last line: a download of this script that was cut on the way is
# not a whole function, so bash runs nothing of it.
set -euo pipefail

main() {

UPDATES_URL="${CINEHARBOR_UPDATES_URL:-https://updates.cineharbor.app}"
# Which packages this installer takes: "" for the owner's, from
# today's channels; build-release.sh writes "public/" here in the public package, whose channels are under public/.
PACKAGES_ROOT=""
SUPPORT="$HOME/Library/Application Support/CineHarbor"
APP_DIR="$SUPPORT/app"
LOG_DIR="$HOME/Library/Logs/CineHarbor"
LABEL="app.cineharbor.core"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
PORT=8480

# The key that signs every package: the same as UPDATE_PUBLIC_KEY in core/src/updater/key.ts (a test keeps them equal).
UPDATE_PUBLIC_KEY='MCowBQYDK2VwAyEASkH3+3b9EcRhcqeWO32ijtDrwqZ6CuNPYj1NCZhHqSo='

say() { printf '\033[1;33m==>\033[0m %s\n' "$*"; }
die() { printf '\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == "Darwin" ]] || die "CineHarbor runs on macOS only."
[[ "$(uname -m)" == "arm64" ]] || die "CineHarbor requires an Apple Silicon Mac."

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT

# No download waits for ever: a server that stops answering ends the install with a message, not a hung Terminal.
FETCH_LIMIT="${CINEHARBOR_FETCH_LIMIT:-60}"       # a manifest: seconds
PACKAGE_LIMIT="${CINEHARBOR_PACKAGE_LIMIT:-1800}" # the package: seconds

# Runs a command for at most $1 seconds (macOS has no `timeout`): its status, or 124 when it was cut.
within() {
  local limit="$1" pid n=0
  shift
  "$@" >/dev/null 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if (( n >= limit * 4 )); then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; return 124; fi
    sleep 0.25
    n=$((n + 1))
  done
  wait "$pid"
}

# --- The package's signature ---------------------------------------------------------------
# Ed25519 (RFC 8032), checked by macOS's own JavaScript (osascript), never by anything inside the package being
# checked: a changed package could bring a Node.js of its own that says yes. Plain JavaScript with BigInt, nothing else.
write_verifier() {
  cat > "$1" <<'VERIFYEOF'
// node or osascript -l JavaScript: run(["<SPKI key, base64>", "<signature, base64>", "<message>"]) gives "good" or "bad".
var P = (1n << 255n) - 19n;
var L = (1n << 252n) + 27742317777372353535851937790883648493n;
var M64 = (1n << 64n) - 1n;
function mod(a, m) { var r = a % m; return r < 0n ? r + m : r; }
function pow(b, e, m) { var r = 1n; b = mod(b, m); while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; } return r; }
function inv(a) { return pow(a, P - 2n, P); }
var D = mod(-121665n * inv(121666n), P);
var SQRT_M1 = pow(2n, (P - 1n) / 4n, P);
function base64(s) {
  var abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', out = [], n = 0, bits = 0;
  s = String(s).replace(/=+$/, '');
  for (var i = 0; i < s.length; i++) {
    var v = abc.indexOf(s.charAt(i));
    if (v < 0) throw new Error('not base64');
    n = (n << 6) | v; bits += 6;
    if (bits >= 8) { bits -= 8; out.push((n >> bits) & 255); n &= (1 << bits) - 1; }
  }
  return out;
}
function le(bytes) { var x = 0n; for (var i = bytes.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(bytes[i]); return x; }
// SHA-512 (FIPS 180-4); its constants are worked out, not copied: the first 64 bits of the fractions of the square and
// cube roots of the first primes.
function iroot(n, k) {
  var x = 1n << BigInt(Math.ceil(n.toString(2).length / Number(k)) + 1);
  for (;;) { var y = ((k - 1n) * x + n / x ** (k - 1n)) / k; if (y >= x) return x; x = y; }
}
function primes(count) { var out = []; for (var n = 2; out.length < count; n++) { if (out.every(function (p) { return n % p; })) out.push(n); } return out; }
var PRIMES = primes(80);
var K = PRIMES.map(function (p) { return iroot(BigInt(p) << 192n, 3n) & M64; });
var H0 = PRIMES.slice(0, 8).map(function (p) { return iroot(BigInt(p) << 128n, 2n) & M64; });
function rotr(x, n) { return ((x >> n) | (x << (64n - n))) & M64; }
function sha512(bytes) {
  var m = bytes.slice(), bitLength = BigInt(bytes.length) * 8n;
  m.push(0x80);
  while (m.length % 128 !== 112) m.push(0);
  for (var i = 15; i >= 0; i--) m.push(Number((bitLength >> BigInt(8 * i)) & 255n));
  var h = H0.slice();
  for (var off = 0; off < m.length; off += 128) {
    var w = [];
    for (var t = 0; t < 16; t++) { var v = 0n; for (var j = 0; j < 8; j++) v = (v << 8n) | BigInt(m[off + t * 8 + j]); w.push(v); }
    for (t = 16; t < 80; t++) {
      var s0 = rotr(w[t - 15], 1n) ^ rotr(w[t - 15], 8n) ^ (w[t - 15] >> 7n);
      var s1 = rotr(w[t - 2], 19n) ^ rotr(w[t - 2], 61n) ^ (w[t - 2] >> 6n);
      w.push((w[t - 16] + s0 + w[t - 7] + s1) & M64);
    }
    var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (t = 0; t < 80; t++) {
      var t1 = (hh + (rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n)) + ((e & f) ^ (~e & M64 & g)) + K[t] + w[t]) & M64;
      var t2 = ((rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n)) + ((a & b) ^ (a & c) ^ (b & c))) & M64;
      hh = g; g = f; f = e; e = (d + t1) & M64; d = c; c = b; b = a; a = (t1 + t2) & M64;
    }
    h = [a, b, c, d, e, f, g, hh].map(function (x, k) { return (h[k] + x) & M64; });
  }
  var out = [];
  h.forEach(function (x) { for (var i = 7; i >= 0; i--) out.push(Number((x >> BigInt(8 * i)) & 255n)); });
  return out;
}
// Points of the curve in extended coordinates (X, Y, Z, T).
function point(y, sign) {
  if (y >= P) return null;
  var y2 = (y * y) % P, x2 = (mod(y2 - 1n, P) * inv(mod(D * y2 + 1n, P))) % P, x = pow(x2, (P + 3n) / 8n, P);
  if (mod(x * x - x2, P) !== 0n) { x = (x * SQRT_M1) % P; if (mod(x * x - x2, P) !== 0n) return null; }
  if (x === 0n && sign === 1n) return null;
  if ((x & 1n) !== sign) x = P - x;
  return [x, y, 1n, (x * y) % P];
}
function decode(bytes) { var n = le(bytes); return point(n & ((1n << 255n) - 1n), n >> 255n); }
function add(p, q) {
  var a = mod((p[1] - p[0]) * (q[1] - q[0]), P), b = ((p[1] + p[0]) * (q[1] + q[0])) % P;
  var c = (((p[3] * 2n * D) % P) * q[3]) % P, d = (p[2] * 2n * q[2]) % P;
  var e = mod(b - a, P), f = mod(d - c, P), g = (d + c) % P, h = (b + a) % P;
  return [(e * f) % P, (g * h) % P, (f * g) % P, (e * h) % P];
}
function times(s, p) { var r = [0n, 1n, 1n, 0n]; while (s > 0n) { if (s & 1n) r = add(r, p); p = add(p, p); s >>= 1n; } return r; }
function same(p, q) { return mod(p[0] * q[2] - q[0] * p[2], P) === 0n && mod(p[1] * q[2] - q[1] * p[2], P) === 0n; }
var BASE = point((4n * inv(5n)) % P, 0n);
var SPKI = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
function verify(key64, sig64, message) {
  var key = base64(key64), sig = base64(sig64), msg = [];
  if (key.length !== 44 || SPKI.some(function (b, i) { return key[i] !== b; }) || sig.length !== 64) return false;
  for (var i = 0; i < message.length; i++) { var c = message.charCodeAt(i); if (c > 127) return false; msg.push(c); }
  var A = decode(key.slice(12)), R = decode(sig.slice(0, 32)), S = le(sig.slice(32));
  if (!A || !R || S >= L) return false;
  var h = le(sha512(sig.slice(0, 32).concat(key.slice(12), msg))) % L;
  return same(times(S, BASE), add(R, times(h, A)));
}
function run(argv) { try { return verify(argv[0], argv[1], argv[2]) ? 'good' : 'bad'; } catch (e) { return 'bad'; } }
VERIFYEOF
}

# Checks a package against its manifest (a file) before anything is installed: its sha256, then the signature. Any
# failure stops the install. Sets SIGNED_VERSION.
verify_package() {
  local manifest="$1" tarball="$2" sha signature actual answer
  SIGNED_VERSION="$(plutil -extract version raw -o - "$manifest" 2>/dev/null)" || die "The package's manifest has no version: nothing was installed."
  sha="$(plutil -extract darwin-arm64.sha256 raw -o - "$manifest" 2>/dev/null)" || die "The package's manifest has no checksum: nothing was installed."
  signature="$(plutil -extract darwin-arm64.signature raw -o - "$manifest" 2>/dev/null)" || die "The package's manifest is not signed: nothing was installed."
  [[ "$SIGNED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "The package's manifest names no version: nothing was installed."
  actual="$(shasum -a 256 "$tarball" | cut -d' ' -f1)"
  [[ "$actual" == "$sha" ]] || die "The package does not match its manifest (checksum mismatch): it was changed or cut on the way. Nothing was installed; run the command again."
  write_verifier "$TMP/verify.js"
  # macOS's JavaScript, for two minutes at most (it answers in a few seconds): its answer is read from a file.
  check_signature() { osascript -l JavaScript "$TMP/verify.js" "$UPDATE_PUBLIC_KEY" "$signature" "cineharbor:$SIGNED_VERSION:$sha" > "$TMP/answer" 2>/dev/null; }
  : > "$TMP/answer"
  within 120 check_signature || true
  answer="$(cat "$TMP/answer" 2>/dev/null)" || answer=""
  [[ "$answer" == "good" ]] || die "The package's signature is not right: it was not signed by CineHarbor's maintainer, or it was changed. Nothing was installed."
  say "Signature checked: CineHarbor $SIGNED_VERSION"
}

SIGNED_VERSION=""
# The public package over a Mac that takes the owner's: refused before anything is downloaded or touched. The owner's
# Core leaves this mark once it has seen a private site set up (updater.ts, `packages`); the public package has none of the
# site's guards, so installing it there would drop them.
if [[ "$PACKAGES_ROOT" == public/ && -f "$SUPPORT/data/private-packages" ]]; then
  die "This Mac takes CineHarbor's private package (see $SUPPORT/data/private-packages): install it with its own installer, not this one. Nothing was installed."
fi
# Run from inside an extracted package only when this script is a real file called install.sh: piped into bash
# (`curl … | bash`) or read from `<(curl …)` it has no file of its own, and the folder the command was typed in is
# then nobody's package, whatever it holds.
SELF="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
if [[ -n "$SELF" && -f "$SELF" && "$(basename "$SELF")" == "install.sh" ]]; then SCRIPT_DIR="$(cd "$(dirname "$SELF")" && pwd)"; fi
if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/VERSION" && -d "$SCRIPT_DIR/app" && -z "${CINEHARBOR_TARBALL:-}" ]]; then
  # Running from inside an extracted release: this installer came in the same package, so its check would prove nothing.
  TARBALL=""
  say "This installer came inside the package, so it cannot check the package's signature. The installer at $UPDATES_URL/install.sh checks it."
elif [[ -n "${CINEHARBOR_TARBALL:-}" ]]; then
  [[ -f "$CINEHARBOR_TARBALL" ]] || die "Not found: $CINEHARBOR_TARBALL"
  # A copy of our own is checked and installed: the file in Downloads could be changed between the two.
  TARBALL="$TMP/cineharbor.tar.gz"
  cp "$CINEHARBOR_TARBALL" "$TARBALL" || die "Could not read $CINEHARBOR_TARBALL: nothing was installed."
  if [[ "${CINEHARBOR_UNSIGNED:-}" == "1" ]]; then
    say "CINEHARBOR_UNSIGNED=1: installing $CINEHARBOR_TARBALL without checking its signature."
  else
    # The version is read from the package's own folder name; the signed manifest of that version must then match it.
    TOP="$(tar -tzf "$TARBALL" 2>/dev/null | sed -n 1p)" || TOP=""
    [[ "$TOP" =~ ^(\./)?cineharbor-([0-9]+\.[0-9]+\.[0-9]+)-darwin-arm64/?$ ]] || die "$CINEHARBOR_TARBALL is not a CineHarbor package: nothing was installed."
    PKG_VERSION="${BASH_REMATCH[2]}"
    say "Checking the package's signature…"
    curl -fsSL --connect-timeout 20 --max-time "$FETCH_LIMIT" "$UPDATES_URL/${PACKAGES_ROOT}releases/manifest-$PKG_VERSION.json" -o "$TMP/manifest.json" ||
      die "Could not fetch the signed manifest of $PKG_VERSION from $UPDATES_URL, so the package's signature could not be checked: nothing was installed. For a package you built yourself, add CINEHARBOR_UNSIGNED=1."
    verify_package "$TMP/manifest.json" "$TARBALL"
  fi
else
  say "Checking latest version…"
  # Always the version sent to everybody: test versions are chosen in the app (Settings, Updates), which
  # keeps that choice itself.
  curl -fsSL --connect-timeout 20 --max-time "$FETCH_LIMIT" "$UPDATES_URL/${PACKAGES_ROOT}stable/manifest.json" -o "$TMP/manifest.json" || die "Could not reach $UPDATES_URL. Nothing was installed; run the command again."
  URL="$(plutil -extract darwin-arm64.url raw -o - "$TMP/manifest.json" 2>/dev/null)" || die "The manifest at $UPDATES_URL names no package: nothing was installed."
  # The package comes over https only (a plain address could be answered by anybody on the way; the signature would
  # still refuse a changed package, but nothing is fetched that way to begin with).
  [[ "$URL" == https://* ]] || die "The manifest at $UPDATES_URL names a package that is not at an https address: nothing was installed."
  say "Downloading…"
  curl -fL --proto '=https' --progress-bar --connect-timeout 20 --max-time "$PACKAGE_LIMIT" "$URL" -o "$TMP/cineharbor.tar.gz" ||
    die "The package could not be downloaded (the connection was cut, or it took more than $((PACKAGE_LIMIT / 60)) minutes). Nothing was installed; run the command again."
  verify_package "$TMP/manifest.json" "$TMP/cineharbor.tar.gz"
  TARBALL="$TMP/cineharbor.tar.gz"
fi

# --- Docker (Docker Desktop) --------------------------------------------------------------
# The download engines run in Docker. Nothing installs it here: the person installs Docker Desktop from docker.com
# (macOS blocks a script from copying apps into /Applications, and its first start asks the person to accept its
# terms). So, once the package is checked and before anything is installed: a Docker that answers goes on; Docker
# Desktop installed but closed is opened and waited for, up to a limit; none at all stops here, saying what to do.
#
# Which Docker: the one CineHarbor itself will use (core/src/stack/hosts.ts, settleHostChoice), asked at its own
# socket, never "whatever `docker` reaches". A new install runs on Docker Desktop. An install that is already set up
# may still run its engines on the program CineHarbor used before Docker Desktop: Core moves it to Docker Desktop by
# itself once Docker Desktop is there (core/src/stack/hostswitch.ts), so that one answering will do for it, and the
# installer never stops a Mac whose engines run. Any other Docker (another program's, another context) is not one
# CineHarbor would use: it does not count as "running".
DOCKER_WAIT="${CINEHARBOR_DOCKER_WAIT:-600}"
DOCKER_DESKTOP_URL="https://www.docker.com/products/docker-desktop"
DESKTOP_SOCKET="$HOME/.docker/run/docker.sock"
OLD_HOST_SOCKET="$HOME/.orbstack/run/docker.sock"
if (( DOCKER_WAIT >= 120 )); then WAIT_SAID="$((DOCKER_WAIT / 60)) minutes"; else WAIT_SAID="$DOCKER_WAIT seconds"; fi

app_installed() {
  local a
  for a in "/Applications/$1" "$HOME/Applications/$1"; do
    [[ -d "$a/Contents/MacOS" && -f "$a/Contents/Info.plist" ]] && { echo "$a"; return 0; }
  done
  return 1
}
docker_desktop_app() { app_installed Docker.app; }
# The Docker at this socket answers, in a few seconds at most (asked with Docker Desktop's own program first, then
# with whichever docker program the Mac has: the program only carries the question, the socket says whose Docker it is).
socket_answers() {
  local socket="$1" d
  for d in /Applications/Docker.app/Contents/Resources/bin/docker "$HOME/Applications/Docker.app/Contents/Resources/bin/docker" \
    "$(command -v docker 2>/dev/null || true)" /usr/local/bin/docker /opt/homebrew/bin/docker "$HOME/.orbstack/bin/docker"; do
    [[ -n "$d" && -x "$d" ]] && within 20 "$d" -H "unix://$socket" info && return 0
  done
  return 1
}
# The old host counts only for an install set up before, until Core moves it.
docker_answers() {
  socket_answers "$DESKTOP_SOCKET" && return 0
  [[ -f "$SUPPORT/data/cineharbor.db" ]] && socket_answers "$OLD_HOST_SOCKET"
}

if docker_answers; then
  say "Docker is running."
elif DD_APP="$(docker_desktop_app)"; then
  say "Opening Docker Desktop and waiting for it (up to $WAIT_SAID). The first time, accept its terms in its window."
  open "$DD_APP" || true
  DEADLINE=$((SECONDS + DOCKER_WAIT))
  until socket_answers "$DESKTOP_SOCKET"; do
    (( SECONDS < DEADLINE )) || die "Docker Desktop did not start within $WAIT_SAID. Nothing was installed. Open Docker Desktop, finish its first steps, wait until it says it is running, then run this command again."
    sleep 2
  done
  say "Docker Desktop is running."
else
  die "CineHarbor runs its download engines in Docker Desktop, and this Mac has none running. Nothing was installed. Install Docker Desktop from $DOCKER_DESKTOP_URL (free for personal use), open it once and accept its terms, then run this command again."
fi

if [[ -n "$TARBALL" ]]; then
  tar -xzf "$TARBALL" -C "$TMP"
  SRC="$(find "$TMP" -maxdepth 1 -type d -name 'cineharbor-*' | head -1)"
  [[ -n "$SRC" ]] || die "Invalid package"
else
  # Copy (not move) so the extracted folder in Downloads stays intact.
  SRC="$TMP/pkg"
  cp -R "$SCRIPT_DIR" "$SRC"
fi
VERSION="$(cat "$SRC/VERSION" 2>/dev/null)" || VERSION=""
# The version becomes a folder's name (and the folder of that name is replaced): three numbers and nothing else, on
# every way in, a package that was not checked included.
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "The package names no version (its VERSION file is not like 1.2.3): nothing was installed."
# The version inside the package is the one that was signed.
[[ -z "$SIGNED_VERSION" || "$VERSION" == "$SIGNED_VERSION" ]] || die "The package holds $VERSION, but its signature is for $SIGNED_VERSION: nothing was installed."
say "Installing CineHarbor $VERSION"
mkdir -p "$APP_DIR/versions" "$LOG_DIR" "$SUPPORT/data" "$(dirname "$PLIST")"
rm -rf "$APP_DIR/versions/$VERSION"
mv "$SRC" "$APP_DIR/versions/$VERSION"
xattr -dr com.apple.quarantine "$APP_DIR/versions/$VERSION" 2>/dev/null || true
ln -sfn "versions/$VERSION" "$APP_DIR/current"

# ProcessType Interactive: as "Background", macOS held back the service and everything it starts. A
# library copy (rsync) inherits the type and was left with almost nothing whenever another program read
# the same disk. launchd reads this file only when it loads the service.
cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$APP_DIR/current/bin/cineharbor</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>$LOG_DIR/core.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/core.log</string>
</dict>
</plist>
PLISTEOF

say "Starting service…"
DOMAIN="gui/$(id -u)"
# `bootout` returns before the old service has fully stopped; bootstrapping too early fails
# with "Bootstrap failed: 5: Input/output error". Wait for it to be gone, then retry a few times.
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  for _ in $(seq 1 20); do
    launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break
    sleep 0.5
  done
fi
for attempt in 1 2 3 4 5; do
  launchctl bootstrap "$DOMAIN" "$PLIST" 2>/dev/null && break
  [[ $attempt == 5 ]] && die "Could not start the service (launchctl bootstrap failed). Try running the command again."
  sleep 2
done

for _ in $(seq 1 30); do
  curl -fsS --max-time 5 "http://localhost:$PORT/api/health" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS --max-time 5 "http://localhost:$PORT/api/health" >/dev/null 2>&1 || die "Service did not start. See $LOG_DIR/core.log"

say "CineHarbor is running: http://localhost:$PORT"
open "http://localhost:$PORT" || true
}

main "$@"
