import { afterEach, expect, test, vi } from "vitest";
import { DEFAULT_SLIDESHOW_SETTINGS, readSlideshowSettings, saveSlideshowSettings, SlideshowSource, slideshowMediaKind, type SlideshowQuery } from "./slideshow";
import type { EagleItem, LoadItemsResponse } from "./types";

const query: SlideshowQuery = { query: "blue sky", tags: ["design"], folderId: "folder-1", smartFolderId: "", ext: "", rating: "5" };
const items: EagleItem[] = Array.from({ length: 95 }, (_, index) => ({ id: String(index), name: `Image ${index}`, ext: "jpg" }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function loaderFor(total = items.length) {
  return vi.fn(async (params: URLSearchParams): Promise<LoadItemsResponse> => {
    const offset = Number(params.get("offset"));
    return { items: items.slice(offset, offset + Number(params.get("limit"))), total };
  });
}

test("crosses pages, prefetches the next page, and retains a snapshot of every filter", async () => {
  const loader = loaderFor();
  const original = { ...query, tags: [...query.tags] };
  const source = new SlideshowSource(original, loader);
  original.tags.push("later");
  original.query = "changed";
  try {
    expect((await source.itemAt(0))?.id).toBe("0");
    expect((await source.itemAt(29))?.id).toBe("29");
    expect((await source.itemAt(30))?.id).toBe("30");
    expect((await source.itemAt(60))?.id).toBe("60");
    expect((await source.itemAt(94))?.id).toBe("94");
    expect(await source.itemAt(95)).toBeNull();
    expect(await source.itemAt(-1)).toBeNull();
    expect(source.total).toBe(95);
    for (const [params] of loader.mock.calls) {
      expect(params.get("q")).toBe("blue sky");
      expect(params.getAll("tags")).toEqual(["design"]);
      expect(params.get("folderId")).toBe("folder-1");
      expect(params.get("rating")).toBe("5");
      expect(params.get("limit")).toBe("30");
    }
    expect(loader.mock.calls.map(([params]) => params.get("offset"))).toEqual(["0", "30", "60", "90"]);
    // Distant pages are discarded rather than keeping the whole library in memory.
    expect((await source.itemAt(0))?.id).toBe("0");
    expect(loader.mock.calls.filter(([params]) => params.get("offset") === "0")).toHaveLength(2);
  } finally { source.dispose(); }
});

test("reverse order plays the list from its last item while slide indexes still count up", async () => {
  const loader = loaderFor();
  const source = new SlideshowSource(query, loader, true);
  try {
    expect((await source.itemAt(0))?.id).toBe("94");
    expect(source.total).toBe(95);
    expect((await source.itemAt(1))?.id).toBe("93");
    expect((await source.peek(5))?.id).toBe("89");
    expect((await source.itemAt(5))?.id).toBe("89");
    expect((await source.itemAt(64))?.id).toBe("30");
    expect((await source.itemAt(94))?.id).toBe("0");
    expect(await source.itemAt(95)).toBeNull();
    expect(await source.itemAt(-1)).toBeNull();
    // The first page reveals the list length; then the last page is read and the one before it prefetched.
    expect(loader.mock.calls.slice(0, 3).map(([params]) => params.get("offset"))).toEqual(["0", "90", "60"]);
  } finally { source.dispose(); }
});

test("reverse order ends immediately for an empty list", async () => {
  const source = new SlideshowSource(query, async () => ({ items: [], total: 0 }), true);
  try {
    expect(await source.itemAt(0)).toBeNull();
  } finally { source.dispose(); }
});

test("smart folders retain smart-folder semantics on every page", async () => {
  const loader = loaderFor();
  const source = new SlideshowSource({ ...query, smartFolderId: "smart-1" }, loader);
  try {
    await source.itemAt(30);
    expect(loader.mock.calls[0][0].get("smartFolderId")).toBe("smart-1");
    expect(loader.mock.calls[0][0].has("folderId")).toBe(false);
  } finally { source.dispose(); }
});

test("a failed prefetch does not interrupt the current slide and is retried on demand", async () => {
  let failNextPage = true;
  const loader = vi.fn(async (params: URLSearchParams) => {
    const offset = Number(params.get("offset"));
    if (offset === 30 && failNextPage) { failNextPage = false; throw new Error("offline"); }
    return { items: items.slice(offset, offset + 30), total: items.length };
  });
  const source = new SlideshowSource(query, loader);
  try {
    expect((await source.itemAt(0))?.id).toBe("0");
    await Promise.resolve(); await Promise.resolve();
    expect((await source.itemAt(30))?.id).toBe("30");
    expect(loader.mock.calls.filter(([params]) => params.get("offset") === "30")).toHaveLength(2);
  } finally { source.dispose(); }
});

test("cancels outstanding requests when closed and ignores late responses", async () => {
  let resolve!: (value: LoadItemsResponse) => void;
  let signal!: AbortSignal;
  const source = new SlideshowSource(query, (_params, requestedSignal) => {
    signal = requestedSignal;
    return new Promise((done) => { resolve = done; });
  });
  const pending = source.itemAt(0);
  source.dispose();
  expect(signal.aborted).toBe(true);
  resolve({ items, total: items.length });
  await expect(pending).rejects.toThrow("cancelled");
  await expect(source.itemAt(0)).rejects.toThrow("closed");
});

test("rejects malformed or changed pages instead of silently ending playback", async () => {
  const source = new SlideshowSource(query, async () => ({ items: [], total: 30 }));
  await expect(source.itemAt(0)).rejects.toThrow("list has changed");
  source.dispose();
  const malformed = new SlideshowSource(query, async () => ({}));
  await expect(malformed.itemAt(0)).rejects.toThrow("Unable to read");
  malformed.dispose();
});

test("settings tolerate unavailable storage and validate persisted values", () => {
  expect(readSlideshowSettings()).toEqual(DEFAULT_SLIDESHOW_SETTINGS);
  const values = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) } });
  saveSlideshowSettings({ seconds: 10, effect: "slide", loop: true, showTitle: false, blurBackground: false, reverse: true });
  expect(readSlideshowSettings()).toEqual({ seconds: 10, effect: "slide", loop: true, showTitle: false, blurBackground: false, reverse: true });
  values.set("eagleSlideshowSettings", '{"seconds":10,"effect":"slide","loop":true}');
  expect(readSlideshowSettings()).toEqual({ seconds: 10, effect: "slide", loop: true, showTitle: true, blurBackground: true, reverse: false });
  values.set("eagleSlideshowSettings", '{"seconds":0,"effect":"invalid","loop":"true"}');
  expect(readSlideshowSettings()).toEqual(DEFAULT_SLIDESHOW_SETTINGS);
});

