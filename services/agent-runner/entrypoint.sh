#!/bin/sh
set -eu

: "${AGENT_RUNNER_STATE_DIRECTORY:?Set the dedicated agent runner state directory}"
umask 077

exec 9>>"${AGENT_RUNNER_STATE_DIRECTORY}/runner.lock"
flock -n 9
exec node --experimental-transform-types src/index.ts
