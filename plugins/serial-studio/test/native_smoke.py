"""Verify the installed importer against Denova's native book and Lore APIs.

python3 -B test/native_smoke.py --denova-dir /path/to/denova --zip dist/serial-studio.zip
Optionally add --workspace /path/to/local.json for an entire private manuscript.
Add --require-native-export to require the fork's cross-project round trip.
"""

import argparse
import hashlib
import json
import re
import shutil
import tempfile
from collections import Counter
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

from bundle_smoke import TRANSFER_MS, fixture, open_library, verify_evidence
from host_smoke import denova, install, offline_model, open_panel


def sample():
    data = fixture()
    data["sections"].append({
        "id": "C0002", "title": "第二章 来信", "start": 3, "arc": "远行",
        "text": "第二章 来信\n信封上有两行字。\n> 天亮前回车站。\n1. 不要迟到。\n",
    })
    source = "".join(s["text"] for s in data["sections"])
    data["sourceHash"] = hashlib.sha256(source.encode()).hexdigest()
    for kind, title in [("worldbook", "末班车规则"), ("location", "南站"), ("faction", "车务组"),
                        ("item", "蓝纽扣"), ("character", "已退回的乘客")]:
        data["cards"].append({"id": kind, "kind": kind, "title": title, "body": title + "的说明。",
                              "tags": [], "refs": [{"s": "C0002", "l": 4}]})
    data["reviews"] = {
        "character": {"state": "rejected", "note": ""},
        "worldbook": {"state": "approved", "body": "改为天亮发车。", "note": "仅供作者审阅。"},
    }
    return data


def reading_order(data):
    """Use the supplied table of contents and its source locators as the oracle."""
    sections = {s["id"]: s for s in data["sections"]}
    volumes = [s for s in data["sections"] if re.fullmatch(r"V\d+", s["id"])]
    if not volumes:
        return [(s["arc"], s["title"], s) for s in data["sections"] if re.fullmatch(r"C\d+", s["id"])]
    links = {}
    for card in data["cards"]:
        if card["kind"] != "contents":
            continue
        toc = next(ref for ref in card["refs"] if ref["s"].startswith("V"))
        source = next(ref for ref in card["refs"] if ref["s"].startswith(("C", "E")))
        links[toc["l"]] = sections[source["s"]]
    return [(v["title"], t.strip(), links[v["start"] + i]) for v in volumes
            for i, t in enumerate(v["text"].splitlines()) if t.strip()]


def check_native_book(request, base, data):
    summary = request.get(base + "/book/summary").json()["summary"]
    expected = reading_order(data)
    assert expected and summary["structure"] == "volumes" and not summary.get("incomplete")
    assert summary["chapter_count"] == len(summary["chapters"]) == len(expected)
    volumes = summary["manuscript"]
    assert [(v["title"], len(v["children"])) for v in volumes] == list(
        Counter(v for v, _, _ in expected).items()
    )
    paths = [c["path"] for c in summary["chapters"]]
    assert len(set(paths)) == len(paths)
    assert paths == [c["path"] for v in volumes for c in v["children"] if not c["directory"]]
    files = {}
    for index, (chapter, (volume, title, source)) in enumerate(zip(summary["chapters"], expected), 1):
        assert chapter["volume"] == volume and chapter["words"] > 0, f"Bad chapter at {index}"
        assert chapter["display_title"] == title.replace("-", " ").replace("_", " "), f"Bad title at {index}"
        text = request.get(base + "/files/file", params={"path": chapter["path"]}).json()["content"]
        files[chapter["path"]] = text
        lines = [s.strip() for s in source["text"].splitlines() if s.strip()]
        if lines and lines[0].lstrip("# ") == source["title"].strip():
            lines.pop(0)
        # The native Markdown writer escapes line-leading Markdown and adds paragraph breaks.
        actual = [re.sub(r"^(\d*)\\(?=[#>*+~`.)-])", r"\1", s.strip()) for s in text.splitlines() if s.strip()]
        assert actual == [title, *lines], f"Native prose differs from its source at chapter {index}"
    print(f"Verified {len(volumes)} volumes and {len(paths)} chapter titles, paths and bodies", flush=True)
    return files


