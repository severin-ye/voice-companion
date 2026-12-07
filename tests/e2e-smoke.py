from pathlib import Path
import os
from playwright.sync_api import sync_playwright

RUNTIME_RELAY = Path(__file__).parents[1] / "release" / "runtime-url.txt"
BASE_URL = os.environ.get("SUMOER_E2E_BASE_URL") or (RUNTIME_RELAY.read_text(encoding="utf-8-sig").strip() if RUNTIME_RELAY.exists() else "http://127.0.0.1:8787")
ACCESS_TOKEN = os.environ.get("SUMOER_E2E_ACCESS_TOKEN", "")
PAIR_URL = BASE_URL + ("/#access=" + ACCESS_TOKEN if ACCESS_TOKEN else "")
OUT_DIR = Path(os.environ.get("SUMOER_E2E_OUT_DIR", str(Path(__file__).parents[1] / ".runtime" / "ui-evidence")))
OUT_DIR.mkdir(parents=True, exist_ok=True)


def assert_no_horizontal_overflow(page):
    overflow = page.evaluate("document.documentElement.scrollWidth > document.documentElement.clientWidth")
    assert not overflow, "页面存在横向溢出"


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(headless=True, channel=os.environ.get("SUMOER_E2E_BROWSER_CHANNEL", "msedge"))

    desktop = browser.new_page(viewport={"width": 1440, "height": 1000})
    desktop_errors = []
    desktop.on("console", lambda msg: desktop_errors.append(msg.text) if msg.type == "error" else None)
    pending_requests = set()
    desktop.on("request", lambda req: pending_requests.add(req.url.split("#")[0]))
    desktop.on("requestfinished", lambda req: pending_requests.discard(req.url.split("#")[0]))
    desktop.on("requestfailed", lambda req: pending_requests.discard(req.url.split("#")[0]))
    desktop.goto(PAIR_URL)
    try:
        desktop.wait_for_load_state("networkidle")
    except Exception:
        print("pending requests:", sorted(pending_requests))
        print("service state:", desktop.locator(".service-pill").inner_text())
        print("browser errors:", desktop_errors)
        raise
    cue_diagnostics = desktop.evaluate("""async () => {
      const context = new AudioContext();
      const results = [];
      for (const name of ['ready', 'end', 'search-quick', 'search-deep']) {
        const response = await fetch(`/voice-cues/${name}.wav`, { cache: 'no-store' });
        const bytes = await response.arrayBuffer();
        const decoded = await context.decodeAudioData(bytes.slice(0));
        results.push({ name, status: response.status, contentType: response.headers.get('content-type'), bytes: bytes.byteLength, duration: decoded.duration });
      }
      await context.close();
      return results;
    }""")
    assert all(cue["status"] == 200 for cue in cue_diagnostics), f"提示音 HTTP 资源不可达: {cue_diagnostics}"
    assert all(cue["bytes"] > 10000 and cue["duration"] > 0 for cue in cue_diagnostics), f"提示音无法由 Chromium AudioContext 解码: {cue_diagnostics}"
    desktop.get_by_role("heading", name="今晚还没有通话").wait_for()
    assert desktop.locator(".service-pill").is_visible()
    assert desktop.get_by_role("button", name="静音").count() == 0
    assert desktop.locator(".call-actions button").count() == 2
    assert_no_horizontal_overflow(desktop)

    desktop.get_by_role("button", name="设置").click()
    desktop.get_by_role("heading", name="设置与连接").wait_for()
    assert desktop.get_by_text("DeepSeek 4.1 Flash", exact=True).is_visible()
    assert desktop.locator("select option[value='mimo']").count() == 0
    assert desktop.get_by_text("语音识别和朗读继续使用豆包", exact=False).is_visible()
    assert desktop.get_by_text("设置与连接").is_visible()
    desktop.get_by_role("button", name="编辑人设").click()
    desktop.locator(".persona-card").first.wait_for()
    assert desktop.locator(".persona-card").count() >= 14
    first_title = desktop.locator(".persona-card-title").first.inner_text()
    assert desktop.locator(".persona-card-edit").first.inner_text() == "编辑"
    desktop.locator(".persona-card-edit").first.click()
    persona_editor = desktop.locator(".persona-card-editor textarea")
    persona_editor.wait_for()
    assert desktop.locator(".persona-card-edit").first.get_attribute("aria-expanded") == "true"
    assert len(persona_editor.input_value()) > 20
    desktop.get_by_role("button", name="下移卡片").first.click()
    assert desktop.locator(".persona-card-title").first.inner_text() != first_title
    assert desktop.get_by_text("原始交接文件不会被改动").is_visible()
    desktop.get_by_role("button", name="取消").click()
    desktop.get_by_role("button", name="记忆").click()
    desktop.get_by_role("heading", name="助手记住的事情").wait_for()
    assert desktop.get_by_role("button", name="导入记忆").is_visible()
    desktop.get_by_role("button", name="导入记忆").click()
    desktop.get_by_placeholder("例如：以后一直叫我用户。我睡前更喜欢安静陪伴，不要主动找新话题。").wait_for()
    desktop.locator(".memory-import-panel").get_by_role("button", name="取消").click()
    if desktop.locator(".memory-card").count():
        assert desktop.locator(".memory-card h3").first.is_visible()
        assert desktop.locator(".memory-markdown").first.is_visible()
        assert desktop.locator(".memory-card-meta time").first.is_visible()
        desktop.locator(".memory-revisions summary").first.click()
        desktop.locator(".memory-revision-list article").first.wait_for()
        assert desktop.locator(".memory-revision-list article").first.is_visible()
    desktop.screenshot(path=OUT_DIR / "sumoer-memory-cards.png", full_page=True)
    desktop.get_by_role("button", name="旧话").click()
    desktop.get_by_role("heading", name="完整对话").wait_for()
    desktop.wait_for_timeout(100)
    assert desktop.evaluate(
        "document.querySelector('.history-end').getBoundingClientRect().bottom <= window.innerHeight + 2"
    ), "进入旧话时没有自动定位到最新原话"
    latest_history = desktop.evaluate(
        "fetch('/api/history?limit=1').then(response => response.json()).then(result => result.turns.at(-1)?.content)"
    )
    if latest_history:
        assert desktop.locator(".history-list article").last.locator("p").inner_text() == latest_history
    else:
        assert desktop.locator(".history-list article").count() == 0
    desktop.screenshot(path=OUT_DIR / "sumoer-desktop.png", full_page=True)
    assert not desktop_errors, f"桌面页面控制台错误: {desktop_errors}"

    mobile = browser.new_page(viewport={"width": 390, "height": 844}, device_scale_factor=2)
    mobile_errors = []
    mobile.on("console", lambda msg: mobile_errors.append(msg.text) if msg.type == "error" else None)
    mobile.goto(PAIR_URL)
    mobile.wait_for_load_state("networkidle")
    mobile.get_by_role("heading", name="今晚还没有通话").wait_for()
    assert mobile.get_by_role("navigation", name="主导航").is_visible()
    assert_no_horizontal_overflow(mobile)
    mobile.get_by_role("button", name="设置").click()
    mobile.get_by_role("button", name="编辑人设").click()
    mobile.locator(".persona-card").first.wait_for()
    mobile.locator(".persona-card-edit").first.click()
    mobile.locator(".persona-card-editor textarea").wait_for()
    assert mobile.locator(".persona-card-editor textarea").is_visible()
    assert_no_horizontal_overflow(mobile)
    mobile.screenshot(path=OUT_DIR / "sumoer-mobile.png", full_page=True)
    assert not mobile_errors, f"手机页面控制台错误: {mobile_errors}"

    browser.close()

print("e2e-smoke-ok")
