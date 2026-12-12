import { createServer, type Socket } from "node:net";

// Vitest global setup: the Eagle API the tests' viewers fall back to (EAGLE_BASE_URL) is this
// listener of the test run's own, never Eagle's default localhost:41595 on this Mac. It answers as
// an Eagle that isn't running: each connection is closed at once, so a request fails to reach it.
export default async function setup() {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.EAGLE_BASE_URL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}
