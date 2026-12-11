// The page scripts/settings-screenshots.mjs captures: the real settings form with sample data.
// Only for those screenshots; it never ships with the plugin.
import { createRoot } from "react-dom/client";
import { SettingsForm } from "../plugin/components/SettingsForm";
import { TailscaleTab } from "../plugin/components/TailscaleSettings";
import type { View } from "../plugin/service/tailscaleForwarding.cjs";
import type { AuthUser, LibraryList, PluginSettings, SettingsTab } from "../plugin/types";

const authUsers: AuthUser[] = [
  { passwordHash: "sample", role: "admin", username: "admin" },
  { passwordHash: "sample", role: "viewer", username: "guest@example.com" },
];
const sharedLibraries = [
  { name: "MY", path: "/Users/xxx/MY.library" },
  { access: "selected" as const, name: "ICON", path: "/Users/xxx/ICON.library", users: ["guest@example.com"] },
];
const libraries: LibraryList = {
  current: sharedLibraries[1],
  items: [
    { ...sharedLibraries[0], current: false, id: "my", shared: true },
    { ...sharedLibraries[1], current: true, id: "icon", shared: true },
    { current: false, id: "test", name: "TEST", path: "/Users/xxx/TEST.library", shared: false },
  ],
};
const settings: PluginSettings = {
  httpsCertPath: "/Users/xxx/127.0.0.1+2.pem",
  httpsKeyPath: "/Users/xxx/127.0.0.1+2-key.pem",
  libraryProtectionEnabled: true,
  // Advanced Sort is shown off, its default.
  experimentalSort: false,
  port: 41532,
  sessionDurationDays: 7,
  sharedLibraries,
};
const noop = () => {};
// Tailscale mode on this Mac's address, with forwarding on (the read-only sample of a verified read).
const origin = "https://studio-mac.tail1234.ts.net";
const turnOff = { action: "turn_off", confirm: null, scope: "configured", bound: { profileId: "p", nodeId: "n", host: "studio-mac.tail1234.ts.net", servePort: 443, state: "on", targetPort: 41532, viewerPort: null, etag: "" } };
const tailscaleView = {
  available: true,
  identity: { profileId: "p", nodeId: "n", dnsName: "studio-mac.tail1234.ts.net", origin },
  build: null,
  address: { host: "studio-mac.tail1234.ts.net", servePort: 443, origin },
  addressMatches: true,
  httpsReady: true,
  addressSet: true,
  forwarding: { code: "on", style: "normal", servePort: 443, targetPort: 41532, listener: null, offers: [turnOff] },
  alsoForwarded: [],
  check: null,
  commands: { serve: "tailscale serve --https=443 --set-path=/ http://127.0.0.1:41532", status: "tailscale serve status --json", handMadeOff: "", appStoreCli: null },
} as unknown as View;
const root = document.getElementById("root")!;
const tab = (new URLSearchParams(location.search).get("tab") || "connection") as SettingsTab;
// A library only shows Online while the server runs, and a running server locks the settings. The
// Tailscale tab shows the running, forwarding-on state, with Check connection (review s6d-2 finding 4).
const serverRunning = tab === "libraries" || tab === "tailscale";

createRoot(root).render(
  <SettingsForm
    authEnabled
    authUsers={authUsers}
    busy={false}
    httpsEnabled
    libraries={libraries}
    message=""
    messageIsError={false}
    passwordDraftRevision={0}
    passwordVisibleByIndex={{}}
    serverRunning={serverRunning}
    settings={settings}
    settingsExpanded
    settingsInputDisabled={serverRunning}
    settingsTab={tab}
    tailscaleTab={(
      <TailscaleTab
        view={tailscaleView}
        port={41532}
        servePort={443}
        endpointOrigin={origin}
        busy={false}
        copyPath={false}
        showCommands={false}
        firstRun={false}
        tailscaleOn
        mode={{ checked: true, disabled: false, onChange: noop }}
        showAddress={false}
        check={{ disabled: false, onClick: noop }}
        address={{ value: origin, saved: origin, disabled: serverRunning, running: serverRunning, suggestion: "", onChange: noop, onSave: noop, onUseSuggestion: noop }}
        deviceAddresses={{ checked: false, disabled: serverRunning, onChange: noop }}
        onButton={noop}
        onCopyCommand={noop}
        onOpenLink={noop}
      />
    )}
    userPasswords={{}}
    onAddAuthUser={noop}
    onChooseHttpsFile={noop}
    onCustomDomainChange={noop}
    onHttpsCertPathChange={noop}
    onHttpsKeyPathChange={noop}
    onLibraryProtectionChange={noop}
    onLibrarySharedChange={noop}
    onLibraryUsersChange={noop}
    onSwitchLibrary={noop}
    onPortChange={noop}
    onExperimentalSortChange={noop}
    onReloadLibraries={noop}
    onRemoveAuthUser={noop}
    onSaveSettings={noop}
    onSessionDurationDaysChange={noop}
    onSettingsExpandedChange={noop}
    onSettingsTabChange={noop}
    onSignOutAll={noop}
    onTogglePasswordVisible={noop}
    onUpdateAuthUser={noop}
    onUserPasswordDraftChange={noop}
  />,
);

// The capture script reads this to size the window to the form.
void document.fonts.ready.then(() => {
  requestAnimationFrame(() => {
    document.documentElement.dataset.captureHeight = String(Math.ceil(root.getBoundingClientRect().height));
  });
});
