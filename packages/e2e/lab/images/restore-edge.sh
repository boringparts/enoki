#!/bin/sh
set -eu

binary=/usr/local/bin/enoki-edge
config=/boot/enoki/edge.toml
cp /boot/enoki-edge "$binary"
"$binary" collector check --config "$config"
collectors=$("$binary" collector list --config "$config")
for id in $collectors; do
    case "$id" in builtin:*) continue ;; esac
    "$binary" collector dry-run "$id" --config "$config" > /dev/null
done

# Keep the queue on the boot volume so an offline reboot preserves observations.
printf '::respawn:%s run --config %s --buffer-path /boot/enoki/buffer.json\n' "$binary" "$config" > /etc/inittab
