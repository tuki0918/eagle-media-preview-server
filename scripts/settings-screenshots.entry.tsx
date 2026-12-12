// The page scripts/settings-screenshots.mjs captures: the real settings form with sample data.
// Only for those screenshots; it never ships with the plugin.
import { createRoot } from "react-dom/client";
import { SettingsForm } from "../plugin/components/SettingsForm";
import { TailscaleTab } from "../plugin/components/TailscaleSettings";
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
  libraryProtectionEnabled: true,
  // Advanced Sort is shown off, its default.
  experimentalSort: false,
  port: 41532,
  sessionDurationDays: 7,
  sharedLibraries,
};
const noop = () => {};
// Tailscale on with a saved address: the field and the reminder with Show command.
const origin = "https://studio-mac.tail1234.ts.net";
const root = document.getElementById("root")!;
const tab = (new URLSearchParams(location.search).get("tab") || "general") as SettingsTab;
// A library only shows Online while the server runs, and a running server locks the settings. The
// Tailscale tab shows the running state with the switch on and the address saved.
const serverRunning = tab === "libraries" || tab === "tailscale";

createRoot(root).render(
  <SettingsForm
    authEnabled
    authUsers={authUsers}
    busy={false}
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
        port={41532}
        servePort={443}
        firstRun={false}
        tailscaleOn
        mode={{ checked: true, disabled: false, onChange: noop }}
        address={{ value: origin, saved: origin, disabled: false, onChange: noop, onSave: noop }}
        onCopyCommand={noop}
        onOpenLink={noop}
      />
    )}
    userPasswords={{}}
    onAddAuthUser={noop}
    onCustomDomainChange={noop}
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
