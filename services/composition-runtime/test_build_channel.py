import base64
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import unittest

import build_channel


TICKET = "a" * 64


class BuildChannelTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def child(self, data):
        # Exercise the actual bounded pipe reader without depending on a Linux
        # hypervisor or installing virtctl in the test container.
        payload = base64.b64encode(data).decode()
        return [sys.executable, "-c", "import base64,sys; sys.stdin.readline(); sys.stdout.buffer.write(base64.b64decode(sys.argv[1])); sys.stdout.flush()", payload]

    def test_stream_result_header_and_archive(self):
        archive = b"chunk\n" * 1000
        result = {"provenance": {"archiveBytes": len(archive)}}
        header = build_channel.response_header(TICKET, result)
        command = self.child(build_channel.encode(header) + b"\n" + archive)
        self.assertEqual(build_channel.fetch(command, TICKET, self.directory, len(archive), 2), "built")
        self.assertEqual((self.directory / "image.tar").read_bytes(), archive)
        self.assertEqual(json.loads((self.directory / "result.json").read_text()), result)

    def test_failure_header_creates_no_files(self):
        command = self.child(build_channel.encode(build_channel.response_header(TICKET, None)) + b"\n")
        self.assertEqual(build_channel.fetch(command, TICKET, self.directory, 500, 2), "failed")
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_wrong_ticket_excess_and_truncated_payload_are_rejected(self):
        result = {"provenance": {"archiveBytes": 4}}
        for index, payload in enumerate((build_channel.encode(build_channel.response_header("b" * 64, result)) + b"\n1234",
                                          build_channel.encode(build_channel.response_header(TICKET, result)) + b"\n12345",
                                          build_channel.encode(build_channel.response_header(TICKET, result)) + b"\n123")):
            destination = self.directory / str(index)
            destination.mkdir()
            with self.assertRaises(ValueError):
                build_channel.fetch(self.child(payload), TICKET, destination, 4, 2)
            self.assertFalse((destination / "result.json").exists())

    def test_deadline_bounds_an_unresponsive_tunnel(self):
        command = [sys.executable, "-c", "import time; time.sleep(10)"]
        with self.assertRaises(RuntimeError):
            build_channel.fetch(command, TICKET, self.directory, 16, 0.03)

    def test_guest_channel_can_serve_same_result_without_rebuilding(self):
        content = b"archive contents"
        (self.directory / "image.tar").write_bytes(content)
        result = {"provenance": {"archiveBytes": len(content)}}
        for _ in range(2):
            left, right = socket.socketpair()
            with left, right:
                worker = threading.Thread(target=build_channel.send_result, args=(left, TICKET, result, self.directory))
                worker.start()
                right.sendall(build_channel.encode({"action": "result", "ticketId": TICKET}) + b"\n")
                with right.makefile("rb") as response:
                    self.assertEqual(build_channel.decode(response.readline()), build_channel.response_header(TICKET, result))
                    self.assertEqual(response.read(), content)
                worker.join(timeout=2)
                self.assertFalse(worker.is_alive())


if __name__ == "__main__":
    unittest.main()
