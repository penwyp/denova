"""Exercise a packaged plugin in Denova WebUI 0.9.0 with Python Playwright and Chromium.

python3 test/host_smoke.py --denova-dir /path/to/extracted/denova --zip /path/to/plugin.zip
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

BOOK = "雨夜小站"
SOURCE = "阿青在站台上捡到一枚蓝色的纽扣。"
GOAL = "让她发现纽扣的主人。"
REPLIES = ["那是站长的纽扣。", "她抬起头，老邮差的衣袖上只剩一截蓝线。"]
VARIANT = "隔壁传来一声轻咳。"


class Model(BaseHTTPRequestHandler):
    """Record only checks on the prompt. Return one distinct completion per run."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = json.dumps(request["messages"], ensure_ascii=False)
        index = len(self.server.checks)
        self.server.checks.append(
            SOURCE in prompt and GOAL in prompt and REPLIES[0] not in prompt and VARIANT not in prompt
        )
        if index >= len(REPLIES) or not request.get("stream"):
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta in ({"role": "assistant"}, {"content": REPLIES[index]}, {}):
            chunk = {
                "id": f"chatcmpl-{index}", "object": "chat.completion.chunk",
                "model": request["model"], "created": int(time.time()),
                "choices": [{"index": 0, "delta": delta, "finish_reason": None if delta else "stop"}],
            }
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")


@contextmanager
def offline_model():
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.checks = []
        worker = threading.Thread(target=server.serve_forever)
        worker.start()
        try:
            yield server
        finally:
            server.shutdown()
            worker.join()


@contextmanager
def denova(package, root, model_port):
    # Never load the caller's home, environment credentials or startup config.
    data = root / "data"
    data.mkdir()
    (root / "config.toml").write_text('skills_dir = "./skills"\n', encoding="utf-8")
    (data / "config.toml").write_text(f"""
language = "zh-CN"
update_check_enabled = false
llm_input_log_enabled = false
model_max_retries = 1
[[model_endpoints]]
id = "local"
provider = "openai-compatible"
protocol = "openai-chat-completions"
base_url = "http://127.0.0.1:{model_port}/v1"
[[model_profiles]]
id = "local"
name = "Offline"
endpoint_id = "local"
model = "smoke"
[agent_models.default]
profile_id = "local"
""", encoding="utf-8")
    env = {
        "PATH": os.defpath, "HOME": str(root), "XDG_CONFIG_HOME": str(root / "config"),
        "DENOVA_DIR": str(data), "DENOVA_SKILLS_DIR": str(package / "skills"),
        "DENOVA_WEB_DIR": str(package / "web"), "NO_PROXY": "localhost,127.0.0.1",
        "HTTP_PROXY": f"http://127.0.0.1:{model_port}", "HTTPS_PROXY": f"http://127.0.0.1:{model_port}",
    }
    executable = package / ("denova.exe" if os.name == "nt" else "denova")
    command = [executable, "--port=0", "--no-open", "--dev-mode"]
    # Port zero lets the kernel bind an available loopback port atomically.
    startup = root / "startup.txt"
    with startup.open("wb") as log, subprocess.Popen(
        command, cwd=root, env=env, stdout=log, stderr=log, stdin=subprocess.DEVNULL,
    ) as host:
        try:
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline and host.poll() is None:
                match = re.search(rb"Backend: http://localhost:(\d+)", startup.read_bytes())
                if match:
                    yield "http://127.0.0.1:" + match[1].decode(), env
                    return
                time.sleep(0.1)
            raise RuntimeError(f"Denova failed to start (exit code {host.poll()})")
        finally:
            host.terminate()
            try:
                host.wait(timeout=5)
            except subprocess.TimeoutExpired:
                host.kill()


