const { createServer } = require("node:net");

function tryPort(port) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const selected = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(selected));
    });
  });
}

async function reserveLoopbackPort(preferred = 8787, allowFallback = true) {
  try {
    return await tryPort(preferred);
  } catch (error) {
    if (error?.code !== "EADDRINUSE" || !allowFallback) throw error;
    return tryPort(0);
  }
}

module.exports = { reserveLoopbackPort };
