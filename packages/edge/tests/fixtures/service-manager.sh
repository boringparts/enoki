#!/bin/sh
set -eu

running() {
    test -r "/proc/$1/stat" || return 1
    IFS= read -r stat < "/proc/$1/stat" || return 1
    record=${stat##*) }
    test "${record%% *}" != Z
}

stop() {
    if [ -f "$pidfile" ]; then
        read -r pid < "$pidfile"
        if running "$pid"; then
            kill -TERM "$pid"
            trials=150
            while running "$pid"; do
                [ "$trials" -gt 0 ] || return 1
                trials=$((trials - 1))
                sleep 0.01
            done
        fi
        rm -f -- "$pidfile"
    fi
}

start() {
    mkdir -p -- "${pidfile%/*}"
    "$@" </dev/null >/dev/null 2>&1 &
    printf '%s\n' "$!" > "$pidfile"
}

case "$0" in
    */systemctl)
        root=${0%/usr/bin/systemctl}
        contract="$root/etc/systemd/system/enoki-edge.service"
        pidfile="$root/run/fake-systemd.pid"
        marker="$root/run/fake-systemd-enabled"
        case "$1" in
            daemon-reload) ;;
            enable) touch "$marker" ;;
            restart)
                stop
                if [ -f "$root/run/reject-restart" ]; then
                    rm -- "$root/run/reject-restart"
                    exit 1
                fi
                command=$(sed -n 's/^ExecStart=://p' "$contract")
                eval "set -- $command"
                start "$@"
                ;;
            disable) stop && rm -f -- "$marker" ;;
            *) exit 2 ;;
        esac
        ;;
    */rc.common)
        root=${0%/etc/rc.common}
        pidfile="$root/var/run/enoki-edge.pid"
        marker="$root/run/fake-procd-enabled"
        procd_open_instance() { :; }
        procd_set_param() {
            case "$1" in
                command) shift; start "$@" ;;
                pidfile) test "$2" = "$pidfile" ;;
            esac
        }
        procd_close_instance() { :; }
        case "$2" in
            start) . "$1"; start_service ;;
            stop) stop ;;
            enable) touch "$marker" ;;
            disable) rm -f -- "$marker" ;;
            *) exit 2 ;;
        esac
        ;;
    *) exit 2 ;;
esac
