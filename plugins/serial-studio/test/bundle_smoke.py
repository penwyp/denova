"""Round-trip a workspace through the installed plugin in an isolated Denova WebUI.

python3 -B test/bundle_smoke.py --denova-dir /path/to/denova --zip dist/serial-studio.zip
Supply --workspace /path/to/local.json to exercise a real, private workspace instead.
"""

import argparse
import hashlib
import json
import re
import shutil
import tempfile
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from host_smoke import BOOK, SOURCE, denova, install, offline_model, open_panel

TRANSFER_MS = 180_000
NOTE = "已核对引文，待下一场复查。"
DRAFT = "末班车慢慢靠站。"
APPROVED = re.compile("已通过")


def fixture():
    text = "第一章 站台\r\n" + SOURCE + "\r\n"
    return {
        "format": "serial-studio/workspace", "version": 1, "title": BOOK, "author": "测试",
        "sourceHash": hashlib.sha256(text.encode()).hexdigest(), "plan": "查清纽扣的来历。",
        "sections": [{"id": "C0001", "title": "第一章 站台", "start": 1, "arc": "归家", "text": text}],
        "cards": [
            {"id": "person-1", "kind": "character", "title": "阿青", "body": "拾到蓝纽扣。",
             "refs": [{"s": "C0001", "l": 2}], "tags": ["站台"]},
            {"id": "hook-1", "kind": "thread", "title": "遗失物", "body": "失主尚未确认。",
             "refs": [], "tags": []},
        ],
        "reviews": {},
    }


@contextmanager
def isolated_host(pw, args, root, model):
    root.mkdir()
    with denova(args.denova_dir.resolve(), root, model.server_port) as (origin, env):
        with pw.chromium.launch(executable_path=shutil.which("chromium"), env=env) as browser:
            context = browser.new_context(locale="zh-CN", viewport={"width": 1366, "height": 1000})
            context.set_default_timeout(30_000)
            context.route("**/*", lambda route: route.continue_()
                          if urlsplit(route.request.url).hostname == "127.0.0.1" else route.abort())
            install(context.request, origin, args.zip)
            yield context, origin
    assert not model.checks, "Workspace import, review or export contacted the model"


def open_library(page, origin, data, upload=None):
    panel = open_panel(page, origin)
    panel.locator("#toLibrary").click()
    if upload is not None:
        panel.locator("#bundleFile").set_input_files(upload, timeout=TRANSFER_MS)
        panel.locator("#yes").click(timeout=TRANSFER_MS)
    expect(panel.locator("#libName")).to_contain_text(data["title"], timeout=TRANSFER_MS)
    count = r"[\s,]*".join(str(len(data["cards"])))
    expect(panel.locator("#libCount")).to_contain_text(re.compile(r"(?<!\d)" + count + r"(?!\d)"))
    card = data["cards"][0]
    expect(panel.locator("#cardTitle")).to_contain_text(card["title"])
    panel.locator("#libQuery").fill(card["title"])
    expect(panel.locator("#cardTitle")).to_contain_text(card["title"])
    return panel


def verify_evidence(panel, data):
    refs = data["cards"][0]["refs"]
    if not refs:
        return
    ref = refs[0]
    section = next(item for item in data["sections"] if item["id"] == ref["s"])
    line = re.split(r"\r\n?|\n", section["text"])[ref["l"] - section["start"]].strip()
    panel.locator("#sourceOpen").click()
    source = panel.locator("#sourceBody")
    expect(source).to_be_visible()
    shown = source.evaluate("el => el.value ?? el.textContent")
    assert shown.strip() and line in shown, "Evidence did not match the referenced physical line"
    if panel.locator("dialog[open]").count():
        source.press("Escape")


def save_writing(panel):
    panel.locator("#toWrite").click()
    panel.locator("#title").fill("第二章 归家")
    panel.locator("#body").fill(DRAFT)
    panel.locator("#saveDraft").click()
    expect(panel.locator("#resume")).to_be_enabled()
    panel.locator("#toArchive").click()
    panel.locator("#saveEdition").click()
    panel.locator("#yes").click()
    expect(panel.locator("#verified")).to_have_text(DRAFT)


