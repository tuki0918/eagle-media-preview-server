// @vitest-environment jsdom
// "Search in": a single choice that stays visible once its menu closes, on the trigger at every width
// and as a scope in the results header; choosing in the (portaled) menu leaves the search panel open.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SEARCH_IN_SYNTAX_NOTE, SearchFieldsMenu } from "./SearchFieldsMenu";
import { SearchControls } from "./SearchControls";
import { ViewerShellLayout } from "./ViewerShellLayout";
import { setSearchControlsState, type SearchControlsState } from "../searchControlsState";
import { getSearchField, setSearchField } from "../searchFieldsState";
import { setViewerShellActions, type ViewerShellActions } from "../shellActions";
import { ResultStateView } from "./ResultState";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setSearchField(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openMenu() {
  const trigger = container.querySelector<HTMLButtonElement>("#searchFieldsButton")!;
  // Let a previous close finish first: Radix returns focus to the trigger in a setTimeout(0), and if
  // that runs after the reopen, the focus counts as outside the new menu and dismisses it (flaky on CI).
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  const menu = document.querySelector<HTMLElement>("#searchFieldsMenu");
  expect(menu).not.toBeNull();
  return menu!;
}

test("the trigger names the choice at every width", async () => {
  await act(async () => root.render(<SearchFieldsMenu field="annotation" />));
  const trigger = container.querySelector<HTMLButtonElement>("#searchFieldsButton")!;
  const label = trigger.querySelector(":scope > span.truncate")!;
  expect(label.textContent).toBe("Note");
  expect(label.className).not.toMatch(/hidden/);
  expect(trigger.getAttribute("aria-label")).toBe("Search in: Note");
  expect(trigger.title).toBe("Search in: Note");
});

test("a single-select menu of All fields, Name, Note and URL, with the syntax note, marked as a filter menu", async () => {
  await act(async () => root.render(<SearchFieldsMenu field={null} />));
  const menu = await openMenu();
  const options = [...menu.querySelectorAll<HTMLElement>("[data-search-field]")];
  expect(options.map((item) => item.dataset.searchField)).toEqual(["all", "name", "annotation", "url"]);
  expect(options.map((item) => item.textContent)).toEqual(["All fields", "Name", "Note", "URL"]);
  expect(options.every((item) => item.getAttribute("role") === "menuitemradio")).toBe(true);
  expect(options[0].getAttribute("aria-checked")).toBe("true");
  expect(menu.textContent).toContain(SEARCH_IN_SYNTAX_NOTE);
  // The viewer's outside-click handler leaves the panel open for anything inside [data-filter-menu].
  expect(options[2].closest("[data-filter-menu]")).not.toBeNull();
});

test("choosing an option saves it, and All fields clears it", async () => {
  await act(async () => root.render(<SearchFieldsMenu />));
  let menu = await openMenu();
  await act(async () => menu.querySelector<HTMLElement>('[data-search-field="url"]')!.click());
  expect(getSearchField()).toBe("url");
  expect(container.querySelector("#searchFieldsButton > span.truncate")!.textContent).toBe("URL");
  menu = await openMenu();
  expect(menu.querySelector('[data-search-field="url"]')!.getAttribute("aria-checked")).toBe("true");
  await act(async () => menu.querySelector<HTMLElement>('[data-search-field="all"]')!.click());
  expect(getSearchField()).toBeNull();
});

test("a limited trigger is only a darker fill on the normal border (no dot); All fields is plain", async () => {
  await act(async () => root.render(<SearchFieldsMenu field="name" />));
  let trigger = container.querySelector<HTMLButtonElement>("#searchFieldsButton")!;
  const classes = trigger.className.split(/\s+/);
  expect(classes).toContain("border-input");
  expect(classes).toContain("bg-muted");
  expect(classes.some((name) => name.includes("primary"))).toBe(false);
  expect(trigger.querySelector(".rounded-full")).toBeNull();

  await act(async () => root.render(<SearchFieldsMenu field={null} />));
  trigger = container.querySelector<HTMLButtonElement>("#searchFieldsButton")!;
  expect(trigger.className.split(/\s+/)).not.toContain("bg-muted");
});

function controls(overrides: Partial<SearchControlsState>) {
  setSearchControlsState({
    allFoldersTotal: 0,
    filtersOpen: false,
    folders: [],
    hasActiveFilters: true,
    hasResettableFilters: true,
    searchQuery: "zebra",
    section: "items",
    selectedExt: "",
    selectedFolderId: "",
    selectedLimit: 50,
    selectedRating: "",
    selectedSmartFolderId: "",
    smartFolders: [],
    searchFieldsAvailable: true,
    listSearchField: null,
    ...overrides,
  });
}

test("the search row offers the menu only when the server has Search in, and disables it in smart folders", async () => {
  controls({ filtersOpen: true, searchFieldsAvailable: false });
  await act(async () => root.render(<TooltipProvider><SearchControls /></TooltipProvider>));
  expect(container.querySelector("#searchFieldsButton")).toBeNull();
  await act(async () => controls({ filtersOpen: true, searchFieldsAvailable: true }));
  expect(container.querySelector<HTMLButtonElement>("#searchFieldsButton")!.disabled).toBe(false);
  await act(async () => controls({ filtersOpen: true, searchFieldsAvailable: true, selectedSmartFolderId: "s1" }));
  expect(container.querySelector<HTMLButtonElement>("#searchFieldsButton")!.disabled).toBe(true);
});

test("the results header shows the applied field with the search panel closed, and nothing for All fields or tags", async () => {
  controls({ listSearchField: "annotation" });
  await act(async () => root.render(<TooltipProvider><ViewerShellLayout hidden={false} /></TooltipProvider>));
  const scope = container.querySelector<HTMLElement>("#appliedSearchScope")!;
  expect(scope.textContent).toBe("in Note");
  expect(scope.getAttribute("aria-label")).toBe("Search in: Note");
  expect(container.querySelector("#toggleFiltersButton")!.getAttribute("aria-label")).toContain('"zebra" in Note');

  await act(async () => controls({ listSearchField: null }));
  expect(container.querySelector("#appliedSearchScope")).toBeNull();
  await act(async () => controls({ listSearchField: "name", section: "tags" }));
  expect(container.querySelector("#appliedSearchScope")).toBeNull();
});

// Both buttons run the viewer's resetFilters (Reset filters through the shell actions, Clear filters as
// the empty state's onClearFilters); viewerApp.test checks that it returns Search in to All fields in one reload.
test("Reset filters and Clear filters both run the viewer's reset", async () => {
  const resetFilters = vi.fn();
  setViewerShellActions(new Proxy({}, { get: (_, key) => (key === "resetFilters" ? resetFilters : key === "uploadError" ? () => false : () => {}) }) as ViewerShellActions);
  controls({ filtersOpen: true, listSearchField: "name" });
  await act(async () => root.render(<TooltipProvider><ViewerShellLayout hidden={false} /></TooltipProvider>));
  const reset = container.querySelector<HTMLButtonElement>('#resetFiltersButton[aria-label="Reset filters"]')!;
  expect(reset.disabled).toBe(false);
  await act(async () => reset.click());
  expect(resetFilters).toHaveBeenCalledTimes(1);

  const onClearFilters = vi.fn();
  await act(async () => root.render(<ResultStateView kind="empty" hasActiveFilters hasClearableFilters filterLabels={['"zebra" in Name']} onClearFilters={onClearFilters} />));
  const clear = [...container.querySelectorAll("button")].find((button) => button.textContent === "Clear filters")!;
  await act(async () => clear.click());
  expect(onClearFilters).toHaveBeenCalledTimes(1);
});

test("a message can offer actions (Retry, Search all fields)", async () => {
  const retry = vi.fn();
  await act(async () => root.render(<ResultStateView kind="message" className="error" title="Search in Name failed" text="Eagle is offline." actions={[{ id: "searchRetry", label: "Retry", onClick: retry }]} />));
  await act(async () => container.querySelector<HTMLButtonElement>("#searchRetry")!.click());
  expect(retry).toHaveBeenCalledTimes(1);
});
