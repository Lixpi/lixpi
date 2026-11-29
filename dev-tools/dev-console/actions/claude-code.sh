#!/usr/bin/env bash
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)"
run_options=(--rm --no-deps)
command=(--no-chrome)

if [[ "$#" -ne 0 ]]; then
    if [[ "$#" -ne 3 || "$1" != "--account-scope" || ! "$2" =~ ^[a-f0-9]{64}$ ]]; then
        printf 'Claude Code requires a valid local account profile scope.\n' >&2
        exit 1
    fi

    run_options+=(--volume "lixpi-claude-credentials-$2:/var/lib/claude-code" --env CLAUDE_CONFIG_DIR=/var/lib/claude-code)

    case "$3" in
        --session) ;;
        --login) command=(auth login --claudeai) ;;
        --logout) command=(auth logout) ;;
        *)
            printf 'Choose the Claude Code session, login, or logout action.\n' >&2
            exit 1
            ;;
    esac
fi

if [[ ! -t 0 || ! -t 1 ]]; then
    printf 'Open Claude Code in an interactive terminal.\n' >&2
    exit 1
fi

if [[ -n "${DOCKER_CONTEXT:-}" || -z "${DOCKER_HOST:-}" ]]; then
    docker_endpoint="$(docker context inspect "$(docker context show)" --format '{{ (index .Endpoints "docker").Host }}')"
else
    docker_endpoint="$DOCKER_HOST"
fi

if [[ "$docker_endpoint" != unix:///* ]]; then
    printf 'Claude Code requires a local Docker endpoint.\n' >&2
    exit 1
fi

unset DOCKER_CONTEXT
COMPOSE=(docker --host "$docker_endpoint" compose --env-file "${ROOT}/env.lixpi" -f "${ROOT}/infrastructure/docker/utilities/claude-code/docker-compose.claude-code.yml" --profile dev)
"${COMPOSE[@]}" build lixpi-claude-code
exec "${COMPOSE[@]}" run "${run_options[@]}" lixpi-claude-code "${command[@]}"

