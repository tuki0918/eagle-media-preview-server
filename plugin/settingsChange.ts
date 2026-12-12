export interface ServerRestartSettings {
  customDomain?: unknown;
  externalUrl?: unknown;
  tailscaleEnabled?: unknown;
  authEnabled?: unknown;
  authUsers?: unknown;
  autoStart?: unknown;
  host?: unknown;
  libraryProtectionEnabled?: unknown;
  port?: unknown;
  sessionDurationDays?: unknown;
  sharedLibraries?: unknown;
  trustForwardedFor?: unknown;
  experimentalSort?: unknown;
  uploadMaxSizeMB?: unknown;
  uploadTimeoutMinutes?: unknown;
}

export type SettingsPatch = Record<string, unknown>;

export function settingsPayloadChanged(current: ServerRestartSettings | undefined, nextSettings: SettingsPatch) {
  if (!current) return true;
  if (Boolean(nextSettings.autoStart ?? current.autoStart) !== Boolean(current.autoStart)) return true;
  // The stored address and switch, not only the address they serve: with no address both switch
  // positions serve none, and an address saved while off serves none either, but each is a write.
  const next = merged(current, nextSettings);
  if (storedAddress(next.externalUrl) !== storedAddress(current.externalUrl)) return true;
  if (switchOn(next) !== switchOn(current)) return true;
  return serverSettingsChanged(current, nextSettings);
}

export function serverSettingsChanged(current: ServerRestartSettings, nextSettings: SettingsPatch) {
  if (librarySettingsChanged(current, nextSettings)) return true;
  if (servedAddress(merged(current, nextSettings)) !== servedAddress(current)) return true;
  if ((nextSettings.customDomain ?? current.customDomain ?? "") !== (current.customDomain ?? "")) return true;
  if ((nextSettings.host ?? current.host) !== current.host) return true;
  if (Number(nextSettings.port ?? current.port) !== Number(current.port)) return true;
  if (Number(nextSettings.sessionDurationDays ?? current.sessionDurationDays ?? 7) !== Number(current.sessionDurationDays ?? 7)) return true;
  if (uploadSettingsChanged(current, nextSettings)) return true;
  if (Boolean(nextSettings.trustForwardedFor ?? current.trustForwardedFor) !== Boolean(current.trustForwardedFor)) return true;
  if (Boolean(nextSettings.experimentalSort ?? current.experimentalSort) !== Boolean(current.experimentalSort)) return true;
  if (Boolean(nextSettings.authEnabled ?? current.authEnabled) !== Boolean(current.authEnabled)) return true;
  if (JSON.stringify(nextSettings.authUsers ?? current.authUsers ?? []) !== JSON.stringify(current.authUsers ?? [])) return true;
  return false;
}

export function serverRestartSettingsChanged(current: ServerRestartSettings, nextSettings: SettingsPatch) {
  if (librarySettingsChanged(current, nextSettings)) return true;
  if (servedAddress(merged(current, nextSettings)) !== servedAddress(current)) return true;
  if ((nextSettings.customDomain ?? current.customDomain ?? "") !== (current.customDomain ?? "")) return true;
  const currentAuthEnabled = Boolean(current.authEnabled);
  const nextAuthEnabled = Boolean(nextSettings.authEnabled ?? current.authEnabled);
  if ((nextSettings.host ?? current.host) !== current.host) return true;
  if (Number(nextSettings.port ?? current.port) !== Number(current.port)) return true;
  if (Number(nextSettings.sessionDurationDays ?? current.sessionDurationDays ?? 7) !== Number(current.sessionDurationDays ?? 7)) return true;
  if (uploadSettingsChanged(current, nextSettings)) return true;
  if (Boolean(nextSettings.trustForwardedFor ?? current.trustForwardedFor) !== Boolean(current.trustForwardedFor)) return true;
  if (Boolean(nextSettings.experimentalSort ?? current.experimentalSort) !== Boolean(current.experimentalSort)) return true;
  if (nextAuthEnabled !== currentAuthEnabled) return true;
  if (!currentAuthEnabled && !nextAuthEnabled) return false;
  if (hasPasswordUpdates(nextSettings.userPasswords)) return true;
  if (JSON.stringify(nextSettings.authUsers ?? current.authUsers ?? []) !== JSON.stringify(current.authUsers ?? [])) return true;
  return false;
}

// The shared-library list is read when the server starts, so changing it needs a restart.
function librarySettingsChanged(current: ServerRestartSettings, nextSettings: SettingsPatch) {
  if (Boolean(nextSettings.libraryProtectionEnabled ?? current.libraryProtectionEnabled) !== Boolean(current.libraryProtectionEnabled)) return true;
  return JSON.stringify(nextSettings.sharedLibraries ?? current.sharedLibraries ?? []) !== JSON.stringify(current.sharedLibraries ?? []);
}

function uploadSettingsChanged(current: ServerRestartSettings, nextSettings: SettingsPatch) {
  return (["uploadMaxSizeMB", "uploadTimeoutMinutes"] as const)
    .some((key) => (nextSettings[key] ?? current[key]) !== current[key]);
}

function hasPasswordUpdates(value: unknown) {
  return Boolean(value && typeof value === "object" && Object.keys(value).length);
}

// A field the patch leaves undefined keeps its current value, as `??` does for the other fields.
function merged(current: ServerRestartSettings, nextSettings: SettingsPatch) {
  return { externalUrl: nextSettings.externalUrl ?? current.externalUrl, tailscaleEnabled: nextSettings.tailscaleEnabled ?? current.tailscaleEnabled };
}

// The address a server answers on: the saved one while Tailscale is on (an older file without the
// switch: on when an address is saved), none while it is off. As externalUrl.cts servedExternalUrl.
function servedAddress(settings: { externalUrl?: unknown; tailscaleEnabled?: unknown }) {
  return switchOn(settings) ? storedAddress(settings.externalUrl) : "";
}

function storedAddress(value: unknown) {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
}

function switchOn(settings: { externalUrl?: unknown; tailscaleEnabled?: unknown }) {
  return typeof settings.tailscaleEnabled === "boolean" ? settings.tailscaleEnabled : storedAddress(settings.externalUrl).replace(/^ +| +$/g, "") !== "";
}
