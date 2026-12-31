"""AcoustID uses a credential-bearing POST over a fixed, public HTTPS origin."""

import gzip
import http.client
import ipaddress
import socket
import time
import urllib.error
import urllib.parse
import urllib.request

from metadata.formats import MetadataError

MAX_RESPONSE = 2 * 1024 * 1024


def public_connection(address, timeout, source_address):
    host, port = address
    last_error = None
    for family, kind, protocol, _, destination in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        ip = ipaddress.ip_address(destination[0])
        if not ip.is_global or ip.is_multicast or getattr(ip, "ipv4_mapped", None):
            continue
        sock = socket.socket(family, kind, protocol)
        try:
            sock.settimeout(timeout)
            if source_address:
                sock.bind(source_address)
            sock.connect(destination)
            return sock
        except OSError as exc:
            sock.close()
            last_error = exc
    if last_error:
        raise last_error
    raise MetadataError("NETWORK_POLICY", "AcoustID did not resolve to a public address.")


class PublicHTTPSConnection(http.client.HTTPSConnection):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._create_connection = public_connection


class PublicHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, request):
        return self.do_open(PublicHTTPSConnection, request, context=self._context)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def check_acoustid_url(url):
    try:
        parsed = urllib.parse.urlsplit(url)
        if (parsed.scheme, parsed.hostname, parsed.port) == ("https", "api.acoustid.org", None) and not (
            parsed.username or parsed.password
        ):
            return
    except ValueError:
        pass
    raise MetadataError("NETWORK_POLICY", "AcoustID returned an unauthorized destination.")


class BoundedResponse:
    def __init__(self, response, deadline):
        self.response = response
        self.deadline = deadline
        self.received = 0

    def read(self, size=-1):
        remaining = MAX_RESPONSE + 1 - self.received
        if time.monotonic() >= self.deadline:
            raise TimeoutError()
        data = self.response.read(remaining if size < 0 else min(size, remaining))
        self.received += len(data)
        if self.received > MAX_RESPONSE:
            raise MetadataError("NETWORK_RESPONSE_TOO_LARGE", "The AcoustID response exceeded its size limit.")
        return data


def read_response(response, deadline):
    length = response.headers.get("Content-Length")
    if length and length.isascii() and length.isdecimal() and (len(length) > 12 or int(length) > MAX_RESPONSE):
        raise MetadataError("NETWORK_RESPONSE_TOO_LARGE", "The AcoustID response exceeded its size limit.")
    bounded = BoundedResponse(response, deadline)
    encoding = response.headers.get("Content-Encoding", "identity").strip().lower()
    if encoding == "identity":
        return bounded.read(MAX_RESPONSE + 1)
    if encoding == "gzip":
        with gzip.GzipFile(fileobj=bounded) as decoded:
            data = decoded.read(MAX_RESPONSE + 1)
        if len(data) <= MAX_RESPONSE:
            return data
        raise MetadataError("NETWORK_RESPONSE_TOO_LARGE", "The AcoustID response exceeded its size limit.")
    raise MetadataError("SERVICE_RESPONSE_INVALID", "AcoustID returned an unsupported response encoding.")


def acoustid_response(request, timeout=20):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), PublicHTTPSHandler(), NoRedirect())
    deadline = time.monotonic() + timeout
    for attempt in range(5):
        check_acoustid_url(request.full_url)
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError()
        try:
            with opener.open(request, timeout=remaining) as response:
                return read_response(response, deadline)
        except urllib.error.HTTPError as error:
            if error.code not in {301, 302, 303, 307, 308}:
                error.close()
                raise
            location = error.headers.get("Location")
            error.close()
            if not location or attempt == 4:
                raise MetadataError("NETWORK_POLICY", "The AcoustID redirect could not be followed.") from None
            target = urllib.parse.urljoin(request.full_url, location)
            check_acoustid_url(target)
            if error.code == 303:
                raise MetadataError("NETWORK_POLICY", "AcoustID redirected the lookup to a GET endpoint.") from None
            request = urllib.request.Request(target, data=request.data, headers=dict(request.header_items()), method="POST")
