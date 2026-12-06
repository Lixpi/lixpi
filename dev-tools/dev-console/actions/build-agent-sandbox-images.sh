#!/usr/bin/env bash
set -euo pipefail

compose_file=infrastructure/docker/utilities/agent-runner/docker-compose.agent-sandbox.yml

# Keep existing digest pins resolvable when BuildKit replaces the local tags.
docker compose -f "$compose_file" config --images | while IFS= read -r image; do
    docker image ls --digests --filter "reference=$image" --format '{{.Repository}} {{.Digest}}' | while read -r repository digest; do
        [[ "$digest" == sha256:* ]] || continue
        docker image tag "$repository@$digest" "$repository:sha256-${digest#sha256:}"
    done
done

exec docker compose -f "$compose_file" build "$@"
