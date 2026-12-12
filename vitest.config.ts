import { defineConfig } from "vitest/config";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Keeps tests out of the real access logs and temporary files.
const testTmpDir = join(tmpdir(), "eagle-media-preview-server-tests");
mkdirSync(testTmpDir, { recursive: true });

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve("src"),
    },
  },
  test: {
    env: { TEMP: testTmpDir, TMP: testTmpDir, TMPDIR: testTmpDir, EAGLE_MEDIA_PREVIEW_LOG_DIR: join(testTmpDir, "logs") },
    environment: "node",
    // A fake Eagle API endpoint for the viewers that read through Eagle (see the file).
    globalSetup: ["server/fixtures/fakeEagle.ts"],
    globals: true,
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "public/**/*.test.ts",
      "plugin/**/*.test.ts",
      "plugin/**/*.test.tsx",
      "server/**/*.test.ts",
    ],
  },
});
