#!/bin/sh
# Universal entrypoint for lixpi-typescript-test-runner.
#
# Ordinary mounted workspaces use their own package.json, pnpm-workspace.yaml,
# and vitest.config.ts. The workspace manifest is staged outside the workspace
# and copied into disposable container storage because pnpm may rewrite it
# during install.
#
# "shared" covers packages/lixpi/*, mounted file-by-file under
# /usr/src/service/shared, tied together by packages/lixpi/pnpm-workspace.yaml
# so workspace:* dependencies resolve. This script walks the subdirectories (one or two
# levels deep, since some packages nest their TS sources under a "ts/"
# subfolder) and runs whichever ones define a "test:run" script in their own
# package.json.
#
# This script is the image's ENTRYPOINT (Dockerfile), so it's invoked as a
# one-shot `docker compose run --rm` per call — each call gets its own fresh
# container (always reflects the current docker compose.yml) with a Compose
# auto-generated unique name, so concurrent invocations never collide.
#
# --profile is a top-level `docker compose` flag, not a `run` flag, so it
# must come before `run`. Both "dev" and "main" are required because the
# compose file has a cross-profile depends_on elsewhere that Compose
# validates regardless of which service you're targeting.
#
# Usage (replace .env.<stage> with one of your .env.* files):
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner web-ui
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner web-ui-user-portal
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner ai-model-registry
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner web-ui src/canvas-adapters/workspace-canvas.test.ts
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner api
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner nex
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared auth-service
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner shared debug-tools src/debug-tools.test.ts
#   docker compose --env-file .env.<stage> -f infrastructure/docker/utilities/code-quality/docker-compose.typescript-test-runner.yml --profile dev run --rm --no-deps -T lixpi-typescript-test-runner all
#
# For "shared", an optional first argument selects a single package by its
# directory name under packages/lixpi (e.g. "auth-service", "debug-tools",
# "nats-service" — the "ts" nesting is resolved automatically). Any remaining
# arguments are passed through to vitest. With no package argument, every
# shared package with a "test:run" script runs.

set -e
domain=${1:-}
[ "$#" -gt 0 ] && shift

run_domain() {
    dir="$1"
    shift
    workspace_manifest_source="/usr/src/service/workspace-manifests/$dir/pnpm-workspace.yaml"
    if [ -f "$workspace_manifest_source" ]; then
        cp "$workspace_manifest_source" "/usr/src/service/$dir/pnpm-workspace.yaml"
    fi
    echo "==> [$dir] pnpm install"
    (cd "/usr/src/service/$dir" && pnpm install)
    echo "==> [$dir] vitest run $*"
    (cd "/usr/src/service/$dir" && pnpm exec vitest run "$@")
}

run_shared() {
    # pnpm may update the workspace manifest with dependency build decisions.
    # Keep those install-only writes in the disposable container filesystem.
    cp /usr/src/service/shared-workspace/pnpm-workspace.yaml /usr/src/service/shared/pnpm-workspace.yaml

    pkg_filter=""
    case "$1" in
        ""|-*) ;;
        *)
            pkg_filter="$1"
            shift
            ;;
    esac

    found=0
    for pkg_json in /usr/src/service/shared/*/package.json /usr/src/service/shared/*/*/package.json; do
        [ -f "$pkg_json" ] || continue
        pkg_dir=$(dirname "$pkg_json")
        pkg_label=${pkg_dir#/usr/src/service/shared/}

        if [ -n "$pkg_filter" ]; then
            case "$pkg_label" in
                "$pkg_filter"|"$pkg_filter"/*) ;;
                *) continue ;;
            esac
        fi

        if grep -q '"test:run"' "$pkg_json"; then
            found=1
            echo "==> [shared/$pkg_label] pnpm install"
            (cd "$pkg_dir" && pnpm install)
            echo "==> [shared/$pkg_label] vitest run $*"
            (cd "$pkg_dir" && pnpm exec vitest run "$@")
        fi
    done
    if [ "$found" -eq 0 ]; then
        if [ -n "$pkg_filter" ]; then
            echo "==> [shared] no package matching \"$pkg_filter\" defines a \"test:run\" script" >&2
            exit 1
        fi
        echo "==> [shared] no packages/lixpi/* package defines a \"test:run\" script yet, nothing to run"
    fi
}

case "$domain" in
    canvas-renderer)
        canvas_renderer_dir=/usr/src/service/canvas-renderer
        mkdir -p "$canvas_renderer_dir/packages/lixpi"
        tar -C /usr/src/canvas-renderer-source --exclude=node_modules --exclude=dist -cf - . | tar -C "$canvas_renderer_dir" -xf -
        tar -C /usr/src/canvas-renderer-packages --exclude=node_modules -cf - capability-system canvas-engine canvas-components constants debug-tools prosemirror prosemirror-themes test-utils ui-kit themes ui-primitives svg-primitives svg-shapes-library/package.json svg-shapes-library/src web-client-service-factory | tar -C "$canvas_renderer_dir/packages/lixpi" -xf -
        run_domain canvas-renderer "$@"
        ;;
    infrastructure)
        mkdir -p /usr/src/nats-infrastructure/packages/lixpi
        cp -R /usr/src/infrastructure-source /usr/src/nats-infrastructure/infrastructure
        cp -R /usr/src/service/shared/constants /usr/src/service/shared/debug-tools /usr/src/nats-infrastructure/packages/lixpi/
        (cd /usr/src/nats-infrastructure/infrastructure/pulumi && pnpm install && pnpm exec vitest run "$@")
        ;;
    agent-lixpi)
        run_domain agent-runner --root services/harness/agents/lixpi "$@"
        ;;
    init-config)
        mkdir -p /usr/src/service
        cp -R /usr/src/init-config-source /usr/src/service/init-config
        mkdir -p /usr/src/service/init-config/packages/lixpi/nats-subject-registry
        cp -R /usr/src/service/shared/constants /usr/src/service/shared/debug-tools /usr/src/service/init-config/packages/lixpi/
        cp /usr/src/service/shared/nats-subject-registry/package.json /usr/src/service/init-config/packages/lixpi/nats-subject-registry/
        cp -R /usr/src/service/shared/nats-subject-registry/src /usr/src/service/init-config/packages/lixpi/nats-subject-registry/
        mkdir -p /usr/src/service/init-config/packages/lixpi/cli-ui
        cp /usr/src/service/shared/cli-ui/package.json /usr/src/service/init-config/packages/lixpi/cli-ui/
        cp -R /usr/src/service/shared/cli-ui/src /usr/src/service/init-config/packages/lixpi/cli-ui/
        run_domain init-config "$@"
        ;;
    shared)
        run_shared "$@"
        ;;
    all)
        run_domain api
        run_domain web-ui
        run_domain web-ui-user-portal
        run_domain ai-model-registry
        run_domain nex
        run_domain agent-runner
        run_domain agent-runner --root services/harness/agents/lixpi
        run_shared
        ;;
    *)
        case "$domain" in
            ""|*[!a-z0-9-]*|-*|*-)
                echo "Usage: run-tests.sh {<mounted-workspace>|init-config|infrastructure|shared|all} [vitest args]" >&2
                exit 1
                ;;
        esac
        if [ -f "/usr/src/service/$domain/package.json" ]; then
            run_domain "$domain" "$@"
        else
            echo "Usage: run-tests.sh {<mounted-workspace>|init-config|infrastructure|shared|all} [vitest args]" >&2
            exit 1
        fi
        ;;
esac
