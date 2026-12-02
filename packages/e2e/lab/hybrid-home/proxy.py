"""Forward requests for the two offline address witnesses."""
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


class Proxy(BaseHTTPRequestHandler):
    def do_GET(self):
        target = urlsplit(self.path)
        if (target.scheme != "http" or target.hostname not in ("10.77.0.4", "2001:db8:77::4")
                or target.port != 8080 or target.path != "/egress"):
            self.send_error(403)
            return
        upstream = HTTPConnection(target.hostname, target.port, timeout=3)
        try:
            upstream.request("GET", target.path)
            response = upstream.getresponse()
            body = response.read()
            self.send_response(response.status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        finally:
            upstream.close()


ThreadingHTTPServer(("0.0.0.0", 3128), Proxy).serve_forever()
