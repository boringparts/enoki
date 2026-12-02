"""Carry whole Ethernet frames between a guest TAP and its NAS macvtap."""
import ctypes
import fcntl
import os
from pathlib import Path
import select
import socket
import stat
import struct
import time

major, minor = next(Path("/sys/class/net/macvtap0").glob("tap*/dev")).read_text().split(":")
os.mknod("/tmp/macvtap", stat.S_IFCHR | 0o600, os.makedev(int(major), int(minor)))
macvtap = os.open("/tmp/macvtap", os.O_RDWR)
# macvtap enables a virtio-net header by default. Both descriptors must
# deliver identical raw Ethernet frames, including non-IP traffic such as ARP.
fcntl.ioctl(macvtap, 0x400454ca, struct.pack("16sH", b"macvtap0", 0x1002))
with open("/guest-net", "rb", buffering=0) as guest:
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.setns(guest.fileno(), 0) != 0:
        raise OSError(ctypes.get_errno(), "Cannot enter guest network namespace")
tap = os.open("/dev/net/tun", os.O_RDWR)
# TUNSETIFF with IFF_TAP | IFF_NO_PI delivers one Ethernet frame per read.
fcntl.ioctl(tap, 0x400454ca, struct.pack("16sH", b"lan0", 0x1002))
# TUNSETIFF creates lan0 down. A frame arriving from macvtap before the
# orchestrator sets IFF_UP would make the TAP write fail with EIO.
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as control:
    request = struct.pack("16sH14x", b"lan0", 0)
    while not struct.unpack_from("H", fcntl.ioctl(control, 0x8913, request), 16)[0] & 1:
        time.sleep(0.02)
while True:
    for source in select.select([macvtap, tap], [], [])[0]:
        frame = os.read(source, 65536)
        os.write(tap if source == macvtap else macvtap, frame)