def check_lore(request, base, data, private):
    items = request.get(base + "/book/lore/items").json()["items"]
    counts = Counter(item["type"] for item in items)
    assert counts["character"] and counts["world"]
    assert len({i["id"] for i in items}) == len({i["name"].lower() for i in items}) == len(items)
    assert all(i["provenance"]["source_hash"] == data["sourceHash"] and i["content"].strip() for i in items)
    if not private:
        assert counts == Counter(["character", "location", "faction", "item", "world"])
        person = next(i for i in items if i["type"] == "character")
        world = next(i for i in items if i["type"] == "world")
        assert person["name"] == "阿青" and not person["enabled"]
        assert world["enabled"] and data["reviews"]["worldbook"]["body"] in world["content"]
        assert data["reviews"]["worldbook"]["note"] not in world["content"]
    print("Verified native Lore entries", dict(counts), flush=True)
    return items


def upload_once(panel, path):
    expect(panel.locator("#nativeEnable")).to_be_checked()
    layout = panel.locator("#nativeLayout")
    if layout.is_enabled():  # Released hosts without manuscript discovery.
        layout.select_option("volumes")
    expect(layout).to_have_value("volumes")
    panel.locator("#bundleFile").set_input_files(path, timeout=TRANSFER_MS)
    panel.locator("#yes").click(timeout=TRANSFER_MS)
    report = panel.locator("#nativeReport")
    expect(report).to_have_attribute("data-state", re.compile(r"^(done|error)$"), timeout=600_000)
    assert report.get_attribute("data-state") == "done", report.inner_text()


def check_workbench(page, origin, project, first_path):
    books = page.request.get(origin + "/api/books").json()["books"]
    book = next(b for b in books if b["project_id"] == project)
    switch = page.request.post(origin + "/api/workspace/switch", headers={"Origin": origin},
                               data={"path": book["path"]})
    assert switch.ok
    page.goto(origin)
    sidebar = page.get_by_label("工作台侧边栏")
    sidebar.get_by_role("button", name="写作", exact=True).click()
    outline = page.get_by_role("navigation", name="作品大纲")
    chapter = outline.locator(f'[data-chapter-path="{first_path}"]')
    chapter.get_by_role("button").first.click()
    editor = page.locator(".editor-content .ProseMirror").filter(visible=True).first
    expect(editor).to_contain_text("阿青在站台上", timeout=15_000)
    sidebar.get_by_role("button", name="资料库", exact=True).click()
    library = page.get_by_test_id("lore-library")
    expect(library.get_by_role("button", name="末班车规则", exact=True)).to_be_visible(timeout=15_000)
    library.get_by_role("button", name="阿青", exact=True).click()
    expect(page.get_by_role("textbox", name="正文", exact=True)).to_contain_text("拾到蓝纽扣", timeout=15_000)
    print("Verified Writing editor, character and world setting in the native workbench")


def lore_content(items):
    # The desktop API uses snake_case, the portable plugin schema uses camelCase.
    entries = {i["id"]: (i["name"], i["content"], i["type"], i["enabled"], i.get("tags") or [],
                         i.get("keywords") or [], i.get("brief_description", i.get("briefDescription", "")))
               for i in items}
    assert len(entries) == len(items)
    return entries


