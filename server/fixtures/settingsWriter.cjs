// A separate process that writes a settings file through the real settings store, for the lock
// tests (server/settingsLock.test.ts). Driven over IPC; it can stop while holding the lock, just
// before or just after it replaces the file, until told to continue.
const [runtimePath, filePath] = process.argv.slice(2);
const { createSettingsStore } = require(runtimePath);

let pauseAt = null;
let resume = null;
function checkpoint(stage) {
  if (stage !== pauseAt) return Promise.resolve();
  return new Promise((resolve) => {
    resume = resolve;
    process.send({ type: "paused", stage });
  });
}

const store = createSettingsStore({
  filePath,
  checkpoints: { beforeRename: () => checkpoint("before-rename"), afterRename: () => checkpoint("after-rename") },
});

const reply = (id, body) => process.send({ id, ...body });

process.on("message", async (message) => {
  if (message.type === "continue") {
    const run = resume;
    resume = null;
    pauseAt = null;
    run?.();
    return;
  }
  pauseAt = message.pause || null;
  try {
    if (message.type === "save") {
      const settings = await store.save(message.input);
      reply(message.id, { ok: true, settings });
    } else if (message.type === "load") {
      reply(message.id, { ok: true, settings: await store.load() });
    } else if (message.type === "update") {
      // Like the panel: refused when the file changed since the form was read.
      const { settings } = await store.update((current) => {
        if (message.revision && current.revision !== message.revision) throw new Error("Settings changed on disk. Reload settings and try again.");
        return message.input;
      }, async () => null);
      reply(message.id, { ok: true, settings });
    } else if (message.type === "read") {
      const current = await store.read();
      reply(message.id, { ok: true, revision: current.revision, settings: current.settings });
    }
  } catch (error) {
    reply(message.id, { ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});

process.send({ type: "ready" });
