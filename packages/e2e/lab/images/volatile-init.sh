#!/bin/sh
set -eu

# Rebuild the running root on every boot. Docker's writable layer otherwise
# survives a restart and would hide failures to restore software from /boot.
# Mount /boot as a named volume and keep the image layer read-only. Transfer
# release artifacts through docker exec after PID 1 has switched roots.
mountpoint -q /boot
mount --make-rprivate /
mount -t tmpfs -o mode=0755 tmpfs /mnt
cd /mnt
cp -a /bin /etc /home /lib /media /opt /root /run /sbin /srv /tmp /usr /var .
mkdir boot dev image mnt proc sys
for fs in boot dev proc sys; do
    mount -o move "/$fs" "$fs"
done
pivot_root . image
cd /
umount -l /image
rmdir /image
# The first boot precedes enrollment. Later boots restore the edge from the volume.
if [ -f /boot/enoki-edge ]; then
    /boot/restore-edge || echo "Could not restore the edge agent" >&2
fi
exec /sbin/init
