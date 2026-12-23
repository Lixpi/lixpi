#!/bin/sh
# The shared test-runner image owns execution. Sources are read-only; the
# disposable workspace owns all dependency and build output.
set -eu

documentation_source=/usr/src/documentation-test-source
documentation_workspace=/usr/src/service/documentation
test -f "$documentation_source/package.json"
test -d /usr/src/canvas-renderer-packages
mkdir -p "$documentation_workspace/packages/lixpi"
cp "$documentation_source/package.json" "$documentation_source/pnpm-workspace.yaml" "$documentation_source/vitest.config.ts" "$documentation_workspace/"
cp -R "$documentation_source/src" "$documentation_workspace/"
mkdir -p "$documentation_workspace/public"
cp -R "$documentation_source/public/chart-examples" "$documentation_workspace/public/"
tar -C /usr/src/canvas-renderer-packages --exclude=node_modules --exclude=.DS_Store --exclude=./svg-shapes-library/library -cf - . | tar -C "$documentation_workspace/packages/lixpi" -xf -
exec sh /usr/src/service/run-tests.sh documentation "$@"