test("classifies mixed media and uses static thumbnails for other files", () => {
  for (const [ext, kind] of [["jpg", "image"], ["GIF", "image"], ["mp4", "video"], ["m4a", "audio"], ["pdf", "thumbnail"], ["psd", "thumbnail"]]) {
    expect(slideshowMediaKind({ ext })).toBe(kind);
  }
});

test("asks for the list in the viewer's sort order, except in smart folders", async () => {
  // A server that sorts reports the sort's status with each sorted page.
  const loader = vi.fn(async (params: URLSearchParams): Promise<LoadItemsResponse> => ({ ...(await loaderFor()(params)), ...(params.has("sort") ? { sort: { status: "ready" as const } } : {}) }));
  const sorted = new SlideshowSource({ ...query, sort: "name", order: "desc" }, loader);
  try {
    await sorted.itemAt(0);
    expect(loader.mock.calls[0][0].get("sort")).toBe("name");
    expect(loader.mock.calls[0][0].get("order")).toBe("desc");
  } finally {
    sorted.dispose();
  }
  const smartLoader = loaderFor();
  const smart = new SlideshowSource({ ...query, folderId: "", smartFolderId: "smart-1", sort: "name", order: "desc" }, smartLoader);
  try {
    await smart.itemAt(0);
    expect(smartLoader.mock.calls[0][0].has("sort")).toBe(false);
  } finally {
    smart.dispose();
  }
});

