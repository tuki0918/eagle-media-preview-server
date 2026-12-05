import { describe, expect, test } from "vitest";
import { appliedSearchField, itemMatchesFolderFilter, itemQueryParams, type ItemQueryState } from "./itemQuery";

const queryState = (overrides: Partial<ItemQueryState> = {}): ItemQueryState => ({
  offset: 0,
  limit: 30,
  query: "",
  tags: [],
  folderId: "",
  ext: "",
  rating: "",
  smartFolderId: "",
  ...overrides,
});

describe("itemQueryParams", () => {
  test("includes required pagination parameters", () => {
    expect(itemQueryParams(queryState({ offset: 60, limit: 120 })).toString()).toBe("offset=60&limit=120");
  });

  test("includes active filters and repeats tag parameters", () => {
    const params = itemQueryParams(queryState({
      query: "cat",
      tags: ["cute", "black"],
      folderId: "folder-1",
      ext: "png",
      rating: "4",
    }));

    expect(params.toString()).toBe("offset=0&limit=30&q=cat&tags=cute&tags=black&folderId=folder-1&ext=png&rating=4");
    expect(params.getAll("tags")).toEqual(["cute", "black"]);
  });

  test("keeps zero rating but omits an empty rating", () => {
    expect(itemQueryParams(queryState({ rating: "0" })).get("rating")).toBe("0");
    expect(itemQueryParams(queryState({ rating: "" })).has("rating")).toBe(false);
  });

  test("adds the experimental sort, except in smart folders", () => {
    expect(itemQueryParams(queryState({ sort: "name", order: "desc" })).toString()).toBe("offset=0&limit=30&sort=name&order=desc");
    expect(itemQueryParams(queryState({ sort: "import", order: "" })).toString()).toBe("offset=0&limit=30&sort=import&order=desc");
    expect(itemQueryParams(queryState({ sort: "name", smartFolderId: "sf" })).toString()).toBe("offset=0&limit=30&smartFolderId=sf");
  });

  test("sends Search in only with search text, outside smart folders, and without a sort", () => {
    const params = itemQueryParams(queryState({ query: "fox", searchField: "annotation", ext: "jpg", rating: "3", sort: "name", order: "asc" }));
    expect(params.get("searchFields")).toBe("annotation");
    expect(params.has("sort")).toBe(false);
    expect(params.has("order")).toBe(false);
    expect(params.get("ext")).toBe("jpg");
    expect(itemQueryParams(queryState({ searchField: "name" })).has("searchFields")).toBe(false);
    expect(itemQueryParams(queryState({ query: "fox", searchField: "url", smartFolderId: "s1" })).has("searchFields")).toBe(false);
    expect(itemQueryParams(queryState({ query: "fox", searchField: null, sort: "name" })).get("sort")).toBe("name");
    expect(appliedSearchField({ query: "fox", searchField: "name", smartFolderId: "" })).toBe("name");
    expect(appliedSearchField({ query: "", searchField: "name", smartFolderId: "" })).toBeNull();
    // Whitespace alone is no search (the server trims it); the All-fields request keeps its q.
    expect(appliedSearchField({ query: "  ", searchField: "name", smartFolderId: "" })).toBeNull();
    expect(itemQueryParams(queryState({ query: "  ", searchField: "name" })).has("searchFields")).toBe(false);
  });

  test("uses smart folder id instead of regular folder id", () => {
    const params = itemQueryParams(queryState({ folderId: "folder-1", smartFolderId: "smart-1" }));

    expect(params.get("smartFolderId")).toBe("smart-1");
    expect(params.has("folderId")).toBe(false);
  });

  test("checks whether edited item folders still match the active folder filter", () => {
    expect(itemMatchesFolderFilter({ folders: ["folder-1"] }, { folderId: "folder-1", smartFolderId: "" })).toBe(true);
    expect(itemMatchesFolderFilter({ folders: ["folder-2"] }, { folderId: "folder-1", smartFolderId: "" })).toBe(false);
    expect(itemMatchesFolderFilter({ folders: [] }, { folderId: "__uncategorized__", smartFolderId: "" })).toBe(true);
    expect(itemMatchesFolderFilter({ folders: ["folder-1"] }, { folderId: "__uncategorized__", smartFolderId: "" })).toBe(false);
    expect(itemMatchesFolderFilter({ folders: [], tags: [] }, { folderId: "__untagged__", smartFolderId: "" })).toBe(true);
    expect(itemMatchesFolderFilter({ folders: [], tags: ["tag"] }, { folderId: "__untagged__", smartFolderId: "" })).toBe(false);
    expect(itemMatchesFolderFilter({ folders: [] }, { folderId: "folder-1", smartFolderId: "smart-1" })).toBe(true);
    expect(itemMatchesFolderFilter({ folders: ["folder-2"] }, { folderId: "", smartFolderId: "" })).toBe(true);
  });
});
