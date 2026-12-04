import { act } from "react";
import type { Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { EagleItem } from "../types";
import type { ItemTextField } from "./PreviewInfo";

const toasts = vi.hoisted(() => ({ showErrorToast: vi.fn(), showSuccessToast: vi.fn() }));
vi.mock("../toasts", () => toasts);

let dom: JSDOM;
let root: Root | undefined;
let container: HTMLElement;
// Loaded once the DOM globals exist, so React sets up its event handling for a browser.
let PreviewDetailsPanel: typeof import("./PreviewInfo").PreviewDetailsPanel;

beforeEach(async () => {
  dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost/" });
  for (const name of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement"] as const) {
    vi.stubGlobal(name, name === "window" ? dom.window : dom.window[name]);
  }
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  ({ PreviewDetailsPanel } = await import("./PreviewInfo"));
  const { createRoot } = await import("react-dom/client");
  container = dom.window.document.querySelector<HTMLElement>("#root")!;
  root = createRoot(container);
});

afterEach(async () => {
  try {
    await act(async () => root?.unmount());
  } finally {
    root = undefined;
    toasts.showErrorToast.mockReset();
    toasts.showSuccessToast.mockReset();
    vi.unstubAllGlobals();
    dom.window.close();
  }
});

function panel(item: EagleItem, onSaveItemText?: (item: EagleItem, field: ItemTextField, value: string) => Promise<string>, canEditMetadata = true) {
  return (
    <PreviewDetailsPanel
      canEditMetadata={canEditMetadata}
      item={item}
      folders={[]}
      detailRows={[]}
      onTagSuggestions={() => []}
      onFolderSuggestions={() => []}
      onSaveMetadata={async (_item, patch) => patch}
      onSaveItemText={onSaveItemText}
    />
  );
}

async function render(element: JSX.Element) {
  await act(async () => root?.render(element));
}

function button(label: string) {
  const found = Array.from(container.querySelectorAll("button")).find((entry) => entry.textContent === label || entry.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

async function click(element: HTMLElement) {
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof dom.window.HTMLTextAreaElement ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, value);
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

test("viewers without write access see annotation and URL as read-only, and nothing when both are empty", () => {
  const readOnly = renderToStaticMarkup(panel({ id: "a", annotation: "A note", url: "https://example.com/page" }, async () => "", false));
  expect(readOnly).toContain("A note");
  expect(readOnly).toContain('href="https://example.com/page"');
  expect(readOnly).not.toContain("Edit note");
  expect(readOnly).not.toContain("Edit source URL");

  const empty = renderToStaticMarkup(panel({ id: "a" }, async () => "", false));
  expect(empty).not.toContain("Notes");
  expect(empty).not.toContain("Add note");
  expect(empty).not.toContain("Add source URL");

  // Without a save handler (the standalone server, say) the panel stays read-only too.
  const noHandler = renderToStaticMarkup(panel({ id: "a", annotation: "A note" }, undefined, true));
  expect(noHandler).not.toContain("Edit note");
});

test("a non-http URL from Eagle is shown as text, not a link", () => {
  // `https:example.org` parses as absolute without a base, but an HTTPS page reads it as a relative link.
  for (const url of ["javascript:alert(1)", "javascript://example.com/%0Aalert(1)", "data://text/html,hi", "file:///etc/hosts", "https:example.org"]) {
    const html = renderToStaticMarkup(panel({ id: "a", url }, undefined, false));
    expect(html).toContain(url);
    expect(html).not.toContain("href=");
  }
});

test("a link uses the parsed absolute URL", () => {
  const html = renderToStaticMarkup(panel({ id: "a", url: "HTTPS://Example.com" }, undefined, false));
  expect(html).toContain('href="https://example.com/"');
  expect(html).toContain('target="_blank"');
});

test("an app link such as eagle:// opens in its app, without a new tab", () => {
  const html = renderToStaticMarkup(panel({ id: "a", url: "eagle://item/ABC123" }, undefined, false));
  expect(html).toContain('href="eagle://item/ABC123"');
  expect(html).toContain(">eagle://item/ABC123<");
  expect(html).not.toContain("target=");
});

test("editors can save an app link", async () => {
  const saves: Array<[string, string]> = [];
  await render(panel({ id: "a" }, async (item, field, value) => {
    saves.push([field, value]);
    item[field] = value;
    return value;
  }));
  await click(button("Add source URL"));
  await type(container.querySelector<HTMLInputElement>('input[name="url"]')!, "eagle://item/ABC123");
  await click(button("Save"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(saves).toEqual([["url", "eagle://item/ABC123"]]);
  expect(container.querySelector<HTMLAnchorElement>("a.preview-item-url")?.getAttribute("href")).toBe("eagle://item/ABC123");
});

test("editors can add a note to an item that has none", async () => {
  const saves: Array<[string, string]> = [];
  await render(panel({ id: "a" }, async (item, field, value) => {
    saves.push([field, value]);
    item[field] = value;
    return value;
  }));

  expect(container.textContent).toContain("Add source URL");
  await click(button("Add note"));
  const textarea = container.querySelector("textarea")!;
  expect(dom.window.document.activeElement).toBe(textarea);
  await type(textarea, "  First line\nSecond line  ");
  await click(button("Save"));

  expect(saves).toEqual([["annotation", "First line\nSecond line"]]);
  expect(container.querySelector("textarea")).toBeNull();
  expect(container.querySelector(".preview-item-annotation")?.textContent).toBe("First line\nSecond line");
  expect(toasts.showSuccessToast).toHaveBeenCalledWith("Notes saved", { description: "The note was updated." });
});

test("editors change a URL, with validation before saving", async () => {
  const saves: Array<[string, string]> = [];
  await render(panel({ id: "a", url: "https://old.example.com/" }, async (item, field, value) => {
    saves.push([field, value]);
    item[field] = value;
    return value;
  }));

  await click(button("Edit source URL"));
  const input = container.querySelector<HTMLInputElement>('input[name="url"]')!;
  expect(input.value).toBe("https://old.example.com/");
  await type(input, "example.com");
  await click(button("Save"));
  expect(saves).toEqual([]);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("eagle://");
  expect(input.getAttribute("aria-invalid")).toBe("true");

  await type(input, "https:example.org");
  await click(button("Save"));
  expect(saves).toEqual([]);
  expect(container.querySelector('[role="alert"]')).not.toBeNull();

  await type(input, "https://new.example.com/page");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => {
    input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(saves).toEqual([["url", "https://new.example.com/page"]]);
  expect(container.querySelector<HTMLAnchorElement>("a.preview-item-url")?.href).toBe("https://new.example.com/page");
});

test("saving an empty value clears the field", async () => {
  const saves: Array<[string, string]> = [];
  await render(panel({ id: "a", annotation: "Old note", url: "https://example.com/" }, async (item, field, value) => {
    saves.push([field, value]);
    item[field] = value;
    return value;
  }));

  await click(button("Edit source URL"));
  await type(container.querySelector<HTMLInputElement>('input[name="url"]')!, "   ");
  await click(button("Save"));

  expect(saves).toEqual([["url", ""]]);
  expect(button("Add source URL")).toBeTruthy();
  expect(container.textContent).toContain("Old note");
  expect(toasts.showSuccessToast).toHaveBeenCalledWith("Source saved", { description: "The source URL was cleared." });
});

test("cancel and Escape leave the value unchanged, and an unchanged value is not saved", async () => {
  const onSave = vi.fn(async (item: EagleItem, field: ItemTextField, value: string) => {
    item[field] = value;
    return value;
  });
  await render(panel({ id: "a", annotation: "Keep me" }, onSave));

  await click(button("Edit note"));
  await type(container.querySelector("textarea")!, "Changed");
  await click(button("Cancel"));
  expect(container.querySelector("textarea")).toBeNull();
  expect(container.textContent).toContain("Keep me");

  await click(button("Edit note"));
  const textarea = container.querySelector("textarea")!;
  expect(textarea.value).toBe("Keep me");
  const escape = new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Escape" });
  await act(async () => {
    textarea.dispatchEvent(escape);
  });
  expect(container.querySelector("textarea")).toBeNull();

  await click(button("Edit note"));
  await click(button("Save"));
  expect(onSave).not.toHaveBeenCalled();
  expect(container.querySelector("textarea")).toBeNull();
});

test("a failed save keeps the form open with the draft and shows an error", async () => {
  await render(panel({ id: "a", annotation: "Old" }, async () => {
    throw new Error("Eagle is not answering");
  }));

  await click(button("Edit note"));
  await type(container.querySelector("textarea")!, "New");
  await click(button("Save"));

  expect(toasts.showErrorToast).toHaveBeenCalledWith("Unable to save note", { description: "Eagle is not answering" });
  expect(container.querySelector("textarea")?.value).toBe("New");
  expect(container.querySelector("textarea")?.disabled).toBe(false);
});

test("a save that finishes after leaving and coming back to the item shows the saved value", async () => {
  const itemA: EagleItem = { id: "a", annotation: "Old" };
  const itemB: EagleItem = { id: "b", annotation: "Other" };
  let finishSave: () => void = () => {};
  const onSave = async (item: EagleItem, field: ItemTextField, value: string) => {
    await new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    item[field] = value;
    return value;
  };
  // Keyed by item like PreviewInfoDetails, so moving to another item mounts a new editor.
  const show = (item: EagleItem) => render(<div key={String(item.id)}>{panel(item, onSave)}</div>);

  await show(itemA);
  await click(button("Edit note"));
  await type(container.querySelector("textarea")!, "New");
  await click(button("Save"));
  await show(itemB);
  await show(itemA);
  expect(container.querySelector(".preview-item-annotation")?.textContent).toBe("Old");

  await act(async () => {
    finishSave();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // The app re-renders the current preview once the save lands, as renderPreviewDetails does.
  await show(itemA);
  expect(container.querySelector(".preview-item-annotation")?.textContent).toBe("New");
});