test("waits for the server's sort index instead of keeping a page in the default order", async () => {
  vi.useFakeTimers();
  let calls = 0;
  const loader = vi.fn(async (): Promise<LoadItemsResponse> => {
    calls += 1;
    return calls === 1
      ? { items: [{ id: "default-order" }], total: 1, sort: { status: "indexing", loaded: 1, total: 2 } }
      : { items: [{ id: "a" }, { id: "b" }], total: 2, sort: { status: "ready" } };
  });
  const source = new SlideshowSource({ ...query, sort: "name", order: "" }, loader);
  try {
    const first = source.itemAt(0);
    await vi.advanceTimersByTimeAsync(1500);
    expect((await first)?.id).toBe("a");
    expect(loader).toHaveBeenCalledTimes(2);
    expect(source.total).toBe(2);
  } finally {
    source.dispose();
  }
});

test("reports a retryable error when the server can't sort, rather than mixing orders", async () => {
  const loader = vi.fn(async (): Promise<LoadItemsResponse> => ({ items: [{ id: "default-order" }], total: 1, sort: { status: "failed" } }));
  const source = new SlideshowSource({ ...query, sort: "name", order: "" }, loader);
  try {
    await expect(source.itemAt(0)).rejects.toThrow(/Sorting is unavailable/);
  } finally {
    source.dispose();
  }
});

test("reports an error when the server stops sorting, rather than mixing orders", async () => {
  // Advanced Sort was turned off and the server restarted: the sort is ignored without a status.
  const loader = vi.fn(async (): Promise<LoadItemsResponse> => ({ items: [{ id: "default-order" }], total: 1 }));
  const source = new SlideshowSource({ ...query, sort: "name", order: "" }, loader);
  try {
    await expect(source.itemAt(0)).rejects.toThrow(/Sorting was turned off/);
  } finally {
    source.dispose();
  }
});

test("a limited search plays only pages answered for its field, from the captured library", async () => {
  const limited: SlideshowQuery = { ...query, searchField: "annotation", libraryId: "lib-A", sort: "name", order: "asc" };
  const loader = vi.fn(async (params: URLSearchParams, _signal: AbortSignal, _libraryId?: string): Promise<LoadItemsResponse> => {
    const offset = Number(params.get("offset"));
    return { items: items.slice(offset, offset + 30), total: items.length, searchFields: "annotation" };
  });
  const source = new SlideshowSource(limited, loader);
  expect((await source.itemAt(31))?.id).toBe("31");
  for (const [params, , libraryId] of loader.mock.calls) {
    expect(params.get("searchFields")).toBe("annotation");
    expect(params.has("sort")).toBe(false);
    expect(libraryId).toBe("lib-A");
  }
  source.dispose();
});

test("a limited search stops on a missing or different echo, and names the field in its failures", async () => {
  const limited: SlideshowQuery = { ...query, searchField: "name" };
  const allItems = new SlideshowSource(limited, vi.fn(async () => ({ items: items.slice(0, 30), total: 95 })));
  await expect(allItems.itemAt(0)).rejects.toThrow("Search in Name failed: this server didn't limit the search.");

  const failing = new SlideshowSource(limited, vi.fn(async () => { throw new Error("Eagle is offline"); }));
  await expect(failing.itemAt(0)).rejects.toThrow("Search in Name failed: Eagle is offline");

  // All fields is unaffected: no echo is expected.
  const plain = new SlideshowSource(query, loaderFor());
  expect((await plain.itemAt(0))?.id).toBe("0");
});

test("the default page loader sends the captured library id, not the connected one", async () => {
  const { setConnectedLibraryId } = await import("./api");
  setConnectedLibraryId("lib-NEW");
  const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ items: [items[0]], total: 1, searchFields: "url" })));
  vi.stubGlobal("fetch", fetcher);
  try {
    const source = new SlideshowSource({ ...query, searchField: "url", libraryId: "lib-OLD" });
    expect((await source.itemAt(0))?.id).toBe("0");
    expect(fetcher.mock.calls[0][1]?.headers).toEqual({ "X-Library-Id": "lib-OLD" });
    // Without a captured id (a source made elsewhere), the connected library as before.
    const legacy = new SlideshowSource(query);
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ items: [items[0]], total: 1 })));
    await legacy.itemAt(0);
    expect(fetcher.mock.calls[1][1]?.headers).toEqual({ "X-Library-Id": "lib-NEW" });
  } finally {
    setConnectedLibraryId("");
  }
});