def install(request, origin, archive, structure="chapters"):
    def post(path, data, content_type="application/json"):
        response = request.post(origin + path, headers={"Origin": origin, "Content-Type": content_type}, data=data)
        if not response.ok:
            raise RuntimeError(f"POST {path} failed with HTTP {response.status}")
        return response.json()

    packages = "/api/platform/manage/packages/"
    candidate = post(packages + "preview", archive.read_bytes(), "application/zip")
    manifest = candidate["manifest"]
    permissions = manifest["permissions"]
    grants = permissions["required"] + permissions["optional"]
    allowed = {"assets.read", "assets.write", "project.content.read", "project.content.write",
               "library.read", "library.write", "agents.run"}
    if manifest["id"] != "penwyp.serial-studio" or set(grants) != allowed:
        raise ValueError("Unexpected plugin or permissions")
    post(packages + "install", {"candidateId": candidate["candidateId"], "grants": grants})
    return post("/api/books/create", {"title": BOOK, "author": "测试", "structure": structure})["project_id"]


def open_panel(page, origin):
    page.goto(origin)
    page.get_by_role("button", name="资源中心", exact=True).click()
    page.get_by_role("button", name="插件与游戏", exact=True).click()
    page.get_by_role("button").filter(has_text="连载工坊", visible=True).first.click()
    page.get_by_role("button", name="打开插件", exact=True).click()
    dialog = page.get_by_role("dialog", name="项目插件", exact=True)
    dialog.get_by_role("combobox", name="项目", exact=True).click()
    page.get_by_role("option", name=BOOK, exact=True).click()
    dialog.get_by_role("combobox", name="模型", exact=True).click()
    page.get_by_role("option", name="Offline", exact=True).click()
    dialog.get_by_role("button", name="打开连载工坊", exact=True).click()
    panel = page.frame_locator('iframe[title="插件界面"]')
    expect(panel.locator("#notice")).to_have_text("已连接当前项目", timeout=15_000)
    return panel


def check_restored_draft(page, panel):
    page.set_viewport_size({"width": 390, "height": 844})
    panel.locator("#toWrite").click()
    panel.locator("#resume").click()
    expect(panel.locator("#body")).to_have_value(SOURCE)
    expect(panel.locator("#goal")).to_have_value(GOAL)
    expect(panel.locator("#result")).to_have_value(REPLIES[1])
    variant = panel.locator("#alternatives button").filter(has_text=VARIANT)
    expect(variant).to_be_visible()
    width, content = panel.locator("html").evaluate("el => [el.clientWidth, el.scrollWidth]")
    assert 0 < width <= 390 and content <= width, f"Narrow panel dimensions: {width}, {content}"

    panel.locator("#discard").click()
    variant.click()
    expect(panel.locator("#result")).to_have_value(VARIANT)
    expect(panel.locator("#accept")).to_be_enabled()
    panel.locator("#discard").click()
    panel.locator("#goal").fill("让她先去问站长。")
    variant.click()
    expect(panel.locator("#result")).to_have_value(VARIANT)
    expect(panel.locator("#accept")).to_be_disabled()
    expect(panel.locator("#body")).to_have_value(SOURCE)
    print("Verified draft recovery and stale alternatives at narrow width")


