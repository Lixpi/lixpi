#!/bin/sh
set -eu
umask 077

case "${1:-}" in
    login) exec /usr/bin/claude auth login --claudeai ;;
    session) exec /usr/bin/claude --no-chrome ;;
    *) exit 1 ;;
esac

