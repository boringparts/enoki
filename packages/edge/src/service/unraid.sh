# Record the kernel start time so a stale PID file cannot match a reused PID.
process_start() {
    IFS= read -r stat <"/proc/$1/stat" || return 1
    set -f
    set -- ${stat##*) }
    [ "$1" != Z ] && printf '%s\n' "${20}"
}

agent_running() {
    [ -n "$started" ] && [ "$(process_start "$pid" 2>/dev/null)" = "$started" ]
}

stop_agent() {
    if [ -f "$pidfile" ] && read -r pid started <"$pidfile"; then
        case "$pid:$started" in
            *[!0-9:]*|:*|*:) return 1 ;;
        esac
        if agent_running; then
            case "$(readlink -- "/proc/$pid/exe")" in
                "$binary"|"$binary (deleted)") kill -TERM "$pid" || ! agent_running || return 1 ;;
                *) return 1 ;;
            esac
            retries=100
            while agent_running; do
                if [ "$retries" -eq 0 ]; then
                    printf '%s\n' 'Enoki edge agent did not stop' >&2
                    return 1
                fi
                retries=$((retries - 1))
                sleep 0.1
            done
        fi
    fi
    rm -f -- "$pidfile" || return 1
    if [ -d "${pidfile%/*}" ]; then
        rmdir -- "${pidfile%/*}" || return 1
    fi
}

start_agent() {
    umask 077
    mkdir -p -- "${pidfile%/*}" || return 1
    run_agent </dev/null >/dev/null 2>&1 &
    pid=$!
    if ! started=$(process_start "$pid" 2>/dev/null); then
        rmdir -- "${pidfile%/*}"
        return 1
    fi
    if ! printf '%s %s\n' "$pid" "$started" >"$pidfile"; then
        kill -TERM "$pid" 2>/dev/null
        return 1
    fi
    # Wait for the shell child to exec the agent before reporting a successful start.
    retries=20
    while agent_running; do
        [ "$(readlink -- "/proc/$pid/exe")" != "$binary" ] || return 0
        [ "$retries" -gt 0 ] || break
        retries=$((retries - 1))
        sleep 0.05
    done
    stop_agent
    printf '%s\n' 'Enoki edge agent did not start' >&2
    return 1
}

restore_payload() {
    mkdir -p -- "${binary%/*}" || return 1
    staged=$(mktemp "${binary%/*}/.enoki-edge-XXXXXXXX") || return 1
    if cp -- "$payload" "$staged" && chmod 0755 "$staged" && mv -f -- "$staged" "$binary"; then
        return 0
    fi
    rm -f -- "$staged"
    return 1
}

case "${1:-}" in
    boot) stop_agent && restore_payload && start_agent ;;
    restart) stop_agent && start_agent ;;
    stop) stop_agent ;;
    *) exit 2 ;;
esac