def exercise(context, origin, project, data, path, private, destination):
    base = origin + "/api/projects/" + project
    request = context.request
    page = context.new_page()
    panel = open_panel(page, origin)
    panel.locator("#toLibrary").click()
    upload_once(panel, path)
    expect(panel.locator("#libName")).to_have_text(data["title"])
    verify_evidence(panel, data)
    files = check_native_book(request, base, data)
    paths = list(files)
    items = check_lore(request, base, data, private)
    if not private:
        check_workbench(page, origin, project, paths[0])
    page.close()

    # Simulate the author's own edits via the host editor while the plugin is closed.
    original = request.get(base + "/files/file", params={"path": paths[0]}).json()
    changed = original["content"] + "\n新加的一行。\n"
    headers = {"Origin": origin}
    saved = request.put(base + "/files/file", headers=headers, data={
        "path": paths[0], "base_revision": original["revision"], "content": changed,
    })
    assert saved.ok and saved.json()["changed"]
    expected = {item["id"]: item for item in items}
    for kind in ("character", "world"):
        item = next(i for i in items if i["type"] == kind)
        update = {**item, "base_revision": item["updated_at"], "content": "作者手工修订。"}
        response = request.put(base + "/book/lore/items/" + item["id"], headers=headers, data=update)
        assert response.ok, f"Host Lore edit failed with HTTP {response.status}"
        expected[item["id"]] = response.json()["item"]

    fresh = context.new_page()
    panel = open_library(fresh, origin, data)
    upload_once(panel, path)
    chapters = request.get(base + "/book/summary").json()["summary"]["chapters"]
    assert [c["path"] for c in chapters] == paths
    latest = request.get(base + "/files/file", params={"path": paths[0]}).json()
    assert latest["content"] == changed and latest["revision"] == saved.json()["revision"]
    actual = request.get(base + "/book/lore/items").json()["items"]
    assert len(actual) == len(expected) and {i["id"]: i for i in actual} == expected
    print("Verified reopen and replay preserved chapter, character and setting edits without duplicates")

    export = panel.locator("#nativeExport")
    if not export.is_visible():
        return
    with fresh.expect_download(timeout=TRANSFER_MS) as download:
        export.click()
        panel.locator("#yes").click(timeout=TRANSFER_MS)
    download.value.save_as(destination)
    copy = json.loads(destination.read_text(encoding="utf-8-sig"))["nativeCopy"]
    files[paths[0]] = changed
    assert len(copy["files"]) == len(files) and {f["path"]: f["content"] for f in copy["files"]} == files
    assert lore_content(copy["items"]) == lore_content(actual)
    print("Verified native export includes the edited chapter, character and setting")


def restore_copy(context, origin, project, path):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    copy = data["nativeCopy"]
    page = context.new_page()
    panel = open_panel(page, origin)
    panel.locator("#toLibrary").click()
    upload_once(panel, path)
    expect(panel.locator("#libName")).to_have_text(data["title"])
    verify_evidence(panel, data)
    base = origin + "/api/projects/" + project
    request = context.request
    summary = request.get(base + "/book/summary").json()["summary"]
    assert summary["structure"] == "volumes" and not summary.get("incomplete")
    assert [c["path"] for c in summary["chapters"]] == [f["path"] for f in copy["files"]]
    for index, file in enumerate(copy["files"], 1):
        response = request.get(base + "/files/file", params={"path": file["path"]})
        assert response.json()["content"] == file["content"], f"Native copy changed chapter {index}"
    actual = request.get(base + "/book/lore/items").json()["items"]
    assert lore_content(actual) == lore_content(copy["items"])
    print("Verified a fresh project recovered the native edits from a single exported JSON")


@contextmanager
def isolated_project(pw, args, root, model):
    root.mkdir()
    with denova(args.denova_dir.resolve(), root, model.server_port) as (origin, env):
        with pw.chromium.launch(executable_path=shutil.which("chromium"), env=env) as browser:
            context = browser.new_context(locale="zh-CN", viewport={"width": 1366, "height": 1000})
            context.route("**/*", lambda route: route.continue_()
                          if urlsplit(route.request.url).hostname == "127.0.0.1" else route.abort())
            project = install(context.request, origin, args.zip, structure="volumes")
            yield context, origin, project


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--denova-dir", type=Path, required=True)
    parser.add_argument("--zip", type=Path, required=True)
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--require-native-export", action="store_true")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, offline_model() as model, sync_playwright() as pw:
        path = args.workspace or Path(tmp) / "fixture.json"
        if args.workspace is None:
            path.write_text(json.dumps(sample(), ensure_ascii=False), encoding="utf-8")
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        destination = Path(tmp) / "native-copy.json"
        with isolated_project(pw, args, Path(tmp) / "first", model) as host:
            exercise(*host, data, path.resolve(), args.workspace is not None, destination)
        if args.require_native_export:
            assert destination.is_file(), "This build did not expose native export"
        if destination.is_file():
            with isolated_project(pw, args, Path(tmp) / "second", model) as host:
                restore_copy(*host, destination)
        assert not model.checks, "Native import contacted the model"
    print("PASS: Serial Studio restored native chapters and Lore in one import")


if __name__ == "__main__":
    main()
