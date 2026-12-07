import os
import argparse
import time
import urllib.request
import ctypes
from ctypes import wintypes

parser = argparse.ArgumentParser()
parser.add_argument("--base-url", default=os.environ.get("SUMOER_E2E_BASE_URL"))
parser.add_argument("--app-pid", type=int, default=os.environ.get("SUMOER_E2E_APP_PID"))
arguments = parser.parse_args()
if not arguments.base_url or not arguments.app_pid:
    parser.error("请通过参数或环境变量提供 base URL 和 Electron 主进程 PID")

BASE_URL = arguments.base_url.rstrip("/")
APP_PID = int(arguments.app_pid)


def health():
    with urllib.request.urlopen(urllib.request.Request(f"{BASE_URL}/api/health", headers={"X-Sumoer-Access": os.environ.get("SUMOER_E2E_ACCESS_TOKEN", "")}), timeout=5) as response:
        return response.status, response.read()


window_handles = []


@ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
def collect_window(hwnd, _lparam):
    process_id = wintypes.DWORD()
    ctypes.windll.user32.GetWindowThreadProcessId(hwnd, ctypes.byref(process_id))
    if process_id.value == APP_PID:
        window_handles.append(hwnd)
    return True


ctypes.windll.user32.EnumWindows(collect_window, 0)
if not window_handles:
    raise AssertionError(f"没有找到 Electron 主进程 {APP_PID} 的顶层窗口")
for handle in window_handles:
    ctypes.windll.user32.PostMessageW(handle, 0x0010, 0, 0)

deadline = time.time() + 10
last_error = None
while time.time() < deadline:
    try:
        status, body = health()
        if status == 200 and b'"ok":true' in body:
            print("e2e-tray-close-ok")
            break
    except Exception as error:
        last_error = error
    time.sleep(0.25)
else:
    raise AssertionError(f"关闭窗口后核心服务没有继续运行：{last_error}")
