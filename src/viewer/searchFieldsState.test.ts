import { afterEach, expect, test, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  SEARCH_FIELD_OPTIONS,
  getSearchField,
  initializeSearchField,
  normalizeSearchField,
  searchFieldLabel,
  setSearchField,
  subscribeSearchField,
} from "./searchFieldsState";

let dom: JSDOM | undefined;
afterEach(() => {
  setSearchField(null);
  vi.unstubAllGlobals();
  dom?.window.close();
  dom = undefined;
});

function installDom() {
  dom = new JSDOM("<!doctype html>", { url: "http://localhost" });
  vi.stubGlobal("window", dom.window);
  return dom.window.localStorage;
}

test("one of Name, Note or URL; anything else is All fields (null)", () => {
  expect(SEARCH_FIELD_OPTIONS.map((option) => [option.field, option.label])).toEqual([["name", "Name"], ["annotation", "Note"], ["url", "URL"]]);
  expect(normalizeSearchField("annotation")).toBe("annotation");
  for (const value of [undefined, null, "", "Name", "comments", "folderName", "name,url", ["name"]]) {
    expect(normalizeSearchField(value)).toBeNull();
  }
  expect(searchFieldLabel(null)).toBe("All fields");
  expect(searchFieldLabel("url")).toBe("URL");
});

test("the choice is saved under eagleSearchIn, and All fields removes it", () => {
  const storage = installDom();
  setSearchField("annotation");
  expect(getSearchField()).toBe("annotation");
  expect(storage.getItem("eagleSearchIn")).toBe("annotation");
  setSearchField(null);
  expect(getSearchField()).toBeNull();
  expect(storage.getItem("eagleSearchIn")).toBeNull();
});

test("a saved choice is restored; unknown values and the old eagleSearchFields key mean All fields", () => {
  const storage = installDom();
  storage.setItem("eagleSearchIn", "url");
  initializeSearchField();
  expect(getSearchField()).toBe("url");

  storage.setItem("eagleSearchIn", "folderName");
  initializeSearchField();
  expect(getSearchField()).toBeNull();

  storage.removeItem("eagleSearchIn");
  storage.setItem("eagleSearchFields", JSON.stringify(["name"]));
  initializeSearchField();
  expect(getSearchField()).toBeNull();
});

test("storage errors keep the choice in memory, and reading them means All fields", () => {
  const fail = () => { throw new Error("blocked"); };
  vi.stubGlobal("window", { localStorage: { getItem: fail, setItem: fail, removeItem: fail } });
  setSearchField("name");
  expect(getSearchField()).toBe("name");
  initializeSearchField();
  expect(getSearchField()).toBeNull();
});

test("listeners hear each change once, and nothing when the choice stays the same", () => {
  installDom();
  const listener = vi.fn();
  const unsubscribe = subscribeSearchField(listener);
  setSearchField("name");
  setSearchField("name");
  setSearchField("url");
  setSearchField(null);
  unsubscribe();
  setSearchField("name");
  expect(listener).toHaveBeenCalledTimes(3);
});
