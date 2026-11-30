#!/bin/sh
set -eu

umask 077

case "$CLAUDE_CONFIG_DIR" in
    /home/claude/.claude)
        ;;
    /var/lib/claude-code)
        if ! storage_probe=$(mktemp "$CLAUDE_CONFIG_DIR/.lixpi-storage.XXXXXX") || ! dd if=/dev/zero of="$storage_probe" bs=4096 count=4 conv=fsync status=none 2>/dev/null; then
            if [ -n "${storage_probe:-}" ]; then
                rm -f -- "$storage_probe"
            fi
            printf 'The local Claude Code profile cannot be written. Check available Docker storage and profile permissions before signing in.\n' >&2
            exit 1
        fi

        rm -f -- "$storage_probe"

        for file in .claude.json settings.json; do
            if [ "$(readlink "$CLAUDE_CONFIG_DIR/$file")" != "$HOME/.claude/$file" ]; then
                printf 'The Claude Code account profile layout is unavailable.\n' >&2
                exit 1
            fi
        done

        mkdir -p "$HOME/.claude"

        for file in .claude.json settings.json; do
            # These are the private settings targets, never the vendor auth file.
            if [ ! -f "$HOME/.claude/$file" ]; then
                printf '{}\n' > "$HOME/.claude/$file"
            fi
        done
        ;;
    *)
        printf 'The configured Claude Code profile path is unavailable.\n' >&2
        exit 1
        ;;
esac

exec claude "$@"

