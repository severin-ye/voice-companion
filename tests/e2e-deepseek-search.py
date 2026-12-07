"""Real browser acceptance; only an explicitly identified isolated packaged instance."""
from pathlib import Path
from urllib.parse import urlparse
from urllib.request import Request, urlopen
import json
import os
import sys

from playwright.sync_api import sync_playwright, expect

runtime_path = Path(sys.argv[1]).resolve()
runtime = json.loads(runtime_path.read_text(encoding="utf-8-sig"))
base = runtime["serviceUrl"].rstrip("/")
assert runtime["runtimeMode"] == "isolated-test" and runtime["state"] == "ready"
assert urlparse(base).hostname == "127.0.0.1"
with urlopen(Request(base + "/api/health", headers={"X-Sumoer-Access": runtime["accessToken"]}), timeout=10) as response:
    health = json.load(response)
assert health["instanceToken"] == runtime["instanceToken"]
assert health["instance"]["dataIdentity"] == runtime["dataIdentity"]
assert health["runtime"]["providers"]["deepseekModel"] == "deepseek-flash"
assert health["runtime"]["providers"]["mimoAvailable"] is False
assert health["speech"]["configured"] and health["memory"]["available"]

evidence_dir = runtime_path.parent / "browser-evidence"
evidence_dir.mkdir(exist_ok=True)
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.environ.get("SUMOER_E2E_BROWSER_CHANNEL", "msedge"))
    page = browser.new_page(viewport={"width": 1440, "height": 1000})
    page.goto(base + "/#access=" + runtime["accessToken"])
    page.wait_for_load_state("networkidle")
    page.get_by_role("button", name="设置", exact=True).click()
    expect(page.get_by_text("DeepSeek 4.1 Flash", exact=True)).to_be_visible()
    assert page.locator("select option[value='mimo']").count() == 0
    page.screenshot(path=str(evidence_dir / "deepseek-settings.png"), full_page=True)
    page.get_by_role("button", name="通话", exact=True).click()
    query = "请搜索 DeepSeek 官方 2026 年 10 月 17 日公告，告诉我 4.1 Flash 的 API 模型名。"
    page.get_by_placeholder("也可以先打字告诉墨儿……").fill(query)
    with page.expect_response(lambda response: response.url.endswith("/api/chat/stream") and response.request.method == "POST", timeout=90000) as pending:
        page.get_by_role("button", name="发送", exact=True).click()
    response = pending.value
    assert response.status == 200
    events = [json.loads(line) for line in response.text().splitlines() if line.strip()]
    errors = [event for event in events if event["type"] == "error"]
    assert not errors, "browser chat returned an error"
    done = next(event for event in events if event["type"] == "done")
    assert done["provider"] == "deepseek"
    assert done["search"]["retrievalProvider"] == "deepseek" and done["search"]["toolUsage"] > 0
    assert not done["search"].get("failure")
    assert "deepseek-flash" in done["text"].lower()
    assert "<tool_call>" not in done["text"]
    expect(page.locator(".message.assistant").last.locator(".message-sources a").first).to_be_visible(timeout=10000)
    receipt = {"status": "passed", "runtimeMode": "isolated-test", "provider": done["provider"],
               "retrievalProvider": done["search"]["retrievalProvider"], "searches": done["search"]["toolUsage"],
               "pages": done["search"]["pageUsage"], "sourceCount": len(done["sources"]), "textChars": len(done["text"]),
               "sources": done["sources"], "model": "deepseek-flash"}
    (evidence_dir / "acceptance.json").write_text(json.dumps(receipt, ensure_ascii=False, indent=2), encoding="utf-8")
    browser.close()
print("packaged-browser-deepseek-search-ok")
