"""Import a single book ZIP from an empty Denova bookshelf in an isolated WebUI.

python3 -B test/book_package_smoke.py --denova-dir /path/to/denova
Add --zip /path/to/book.zip to check a private book with volumes, Lore and evidence.
Screenshots are optional and contain book content. Use a private output directory.
"""

import argparse
import hashlib
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import Error, expect, sync_playwright

from bundle_smoke import TRANSFER_MS, verify_evidence
from host_smoke import denova, offline_model
from native_smoke import check_lore, check_native_book, reading_order, sample


def sample_package(root):
    source = root / "workspace.json"
    source.write_text(json.dumps(sample(), ensure_ascii=False), encoding="utf-8")
    refs = root / "references"
    refs.mkdir()
    (refs / "timeline.tsv").write_bytes("章\t位置\r\n一\t站台\r\n".encode())
    archive = root / "book.zip"
    subprocess.run([sys.executable, "-B", str(Path(__file__).resolve().parents[1] / "pack_book.py"),
                    str(source), "--output", str(archive), "--description", "一封来信改变了一名旅客的归途。",
                    "--references", str(refs), "--highlight", "阿青"], check=True)
    return archive


def check_continuation(request, origin, data, projection, private):
    project = request.get(origin + "/api/books").json()["books"][0]["project_id"]
    base = origin + "/api/projects/" + project
    url = base + "/book/continuation"
    # Inspect before opening Studio or requesting a sync: import alone must prepare the handoff.
    status = request.get(url).json()["continuation"]
    assert status and status["status"] == "ready"
    assert "prompt" not in status and "revision" not in status
    assert status["cards"] == len(data["cards"])
    assert status["stored"] == len(projection["items"])
    assert status["enabled"] == sum(entry["item"]["enabled"] for entry in projection["items"])
    summary = request.get(base + "/book/summary").json()["summary"]
    assert status["chapters"] == len(projection["chapters"]) == len(summary["chapters"])
    cursor = next(ch for ch in summary["chapters"] if ch["path"] == status["path"])
    if not private:  # A private package may end with a heading-only placeholder.
        assert cursor == summary["chapters"][-1]
    assert status["chapter"] == cursor["display_title"]
    index = cursor["index"]
    assert status["next"] == (index + 1 if summary["structure"] != "sections" and 0 < index < 99999 else 0)
    required = {"setting/outline.md", "setting/progress.md", "setting/character-states.md",
                "setting/continuation-decisions.md", "references/continuation.md"}
    assert required.issubset(status["documents"])
    for path in required:
        response = request.get(base + "/files/file", params={"path": path})
        assert response.ok and response.json()["content"].strip(), f"Missing handoff document: {path}"

    def replay():
        response = request.post(url, headers={"Origin": origin}, data={})
        assert response.ok, f"Continuation sync failed (HTTP {response.status})"
        result = response.json()["continuation"]
        revision = result.pop("revision")
        assert revision and result.pop("prompt").strip() and result == status
        return revision

    assert replay() == replay(), "Replaying an unchanged handoff changed its revision"
    print("Verified native continuation, handoff documents and idempotent replay", flush=True)


def check_native(request, origin, data, manifest, projection, private):
    books = request.get(origin + "/api/books").json()["books"]
    assert len(books) == 1
    info = request.get(origin + "/api/books/info", params={"path": books[0]["path"]}).json()
    assert all(info[key] == manifest[key] for key in ("title", "author", "description"))
    base = origin + "/api/projects/" + books[0]["project_id"]
    receipt = request.get(base + "/book/import-receipt").json()["receipt"]
    assert receipt["status"] == "done" and receipt["projectId"] == books[0]["project_id"]
    assert receipt["resources"]["version"] == manifest["resourceVersion"]
    assert receipt["referencePath"] == "references/00-Overview.md"
    check_native_book(request, base, data)
    items = check_lore(request, base, data, private)
    assert {item["id"]: item["content"] for item in items} == {
        entry["item"]["id"]: entry["item"]["content"] for entry in projection["items"]
    }
    paths = [path for path in manifest["sha256"] if path.startswith("references/")]
    assert "references/00-Overview.md" in paths
    for index, path in enumerate(paths, 1):
        response = request.get(base + "/files/file", params={"path": path})
        assert response.ok, f"Reference {index} unavailable (HTTP {response.status})"
        raw = response.json()["content"].encode("utf-8")
        assert hashlib.sha256(raw).hexdigest() == manifest["sha256"][path], f"Reference {index} changed"
    print(f"Verified title, author, description and all {len(paths)} reference checksums", flush=True)
    return items


