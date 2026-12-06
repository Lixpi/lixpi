# Agent sandbox base

`lixpi/agent-sandbox-base` supplies the common Alpine Node image, Bash, and a private `/workspace` owned by the sandbox user `10001:10001`. Lixpi, Claude Code, and Codex add their runtime files and entry points in their own Dockerfiles. The Lixpi graph environment uses group `0` to reach its runner-controlled Unix socket.

Use **Build agent sandbox images** in `./run.sh` to build the base and its three derived images. The Compose build utility resolves the base as a build dependency. The dev console can build the missing image when you start an agent environment. Persistent services are defined in the application stack's **Agent Environments** group. [Console build workflow](../../../dev-tools/dev-console/README.md#docker-layout)

The [version registry](../../../dev-tools/versions-registry/README.md) supplies the Node Alpine image reference used by the [base Dockerfile](Dockerfile). A base update affects all three derived images. The runner continues to resolve existing image digests when a local tag moves. [Runner image pins](../runner/README.md#starting-a-configured-local-runner)