def verify_review(panel):
    expect(panel.locator("#reviewState")).to_contain_text(APPROVED, timeout=30_000)
    expect(panel.locator("#reviewNote")).to_have_value(NOTE)


def verify_download(path, data):
    result = json.loads(path.read_text(encoding="utf-8-sig"))
    for field in ("format", "version", "title", "author", "sourceHash", "plan", "sections", "cards"):
        assert result[field] == data[field], f"Export changed {field}"
    first = data["cards"][0]["id"]
    reviews = result["reviews"]
    assert reviews[first]["state"] == "approved" and reviews[first]["note"] == NOTE
    for key, review in data["reviews"].items():
        if key != first:
            assert reviews[key] == review, "Another review changed"
    if data.get("studio"):
        assert result["studio"] == data["studio"], "Saved author documents changed"
    print(f"Verified {len(data['sections'])} sections, {len(data['cards'])} cards and the saved review")


def exercise(pw, root, args, model):
    upload = args.workspace
    if upload is None:
        upload = root / "fixture.json"
        upload.write_text(json.dumps(fixture(), ensure_ascii=False), encoding="utf-8")
    data = json.loads(upload.read_text(encoding="utf-8-sig"))
    if not data.get("cards"):
        raise ValueError("Provide at least one reviewable card")
    downloaded = root / "export.json"
    with isolated_host(pw, args, root / "first", model) as (context, origin):
        page = context.new_page()
        panel = open_library(page, origin, data, upload.resolve())
        verify_evidence(panel, data)
        if args.workspace and data.get("studio", {}).get("working"):
            panel.locator("#toWrite").click()
            panel.locator("#resume").click()
            values = json.loads(data["studio"]["working"])["value"]["values"]
            expect(panel.locator("#tail")).to_have_value(values["tail"])
            expect(panel.locator("#goal")).to_have_value(values["goal"])
            panel.locator("#toLibrary").click()
            print("Verified the restored writing brief and handoff excerpt")
        panel.locator("#reviewNote").fill(NOTE)
        panel.locator("#approveCard").click()
        verify_review(panel)
        if not args.workspace:
            save_writing(panel)
        page.close()
        fresh = context.new_page()
        panel = open_library(fresh, origin, data)
        verify_review(panel)
        with fresh.expect_download(timeout=TRANSFER_MS) as notes:
            panel.locator("#feedback").click()
        feedback = root / "feedback.json"
        notes.value.save_as(feedback)
        packet = json.loads(feedback.read_text(encoding="utf-8"))
        assert not {"sections", "cards", "studio"} & packet.keys()
        first = data["cards"][0]["id"]
        assert next(r for r in packet["entries"] if r["id"] == first)["review"]["note"] == NOTE
        panel.locator("#bundleFile").set_input_files(feedback)
        expect(panel.locator("#notice")).to_contain_text("0 条新增意见", timeout=TRANSFER_MS)
        verify_review(panel)
        with fresh.expect_download(timeout=TRANSFER_MS) as event:
            panel.locator("#bundleExport").click()
        event.value.save_as(downloaded)
        verify_download(downloaded, data)

    # A completely separate project must recover the author documents from the
    # exported JSON alone, without access to the previous project's store.
    if not args.workspace:
        with isolated_host(pw, args, root / "second", model) as (context, origin):
            restored = open_library(context.new_page(), origin, data, downloaded)
            verify_review(restored)
            restored.locator("#toWrite").click()
            restored.locator("#resume").click()
            expect(restored.locator("#body")).to_have_value(DRAFT)
            restored.locator("#toArchive").click()
            restored.locator("#editions button").first.click()
            expect(restored.locator("#verified")).to_have_text(DRAFT)
            print("Verified draft and edition restoration in a second project")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--denova-dir", type=Path, required=True)
    parser.add_argument("--zip", type=Path, required=True)
    parser.add_argument("--workspace", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, offline_model() as model, sync_playwright() as pw:
        exercise(pw, Path(tmp), args, model)
    print("PASS: Workspace import, review, reopen and export completed offline")


if __name__ == "__main__":
    main()
