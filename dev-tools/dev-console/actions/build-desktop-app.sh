#!/usr/bin/env bash
#
# Builds the macOS desktop app for the console's "Build the macOS desktop app"
# action. Everything runs in the lixpi-tauri-macos-builder container. The console
# supplies:
#
#   LIXPI_CONSOLE_ENV_FILE          environment file whose web-ui the app opens
#   LIXPI_CONSOLE_OPTION_TARGET     aarch64-apple-darwin or x86_64-apple-darwin
#   LIXPI_CONSOLE_OPTION_REBUILD    true rebuilds the builder image without cache
#   LIXPI_CONSOLE_OPTION_PROFILING    true includes native performance probes; off by default
#   LIXPI_CONSOLE_OPTION_DEBUG        true builds the app in debug mode, with diagnostics logging
#   LIXPI_CONSOLE_OPTION_HOT_RELOAD   true lets the page follow web-ui's rebuilds, false for a release

set -euo pipefail

[[ -n "${LIXPI_CONSOLE_ENV_FILE:-}" ]] || { echo "Choose an environment file in ./run.sh." >&2; exit 1; }

# The builder shares the application's Compose project, so the running stack isn't orphaned.
export COMPOSE_IGNORE_ORPHANS=true
COMPOSE=(docker compose -f infrastructure/docker/utilities/desktop/docker-compose.tauri.yml --env-file "${LIXPI_CONSOLE_ENV_FILE}")

if [[ "${LIXPI_CONSOLE_OPTION_REBUILD:-false}" == "true" ]]; then
    "${COMPOSE[@]}" --progress plain build --no-cache lixpi-tauri-macos-builder
else
    # Refresh changed Dockerfile layers even when the old image already exists.
    "${COMPOSE[@]}" --progress plain build lixpi-tauri-macos-builder
fi

# Keep the executable and framework off Docker Desktop's shared mount while
# the builder writes and signs them. Export the finished bundle to a fresh
# directory on the Mac before replacing the previous build.
mkdir -p gui/tauri/dist
staging="$(mktemp -d gui/tauri/dist/staging-XXXXXXXX)"
builder="lixpi-desktop-${staging##*/}"
cleanup_desktop_builder() {
    docker container rm --volumes "${builder}" >/dev/null 2>&1 || true
    rmdir "${staging}" 2>/dev/null || true
}
trap cleanup_desktop_builder EXIT

LIXPI_DESKTOP_TARGET="${LIXPI_CONSOLE_OPTION_TARGET:-aarch64-apple-darwin}" LIXPI_DESKTOP_DIAGNOSTICS="${LIXPI_CONSOLE_OPTION_DEBUG:-false}" LIXPI_DESKTOP_PROFILING="${LIXPI_CONSOLE_OPTION_PROFILING:-false}" LIXPI_DESKTOP_HOT_RELOAD="${LIXPI_CONSOLE_OPTION_HOT_RELOAD:-true}" "${COMPOSE[@]}" run --name "${builder}" -v /usr/src/desktop/dist lixpi-tauri-macos-builder
docker cp "${builder}:/usr/src/desktop/dist/staging/Lixpi.app" "${staging}/"

staged="${staging}/Lixpi.app"
installed=gui/tauri/dist/Lixpi.app
[[ -x "${staged}/Contents/MacOS/Lixpi" ]] || { echo "The build did not assemble ${staged}." >&2; exit 1; }
rm -rf "${installed}"
mv "${staged}" "${installed}"

echo "Open it with: open ${installed}"
