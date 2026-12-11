import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { expect, test } from "vitest";
import type { PanelServer } from "../service/standalonePanel.cjs";
import { StandaloneTailscaleSection } from "./StandaloneTailscale";

// Hammer S6b finding 7: the standalone panel's copy path (design §4.9, §7.4) and the B2 notice.
// No Serve switch here (owner decision 6).

const render = (node: JSX.Element) => new JSDOM(renderToStaticMarkup(node)).window.document;

test("before an address: the command from the real viewer port and 443; run, paste and save, then start; no --bg", () => {
  const doc = render(<StandaloneTailscaleSection value="" saved="" port={41533} disabled={false} onChange={() => {}} onCopy={() => {}} />);
  expect(doc.querySelector('[data-testid="setupCommand"]')?.textContent).toBe("tailscale serve --https=443 --set-path=/ http://127.0.0.1:41533");
  const text = doc.body.textContent || "";
  // Hammer S6b-2 1: settings are saved only while stopped here, so the command comes first.
  expect(text).toContain("Run this in Terminal and keep the window open:");
  expect(text).toContain("Paste the https://….ts.net address it prints above, save, then start the server.");
  expect(text).not.toContain("Start the server, then");
  // Jelly S6b-3 1: the paste instruction once, and the order run (command), paste (field), save.
  expect(text.split("Paste the https://").length).toBe(2);
  const order = ["Run this in Terminal", "tailscale serve --https=443", "HTTPS-ADDRESS-FIELD", "Paste the https://"];
  const marked = (doc.querySelector('[data-testid="httpsAddressSection"]')!.innerHTML).replace(/<input[^>]*aria-label="HTTPS address"[^>]*>/, "HTTPS-ADDRESS-FIELD");
  const positions = order.map((needle) => marked.indexOf(needle));
  expect(positions.every((position) => position >= 0)).toBe(true);
  expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  expect(text).not.toMatch(/--bg/);
  expect(doc.querySelector('[aria-label="HTTPS address"]')).not.toBeNull();
});

test("with a saved address on 8443: its port in the command and the keep-open text", () => {
  const doc = render(<StandaloneTailscaleSection value="https://studio-mac.tail1234.ts.net:8443" saved="https://studio-mac.tail1234.ts.net:8443" port={41600} disabled onChange={() => {}} onCopy={() => {}} />);
  expect(doc.querySelector('[data-testid="setupCommand"]')?.textContent).toBe("tailscale serve --https=8443 --set-path=/ http://127.0.0.1:41600");
  expect(doc.body.textContent).toContain("Keep the Terminal window open while your devices connect. To stop, press Control-C.");
});

test("a held server in the standalone panel: the banner with its three actions, no Tailscale switch and no built-in HTTPS row", async () => {
  // The panel's API module reads the launch token from the page's address when it loads.
  Object.assign(globalThis, { location: { hash: "", pathname: "/" }, sessionStorage: { getItem: () => null, setItem: () => {} }, history: { replaceState: () => {} } });
  const { StandaloneServerStatus } = await import("./StandaloneSettings");
  const server: PanelServer = {
    index: 0, state: "stopped", error: "", url: "", port: 41533, authEnabled: true, httpsEnabled: true, publicNetwork: true,
    legacyHttps: { value: true, held: true, notice: "removed" }, libraries: [{ name: "Photos", status: "ok" }],
  };
  const doc = render(<StandaloneServerStatus server={server} pending={null} busy={false} onPower={() => {}} onSwitch={() => {}} onLegacyHttps={() => {}} />);
  expect(doc.querySelector('[data-testid="bannerB1"]')?.textContent).toContain("This server used built-in HTTPS, which was removed.");
  const buttons = Array.from(doc.querySelectorAll('[data-testid="bannerB1"] button')).map((button) => button.textContent);
  expect(buttons).toEqual(["Set up Tailscale", "Use without encryption…", "Close"]);
  expect(doc.querySelector('input[aria-label="Tailscale"]')).toBeNull();
  expect(doc.body.textContent).not.toContain("Built-in HTTPS (being removed)");
});
