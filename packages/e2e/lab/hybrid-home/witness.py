"""Report the remote socket address seen by this offline dual-stack service."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, ip_address
import json
import socket

regions = {
    "198.51.100.10": "JP",
    "198.51.100.11": "SG",
    "2001:db8:12::10": "JP",
    "2001:db8:12::11": "SG",
    "192.0.2.99": "CN",
    "2001:db8:11::99": "CN",
}


class Witness(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path != "/egress":
            self.send_error(404)
            return
        peer = ip_address(self.client_address[0])
        if not isinstance(peer, IPv4Address):
            peer = peer.ipv4_mapped or peer
        address = str(peer)
        body = json.dumps({"address": address, "region": regions.get(address)}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class DualStack(ThreadingHTTPServer):
    address_family = socket.AF_INET6


DualStack(("::", 8080), Witness).serve_forever()
