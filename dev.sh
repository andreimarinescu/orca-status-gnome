#!/bin/bash
# Nested GNOME Shell running this checkout. Needs mutter-devkit.
#   ./dev.sh              start it (blocks until the nested shell exits)
#   ./dev.sh eval '<js>'  run JS in it (org.gnome.Shell.Eval)
#   ./dev.sh shot <png>   screenshot it
#   ./dev.sh stop         stop it
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
uuid=$(sed -n 's/.*"uuid": *"\([^"]*\)".*/\1/p' "$here/metadata.json")
state=${XDG_RUNTIME_DIR:-/tmp}/orca-status-dev
helper=nested-unsafe@dev

call() {
    gdbus call --session --dest "$1" --object-path "$2" --method "$3" "${@:4}"
}

use_nested_bus() {
    if [ ! -s "$state/bus" ]; then
        echo "no nested shell running; start one with $0" >&2
        exit 1
    fi
    DBUS_SESSION_BUS_ADDRESS=$(cat "$state/bus")
    export DBUS_SESSION_BUS_ADDRESS
}

running() {
    [ -s "$state/pid" ] && kill -0 "$(cat "$state/pid")" 2>/dev/null
}

run_nested() {
    local exts=$state/data/gnome-shell/extensions
    local major
    major=$(gnome-shell --version | sed -E 's/[^0-9]*([0-9]+).*/\1/')
    rm -rf "$state"
    mkdir -p "$exts/$helper" "$state/state"
    ln -s "$here" "$exts/$uuid"
    cat > "$exts/$helper/metadata.json" <<EOF
{"uuid": "$helper", "name": "Nested unsafe mode", "description": "Allows Eval and Screenshot over the nested bus", "shell-version": ["$major"]}
EOF
    cat > "$exts/$helper/extension.js" <<'EOF'
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
export default class extends Extension {
    enable() { global.context.unsafe_mode = true; }
    disable() { global.context.unsafe_mode = false; }
}
EOF

    # Without these the nested shell writes the real session's dconf and ~/.local/share/gnome-shell (screen-time history).
    export GSETTINGS_BACKEND=memory XDG_DATA_HOME=$state/data XDG_STATE_HOME=$state/state

    gnome-shell --devkit &
    local pid=$!
    echo "$pid" > "$state/pid"
    for _ in $(seq 1 60); do
        call org.gnome.Shell.Extensions /org/gnome/Shell/Extensions \
            org.freedesktop.DBus.Peer.Ping >/dev/null 2>&1 && break
        sleep 0.5
    done
    for id in "$helper" "$uuid"; do
        for _ in $(seq 1 20); do
            [ "$(call org.gnome.Shell.Extensions /org/gnome/Shell/Extensions \
                org.gnome.Shell.Extensions.EnableExtension "$id" 2>/dev/null)" = "(true,)" ] && continue 2
            sleep 0.5
        done
        echo "warning: could not enable $id" >&2
    done
    echo "$DBUS_SESSION_BUS_ADDRESS" > "$state/bus"
    echo "nested shell ready (pid $pid)"
    wait "$pid" || true
    rm -f "$state/bus" "$state/pid"
}

case "${1:-start}" in
start)
    if running; then
        echo "a nested shell is already running (pid $(cat "$state/pid"))" >&2
        exit 1
    fi
    exec dbus-run-session -- "$0" __nested
    ;;
__nested)
    run_nested
    ;;
eval)
    use_nested_bus
    call org.gnome.Shell /org/gnome/Shell org.gnome.Shell.Eval "${2:?usage: $0 eval '<js>'}"
    ;;
shot)
    use_nested_bus
    out=$(realpath -m "${2:?usage: $0 shot <png>}")
    call org.gnome.Shell.Screenshot /org/gnome/Shell/Screenshot \
        org.gnome.Shell.Screenshot.Screenshot false false "$out" >/dev/null
    echo "$out"
    ;;
stop)
    if running; then
        pid=$(cat "$state/pid")
        kill "$pid"
        while kill -0 "$pid" 2>/dev/null; do sleep 0.2; done
    fi
    ;;
*)
    sed -n '2,6p' "$0" >&2
    exit 2
    ;;
esac
