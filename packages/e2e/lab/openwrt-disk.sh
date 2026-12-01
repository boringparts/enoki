#!/bin/sh
set -eu

# The edge measures /. Boot procd on this filesystem so its reserved blocks
# affect the same statvfs call that a small router makes in production.
dd if=/dev/zero of=/router.img bs=1M count=0 seek=192
mkfs.ext4 -F -m 15 /router.img
mount -t ext4 -o loop /router.img /mnt
cd /mnt
cp -a /bin /etc /lib /lib64 /overlay /rom /root /run /sbin /tmp /usr /var /www .
mkdir dev image mnt proc sys
for fs in dev proc sys; do mount -o move "/$fs" "$fs"; done
pivot_root . image
cd /
umount -l /image
rmdir /image
exec /sbin/procd -S
