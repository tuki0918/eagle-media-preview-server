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

export type ConnectionMode = "tailscale" | "publicNetwork";

export interface ConnectionModeChange {
  /** Both modes and the bind, saved as one update; the address is never part of it, so it stays. */
  patch: { tailscaleEnabled: boolean; host: string };
  /** The other mode, which this change turns off (the panel asks first). */
  turnsOff: ConnectionMode | null;
  /** Tailscale was on and is now off: the panel reminds to stop the command it showed. */
  stopForwarding: boolean;
}

/**
 * Tailscale and Public Network are exclusive. Turning one on turns the other off in the same update:
 * Tailscale on listens on this computer only, Public Network on turns Tailscale off. Turning one off
 * leaves the other as it is. The switch counts, also before an address is saved. Both the plugin and
 * the standalone panel's server save their mode switches through this.
 */
export function connectionModeChange(current: { host?: unknown; tailscaleEnabled?: unknown; externalUrl?: unknown }, mode: ConnectionMode, checked: boolean): ConnectionModeChange {
  const tailscale = switchOn(current);
  const host = String(current.host || "127.0.0.1").trim() || "127.0.0.1";
  const publicNetwork = publicNetworkOn(host);
  let patch: ConnectionModeChange["patch"];
  let turnsOff: ConnectionMode | null = null;
  if (mode === "tailscale") {
    patch = checked ? { tailscaleEnabled: true, host: "127.0.0.1" } : { tailscaleEnabled: false, host };
    if (checked && publicNetwork) turnsOff = "publicNetwork";
  } else {
    patch = checked ? { tailscaleEnabled: false, host: "0.0.0.0" } : { tailscaleEnabled: tailscale, host: publicNetwork ? "127.0.0.1" : host };
    if (checked && tailscale) turnsOff = "tailscale";
  }
  return { patch, turnsOff, stopForwarding: tailscale && !patch.tailscaleEnabled };
}

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const LOOPBACK_IPV4 = new RegExp(`^127\\.${OCTET}\\.${OCTET}\\.${OCTET}$`);

/**
 * Public Network on: the server listens on anything but this computer (0.0.0.0, ::, a LAN address).
 * The one reading for the status switches, the mode change, the settings write check and the
 * standalone loopback checks. A missing host is this computer (127.0.0.1).
 */
export function publicNetworkOn(host: unknown) {
  const value = String(host ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase() || "127.0.0.1";
  return !(value === "localhost" || value === "::1" || LOOPBACK_IPV4.test(value));
}

/** Tailscale on with a Public Network bind: no mode change makes this; only a file edited by hand. */
export function modesConflict(settings: { host?: unknown; tailscaleEnabled?: unknown; externalUrl?: unknown }) {
  return switchOn(settings) && publicNetworkOn(settings.host);
}

export const MODES_CONFLICT_MESSAGE = "Tailscale and Public Network can't be on together. Turn one of them off with its switch: Public Network in Server Status, or Tailscale in Settings.";

/** Tailscale on as saved: the switch, or for a file saved before it existed, a saved address. */
export function tailscaleSwitchOn(settings: { externalUrl?: unknown; tailscaleEnabled?: unknown }) {
  return switchOn(settings);
}
