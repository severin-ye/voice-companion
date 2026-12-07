import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);

class FakeWindow extends EventEmitter {
  hide = vi.fn();
  show = vi.fn();
  focus = vi.fn();
  restore = vi.fn();
  isMinimized = vi.fn(() => false);
}

class FakeApp extends EventEmitter {
  quit = vi.fn();
}

describe("desktop tray lifecycle", () => {
  it("hides the window instead of quitting when the user closes it", () => {
    const { wireTrayLifecycle } = require("../desktop/tray-lifecycle.cjs") as {
      wireTrayLifecycle: (options: { app: FakeApp; window: FakeWindow; tray: EventEmitter }) => { quitApplication: () => void };
    };
    const app = new FakeApp();
    const window = new FakeWindow();
    const tray = new EventEmitter();
    const event = { preventDefault: vi.fn() };

    wireTrayLifecycle({ app, window, tray });
    window.emit("close", event);

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(window.hide).toHaveBeenCalledOnce();
    expect(app.quit).not.toHaveBeenCalled();
  });

  it("restores and focuses the hidden window from the tray", () => {
    const { wireTrayLifecycle } = require("../desktop/tray-lifecycle.cjs");
    const app = new FakeApp();
    const window = new FakeWindow();
    window.isMinimized.mockReturnValue(true);
    const tray = new EventEmitter();

    wireTrayLifecycle({ app, window, tray });
    tray.emit("click");

    expect(window.restore).toHaveBeenCalledOnce();
    expect(window.show).toHaveBeenCalledOnce();
    expect(window.focus).toHaveBeenCalledOnce();
  });

  it("allows the window to close only after an explicit application quit", () => {
    const { wireTrayLifecycle } = require("../desktop/tray-lifecycle.cjs");
    const app = new FakeApp();
    const window = new FakeWindow();
    const tray = new EventEmitter();
    const controller = wireTrayLifecycle({ app, window, tray });
    const event = { preventDefault: vi.fn() };

    controller.quitApplication();
    window.emit("close", event);

    expect(app.quit).toHaveBeenCalledOnce();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(window.hide).not.toHaveBeenCalled();
  });
});
