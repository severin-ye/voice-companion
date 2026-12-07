function wireTrayLifecycle({ app, window, tray }) {
  let quitting = false;

  const showWindow = () => {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  };

  const quitApplication = () => {
    quitting = true;
    app.quit();
  };

  app.on("before-quit", () => {
    quitting = true;
  });
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  tray.on("click", showWindow);

  return { showWindow, quitApplication };
}

module.exports = { wireTrayLifecycle };