def exercise(page, origin, checks):
    panel = open_panel(page, origin)
    body = panel.locator("#body")
    candidate = panel.locator("#result")
    panel.locator("#title").fill("第一章 蓝色的纽扣")
    body.fill(SOURCE)
    panel.locator("#resetTail").click()
    expect(panel.locator("#tail")).to_have_value(SOURCE)
    panel.locator("#goal").fill(GOAL)
    assert not checks, "Editing called the model"

    def generate(reply):
        panel.locator("#generate").click()
        expect(candidate).to_have_value(reply, timeout=15_000)
        expect(panel.locator("#accept")).to_be_enabled()
        expect(body).to_have_value(SOURCE)

    generate(REPLIES[0])
    panel.locator("#discard").click()
    expect(candidate).to_have_value("")
    expect(body).to_have_value(SOURCE)
    candidate.fill(VARIANT)
    panel.locator("#alt").click()
    expect(candidate).to_have_value("")
    generate(REPLIES[1])
    panel.locator("#saveDraft").click()
    expect(panel.locator("#resume")).to_be_enabled()
    panel.locator("#accept").click()
    accepted = SOURCE + "\n\n" + REPLIES[1]
    expect(body).to_have_value(accepted)
    panel.locator("#undo").click()
    expect(body).to_have_value(SOURCE)
    expect(candidate).to_have_value(REPLIES[1])
    expect(panel.locator("#alternatives")).to_contain_text(VARIANT)
    panel.locator("#accept").click()
    expect(body).to_have_value(accepted)
    candidate.fill("邮差把手藏到了身后。")
    expect(panel.locator("#undo")).to_be_disabled()
    panel.locator("#discard").click()
    expect(body).to_have_value(accepted)
    print("Verified local model, discard, acceptance and undo with alternatives")

    panel.locator("#toArchive").click()
    expect(panel.locator("#submission")).to_have_text(accepted)
    note = "下一章再交代车票的来历。"
    panel.locator("#note").fill(note)
    panel.locator("#saveEdition").click()
    panel.locator("#yes").click()
    expect(panel.locator("#verified")).to_have_text(accepted)
    expect(panel.locator("#handoff")).to_have_text(note)
    panel.locator("#toReader").click()
    expect(panel.locator("#readerText")).to_have_text("尚无已发布的主线章节。")

    panel.locator("#toArchive").click()
    panel.locator("#editions button").first.click()
    expect(panel.locator("#verified")).to_have_text(accepted)
    panel.locator("#publish").click()
    panel.locator("#yes").click()
    expect(panel.locator("#editions button")).to_contain_text("已发布")
    panel.locator("#toReader").click()
    expect(panel.locator("#readerText")).to_have_text(accepted)
    # A fresh page must get the published body from the host without the private note.
    context = page.context
    page.close()
    fresh_page = context.new_page()
    reopened = open_panel(fresh_page, origin)
    reopened.locator("#toReader").click()
    expect(reopened.locator("#readerText")).to_have_text(accepted)
    check_restored_draft(fresh_page, reopened)
    reopened.locator("#toOutline").click()
    reopened.locator("#file").set_input_files({
        "name": "sample.txt", "mimeType": "text/plain", "buffer": "第一章 岸边\n潮水涨了。".encode(),
    })
    reopened.locator("#yes").click()
    expect(reopened.locator("#estimate")).to_contain_text("1 / 1 章")
    reopened.locator("#starts").fill("27")
    fresh_page.locator('iframe[title="插件界面"]').evaluate(
        'el => el.contentWindow.postMessage({type:"denova:appearance",locale:"en-US",theme:"light"}, "*")')
    expect(reopened.locator("#estimate")).to_contain_text("1 / 1 chapters")
    expect(reopened.locator("#plan")).to_contain_text("岸边")
    expect(reopened.locator("#starts")).to_have_value("27")
    expect(reopened.locator("html")).to_have_attribute("data-theme", "light")
    assert checks == [True, True], "Incorrect request count, missing brief or leaked unused text"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--denova-dir", type=Path, required=True)
    parser.add_argument("--zip", type=Path, required=True)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp, offline_model() as model, sync_playwright() as pw:
        with denova(args.denova_dir.resolve(), Path(tmp), model.server_port) as (origin, env):
            with pw.chromium.launch(executable_path=shutil.which("chromium"), env=env) as browser:
                context = browser.new_context(locale="zh-CN", viewport={"width": 1366, "height": 1000})
                context.route("**/*", lambda route: route.continue_()
                              if urlsplit(route.request.url).hostname == "127.0.0.1" else route.abort())
                install(context.request, origin, args.zip)
                print("Installed plugin ZIP in a temporary Denova project")
                context.set_default_timeout(15_000)
                exercise(context.new_page(), origin, model.checks)
    print("PASS: Serial Studio archived the accepted text and reopened the local reader preview")


if __name__ == "__main__":
    main()
