#!/usr/bin/env bash
# Sourced by Start services. Build utility images matching the selected runtime tags.

prepare_agent_sandbox_images() {
    local utility=infrastructure/docker/utilities/agent-runner/docker-compose.agent-sandbox.yml
    local selected targets target image
    local -a build_args=()

    selected=$("${COMPOSE[@]}" config --images "${SERVICES[@]}")
    targets=$(docker compose -f "$utility" config --services)

    while IFS= read -r target; do
        image=$(docker compose -f "$utility" config --images "$target")
        if ! grep -Fxq "$image" <<< "$selected"; then
            continue
        fi

        if [[ "${LIXPI_CONSOLE_OPTION_REBUILD:-false}" == true ]] || ! docker image inspect "$image" >/dev/null 2>&1; then
            build_args+=("$target")
        fi
    done <<< "$targets"

    if [[ ${#build_args[@]} -eq 0 ]]; then
        return
    fi

    if [[ "${LIXPI_CONSOLE_OPTION_REBUILD:-false}" == true ]]; then
        build_args=(--no-cache "${build_args[@]}")
    fi

    bash dev-tools/dev-console/actions/build-agent-sandbox-images.sh "${build_args[@]}"
}

prepare_agent_sandbox_images
