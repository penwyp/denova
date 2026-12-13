"""Run with python3 -B plugins/serial-studio/mcp/test_server.py."""

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from threading import Thread
import unittest
from unittest import mock
from urllib.parse import parse_qs, urlsplit
from zipfile import ZipFile

if __package__:
    from . import server
else:
    import server


class Host(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append((url.path, query, self.headers, body))
        title = query.get("title", [""])[0]
        code = 200
        result = {"workspace": "private/path", "description": "private prose", "title": title,
                  "counts": {"chapters": 1}, "plugin": {"action": "install", "version": "1.3.0"}}
        if title == "Redirect":
            self.send_response(307)
            self.send_header("Location", "/other")
            self.end_headers()
            return
        if query["action"] == ["plan"]:
            result.update(status="ready", planId="opaque&plan")
            if title == "Busy":
                result.update(status="busy")
            if title == "Local":
                result.update(status="conflict", conflicts=[{"kind": "chapter", "name": "Return"}])
            if title == "Incompatible":
                result.update(status="blocked", code="PLUGIN_CONFLICT")
            if title == "Huge":
                result.update(description="." * server.MAX_REPLY)
        elif query.get("plan") != ["opaque&plan"]:
            code = 409
            result.update(status="stale")
        elif title == "Local" and query["policy"] != ["merge"]:
            code = 409
            result.update(status="conflict")
        else:
            result.update(status="done", projectId="project-a")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(result).encode())


def rpc(number, method, **params):
    return {"jsonrpc": "2.0", "id": number, "method": method, "params": params}


INIT = rpc(0, "initialize", protocolVersion="2025-06-18", capabilities={},
           clientInfo={"name": "test", "version": "1"})
READY = {"jsonrpc": "2.0", "method": "notifications/initialized"}


class ImportTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        host = cls.host = HTTPServer(("127.0.0.1", 0), Host)
        thread = Thread(target=host.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True)
        thread.start()
        cls.addClassCleanup(host.server_close)
        cls.addClassCleanup(thread.join)
        cls.addClassCleanup(host.shutdown)

    def setUp(self):
        self.host.requests = []
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve() / "inbox"
        self.root.mkdir()
        self.file = self.root / "旅程.zip"
        with ZipFile(self.file, "w") as archive:
            archive.writestr("manifest.json", "{}")
        self.command = [sys.executable, "-B", server.__file__, "--port", str(self.host.server_port),
                        "--directory", str(self.root)]

    def invoke(self, key, **args):
        return server.invoke(self.root, self.host.server_port, "denova_import_" + key, args)

    def test_stdio_plan_then_apply_and_loopback_contract(self):
        args = {"file": self.file.name, "title": "副本 & #1"}
        calls = [INIT, READY, rpc(1, "tools/list"), rpc(2, "tools/call", name="denova_import_list"),
                 rpc(3, "tools/call", name="denova_import_plan", arguments=args),
                 rpc(4, "tools/call", name="denova_import_apply", arguments=dict(args, planId="opaque&plan"))]
        encoded = "".join(json.dumps(msg) + "\n" for msg in calls)
        process = subprocess.run(self.command, input=encoded, capture_output=True, check=True, encoding="utf-8",
                                 env=dict(os.environ, HTTP_PROXY="http://127.0.0.1:1", NO_PROXY=""), timeout=5)
        replies = [json.loads(line) for line in process.stdout.splitlines()]
        self.assertEqual([msg["id"] for msg in replies], [0, 1, 2, 3, 4])
        self.assertEqual(replies[0]["result"]["protocolVersion"], "2025-06-18")
        self.assertEqual({t["name"] for t in replies[1]["result"]["tools"]}, set(server.TOOLS))
        self.assertEqual(replies[2]["result"]["structuredContent"]["files"], [self.file.name])
        self.assertEqual(replies[3]["result"]["structuredContent"]["planId"], "opaque&plan")
        self.assertEqual(replies[4]["result"]["structuredContent"]["status"], "done")
        self.assertNotIn("private", process.stdout)
        self.assertFalse(process.stderr)
        self.assertEqual(len(self.host.requests), 2)
        for index, (path, query, headers, body) in enumerate(self.host.requests):
            self.assertEqual(path, "/api/books/import-package")
            expected = {"title": [args["title"]], "action": ["plan"]}
            if index:
                expected.update(action=["apply"], plan=["opaque&plan"], policy=["safe"])
            self.assertEqual(query, expected)
            self.assertEqual(headers["Origin"], "http://127.0.0.1:" + str(self.host.server_port))
            self.assertEqual(headers["Content-Type"], "application/zip")
            self.assertEqual(body, self.file.read_bytes())

    @unittest.skipUnless(shutil.which("node"), "Packing requires Node.js")
    def test_pack_manuscript_and_workspace_before_planning(self):
        (self.root / "原稿.txt").write_text("第一章 站台\n小鹿在等车。", encoding="utf-8")
        cards = [{"id": "hero", "kind": "character", "title": "小鹿", "body": "乘客。",
                  "tags": [], "refs": [{"s": "C0001", "l": 2}]}]
        (self.root / "cards.json").write_text(json.dumps(cards), encoding="utf-8")
        (self.root / "plan.md").write_text("天亮时抵达。", encoding="utf-8")
        (self.root / "events.tsv").write_bytes(b"event\tday")
        (self.root / "other.md").write_bytes(b"private")
        args = dict(source="原稿.txt", title="旅程", author="测试", description="--output=outside.zip",
                    resourceVersion="2.0.1", file="a.zip", cards="cards.json", plan="plan.md",
                    references=["events.tsv"])
        session = server.Session(self.root, self.host.server_port)
        session.dispatch(INIT)
        session.dispatch(READY)
        tools = session.dispatch(rpc(1, "tools/list"))["result"]["tools"]
        annotations = {t["name"]: t["annotations"] for t in tools}
        self.assertFalse(annotations["denova_import_pack"]["readOnlyHint"])
        self.assertFalse(annotations["denova_import_pack"]["destructiveHint"])
        self.assertTrue(annotations["denova_import_plan"]["readOnlyHint"])
        call = rpc(2, "tools/call", name="denova_import_pack", arguments=args)
        result = session.dispatch(call)["result"]
        self.assertFalse(result["isError"], result)
        self.assertEqual(result["structuredContent"]["status"], "packed")
        self.assertNotIn("小鹿", json.dumps(result, ensure_ascii=False))
        self.assertFalse((self.root / "outside.zip").exists())
        with ZipFile(self.root / "a.zip") as archive:
            manifest = json.loads(archive.read("manifest.json"))
            self.assertEqual(manifest["description"], args["description"])
            self.assertEqual(manifest["resourceVersion"], "2.0.1")
            self.assertEqual(archive.read("references/events.tsv"), b"event\tday")
            self.assertNotIn("references/other.md", archive.namelist())
            data = archive.read("workspace.json")
            self.assertEqual(json.loads(data)["cards"], cards)
            self.assertEqual(json.loads(data)["plan"], "天亮时抵达。")
        (self.root / "workspace.json").write_bytes(data)
        repack = subprocess.run(self.command + ["pack", "workspace.json", "b.zip", "--description", "Trip"],
                                check=True, capture_output=True, timeout=30)
        self.assertEqual(json.loads(repack.stdout)["file"], "b.zip")
        with ZipFile(self.root / "b.zip") as archive:
            self.assertEqual(archive.read("workspace.json"), data)
        self.assertEqual(self.host.requests, [])
        self.assertEqual(self.invoke("plan", file="b.zip")["status"], "ready")

    def test_existing_zip_still_works_without_node(self):
        with mock.patch.object(server.shutil, "which", return_value=None):
            with self.assertRaisesRegex(server.ImportFailure, "Node.js"):
                self.invoke("pack", source="story.txt", title="Novel", description="Trip", file="a.zip")
            self.assertEqual(self.invoke("list")["files"], [self.file.name])
            plan = self.invoke("plan", file=self.file.name)
            self.assertEqual(self.invoke("apply", file=self.file.name, planId=plan["planId"])["status"], "done")

    def test_pack_rejects_unsafe_inputs_and_never_overwrites(self):
        args = dict(source="story.txt", title="Novel", description="Trip", file="a.zip")
        (self.root / "story.txt").write_bytes(b"First chapter")
        saved = self.file.read_bytes()
        with (self.root / "big.md").open("wb") as out:
            out.truncate(4*server.MIB + 1)
        for change in (dict(source="../story.txt"), dict(file=self.file.name), dict(file="../escape.zip"),
                       dict(source="workspace.json"), dict(plan="big.md"), dict(cards="/cards.json"),
                       dict(references=["../story.md"]), dict(references=["big.md"]), dict(references=["AGENTS.md"]),
                       dict(references="all.tsv"), dict(references=[1]), dict(references=["a.tsv"]*257),
                       dict(resourceVersion="v2"), dict(node="./node"), dict(output="evil.zip")):
            with self.subTest(change=change), self.assertRaises(server.ImportFailure):
                self.invoke("pack", **dict(args, **change))
        self.assertEqual(self.file.read_bytes(), saved)
        self.assertFalse((self.root / "a.zip").exists())
        self.assertEqual(self.host.requests, [])

    @unittest.skipUnless(shutil.which("node"), "Packing requires Node.js")
    def test_pack_does_not_follow_links_or_replace_concurrent_output(self):
        args = dict(source="story.txt", title="Novel", description="Trip", file="a.zip")
        outside = self.root.parent / "outside.txt"
        outside.write_bytes(b"private")
        try:
            (self.root / "story.txt").symlink_to(outside)
            (self.root / "unused.zip").symlink_to(self.root.parent / "absent.zip")
        except OSError:
            self.skipTest("Platform does not allow test symlinks")
        with self.assertRaises(server.ImportFailure):
            self.invoke("pack", **args)
        (self.root / "story.txt").unlink()
        (self.root / "story.txt").write_bytes(b"First chapter")
        with self.assertRaises(server.ImportFailure):
            self.invoke("pack", **dict(args, file="unused.zip"))

        def concurrent_pack(*_, cwd, **kwargs):
            (cwd / "book.zip").write_bytes(self.file.read_bytes())
            (self.root / "a.zip").write_bytes(b"concurrent")

        with mock.patch.object(server.subprocess, "run", side_effect=concurrent_pack):
            with self.assertRaises(server.ImportFailure):
                self.invoke("pack", **args)
        self.assertEqual((self.root / "a.zip").read_bytes(), b"concurrent")
        self.assertEqual(outside.read_bytes(), b"private")
        self.assertFalse((self.root.parent / "absent.zip").exists())

    def test_conflict_and_stale_do_not_automatically_retry(self):
        args = {"file": self.file.name, "title": "Local"}
        preview = self.invoke("plan", **args)
        self.assertEqual(preview["status"], "conflict")
        self.assertEqual(preview["conflicts"][0]["name"], "Return")
        self.assertEqual(self.invoke("apply", **args, planId="expired")["status"], "stale")
        args["planId"] = preview["planId"]
        self.assertEqual(self.invoke("apply", **args)["status"], "conflict")
        self.assertEqual(self.invoke("apply", **args, policy="merge")["status"], "done")
        self.assertEqual(len(self.host.requests), 4)

    def test_nonactionable_results_and_bounded_replies(self):
        for title, expected in [("Busy", "busy"), ("Incompatible", "blocked")]:
            report = self.invoke("plan", file=self.file.name, title=title)
            self.assertEqual(report["status"], expected)
            self.assertFalse(server.success(report))
        for title in ("Redirect", "Huge"):
            with self.assertRaises(server.ImportFailure):
                self.invoke("plan", file=self.file.name, title=title)
        self.assertEqual(len(self.host.requests), 4)

    def test_arguments_and_inbox_limits(self):
        (self.root / "not.zip").write_text("invalid")
        with (self.root / "large.zip").open("wb") as stream:
            stream.truncate(server.MAX_PACKAGE + 1)
        (self.root / "nested").mkdir()
        (self.root / "nested" / "a.zip").write_bytes(self.file.read_bytes())
        for name in ["../other.zip", "/tmp/a.zip", "C:\\x.zip", "nested/a.zip", "nested\\a.zip",
                     "not.zip", "large.zip", "nonexistent.zip", "foo.zip:stream", 1]:
            with self.assertRaises(server.ImportFailure):
                self.invoke("plan", file=name)
        for args in ({}, {"planId": ""}, {"planId": "x", "policy": "force"}, {"port": 9999, "planId": "x"}):
            with self.assertRaises(server.ImportFailure):
                self.invoke("apply", file=self.file.name, **args)
        self.assertEqual(self.host.requests, [])

    def test_symlinks_do_not_expose_other_files(self):
        outside = self.root.parent / "outside.zip"
        outside.write_bytes(self.file.read_bytes())
        try:
            (self.root / "link.zip").symlink_to(outside)
        except OSError:
            self.skipTest("Platform does not allow test symlinks")
        self.assertEqual(self.invoke("list")["files"], [self.file.name])
        with self.assertRaises(server.ImportFailure):
            self.invoke("plan", file="link.zip")
        self.assertEqual(self.host.requests, [])

    def test_paging(self):
        for index in range(server.PAGE_SIZE):
            (self.root / f"{index:03}.zip").write_bytes(b"x")
        first = self.invoke("list")
        second = self.invoke("list", after=first["nextAfter"])
        self.assertEqual(len(first["files"]), server.PAGE_SIZE)
        self.assertEqual(second, {"files": [self.file.name], "nextAfter": None})

    def test_protocol_errors_and_notifications(self):
        session = server.Session(self.root, self.host.server_port)
        self.assertEqual(session.dispatch(rpc(9, "ping"))["result"], {})
        self.assertEqual(session.dispatch(rpc(9, "tools/list"))["error"]["code"], -32002)
        self.assertEqual(session.dispatch(rpc(9, "initialize"))["error"]["code"], -32602)
        session.dispatch(INIT)
        session.dispatch(READY)
        self.assertEqual(session.dispatch(rpc(True, "ping"))["error"]["code"], -32600)
        self.assertEqual(session.dispatch(rpc(9, "unknown"))["error"]["code"], -32601)
        self.assertEqual(session.dispatch(rpc(9, "tools/call", name="invalid"))["error"]["code"], -32602)
        req = rpc(9, "tools/call", name="denova_import_apply", arguments={"file": self.file.name})
        self.assertTrue(session.dispatch(req)["result"]["isError"])
        del req["id"]
        req["params"]["arguments"]["planId"] = "opaque&plan"
        self.assertIsNone(session.dispatch(req))
        self.assertEqual(self.host.requests, [])

    def test_malformed_or_oversized_lines_do_not_break_framing(self):
        data = "{\n" + ("x" * server.MAX_LINE) + "\n" + json.dumps(rpc("ok", "ping")) + "\n"
        proc = subprocess.run(self.command, input=data, capture_output=True, check=True, text=True, timeout=5)
        rows = [json.loads(line) for line in proc.stdout.splitlines()]
        self.assertEqual([row["error"]["code"] for row in rows[:-1]], [-32700, -32600])
        self.assertEqual(rows[-1], {"id": "ok", "jsonrpc": "2.0", "result": {}})


if __name__ == "__main__":
    unittest.main()
