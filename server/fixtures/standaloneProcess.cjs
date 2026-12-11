// A separate process running the standalone server through its command-line entry (runStandalone
// with real arguments), for the cross-process epoch tests (server/externalRoute.test.ts). Reports
// the panel URL over IPC when it has one, and stops when told to.
const [standalonePath, panelAssets, ...argv] = process.argv.slice(2);
const { runStandalone } = require(standalonePath);

runStandalone(argv, { log: () => {}, lanAddresses: [], panelAssets }).then((running) => {
  process.on("message", (message) => {
    if (message?.type !== "stop") return;
    running.stop().finally(() => process.exit(0));
  });
  process.send({ type: "ready", panelUrl: running.panelUrl || "" });
}, (error) => {
  process.send({ type: "error", error: error instanceof Error ? error.message : String(error) });
  process.exit(1);
});
