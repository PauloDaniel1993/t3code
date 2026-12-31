#!/bin/bash
# Updates the fork's Mac app from source, because Apple Silicon builds are not published.
#   build <version> <work folder>                    builds the release tagged v<version>
#   install <app pid> <built app> <installed app> <work folder>   swaps it in once the app has quit
# The app reads two kinds of output lines: "progress <percent>" and "built <path>".
# See docs/operations/06_fork-desktop-updates.md for what the work folder must hold.
set -euo pipefail
export PATH="$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
fail() { echo "$1" >&2; exit 1; }

build() {
  local version=${1:?} work=${2:?} src out log app wanted node fnm rust hash
  src=$work/source; out=$src/release-mac; log=$work/build.log; app="$out/app/T3 v2.local.app"
  for f in env signing.keychain-db signing.password; do [ -f "$work/$f" ] || fail "$work/$f is missing. See the fork desktop updates runbook."; done
  # A build that was never installed, for example because the restart failed, is still good.
  if [ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null)" = "$version" ]; then echo "built $app"; return; fi
  [ "$(df -g "$work" | awk 'NR==2 {print $4}')" -ge 10 ] || fail "Building the update needs 10 GB of free disk space."
  set -a; . "$work/env"; set +a

  caffeinate -is -w $$ >/dev/null 2>&1 &
  echo "progress 2"
  if [ ! -d "$src/.git" ]; then
    git init -q "$src"
    git -C "$src" remote add origin "https://github.com/$T3CODE_DESKTOP_UPDATE_REPOSITORY.git"
    git -C "$src" sparse-checkout set --no-cone '/*' '!/.repos/'
  fi
  cd "$src"
  git fetch -q --depth 1 --no-tags origin "refs/tags/v$version" || fail "Could not get the code of $version from GitHub."
  git checkout -q --force --detach FETCH_HEAD

  echo "progress 6"
  wanted=$(sed -nE '/"engines"/,/}/s/.*"node": *"([0-9.]+)".*/\1/p' package.json | head -1)
  node="$HOME/.local/share/fnm/node-versions/v$wanted/installation/bin"
  if [ ! -x "$node/node" ]; then
    fnm=$(PATH="$HOME/.local/share/fnm:$PATH" command -v fnm) || fail "Node $wanted is missing and fnm is not installed."
    FNM_DIR="$HOME/.local/share/fnm" "$fnm" install "$wanted" >/dev/null || fail "Could not install Node $wanted."
  fi
  export PATH="$src/node_modules/.bin:$node:$PATH" COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  if [ ! -x "$node/pnpm" ]; then command -v corepack >/dev/null || npm install -g corepack >/dev/null; corepack enable --install-directory "$node"; fi
  # The default Rust can be older than the code needs. This picks one without changing the default.
  rust=$(rustup toolchain list | grep -oE '^[0-9]+\.[0-9]+\.[0-9]+' | sort -V | tail -1 || true)
  if [ "$(printf '%s\n' 1.95.0 "${rust:-0}" | sort -V | head -1)" != 1.95.0 ]; then
    rust=1.95.0; rustup toolchain install $rust --profile minimal --no-self-update >/dev/null || fail "Could not install Rust $rust."
  fi
  export RUSTUP_TOOLCHAIN=$rust

  pnpm install --frozen-lockfile >"$log" 2>&1 || fail "Installing packages failed: $(tail -1 "$log")"
  echo "progress 15"

  security unlock-keychain -p "$(cat "$work/signing.password")" "$work/signing.keychain-db"
  hash=$(security find-identity -p codesigning "$work/signing.keychain-db" | grep -oE '[0-9A-F]{40}' | head -1)
  export CSC_KEYCHAIN="$work/signing.keychain-db" T3CODE_MAC_SELF_SIGNED_CERTIFICATE="${hash:?No signing certificate in the keychain.}"
  # The zip is unpacked right below, and compressing it takes longer than the rest of the build.
  export ELECTRON_BUILDER_COMPRESSION_LEVEL=0
  rm -rf "${src:?}/release-mac"
  nice -n 5 node scripts/build-desktop-artifact.ts --platform mac --arch arm64 --target zip --local-identity \
    --build-version "$version" --output-dir "$out" --verbose 2>&1 | tee -a "$log" | while IFS= read -r line; do
      case "$line" in
        *"Staging release app"*) echo "progress 55";;
        *"Building mac/zip"*) echo "progress 70";;
        *"Signing application"*) echo "progress 85";;
      esac
    done || fail "The build failed. See $log"

  echo "progress 95"
  mkdir "$out/app"; ditto -x -k "$out"/*.zip "$out/app"
  codesign --verify --deep --strict -R="certificate leaf = H\"$hash\"" "$app" || fail "The built app is not signed correctly."
  echo "built $app"
}

install() {
  local pid=${1:?} built=${2:?} app=${3:?} work=${4:?}
  for _ in $(seq 600); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
  if kill -0 "$pid" 2>/dev/null; then echo "The app did not quit, so nothing was changed."; exit 1; fi
  rm -rf "${work:?}/previous.app"
  if mv "$app" "$work/previous.app" && ! mv "$built" "$app"; then
    mv "$work/previous.app" "$app"; echo "Could not put the new app in place; the old one is back."
  fi
  open "$app"
}

"$@"