def exercise(page, origin, archive, args):
    def capture(name):
        if args.screenshots:
            page.screenshot(path=args.screenshots / f"{name}.png", animations="disabled")

    with zipfile.ZipFile(archive) as package:
        manifest = json.loads(package.read("manifest.json"))
        data = json.loads(package.read("workspace.json"))
        projection = json.loads(package.read("projection.json"))
    assert not page.request.get(origin + "/api/books").json().get("books")
    page.goto(origin)
    management = page.get_by_role("button", name="书籍管理", exact=True)
    expect(management).to_be_visible(timeout=TRANSFER_MS)
    button = page.get_by_role("button", name="导入整书包", exact=True)
    expect(button).to_be_visible(timeout=TRANSFER_MS)
    capture("shelf")
    with page.expect_file_chooser() as chooser:
        button.click()
    assert chooser.value.element.get_attribute("data-testid") == "book-package-input"
    chooser.value.set_files(archive, timeout=TRANSFER_MS)
    dialog = page.get_by_test_id("book-package-result")
    done = dialog.get_by_role("status").filter(has_text="整书导入完成")
    expect(done.or_(dialog.get_by_role("alert")).first).to_be_visible(timeout=TRANSFER_MS)
    assert done.is_visible(), "Package import failed: " + dialog.get_by_role("alert").first.inner_text()
    expect(dialog).to_contain_text(data["title"])
    expect(dialog).to_contain_text(manifest["description"])
    expect(dialog).to_contain_text("已安装连载工坊 " + manifest["pluginVersion"])
    expect(dialog).to_contain_text("整书资料 " + manifest["resourceVersion"])
    order = reading_order(data)
    characters = sum(item["item"]["type"] == "character" for item in projection["items"])
    expected = [len({v for v, _, _ in order}), len(order), characters, len(projection["items"]) - characters,
                len(data["cards"]), sum(p.startswith("references/") for p in manifest["sha256"])]
    expect(dialog.locator("dt")).to_have_text(["卷", "章", "角色", "设定", "工坊卡片", "资料文档"])
    assert [int(s.replace(",", "")) for s in dialog.locator("dd").all_inner_texts()] == expected
    for action in ("打开项目资料", "查看资料库", "进入写作"):
        expect(dialog.get_by_role("button", name=action, exact=True)).to_be_enabled()
    capture("imported")
    print("Verified single file selection and native import receipt", expected, flush=True)
    check_continuation(page.request, origin, data, projection, bool(args.zip))
    dialog.get_by_role("button", name="打开连载工坊", exact=True).click()
    panel = page.frame_locator('iframe[title="插件界面"]')
    expect(panel.locator("#notice")).to_have_text("已连接当前项目", timeout=TRANSFER_MS)
    expect(page.locator("[data-onboarding-overlay]").filter(visible=True)).to_have_count(0)
    if not panel.locator("#libName").is_visible():
        panel.locator("#toLibrary").click()
    expect(panel.locator("#libName")).to_have_text(data["title"], timeout=TRANSFER_MS)
    count = r"[\s,]*".join(str(len(data["cards"])))
    expect(panel.locator("#libCount")).to_contain_text(re.compile(r"(?<!\d)" + count + r"(?!\d)"))
    expect(panel.locator("#cardTitle")).to_contain_text(data["cards"][0]["title"])
    capture("studio")
    assert data["cards"][0]["refs"]
    verify_evidence(panel, data)
    print("Verified direct Studio launch, imported cards and physical source line", flush=True)
    items = check_native(page.request, origin, data, manifest, projection, bool(args.zip))
    page.get_by_role("button", name="收起面板，继续运行", exact=True).click()
    # Reopening the management page must not depend on a transient upload or cached result.
    page.reload()
    management.click()
    overview = page.get_by_role("button", name="整书概览", exact=True)
    overview.click()
    expect(dialog.get_by_role("status")).to_have_text("整书概览")
    expect(dialog).to_contain_text(manifest["description"])
    capture("restored")
    person = next(h for h in projection["highlights"] if h["kind"] == "character")
    dialog.get_by_role("button").filter(has=page.get_by_text(person["name"], exact=True)).click()
    body = next(item["content"] for item in items if item["id"] == person["id"])
    # The native editor renders the Markdown heading, followed by the first paragraph.
    line = next(s for s in body.splitlines() if s.strip() and not s.startswith("#"))
    expect(page.get_by_role("textbox", name="正文", exact=True)).to_contain_text(line[:24], timeout=TRANSFER_MS)
    capture("character")
    print("Verified persistent overview and direct native character link", flush=True)
    management.click()
    overview.click()
    dialog.get_by_role("button", name="打开项目资料", exact=True).click()
    editor = page.locator(".editor-content .ProseMirror").filter(visible=True).first
    expect(editor).to_contain_text(data["title"], timeout=TRANSFER_MS)
    capture("references")
    print("Verified direct link to project overview in the native editor", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--denova-dir", type=Path, required=True)
    parser.add_argument("--zip", type=Path)
    parser.add_argument("--screenshots", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, offline_model() as model, sync_playwright() as pw:
        root = Path(tmp)
        archive = args.zip.resolve() if args.zip else sample_package(root)
        with denova(args.denova_dir.resolve(), root, model.server_port) as (origin, env):
            with pw.chromium.launch(executable_path=shutil.which("chromium"), env=env) as browser:
                context = browser.new_context(locale="zh-CN", viewport={"width": 1450, "height": 1050})
                context.set_default_timeout(TRANSFER_MS)
                context.route("**/*", lambda route: route.continue_()
                              if urlsplit(route.request.url).hostname == "127.0.0.1" else route.abort())
                page = context.new_page()
                try:
                    exercise(page, origin, archive, args)
                except Exception:
                    if args.screenshots:
                        with suppress(Error):  # Preserve the test failure if the renderer is unavailable.
                            page.screenshot(path=args.screenshots / "failure.png", timeout=10_000)
                    raise
        assert not model.checks, "Book import or inspection contacted the model"


if __name__ == "__main__":
    main()
