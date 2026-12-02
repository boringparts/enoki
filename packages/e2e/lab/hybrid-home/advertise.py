"""Advertise the simulated ISP prefix on the home LAN with finite lifetimes."""
import ipaddress
import socket
import struct
import time

interface = socket.if_nametoindex("lan0")
router = struct.pack("!BBHBBHII", 134, 0, 0, 64, 0, 1800, 0, 0)
prefix = struct.pack("!BBBBIII16s", 3, 4, 64, 0xc0, 3600, 1800, 0,
                     ipaddress.IPv6Address("2001:db8:10::").packed)
with socket.socket(socket.AF_INET6, socket.SOCK_RAW, socket.IPPROTO_ICMPV6) as sock:
    sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_HOPS, 255)
    while True:
        sock.sendto(router + prefix, ("ff02::1", 0, 0, interface))
        time.sleep(10)
