import gzip
import io
import sys
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from metadata import provider_http
from metadata.formats import MetadataError
import worker


class AcoustIdSecurityTests(unittest.TestCase):
    def test_encoded_and_decoded_limits(self):
        for payload, encoding in ((b"x" * 200, "identity"), (gzip.compress(b"x" * 200), "gzip")):
            stream = io.BytesIO(payload)
            stream.headers = {"Content-Encoding": encoding}
            with patch.object(provider_http, "MAX_RESPONSE", 64), self.assertRaises(MetadataError) as context:
                provider_http.read_response(stream, time.monotonic() + 10)
            self.assertEqual(context.exception.code, "NETWORK_RESPONSE_TOO_LARGE")

    def test_credential_post_cannot_follow_unapproved_redirect(self):
        url = "https://api.acoustid.org/v2/lookup"
        request = urllib.request.Request(url, data=b"client=FAKE_CREDENTIAL_MARKER", method="POST")
        for target in ("https://127.0.0.1/", "https://alternate.example/", "http://api.acoustid.org/"):
            redirect = urllib.error.HTTPError(url, 307, "", {"Location": target}, io.BytesIO())
            with patch.object(urllib.request.OpenerDirector, "open", side_effect=redirect) as http:
                with self.assertRaises(MetadataError) as context:
                    provider_http.acoustid_response(request)
            self.assertEqual(context.exception.code, "NETWORK_POLICY")
            http.assert_called_once()

    def test_service_body_is_not_copied_into_error(self):
        body = b'{"status":"error","error":{"message":"FAKE_CREDENTIAL_MARKER /path/PRIVATE_MARKER"}}'
        with patch.object(worker, "acoustid_response", return_value=body), self.assertRaises(MetadataError) as context:
            worker.acoustid({"apiKey": "FAKE_CREDENTIAL_MARKER", "duration": 42, "fingerprint": "fixture"})
        result = worker.error_object(context.exception)
        self.assertEqual(result["code"], "ACOUSTID_ERROR")
        self.assertNotIn("MARKER", str(result))
