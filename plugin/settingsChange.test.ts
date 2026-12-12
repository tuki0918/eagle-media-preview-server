import { describe, expect, test } from "vitest";
import { connectionModeChange, publicNetworkOn, serverRestartSettingsChanged, settingsPayloadChanged } from "./settingsChange";

const baseSettings = {
  authEnabled: false,
  authUsers: [{ username: "eagle", passwordHash: "", role: "viewer" }],
  autoStart: false,
  host: "127.0.0.1",
  port: 41532,
  sessionDurationDays: 7,
};

describe("settingsChange", () => {
  test("persists and restarts for custom domain changes including removal", () => {
    expect(settingsPayloadChanged(baseSettings, { customDomain: "" })).toBe(false);
    expect(serverRestartSettingsChanged(baseSettings, { customDomain: "" })).toBe(false);
    expect(settingsPayloadChanged(baseSettings, { customDomain: "dummy.local" })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { customDomain: "dummy.local" })).toBe(true);
    const configured = { ...baseSettings, customDomain: "dummy.local" };
    expect(settingsPayloadChanged(configured, { customDomain: "" })).toBe(true);
    expect(serverRestartSettingsChanged(configured, { customDomain: "" })).toBe(true);
    expect(serverRestartSettingsChanged(configured, { customDomain: "other.local" })).toBe(true);
    expect(serverRestartSettingsChanged(configured, { customDomain: "dummy.local" })).toBe(false);
  });

  test("persists and restarts for shared library changes", () => {
    const library = { name: "Work", path: "/Users/me/Work.library" };
    expect(settingsPayloadChanged(baseSettings, { libraryProtectionEnabled: false, sharedLibraries: [] })).toBe(false);
    expect(settingsPayloadChanged(baseSettings, { libraryProtectionEnabled: true })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { libraryProtectionEnabled: true })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { sharedLibraries: [library] })).toBe(true);
    const configured = { ...baseSettings, libraryProtectionEnabled: true, sharedLibraries: [library] };
    expect(serverRestartSettingsChanged(configured, { sharedLibraries: [library] })).toBe(false);
    expect(serverRestartSettingsChanged(configured, { sharedLibraries: [] })).toBe(true);
  });

  test("persists and restarts when trusting X-Forwarded-For changes", () => {
    expect(settingsPayloadChanged(baseSettings, { trustForwardedFor: false })).toBe(false);
    expect(settingsPayloadChanged(baseSettings, { trustForwardedFor: true })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { trustForwardedFor: true })).toBe(true);
    expect(serverRestartSettingsChanged({ ...baseSettings, trustForwardedFor: true }, { trustForwardedFor: false })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { uploadMaxSizeMB: 5120 })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { uploadTimeoutMinutes: 120 })).toBe(true);
  });

  test("persists and restarts when the experimental sort is turned on or off", () => {
    expect(settingsPayloadChanged(baseSettings, { experimentalSort: false })).toBe(false);
    expect(settingsPayloadChanged(baseSettings, { experimentalSort: true })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { experimentalSort: true })).toBe(true);
    expect(serverRestartSettingsChanged({ ...baseSettings, experimentalSort: true }, { experimentalSort: false })).toBe(true);
    expect(serverRestartSettingsChanged({ ...baseSettings, experimentalSort: true }, { experimentalSort: true })).toBe(false);
  });

  test("treats auto start as a persisted setting that does not restart the server", () => {
    expect(settingsPayloadChanged(baseSettings, { autoStart: true })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { autoStart: true })).toBe(false);
  });

  test("requires a restart for listener and session settings", () => {
    expect(serverRestartSettingsChanged(baseSettings, { host: "0.0.0.0" })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { port: 41533 })).toBe(true);
    expect(serverRestartSettingsChanged(baseSettings, { sessionDurationDays: 14 })).toBe(true);
  });

  test("ignores auth user edits while password protection stays disabled", () => {
    expect(serverRestartSettingsChanged(baseSettings, {
      authUsers: [{ username: "new-user", passwordHash: "", role: "viewer" }],
    })).toBe(false);
  });

  test("requires a restart for enabled auth users and password updates", () => {
    const current = {
      ...baseSettings,
      authEnabled: true,
      authUsers: [{ username: "eagle", passwordHash: "old", role: "viewer" }],
    };

    expect(serverRestartSettingsChanged(current, {
      authUsers: [{ username: "eagle", passwordHash: "old", role: "editor" }],
    })).toBe(true);
    expect(serverRestartSettingsChanged(current, { userPasswords: { eagle: "secret123" } })).toBe(true);
  });
});

test("the served Tailscale address restarts the server: off and on with a saved address do, an address saved while off and a patch without the fields don't", () => {
  const address = "https://studio-mac.tail1234.ts.net";
  const on = { host: "127.0.0.1", port: 41532, externalUrl: address };
  expect(serverRestartSettingsChanged(on, { tailscaleEnabled: false })).toBe(true);
  expect(serverRestartSettingsChanged({ ...on, tailscaleEnabled: false }, { tailscaleEnabled: true })).toBe(true);
  expect(serverRestartSettingsChanged({ ...on, tailscaleEnabled: false }, { externalUrl: "https://other.tail1234.ts.net" })).toBe(false);
  expect(serverRestartSettingsChanged(on, { tailscaleEnabled: true })).toBe(false);
  expect(serverRestartSettingsChanged(on, { externalUrl: undefined, tailscaleEnabled: undefined })).toBe(false);
  expect(serverRestartSettingsChanged({ host: "127.0.0.1", port: 41532, externalUrl: "" }, { tailscaleEnabled: true })).toBe(false);
});

test("a save writes the stored address and switch even when the address they serve is the same: on or off with no address, an address saved while off", () => {
  const local = { host: "127.0.0.1", port: 41532, externalUrl: "" };
  expect(settingsPayloadChanged(local, { ...local, tailscaleEnabled: true })).toBe(true);
  expect(settingsPayloadChanged({ ...local, tailscaleEnabled: true }, { ...local, tailscaleEnabled: false })).toBe(true);
  expect(settingsPayloadChanged({ ...local, tailscaleEnabled: false }, { ...local, externalUrl: "https://studio-mac.tail1234.ts.net" })).toBe(true);
  // Nothing stored changes: no write. An absent switch with no address reads as off.
  expect(settingsPayloadChanged(local, { ...local, tailscaleEnabled: false })).toBe(false);
  expect(settingsPayloadChanged({ ...local, tailscaleEnabled: true }, { ...local, tailscaleEnabled: undefined })).toBe(false);
  // The restart decision still follows the served address.
  expect(serverRestartSettingsChanged(local, { tailscaleEnabled: true })).toBe(false);
});

test("every mode change from every stored state saves both modes and the bind, never both on, and never the address", () => {
  const address = "https://studio-mac.tail1234.ts.net";
  for (const tailscaleEnabled of [true, false, undefined]) {
    for (const host of ["127.0.0.1", "localhost", "::1", "0.0.0.0", "::", "192.168.1.20", "[fe80::1]"]) {
      for (const externalUrl of [address, ""]) {
        const current = { host, externalUrl, ...(tailscaleEnabled === undefined ? {} : { tailscaleEnabled }) };
        const tailscale = tailscaleEnabled ?? externalUrl !== "";
        const publicNetwork = publicNetworkOn(host);
        for (const mode of ["tailscale", "publicNetwork"] as const) {
          for (const checked of [true, false]) {
            const name = JSON.stringify({ current, mode, checked });
            const change = connectionModeChange(current, mode, checked);
            expect(Object.keys(change.patch).sort(), name).toEqual(["host", "tailscaleEnabled"]);
            expect(change.patch.tailscaleEnabled && publicNetworkOn(change.patch.host), name).toBe(false);
            expect(mode === "tailscale" ? change.patch.tailscaleEnabled : publicNetworkOn(change.patch.host), name).toBe(checked);
            // Off from Public Network is this computer, whichever bind it had.
            if (mode === "publicNetwork" && !checked && publicNetwork) expect(change.patch.host, name).toBe("127.0.0.1");
            // The other mode is turned off only by turning this one on, and asked about first.
            const otherWasOn = mode === "tailscale" ? publicNetwork : tailscale;
            expect(change.turnsOff, name).toBe(checked && otherWasOn ? (mode === "tailscale" ? "publicNetwork" : "tailscale") : null);
            if (!checked) expect(mode === "tailscale" ? publicNetworkOn(change.patch.host) : change.patch.tailscaleEnabled, name).toBe(otherWasOn);
            expect(change.stopForwarding, name).toBe(tailscale && !change.patch.tailscaleEnabled);
          }
        }
      }
    }
  }
});

test("Public Network is any bind but this computer, as the status switch shows it", () => {
  for (const host of [undefined, "", " ", "127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]"]) expect(publicNetworkOn(host), String(host)).toBe(false);
  for (const host of ["0.0.0.0", "::", "[::]", "192.168.1.20", "10.0.0.5", "fe80::1", "studio-mac.local", "127.0.0.256", "127.1"]) expect(publicNetworkOn(host), host).toBe(true);
});
