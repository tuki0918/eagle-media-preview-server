import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

function installDom() {
  const dom = new JSDOM('<!doctype html><main id="startupFallback"><h1 id="startupTitle"></h1><p id="startupMessage"></p></main><form id="connectForm"><input name="username"><input name="password"></form>', {
    url: "http://127.0.0.1:5173/viewer",
  });
  Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
  Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  Object.defineProperty(globalThis, "history", { configurable: true, value: dom.window.history });
  Object.defineProperty(globalThis, "location", { configurable: true, value: dom.window.location });
  Object.defineProperty(globalThis, "FormData", { configurable: true, value: dom.window.FormData });
  Object.defineProperty(globalThis, "HTMLInputElement", { configurable: true, value: dom.window.HTMLInputElement });
  return dom;
}

describe("viewer app data refresh", () => {
  let dom: JSDOM;

  beforeEach(() => {
    vi.resetModules();
    dom = installDom();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    dom.window.close();
    delete (globalThis as { document?: Document }).document;
    delete (globalThis as { window?: Window & typeof globalThis }).window;
    delete (globalThis as { navigator?: Navigator }).navigator;
    delete (globalThis as { history?: History }).history;
    delete (globalThis as { location?: Location }).location;
    delete (globalThis as { FormData?: typeof FormData }).FormData;
    delete (globalThis as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement;
    delete (globalThis as { fetch?: typeof fetch }).fetch;
  });

  test.each(["folder=folder-1", "smartFolder=smart-1"])("opens All without filters or a pending search from %s", async (folder) => {
    history.replaceState(null, "", `/viewer?${folder}&q=old&tag=alpha&ext=jpg&rating=5&filters=1`);
    vi.spyOn(dom.window, "scrollTo").mockImplementation(() => {});
    const requests: string[] = [];
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect") return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 10 });
      throw new Error(`Unexpected request: ${url}`);
    }) });
    const { initViewer } = await import("./viewerApp");
    const { changeSearchQuery, openAllItems, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    await initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault() {} });
    await vi.waitFor(() => expect(requests.some((url) => url.startsWith("/api/items?"))).toBe(true));

    vi.useFakeTimers();
    changeSearchQuery({ currentTarget: { value: "pending query" } });
    const before = requests.length;
    openAllItems();
    await vi.advanceTimersByTimeAsync(250);
    expect(getSearchControlsState()).toMatchObject({ section: "items", searchQuery: "", selectedFolderId: "", selectedSmartFolderId: "", selectedExt: "", selectedRating: "", hasActiveFilters: false, filtersOpen: false });
    const itemRequests = requests.slice(before).filter((url) => url.startsWith("/api/items?"));
    expect(itemRequests).toHaveLength(1);
    expect([...new URLSearchParams(itemRequests[0].split("?")[1]).keys()].sort()).toEqual(["limit", "offset"]);
    expect(new URLSearchParams(itemRequests[0].split("?")[1]).get("offset")).toBe("0");
    for (const key of ["q", "tag", "folder", "smartFolder", "ext", "rating", "filters"]) {
      expect(new URLSearchParams(window.location.search).has(key)).toBe(false);
    }
  });

  test("refreshes folder counts after opening a folder", async () => {
    let folderCount = 3;
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      requests.push(url);

      if (url === "/api/auth/status") {
        return jsonResponse({ authenticated: true, required: false });
      }
      if (url === "/api/connect" && options?.method === "POST") {
        return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      }
      if (url === "/api/folders") {
        return jsonResponse({ items: [{ id: "folder-1", name: "Folder 1", imageCount: folderCount }] });
      }
      if (url === "/api/smart-folders") {
        return jsonResponse({ items: [] });
      }
      if (url.startsWith("/api/items?")) {
        const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
        const total = params.get("folderId") === "folder-1" ? 7 : 11;
        return jsonResponse({ items: [], total });
      }

      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeFolder, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    submitConnection({
      currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!,
      preventDefault: () => {},
    });
    await vi.waitFor(() => expect(getSearchControlsState().folders[0]?.imageCount).toBe(3));

    folderCount = 7;
    changeFolder({ currentTarget: { value: "folder-1" } });

    await vi.waitFor(() => expect(requests.filter((url) => url === "/api/folders")).toHaveLength(2));
    expect(getSearchControlsState().folders[0]?.imageCount).toBe(7);
  });

  test("synchronizes preview state when the native dialog closes", async () => {
    const item = { id: "item-1", name: "Preview", ext: "jpg" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return jsonResponse({ authenticated: true, required: false });
      }
      if (url === "/api/connect" && options?.method === "POST") {
        return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      }
      if (url === "/api/folders" || url === "/api/smart-folders") {
        return jsonResponse({ items: [] });
      }
      if (url.startsWith("/api/items?")) {
        return jsonResponse({ items: [item], total: 1 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { handlePreviewClose, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    const { getPreviewInfoState } = await import("./viewer/previewInfoState");
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    submitConnection({
      currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!,
      preventDefault: () => {},
    });
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    const results = getResultSurfaceState();
    if (results.kind !== "list") throw new Error("Missing result list");
    results.onOpenPreview(item);

    expect(getPreviewDialogState().open).toBe(true);
    expect(getPreviewInfoState()?.item.id).toBe("item-1");
    expect(new URLSearchParams(window.location.search).get("item")).toBe("item-1");

    handlePreviewClose();

    expect(getPreviewDialogState().open).toBe(false);
    expect(getPreviewInfoState()).toBeNull();
    expect(new URLSearchParams(window.location.search).has("item")).toBe(false);
  });

  test("does not render a completed rating save into a different preview", async () => {
    const items = [
      { id: "item-a", name: "A", ext: "jpg", star: 1 },
      { id: "item-b", name: "B", ext: "jpg", star: 2 },
    ];
    let resolveRating: ((response: Response) => void) | undefined;
    const ratingResponse = new Promise<Response>((resolve) => {
      resolveRating = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") {
        return jsonResponse({
          authenticated: true,
          required: false,
          permissions: { read: true, writeMetadata: true, writeRating: true },
        });
      }
      if (url === "/api/connect" && options?.method === "POST") {
        return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      }
      if (url === "/api/folders" || url === "/api/smart-folders") {
        return jsonResponse({ items: [] });
      }
      if (url.startsWith("/api/items?")) {
        return jsonResponse({ items, total: items.length });
      }
      if (url === "/api/items/item-a/star" && options?.method === "POST") {
        return ratingResponse;
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { closePreview, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getPreviewRatingState } = await import("./viewer/previewRatingState");
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    submitConnection({
      currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!,
      preventDefault: () => {},
    });
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    let results = getResultSurfaceState();
    if (results.kind !== "list") throw new Error("Missing result list");
    results.onOpenPreview(items[0]);
    getPreviewRatingState().onSelect(5);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      "/api/items/item-a/star",
      expect.objectContaining({ method: "POST" }),
    ));

    closePreview();
    results = getResultSurfaceState();
    if (results.kind !== "list") throw new Error("Missing result list");
    results.onOpenPreview(items[1]);
    expect(getPreviewRatingState().item?.id).toBe("item-b");

    resolveRating?.(jsonResponse({ star: 5 }));
    await vi.waitFor(() => {
      const currentResults = getResultSurfaceState();
      if (currentResults.kind !== "list") throw new Error("Missing result list");
      expect(currentResults.items.find((item) => item.id === "item-a")?.star).toBe(5);
    });

    expect(getPreviewRatingState().item?.id).toBe("item-b");
    expect(getPreviewRatingState().item?.star).toBe(2);
  });

  test("cancels a pending search when browser history is restored", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") {
        return jsonResponse({ authenticated: true, required: false });
      }
      if (url === "/api/connect" && options?.method === "POST") {
        return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      }
      if (url === "/api/folders" || url === "/api/smart-folders") {
        return jsonResponse({ items: [] });
      }
      if (url.startsWith("/api/items?")) {
        return jsonResponse({ items: [], total: 2 });
      }
      if (url.startsWith("/api/tags?")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeSearchQuery, handleUrlPop, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    submitConnection({
      currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!,
      preventDefault: () => {},
    });
    await vi.waitFor(() => expect(requests.some((url) => url.startsWith("/api/items?"))).toBe(true));
    const itemRequestCount = requests.filter((url) => url.startsWith("/api/items?")).length;

    vi.useFakeTimers();
    changeSearchQuery({ currentTarget: { value: "stale query" } });
    history.replaceState(null, "", "/viewer?q=restored");
    handleUrlPop();
    vi.advanceTimersByTime(220);

    expect(getSearchControlsState().searchQuery).toBe("restored");
    expect(new URLSearchParams(window.location.search).get("q")).toBe("restored");
    const nextItemRequests = requests.filter((url) => url.startsWith("/api/items?")).slice(itemRequestCount);
    expect(nextItemRequests).toHaveLength(1);
    expect(new URLSearchParams(nextItemRequests[0].split("?")[1]).get("q")).toBe("restored");
    expect(requests.some((url) => url.includes("q=stale+query"))).toBe(false);
  });

  test("closes the filter panel on a pointer down outside it", async () => {
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async () => jsonResponse({ authenticated: false, required: true })) });
    document.body.insertAdjacentHTML(
      "beforeend",
      '<section class="controls"><select id="extSelect"></select></section><button id="toggleFiltersButton"></button><div id="outside"></div>',
    );

    const { initViewer } = await import("./viewerApp");
    const { handleSearchOutsidePointerDown, toggleFilters } = await import("./viewer/shellActions");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();

    await vi.waitFor(() => {
      toggleFilters();
      expect(getSearchControlsState().filtersOpen).toBe(true);
    });

    handleSearchOutsidePointerDown(document.querySelector("#extSelect"));
    handleSearchOutsidePointerDown(document.querySelector("#toggleFiltersButton"));
    expect(getSearchControlsState().filtersOpen).toBe(true);

    handleSearchOutsidePointerDown(document.querySelector("#outside"));
    expect(getSearchControlsState().filtersOpen).toBe(false);
    expect(new URLSearchParams(window.location.search).get("filters")).toBeNull();
  });

  test("cancels a pending search as soon as logout starts", async () => {
    const requests: string[] = [];
    let resolveLogout: ((response: Response) => void) | undefined;
    const logoutResponse = new Promise<Response>((resolve) => {
      resolveLogout = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") {
        return jsonResponse({ authenticated: true, required: false });
      }
      if (url === "/api/connect" && options?.method === "POST") {
        return jsonResponse({ app: { version: "1.0" }, library: { name: "Library" } });
      }
      if (url === "/api/auth/logout" && options?.method === "POST") {
        return logoutResponse;
      }
      if (url === "/api/folders" || url === "/api/smart-folders") {
        return jsonResponse({ items: [] });
      }
      if (url.startsWith("/api/items?")) {
        return jsonResponse({ items: [], total: 2 });
      }
      if (url.startsWith("/api/tags?")) {
        return jsonResponse({ items: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeSearchQuery, submitConnection, submitLogout } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    submitConnection({
      currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!,
      preventDefault: () => {},
    });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));
    const itemRequestCount = requests.filter((url) => url.startsWith("/api/items?")).length;

    vi.useFakeTimers();
    changeSearchQuery({ currentTarget: { value: "stale query" } });
    submitLogout();
    vi.advanceTimersByTime(220);

    expect(requests.filter((url) => url.startsWith("/api/items?"))).toHaveLength(itemRequestCount);
    expect(requests.some((url) => url.includes("q=stale+query"))).toBe(false);

    vi.useRealTimers();
    resolveLogout?.(jsonResponse({ authenticated: false, required: true }));
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(new URLSearchParams(window.location.search).has("q")).toBe(false);
  });

  test("loads the library extensions once the type menu is first opened, showing them as they are found", async () => {
    let itemTypeAnswers = 0;
    let finishScan: () => void = () => {};
    const scanFinished = new Promise<void>((resolve) => {
      finishScan = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      // More items than the first page holds, so the extensions have to come from the server.
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 5000 });
      if (url.startsWith("/api/item-types")) {
        itemTypeAnswers += 1;
        if (itemTypeAnswers === 1) return jsonResponse({ complete: false, items: [{ ext: "JPG", count: 1000 }] });
        await scanFinished;
        return jsonResponse({ complete: true, items: [{ ext: "JPG", count: 1000 }, { ext: "PDF", count: 1 }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { openMediaTypes, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    const itemTypeCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/item-types"));
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(itemTypeCalls()).toHaveLength(0);

    expect(getSearchControlsState().availableExtsLoading).toBe(false);
    openMediaTypes();
    expect(getSearchControlsState().availableExtsLoading).toBe(true);
    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg"]));
    expect(getSearchControlsState().availableExtsLoading).toBe(true);
    finishScan();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg", "pdf"]));
    expect(getSearchControlsState().availableExtsLoading).toBe(false);
    openMediaTypes();
    // One request for the partial answer, one more until the scan completed.
    expect(itemTypeCalls()).toHaveLength(2);
  });

  test("asks for the open folder's extensions, and again in another folder", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [{ id: "item-1", ext: "jpg" }], total: 5000 });
      if (url === "/api/item-types?folderId=folder-a") return jsonResponse({ complete: true, items: [{ ext: "png", count: 4000 }] });
      if (url === "/api/item-types?folderId=folder-b") return jsonResponse({ complete: true, items: [{ ext: "mp4", count: 5000 }] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeFolder, changeMediaType, openMediaTypes, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    changeFolder({ currentTarget: { value: "folder-a" } });
    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["png"]));
    // Picking a type narrows the items but not the folder, so the menu keeps the folder's extensions.
    changeMediaType("png");
    openMediaTypes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getSearchControlsState().availableExts).toEqual(["png"]);

    changeFolder({ currentTarget: { value: "folder-b" } });
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual([]));
    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["mp4"]));
    const itemTypeCalls = fetchMock.mock.calls.map(([url]) => String(url)).filter((url) => url.startsWith("/api/item-types"));
    expect(itemTypeCalls).toEqual(["/api/item-types?folderId=folder-a", "/api/item-types?folderId=folder-b"]);
  });

  test.each([
    ["the standalone server", { standalone: true, platform: "darwin" }, 2],
    ["the plugin", { version: "4.0.0" }, 1],
  ])("on %s, opening the type menu again asks for the extensions again", async (_label, app, expectedCalls) => {
    let exts = ["jpg"];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [{ id: "item-1", ext: "jpg" }], total: 5000 });
      if (url === "/api/item-types") return jsonResponse({ complete: true, items: exts.map((ext) => ({ ext, count: 1 })) });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { openMediaTypes, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg"]));
    // A PDF reaches the library from elsewhere (Eagle on another computer, a sync).
    exts = ["jpg", "pdf"];
    openMediaTypes();
    // The known types stay shown (no loading state) while they are asked for again.
    expect(getSearchControlsState().availableExtsLoaded).toBe(true);
    const itemTypeCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/item-types"));
    if (expectedCalls === 2) {
      // Waits for the answer itself: the new type appears once the second request has come back.
      await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg", "pdf"]));
    } else {
      // Nothing is asked: the menu reuses what it has, decided before any request could be sent.
      expect(getSearchControlsState().availableExts).toEqual(["jpg"]);
    }
    expect(itemTypeCalls()).toHaveLength(expectedCalls);
  });

  test("lists a folder's extensions from its items once all of them are shown without other filters", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) {
        const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
        if (params.get("ext") === "png") return jsonResponse({ items: [{ id: "item-2", ext: "png" }], total: 1 });
        return jsonResponse({ items: [{ id: "item-1", ext: "JPG" }, { id: "item-2", ext: "png" }, { id: "item-3", ext: "jpg" }], total: 3 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeFolder, changeMediaType, openMediaTypes, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    changeFolder({ currentTarget: { value: "folder-a" } });
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg", "png"]));
    changeMediaType("png");
    openMediaTypes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getSearchControlsState().availableExts).toEqual(["jpg", "png"]);
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/item-types"))).toBe(false);
  });

  test("asks for the folder's extensions again after an upload, even with a type selected", async () => {
    let uploaded = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [{ id: "item-1", ext: "jpg" }], total: 5000 });
      if (url === "/api/item-types?folderId=folder-a") {
        return jsonResponse({ complete: true, items: uploaded ? [{ ext: "jpg", count: 1 }, { ext: "png", count: 1 }] : [{ ext: "jpg", count: 1 }] });
      }
      return jsonResponse({ items: [], total: 0 });
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeFolder, changeMediaType, openMediaTypes, submitConnection, uploadsFinished } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    changeFolder({ currentTarget: { value: "folder-a" } });
    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg"]));
    changeMediaType("jpg");

    // The later checks for the new item wait on timers; keep them from running past this test.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    uploaded = true;
    uploadsFinished();
    await vi.waitFor(() => expect(getSearchControlsState().availableExtsLoaded).toBe(false));
    openMediaTypes();
    await vi.waitFor(() => expect(getSearchControlsState().availableExts).toEqual(["jpg", "png"]));
  });

  test("knows an empty folder holds no types, without asking the server", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { changeFolder, openMediaTypes, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    changeFolder({ currentTarget: { value: "empty-folder" } });
    await vi.waitFor(() => expect(getSearchControlsState()).toMatchObject({ availableExts: [], availableExtsLoaded: true }));
    openMediaTypes();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/item-types"))).toBe(false);
  });

  test("shows the offline page on startup when the open library is not shared", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: false, required: true });
      if (url === "/api/library-status") return jsonResponse({ libraryStatus: "not_shared" });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    await initViewer();

    expect(document.body.dataset.appState).toBe("failed");
    expect(document.querySelector("#startupMessage")?.textContent).toBe("This library isn't shared right now. Please try again later.");
    expect(requests).toEqual(["/api/auth/status", "/api/library-status"]);
  });

  test("stays on the sign-in screen at startup when the library is shared or the check is unavailable", async () => {
    for (const response of [jsonResponse({ libraryStatus: "shared" }), errorResponse(404, { error: "Not found" })]) {
      vi.resetModules();
      delete document.body.dataset.appState;
      Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/status") return jsonResponse({ authenticated: false, required: true });
        if (url === "/api/library-status") return response;
        throw new Error(`Unexpected request: ${url}`);
      }) });
      const { initViewer } = await import("./viewerApp");
      const { getShellView } = await import("./viewer/shellVisibility");
      await initViewer();
      expect(document.body.dataset.appState).toBeUndefined();
      expect(getShellView()).toBe("login");
    }
  });

  test("shows the offline page when the server stops sharing the open library", async () => {
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    let connectResponse: Response = jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return connectResponse;
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    health = { app: { version: "1.0" }, library: null, libraryStatus: "not_shared" };
    const { canFallbackMedia } = await import("./viewer/api");
    const healthCallsBefore = fetchMock.mock.calls.filter(([url]) => url === "/api/health").length;
    // A grid can report many failed thumbnails at once. Share one health request
    // and refuse every original-file fallback after discovering the unshared library.
    expect(await Promise.all(Array.from({ length: 20 }, () => canFallbackMedia()))).toEqual(Array(20).fill(false));
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/health")).toHaveLength(healthCallsBefore + 1);
    await vi.waitFor(() => expect(document.body.dataset.appState).toBe("failed"));
    expect(getShellView()).toBe("login");
    expect(document.querySelector("#startupTitle")?.textContent).toBe("Media Library is offline");
    expect(document.querySelector("#startupMessage")?.textContent).toBe("This library isn't shared right now. Please try again later.");
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    const { getTagListState } = await import("./viewer/tagListState");
    expect(getResultSurfaceState()).toMatchObject({ kind: "message", text: "" });
    expect(getTagListState().overview).toBeNull();
    const callsAfterOffline = fetchMock.mock.calls.length;
    expect(await canFallbackMedia()).toBe(false);
    window.dispatchEvent(new window.Event("online"));
    expect(fetchMock.mock.calls).toHaveLength(callsAfterOffline);

    document.body.dataset.appState = "ready";

    connectResponse = errorResponse(503, { error: "The library open in Eagle is not shared", code: "LIBRARY_NOT_SHARED" });
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(document.body.dataset.appState).toBe("failed"));
    expect(getShellView()).toBe("login");
  });

  test("keeps a signed-in user on the connect screen when the open library isn't shared with them", async () => {
    const forbiddenMessage = "Your account can't open the library that's open right now. Ask the person who set up this media library for access, or sign in as another user.";
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    let connectResponse: Response = errorResponse(403, { error: "Your account can't open the library that is open in Eagle", code: "LIBRARY_FORBIDDEN" });
    let signedIn = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: signedIn, required: true, user: signedIn ? { role: "viewer", username: "bob" } : null });
      if (url === "/api/library-status") return jsonResponse({ libraryStatus: "shared" });
      if (url === "/api/auth/logout" && options?.method === "POST") {
        signedIn = false;
        return jsonResponse({ authenticated: false, required: true });
      }
      if (url === "/api/connect" && options?.method === "POST") return connectResponse;
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { submitConnection, submitLogout } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const connect = () => submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));

    // Connect is refused: the visitor stays signed in on the connect screen with the reason, not the offline page.
    connect();
    await vi.waitFor(() => expect(getLoginConnectState().message).toBe(forbiddenMessage));
    expect(getLoginConnectState()).toMatchObject({ authenticated: true, isError: true });
    expect(getShellView()).toBe("login");
    expect(document.body.dataset.appState).not.toBe("failed");

    // Once a library they may open is open, Connect works again.
    connectResponse = jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
    connect();
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    // Eagle switches to a library the user may not open: the next health check sends them back.
    health = { app: { version: "1.0" }, library: null, libraryStatus: "forbidden" };
    const { canFallbackMedia } = await import("./viewer/api");
    expect(await canFallbackMedia()).toBe(false);
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState()).toMatchObject({ authenticated: true, isError: true, message: forbiddenMessage });
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    expect(getResultSurfaceState()).toMatchObject({ kind: "message", text: "" });

    // "Sign in as another user" signs out and shows the sign-in form.
    submitLogout();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(false));
    expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/auth/logout" && init?.method === "POST")).toBe(true);
  });

  test("shows the no-access message at startup when a saved session can't open the library", async () => {
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: true, user: { role: "viewer", username: "bob" } });
      if (url === "/api/library-status") return jsonResponse({ libraryStatus: "forbidden" });
      throw new Error(`Unexpected request: ${url}`);
    }) });
    const { initViewer } = await import("./viewerApp");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    await initViewer();
    expect(getShellView()).toBe("login");
    expect(document.body.dataset.appState).not.toBe("failed");
    expect(getLoginConnectState()).toMatchObject({ authenticated: true, isError: true });
    expect(getLoginConnectState().message).toMatch(/can't open the library/);
  });

  test("decides a media fallback requested while the tab is hidden once it is shown again", async () => {
    const health = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

    try {
      const { initViewer } = await import("./viewerApp");
      const { submitConnection } = await import("./viewer/shellActions");
      const { getLoginConnectState } = await import("./viewer/loginConnectState");
      const { getShellView } = await import("./viewer/shellVisibility");
      const { canFallbackMedia } = await import("./viewer/api");
      initViewer();
      await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
      submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
      await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

      visibility = "hidden";
      let decided: boolean | undefined;
      const fallbacks = Promise.all([canFallbackMedia(), canFallbackMedia()]).then((results) => {
        decided = results.every(Boolean);
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(decided).toBeUndefined();

      const healthCallsBefore = fetchMock.mock.calls.filter(([url]) => url === "/api/health").length;
      visibility = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
      await fallbacks;
      expect(decided).toBe(true);
      expect(fetchMock.mock.calls.filter(([url]) => url === "/api/health")).toHaveLength(healthCallsBefore + 1);
    } finally {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
  });

  test("drops a hidden-tab media fallback when the user signs out before the tab is shown", async () => {
    let signedIn = true;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: signedIn, required: true, user: { username: "eagle", role: "viewer" } });
      if (url === "/api/auth/logout" && options?.method === "POST") {
        signedIn = false;
        return jsonResponse({ authenticated: false, required: true });
      }
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") {
        return signedIn
          ? jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" })
          : errorResponse(401, { error: "Authentication required" });
      }
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

    try {
      const { initViewer } = await import("./viewerApp");
      const { submitConnection, submitLogout } = await import("./viewer/shellActions");
      const { getLoginConnectState } = await import("./viewer/loginConnectState");
      const { getShellView } = await import("./viewer/shellVisibility");
      const { canFallbackMedia } = await import("./viewer/api");
      initViewer();
      await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
      submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
      await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

      visibility = "hidden";
      const fallback = canFallbackMedia();
      submitLogout();
      await vi.waitFor(() => expect(getShellView()).toBe("login"));
      // Signing out releases the waiter without waiting for the tab to be shown.
      expect(await fallback).toBe(false);

      const callsAfterLogout = fetchMock.mock.calls.length;
      visibility = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchMock.mock.calls.slice(callsAfterLogout).map(([url]) => String(url))).not.toContain("/api/health");
      expect(getLoginConnectState().message).not.toMatch(/expired/i);
    } finally {
      delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
    }
  });

  test("returns to the connect screen when health polling sees a different shared library", async () => {
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    const requests: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { getLibraryName } = await import("./viewer/libraryNameState");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getLibraryName()).toBe("A"));

    health = { app: { version: "1.0" }, library: { id: "lib-b", name: "B" }, libraryStatus: "shared" };
    window.dispatchEvent(new window.Event("online"));
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState()).toMatchObject({ isError: false, message: "The media server switched to a different library." });
    expect(getLibraryName()).toBe("");
    expect(requests.filter((url) => url === "/api/connect")).toHaveLength(1);
  });

  test("checks the library when a preview opens, since the browser may answer it from its cache", async () => {
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [{ id: "item1", name: "Photo", ext: "jpg" }], total: 1 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { handleUrlPop, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    health = { app: { version: "1.0" }, library: { id: "lib-b", name: "B" }, libraryStatus: "shared" };
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    window.history.pushState(null, "", "/?item=item1");
    handleUrlPop();
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState().message).toBe("The media server switched to a different library.");
  });

  test("returns to the connect screen as soon as a response comes from a different library", async () => {
    let responseLibraryId = "lib-a";
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      const tagged = (body: unknown) => ({ ...jsonResponse(body), headers: new Headers({ "X-Library-Id": responseLibraryId }) }) as Response;
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return tagged({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/folders" || url === "/api/smart-folders") return tagged({ items: [] });
      if (url.startsWith("/api/items?")) return tagged({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return tagged({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { openAllItems, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getShellView()).toBe("viewer");

    responseLibraryId = "lib-b";
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    openAllItems();
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState().message).toBe("The media server switched to a different library.");
  });

  test("re-checks the library when the server refuses an answer with 409", async () => {
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    let refuseItems = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return refuseItems ? errorResponse(409, { error: "The library open in Eagle has changed", code: "LIBRARY_CHANGED" }) : jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { openAllItems, submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));

    refuseItems = true;
    health = { app: { version: "1.0" }, library: { id: "lib-b", name: "B" }, libraryStatus: "shared" };
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    openAllItems();
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState().message).toBe("The media server switched to a different library.");
  });

  test("sends the connected library id and returns to the connect screen when a pinned media load fails", async () => {
    let health: unknown = { app: { version: "1.0" }, library: { id: "lib-a", name: "A" }, libraryStatus: "shared" };
    const libraryHeaders: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/items?") || url === "/api/folders") libraryHeaders.push((options?.headers as Record<string, string> | undefined)?.["X-Library-Id"]);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect" && options?.method === "POST") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib-a", name: "A" } });
      if (url === "/api/health") return jsonResponse(health);
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse({ items: [], total: 0 });
      if (url.startsWith("/api/item-types")) return jsonResponse({ items: [] });
      throw new Error(`Unexpected request: ${url}`);
    });
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: fetchMock });

    const { initViewer } = await import("./viewerApp");
    const { submitConnection } = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getShellView } = await import("./viewer/shellVisibility");
    const { mediaUrl } = await import("./viewer/api");
    initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault: () => {} });
    await vi.waitFor(() => expect(getShellView()).toBe("viewer"));
    await vi.waitFor(() => expect(libraryHeaders.length).toBeGreaterThan(0));
    expect(libraryHeaders.every((value) => value === "lib-a")).toBe(true);
    expect(mediaUrl("ITEM1", "thumb")).toBe("/api/items/ITEM1/thumb?library=lib-a");

    health = { app: { version: "1.0" }, library: { id: "lib-b", name: "B" }, libraryStatus: "shared" };
    const image = document.createElement("img");
    image.setAttribute("src", mediaUrl("ITEM1", "thumb"));
    document.body.append(image);
    image.dispatchEvent(new window.Event("error"));
    await vi.waitFor(() => expect(getShellView()).toBe("login"));
    expect(getLoginConnectState().message).toBe("The media server switched to a different library.");
    expect(mediaUrl("ITEM1", "thumb")).toBe("/api/items/ITEM1/thumb");
  });
});

describe("viewer app experimental sort", () => {
  let dom: JSDOM;

  beforeEach(() => {
    vi.resetModules();
    dom = installDom();
    vi.spyOn(dom.window, "scrollTo").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    dom.window.close();
    delete (globalThis as { document?: Document }).document;
    delete (globalThis as { window?: Window & typeof globalThis }).window;
    delete (globalThis as { navigator?: Navigator }).navigator;
    delete (globalThis as { history?: History }).history;
    delete (globalThis as { location?: Location }).location;
    delete (globalThis as { FormData?: typeof FormData }).FormData;
    delete (globalThis as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement;
    delete (globalThis as { fetch?: typeof fetch }).fetch;
  });

  // Serves a signed-in viewer; `items` answers /api/items requests (all of them, sorted or not).
  // `sortIndex` is what connect and health report about the server's background index; it is
  // ready unless a test says otherwise.
  function serveViewer({ features, items, sortIndex = () => ({ status: "ready", loaded: 2, total: 2 }) }: {
    features?: { sort?: boolean };
    items: (params: URLSearchParams) => unknown;
    sortIndex?: () => { loaded?: number; status: string; total?: number };
  }) {
    const requests: Array<{ method: string; url: string }> = [];
    const sortIndexFields = () => (features?.sort ? { sortIndex: sortIndex() } : {});
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ method: init?.method || "GET", url });
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib", name: "Library" }, ...(features ? { features } : {}), ...sortIndexFields() });
      if (url === "/api/health") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib", name: "Library" }, libraryStatus: "shared", ...sortIndexFields() });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) return jsonResponse(items(new URLSearchParams(url.split("?")[1])));
      if (url === "/api/sort-index/cancel") return jsonResponse({ cancelled: true });
      return jsonResponse({ items: [], total: 0 });
    }) });
    const listRequests = () => requests.filter((request) => request.url.startsWith("/api/items?") && new URLSearchParams(request.url.split("?")[1]).get("limit") !== "1");
    return { listRequests, requests };
  }

  async function connectViewer() {
    const { initViewer } = await import("./viewerApp");
    const shellActions = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    await initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    shellActions.submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault() {} });
    return { getResultSurfaceState, getSearchControlsState, shellActions };
  }

  test("keeps sorting disabled while the server builds its index, then turns it on and sorts", async () => {
    history.replaceState(null, "", "/viewer?sort=name");
    let index: { loaded: number; status: string; total: number } = { status: "building", loaded: 40, total: 100 };
    const { listRequests } = serveViewer({
      features: { sort: true },
      sortIndex: () => index,
      items: (params) => params.get("sort") === "name"
        ? { items: [{ id: "a" }, { id: "b" }], total: 2, sort: { status: "ready" } }
        : { items: [{ id: "eagle-order" }], total: 1 },
    });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();

    // Everything else works meanwhile: the list shows in Eagle's order, and the sort is kept.
    await vi.waitFor(() => {
      const surface = getResultSurfaceState();
      expect(surface.kind === "list" && surface.items.map((item) => item.id)).toEqual(["eagle-order"]);
    });
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: false, sortPreparing: "Preparing sort… 40%", selectedSort: "name" });
    expect(listRequests().every((request) => !new URLSearchParams(request.url.split("?")[1]).has("sort"))).toBe(true);

    index = { status: "ready", loaded: 100, total: 100 };
    await vi.waitFor(() => {
      const surface = getResultSurfaceState();
      expect(surface.kind === "list" && surface.items.map((item) => item.id)).toEqual(["a", "b"]);
    }, { timeout: 4000 });
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: true, sortPreparing: "" });
  });

  test("a failed index build leaves sorting unavailable without stopping the viewer", async () => {
    const { listRequests } = serveViewer({
      features: { sort: true },
      sortIndex: () => ({ status: "failed", loaded: 0, total: 0 }),
      items: () => ({ items: [{ id: "eagle-order" }], total: 1 }),
    });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: false, sortPreparing: "Sort unavailable" });
    expect(listRequests().length).toBeGreaterThan(0);
  });

  test("shows progress while a sorted request still finds the index building, then the sorted list", async () => {
    history.replaceState(null, "", "/viewer?sort=name");
    let sortedRequests = 0;
    serveViewer({
      features: { sort: true },
      items: (params) => {
        if (params.get("sort") !== "name") return { items: [], total: 2 };
        sortedRequests += 1;
        return sortedRequests === 1
          ? { items: [{ id: "eagle-order" }], total: 1, sort: { status: "indexing", loaded: 5, total: 10 } }
          : { items: [{ id: "a" }, { id: "b" }], total: 2, sort: { status: "ready" } };
      },
    });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();

    await vi.waitFor(() => expect(getResultSurfaceState()).toMatchObject({ kind: "message", className: "loading", text: "Scanning library… 5 / 10 items" }));
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: true, selectedSort: "name" });
    // Eagle's order is never shown in between; the list appears once the server is ready.
    await vi.waitFor(() => {
      const next = getResultSurfaceState();
      expect(next.kind === "list" && next.items.map((item) => item.id)).toEqual(["a", "b"]);
    }, { timeout: 4000 });
    expect(sortedRequests).toBe(2);
  });

  test("drops the sort when the server can't sort, so later pages stay in the default order", async () => {
    history.replaceState(null, "", "/viewer?sort=name&order=desc");
    const { listRequests } = serveViewer({
      features: { sort: true },
      items: (params) => params.get("sort")
        ? { items: [{ id: "default" }], total: 1, sort: { status: "failed", loaded: 0, total: 0 } }
        : { items: [{ id: "default" }], total: 1 },
    });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: true, selectedSort: "", selectedOrder: "" });
    expect(new URLSearchParams(window.location.search).has("sort")).toBe(false);
    expect(new URLSearchParams(window.location.search).has("order")).toBe(false);
    // The next list request (here a rating change) no longer asks for the sort.
    const before = listRequests().length;
    shellActions.changeRating("5");
    await vi.waitFor(() => expect(listRequests().length).toBeGreaterThan(before));
    expect(new URLSearchParams(listRequests().at(-1)!.url.split("?")[1]).has("sort")).toBe(false);
  });

  function stubTileObserver() {
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    } });
    return observers;
  }

  function pageOf(prefix: string, params: URLSearchParams, total = 1000) {
    const offset = Number(params.get("offset"));
    const limit = Number(params.get("limit"));
    return Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => ({ id: `${prefix}${offset + i}` }));
  }

  const queryOf = (request: { url: string }) => new URLSearchParams(request.url.split("?")[1]);

  test("sorting that becomes ready during a preview waits until it closes, and loading more keeps the shown order", async () => {
    history.replaceState(null, "", "/viewer?sort=name&view=tiles");
    const observers = stubTileObserver();
    let index = { status: "building", loaded: 1, total: 10 };
    const { listRequests } = serveViewer({
      features: { sort: true },
      sortIndex: () => index,
      items: (params) => params.get("sort") === "name"
        ? { items: pageOf("s", params), total: 1000, sort: { status: "ready" } }
        : { items: pageOf("d", params), total: 1000 },
    });
    try {
      const { getResultSurfaceState } = await connectViewer();
      await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
      const shown = getResultSurfaceState();
      if (shown.kind !== "list") throw new Error("Missing result list");
      shown.onOpenPreview(shown.items[0]);
      const { getPreviewDialogState } = await import("./viewer/previewDialogState");
      expect(getPreviewDialogState().open).toBe(true);

      index = { status: "ready", loaded: 10, total: 10 };
      const { getSearchControlsState } = await import("./viewer/searchControlsState");
      await vi.waitFor(() => expect(getSearchControlsState().sortAvailable).toBe(true), { timeout: 4000 });
      // The list behind the preview is not replaced, and more of it is loaded in its own order.
      expect(listRequests().filter((request) => queryOf(request).get("sort") === "name")).toHaveLength(0);
      observers.at(-1)!([{ isIntersecting: true }]);
      await vi.waitFor(() => expect(queryOf(listRequests().at(-1)!).get("offset")).not.toBe("0"));
      expect(queryOf(listRequests().at(-1)!).has("sort")).toBe(false);
      await vi.waitFor(() => {
        const surface = getResultSurfaceState();
        expect(surface.kind === "list" && surface.items.length).toBeGreaterThan(90);
      });

      // Closing the preview shows the list sorted, from the top, without mixing in the old order.
      const { handlePreviewClose } = await import("./viewer/shellActions");
      handlePreviewClose();
      await vi.waitFor(() => {
        const last = queryOf(listRequests().at(-1)!);
        expect(last.get("sort")).toBe("name");
        expect(last.get("offset")).toBe("0");
      });
      await vi.waitFor(() => {
        const surface = getResultSurfaceState();
        const ids = surface.kind === "list" ? surface.items.map((item) => String(item.id)) : [];
        expect(ids[0]).toBe("s0");
        expect(ids.every((id) => id.startsWith("s"))).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
      });
    } finally {
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });

  test("a sorted list keeps its order for later pages when the server's index starts rebuilding", async () => {
    history.replaceState(null, "", "/viewer?sort=name&view=tiles");
    const observers = stubTileObserver();
    let index = { status: "ready", loaded: 10, total: 10 };
    const { listRequests } = serveViewer({
      features: { sort: true },
      sortIndex: () => index,
      items: (params) => !params.get("sort")
        ? { items: pageOf("d", params), total: 1000 }
        : index.status === "ready"
        ? { items: pageOf("s", params), total: 1000, sort: { status: "ready" } }
        : { items: pageOf("d", params), total: 1000, sort: { status: "indexing", loaded: 1, total: 10 } },
    });
    try {
      const { getResultSurfaceState } = await connectViewer();
      await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
      // The server restarted: health now reports a build in progress.
      index = { status: "building", loaded: 1, total: 10 };
      window.dispatchEvent(new window.Event("online"));
      const { getSearchControlsState } = await import("./viewer/searchControlsState");
      await vi.waitFor(() => expect(getSearchControlsState().sortAvailable).toBe(false));

      observers.at(-1)!([{ isIntersecting: true }]);
      await vi.waitFor(() => expect(queryOf(listRequests().at(-1)!).get("offset")).not.toBe("0"));
      // Loading more still asks for the list's own sort and waits for it, rather than Eagle's order.
      expect(queryOf(listRequests().at(-1)!).get("sort")).toBe("name");
      index = { status: "ready", loaded: 10, total: 10 };
      await vi.waitFor(() => {
        const surface = getResultSurfaceState();
        const ids = surface.kind === "list" ? surface.items.map((item) => String(item.id)) : [];
        expect(ids.length).toBeGreaterThan(90);
        expect(ids.every((id) => id.startsWith("s"))).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
      }, { timeout: 4000 });
    } finally {
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });

  test("going back to the first page once sorting is ready also updates the page in the URL", async () => {
    history.replaceState(null, "", "/viewer?sort=name&view=list&page=3");
    let index = { status: "building", loaded: 1, total: 10 };
    const { listRequests } = serveViewer({
      features: { sort: true },
      sortIndex: () => index,
      items: (params) => params.get("sort") === "name"
        ? { items: pageOf("s", params), total: 1000, sort: { status: "ready" } }
        : { items: pageOf("d", params), total: 1000 },
    });
    const { getResultSurfaceState } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(queryOf(listRequests().at(-1)!).get("offset")).not.toBe("0");

    index = { status: "ready", loaded: 10, total: 10 };
    await vi.waitFor(() => {
      const last = queryOf(listRequests().at(-1)!);
      expect(last.get("sort")).toBe("name");
      expect(last.get("offset")).toBe("0");
    }, { timeout: 4000 });
    expect(new URLSearchParams(window.location.search).get("page")).toBe("1");
  });

  test("going back in history to another sort's later page asks for that sort", async () => {
    history.replaceState(null, "", "/viewer?sort=name&view=list&page=3");
    const { listRequests } = serveViewer({
      features: { sort: true },
      items: (params) => ({ items: pageOf(params.get("sort") || "d", params), total: 1000, sort: { status: "ready" } }),
    });
    const { getResultSurfaceState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(Object.fromEntries(queryOf(listRequests().at(-1)!))).toMatchObject({ sort: "name", offset: "60" });

    shellActions.changeSort("filesize", "");
    await vi.waitFor(() => expect(Object.fromEntries(queryOf(listRequests().at(-1)!))).toMatchObject({ sort: "filesize", offset: "0" }));

    // Back: name order, page 3, a different list from the one shown.
    history.replaceState(null, "", "/viewer?sort=name&view=list&page=3");
    shellActions.handleUrlPop();
    await vi.waitFor(() => expect(Object.fromEntries(queryOf(listRequests().at(-1)!))).toMatchObject({ sort: "name", offset: "60" }));
    await vi.waitFor(() => {
      const surface = getResultSurfaceState();
      expect(surface.kind === "list" && surface.items[0]?.id).toBe("name60");
    });
  });

  test("starts the tiles over from the top when sorting fails while loading more", async () => {
    history.replaceState(null, "", "/viewer?sort=name&view=tiles");
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    } });
    const page = (prefix: string, params: URLSearchParams) => {
      const offset = Number(params.get("offset"));
      const limit = Number(params.get("limit"));
      return Array.from({ length: Math.min(limit, 1000 - offset) }, (_, i) => ({ id: `${prefix}${offset + i}` }));
    };
    const { listRequests } = serveViewer({
      features: { sort: true },
      items: (params) => {
        if (!params.get("sort")) return { items: page("d", params), total: 1000 };
        // The first sorted page arrives; loading more finds the server unable to sort.
        return Number(params.get("offset")) === 0
          ? { items: page("s", params), total: 1000, sort: { status: "ready" } }
          : { items: page("d", params), total: 1000, sort: { status: "failed" } };
      },
    });
    try {
      const { getResultSurfaceState } = await connectViewer();
      await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
      await vi.waitFor(() => expect(observers.length).toBeGreaterThan(0));
      observers.at(-1)!([{ isIntersecting: true }]);

      await vi.waitFor(() => {
        const last = new URLSearchParams(listRequests().at(-1)!.url.split("?")[1]);
        expect(last.has("sort")).toBe(false);
        expect(last.get("offset")).toBe("0");
      });
      await vi.waitFor(() => {
        const surface = getResultSurfaceState();
        const ids = surface.kind === "list" ? surface.items.map((item) => item.id) : [];
        expect(ids[0]).toBe("d0");
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.some((id) => String(id).startsWith("s"))).toBe(false);
      });
    } finally {
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });

  test("asks the server for the extensions when loading more tiles stops short of the total", async () => {
    history.replaceState(null, "", "/viewer?view=tiles");
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    } });
    // Eagle says the list holds 5 items, but the page after the first comes back empty.
    const { listRequests, requests } = serveViewer({
      items: (params) => Number(params.get("offset")) === 0
        ? { items: [{ id: "a", ext: "jpg" }, { id: "b", ext: "png" }], total: 5 }
        : { items: [], total: 5 },
    });
    try {
      const { getResultSurfaceState, shellActions } = await connectViewer();
      await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
      await vi.waitFor(() => expect(observers.length).toBeGreaterThan(0));
      observers.at(-1)!([{ isIntersecting: true }]);
      await vi.waitFor(() => expect(listRequests().some((request) => new URLSearchParams(request.url.split("?")[1]).get("offset") === "2")).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 20));

      // The two items shown are not the whole list, so the menu can't be built from them.
      shellActions.openMediaTypes();
      await vi.waitFor(() => expect(requests.some((request) => request.url.startsWith("/api/item-types"))).toBe(true));
    } finally {
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });

  test("asks the server for the extensions when the sorted list may be missing items", async () => {
    history.replaceState(null, "", "/viewer?sort=name");
    // Every item the index holds is shown, but the server says its index is missing some.
    const { requests } = serveViewer({
      features: { sort: true },
      items: () => ({ items: [{ id: "a", ext: "jpg" }], total: 1, sort: { status: "ready", complete: false } }),
    });
    const { getResultSurfaceState, shellActions } = await connectViewer();
    await vi.waitFor(() => {
      const surface = getResultSurfaceState();
      expect(surface.kind === "list" && surface.items.map((item) => item.id)).toEqual(["a"]);
    });
    shellActions.openMediaTypes();
    await vi.waitFor(() => expect(requests.some((request) => request.url.startsWith("/api/item-types"))).toBe(true));
  });

  test.each([
    // An item added at the top pushes B into the next page.
    { name: "repeats an item", nextPage: { items: [{ id: "b", ext: "png" }], total: 3 } },
    // C was removed, so the next page skips ahead; the item count still adds up.
    { name: "reports another total", nextPage: { items: [{ id: "d", ext: "png" }], total: 3 } },
  ])("asks the server for the extensions when a later tile page $name", async ({ nextPage }) => {
    history.replaceState(null, "", "/viewer?view=tiles");
    const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    Object.defineProperty(globalThis, "IntersectionObserver", { configurable: true, value: class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    } });
    const firstTotal = nextPage.items[0].id === "b" ? 3 : 4;
    const { listRequests, requests } = serveViewer({
      items: (params) => Number(params.get("offset")) === 0
        ? { items: [{ id: "a", ext: "jpg" }, { id: "b", ext: "png" }], total: firstTotal }
        : nextPage,
    });
    try {
      const { getResultSurfaceState, shellActions } = await connectViewer();
      await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
      await vi.waitFor(() => expect(observers.length).toBeGreaterThan(0));
      observers.at(-1)!([{ isIntersecting: true }]);
      await vi.waitFor(() => expect(listRequests().some((request) => new URLSearchParams(request.url.split("?")[1]).get("offset") === "2")).toBe(true));
      await vi.waitFor(() => {
        const surface = getResultSurfaceState();
        expect(surface.kind === "list" && surface.items.length).toBe(3);
      });

      shellActions.openMediaTypes();
      await vi.waitFor(() => expect(requests.some((request) => request.url.startsWith("/api/item-types"))).toBe(true));
    } finally {
      delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
    }
  });

  test("drops the sort and hides the menu when the server stops sorting", async () => {
    history.replaceState(null, "", "/viewer?sort=name");
    // The viewer connected while Advanced Sort was on; the server then restarted with it off.
    const { listRequests } = serveViewer({ features: { sort: true }, items: () => ({ items: [{ id: "default" }], total: 1 }) });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: false, selectedSort: "", hasResettableFilters: false });
    expect(new URLSearchParams(window.location.search).has("sort")).toBe(false);
    const before = listRequests().length;
    shellActions.changeRating("5");
    await vi.waitFor(() => expect(listRequests().length).toBeGreaterThan(before));
    expect(new URLSearchParams(listRequests().at(-1)!.url.split("?")[1]).has("sort")).toBe(false);
  });

  test("ignores a sort in the URL when the server doesn't offer sorting", async () => {
    history.replaceState(null, "", "/viewer?sort=name");
    const { listRequests } = serveViewer({ items: () => ({ items: [{ id: "x" }], total: 1 }) });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    for (const request of listRequests()) {
      expect(new URLSearchParams(request.url.split("?")[1]).has("sort")).toBe(false);
    }
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: false, selectedSort: "", hasResettableFilters: false });
  });

  test("Reset filters and the library title clear the sort like a filter; picking a sort asks for it", async () => {
    history.replaceState(null, "", "/viewer?sort=name&ext=png");
    const { listRequests } = serveViewer({
      features: { sort: true },
      items: (params) => ({ items: [{ id: "x" }], total: 1, ...(params.get("sort") ? { sort: { status: "ready" } } : {}) }),
    });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState().kind).toBe("list"));
    expect(getSearchControlsState()).toMatchObject({ selectedSort: "name", hasResettableFilters: true });
    const lastParams = () => new URLSearchParams(listRequests().at(-1)!.url.split("?")[1]);
    expect(lastParams().get("sort")).toBe("name");

    shellActions.resetFilters();
    await vi.waitFor(() => expect(lastParams().has("sort")).toBe(false));
    expect(lastParams().has("ext")).toBe(false);
    expect(getSearchControlsState()).toMatchObject({ selectedSort: "", hasResettableFilters: false });

    shellActions.changeSort("filesize", "desc");
    await vi.waitFor(() => expect(lastParams().get("sort")).toBe("filesize"));
    expect(lastParams().get("order")).toBe("desc");
    expect(new URLSearchParams(window.location.search).get("sort")).toBe("filesize");
    // Sorting alone counts as resettable, but not as narrowing the results.
    expect(getSearchControlsState()).toMatchObject({ hasResettableFilters: true, hasActiveFilters: false });

    shellActions.openAllItems();
    await vi.waitFor(() => expect(lastParams().has("sort")).toBe(false));
    expect(new URLSearchParams(window.location.search).has("sort")).toBe(false);
  });
});

describe("viewer app Search in", () => {
  let dom: JSDOM;

  beforeEach(() => {
    vi.resetModules();
    dom = installDom();
    vi.spyOn(dom.window, "scrollTo").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    dom.window.close();
    delete (globalThis as { document?: Document }).document;
    delete (globalThis as { window?: Window & typeof globalThis }).window;
    delete (globalThis as { navigator?: Navigator }).navigator;
    delete (globalThis as { history?: History }).history;
    delete (globalThis as { location?: Location }).location;
    delete (globalThis as { FormData?: typeof FormData }).FormData;
    delete (globalThis as { HTMLInputElement?: typeof HTMLInputElement }).HTMLInputElement;
    delete (globalThis as { fetch?: typeof fetch }).fetch;
  });

  type ItemsAnswer = Response | Promise<Response>;
  // A signed-in viewer on a server with (or without) Search in. `items` answers each list request;
  // by default a limited request is echoed, as the server does.
  function serveViewer({ features = { searchFields: true }, items }: {
    features?: { searchFields?: boolean; sort?: boolean };
    items?: (params: URLSearchParams) => ItemsAnswer;
  } = {}) {
    const requests: string[] = [];
    const sortIndex = features.sort ? { sortIndex: { status: "ready", loaded: 2, total: 2 } } : {};
    Object.defineProperty(globalThis, "fetch", { configurable: true, value: vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      requests.push(url);
      if (url === "/api/auth/status") return jsonResponse({ authenticated: true, required: false });
      if (url === "/api/connect") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib", name: "Library" }, features, ...sortIndex });
      if (url === "/api/health") return jsonResponse({ app: { version: "1.0" }, library: { id: "lib", name: "Library" }, libraryStatus: "shared", features, ...sortIndex });
      if (url === "/api/folders" || url === "/api/smart-folders") return jsonResponse({ items: [] });
      if (url.startsWith("/api/items?")) {
        const params = new URLSearchParams(url.split("?")[1]);
        if (items) return items(params);
        const field = params.get("searchFields");
        return jsonResponse({ items: [{ id: field ? `in-${field}` : "all" }], total: 1, ...(field ? { searchFields: field } : {}) });
      }
      return jsonResponse({ items: [], total: 0 });
    }) });
    const listParams = () => requests
      .filter((url) => url.startsWith("/api/items?"))
      .map((url) => new URLSearchParams(url.split("?")[1]))
      .filter((params) => params.get("limit") !== "1");
    return { listParams, requests };
  }

  async function connectViewer() {
    const { initViewer } = await import("./viewerApp");
    const shellActions = await import("./viewer/shellActions");
    const { getLoginConnectState } = await import("./viewer/loginConnectState");
    const { getResultSurfaceState } = await import("./viewer/resultSurfaceState");
    const { getSearchControlsState } = await import("./viewer/searchControlsState");
    const searchFields = await import("./viewer/searchFieldsState");
    await initViewer();
    await vi.waitFor(() => expect(getLoginConnectState().authenticated).toBe(true));
    shellActions.submitConnection({ currentTarget: document.querySelector<HTMLFormElement>("#connectForm")!, preventDefault() {} });
    return { getResultSurfaceState, getSearchControlsState, searchFields, shellActions };
  }

  const shownIds = (surface: { kind: string; items?: readonly { id?: string }[] }) => (surface.kind === "list" ? surface.items!.map((item) => item.id) : surface.kind);

  test("a saved choice is applied after a reload, labelled in the header, and played by the slideshow", async () => {
    window.localStorage.setItem("eagleSearchIn", "annotation");
    history.replaceState(null, "", "/viewer?q=fox&ext=jpg");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-annotation"]));
    expect(listParams()).toHaveLength(1);
    expect(listParams()[0].get("searchFields")).toBe("annotation");
    expect(listParams()[0].get("q")).toBe("fox");
    expect(listParams()[0].get("offset")).toBe("0");
    expect(getSearchControlsState()).toMatchObject({ searchFieldsAvailable: true, listSearchField: "annotation" });
    expect(getSearchControlsState().appliedQuery).toMatchObject({ libraryId: "lib", query: "fox", searchField: "annotation", ext: "jpg", sort: "" });
  });

  test("on a server without Search in the saved choice is kept but not applied or labelled", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox");
    const { listParams } = serveViewer({ features: {} });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    expect(listParams()[0].has("searchFields")).toBe(false);
    expect(getSearchControlsState()).toMatchObject({ searchFieldsAvailable: false, listSearchField: null });
    expect(window.localStorage.getItem("eagleSearchIn")).toBe("name");
  });

  test("changing the field reloads page one once with search text, and sends nothing without it", async () => {
    history.replaceState(null, "", "/viewer?q=fox&view=list&page=3");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState, searchFields, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    expect(listParams()[0].get("offset")).not.toBe("0");

    searchFields.setSearchField("url");
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-url"]));
    expect(listParams()).toHaveLength(2);
    expect(listParams()[1].get("searchFields")).toBe("url");
    expect(listParams()[1].get("offset")).toBe("0");
    expect(new URLSearchParams(window.location.search).get("page")).toBe("1");
    expect(window.localStorage.getItem("eagleSearchIn")).toBe("url");

    // Without text the choice is only remembered.
    vi.useFakeTimers();
    shellActions.changeSearchQuery({ currentTarget: { value: "" } });
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await vi.waitFor(() => expect(listParams()).toHaveLength(3));
    expect(listParams()[2].has("searchFields")).toBe(false);
    expect(getSearchControlsState().listSearchField).toBeNull();
    searchFields.setSearchField("name");
    expect(listParams()).toHaveLength(3);
    expect(window.localStorage.getItem("eagleSearchIn")).toBe("name");
  });

  test("Reset filters returns Search in to All fields with one page-one request", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox&ext=jpg&view=list&page=2");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState, searchFields, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-name"]));
    const before = listParams().length;
    shellActions.resetFilters();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    const after = listParams().slice(before);
    expect(after).toHaveLength(1);
    expect(after[0].has("searchFields")).toBe(false);
    expect(after[0].has("q")).toBe(false);
    expect(after[0].get("offset")).toBe("0");
    expect(searchFields.getSearchField()).toBeNull();
    expect(window.localStorage.getItem("eagleSearchIn")).toBeNull();
    expect(getSearchControlsState().listSearchField).toBeNull();
  });

  test("several ratings while limited: no request, older answers dropped, Preview closed, filters kept for All fields", async () => {
    window.localStorage.setItem("eagleSearchIn", "annotation");
    history.replaceState(null, "", "/viewer?q=fox&tag=wild&ext=jpg&rating=5");
    let releaseSlow!: () => void;
    const { listParams } = serveViewer({
      items: (params) => {
        if (params.get("q") === "slow" && params.get("searchFields")) return new Promise((resolve) => { releaseSlow = () => resolve(jsonResponse({ items: [{ id: "stale" }], total: 1, searchFields: "annotation" })); });
        const field = params.get("searchFields");
        return jsonResponse({ items: [{ id: field ? `in-${field}` : "all", ext: "jpg" }], total: 1, ...(field ? { searchFields: field } : {}) });
      },
    });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-annotation"]));
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    const surface = getResultSurfaceState();
    if (surface.kind !== "list") throw new Error("no list");
    surface.onOpenPreview(surface.items[0]);
    expect(getPreviewDialogState().open).toBe(true);
    expect(getSearchControlsState().listQueryKey).not.toBe("");

    // A limited search still in flight when the rating becomes a multi-select.
    vi.useFakeTimers();
    shellActions.changeSearchQuery({ currentTarget: { value: "slow" } });
    await vi.advanceTimersByTimeAsync(250);
    vi.useRealTimers();
    await vi.waitFor(() => expect(listParams().some((params) => params.get("q") === "slow")).toBe(true));
    const before = listParams().length;
    shellActions.changeRating("5,4");
    const notice = getResultSurfaceState();
    expect(notice).toMatchObject({ kind: "message", text: "Search in Note works with one rating at a time." });
    expect(listParams()).toHaveLength(before);
    expect(getPreviewDialogState().open).toBe(false);
    expect(getSearchControlsState()).toMatchObject({ appliedQuery: null, listQueryKey: "", listSearchField: "annotation" });
    releaseSlow();
    await flushMicrotasks();
    expect(getResultSurfaceState()).toBe(notice);

    // Search all fields keeps the text, tags, type and both ratings.
    const action = notice.kind === "message" ? notice.actions?.find((entry) => entry.label === "Search all fields") : undefined;
    action!.onClick();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    const last = listParams().at(-1)!;
    expect(last.has("searchFields")).toBe(false);
    expect(Object.fromEntries([...last].filter(([key]) => !["offset", "limit"].includes(key)))).toEqual({ q: "slow", tags: "wild", ext: "jpg", rating: "5,4" });
    expect(listParams().length).toBe(before + 1);
  });

  test("a failed or unsupported limited search names the field, keeps it, and offers Retry and Search all fields", async () => {
    window.localStorage.setItem("eagleSearchIn", "url");
    history.replaceState(null, "", "/viewer?q=fox");
    let mode: "unsupported" | "no-echo" | "ok" = "unsupported";
    const { listParams } = serveViewer({
      items: (params) => {
        if (!params.get("searchFields")) return jsonResponse({ items: [{ id: "all" }], total: 1 });
        if (mode === "unsupported") return errorResponse(400, { error: "This server can't limit a search to one field", code: "SEARCH_FIELDS_UNSUPPORTED" });
        if (mode === "no-echo") return jsonResponse({ items: [{ id: "every-item" }], total: 99 });
        return jsonResponse({ items: [{ id: "in-url" }], total: 1, searchFields: "url" });
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { getResultSurfaceState, getSearchControlsState, searchFields } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState()).toMatchObject({ kind: "message", title: "Search in URL failed", text: "This server can't limit a search to one field." }));
    expect(searchFields.getSearchField()).toBe("url");
    expect(getSearchControlsState()).toMatchObject({ appliedQuery: null, listQueryKey: "" });
    const actions = () => {
      const surface = getResultSurfaceState();
      return surface.kind === "message" ? surface.actions ?? [] : [];
    };
    expect(actions().map((action) => action.label)).toEqual(["Retry", "Search all fields"]);

    // An older server answering every item is a failure too, never shown as limited results.
    mode = "no-echo";
    actions()[0].onClick();
    await vi.waitFor(() => expect(listParams()).toHaveLength(2));
    await vi.waitFor(() => expect(getResultSurfaceState()).toMatchObject({ kind: "message", title: "Search in URL failed" }));

    mode = "ok";
    actions()[0].onClick();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-url"]));
    expect(getSearchControlsState().appliedQuery).toMatchObject({ searchField: "url" });
  });

  test("a limited search is in the backend's order: no sort sent, the control says so, and the sort comes back after", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox&sort=name&order=asc");
    const { listParams } = serveViewer({
      features: { searchFields: true, sort: true },
      items: (params) => {
        const field = params.get("searchFields");
        if (field) return jsonResponse({ items: [{ id: "in-name" }], total: 1, searchFields: field });
        return jsonResponse({ items: [{ id: "sorted" }], total: 1, ...(params.get("sort") ? { sort: { status: "ready" } } : {}) });
      },
    });
    const { getResultSurfaceState, getSearchControlsState, searchFields } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-name"]));
    expect(listParams()[0].has("sort")).toBe(false);
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: false, sortPreparing: "Eagle order while searching in Name", selectedSort: "name" });

    searchFields.setSearchField(null);
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["sorted"]));
    expect(listParams().at(-1)!.get("sort")).toBe("name");
    expect(getSearchControlsState()).toMatchObject({ sortAvailable: true, sortPreparing: "" });
  });

  test("entering the one-rating notice closes the filter panel so its action is reachable, keeping every filter", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox&rating=5&filters=1");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["in-name"]));
    expect(getSearchControlsState().filtersOpen).toBe(true);
    const before = listParams().length;
    vi.useFakeTimers();
    shellActions.changeRating("5,4");
    expect(getResultSurfaceState()).toMatchObject({ kind: "message", text: "Search in Name works with one rating at a time." });
    expect(getSearchControlsState()).toMatchObject({ filtersOpen: false, searchQuery: "fox", selectedRating: "5,4" });
    expect(new URLSearchParams(window.location.search).has("filters")).toBe(false);
    // Focus moves to the action once it is rendered (here a stand-in element).
    const action = document.createElement("button");
    action.id = "searchAllFields";
    document.body.append(action);
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(document.activeElement).toBe(action);
    expect(listParams()).toHaveLength(before);
  });

  test("history navigation to another limited list hides the old preview at once, and shows the address's item if the new list has it", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox");
    const held = new Map<string, () => void>();
    serveViewer({
      items: (params) => {
        const query = params.get("q") || "";
        const answer = () => jsonResponse({ items: query === "nomatch" ? [] : [{ id: "fox-1", ext: "jpg" }, { id: "fox-2", ext: "jpg" }], total: query === "nomatch" ? 0 : 2, searchFields: params.get("searchFields") });
        if (query.startsWith("held-") || query === "nomatch") return new Promise((resolve) => { held.set(query, () => resolve(answer())); });
        return answer();
      },
    });
    const { getResultSurfaceState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["fox-1", "fox-2"]));
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    const { getPreviewBodyState } = await import("./viewer/previewBodyState");
    const openFox = () => {
      const surface = getResultSurfaceState();
      if (surface.kind !== "list") throw new Error("no list");
      surface.onOpenPreview(surface.items[0]);
    };
    openFox();
    expect(getPreviewDialogState().open).toBe(true);

    // Back to a list without the item, its answer held: the preview goes away while it loads.
    history.replaceState(null, "", "/viewer?q=nomatch");
    shellActions.handleUrlPop();
    expect(getPreviewDialogState().open).toBe(false);
    expect(getPreviewBodyState()?.item).toBeFalsy();
    held.get("nomatch")!();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toBe("empty"));
    expect(getPreviewDialogState().open).toBe(false);
    expect(new URLSearchParams(window.location.search).has("item")).toBe(false);

    // A history entry whose list has the item: hidden while pending, shown again once it loads.
    history.replaceState(null, "", "/viewer?q=fox");
    shellActions.handleUrlPop();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["fox-1", "fox-2"]));
    openFox();
    history.replaceState(null, "", "/viewer?q=held-fox&item=fox-1");
    shellActions.handleUrlPop();
    expect(getPreviewDialogState().open).toBe(false);
    held.get("held-fox")!();
    await vi.waitFor(() => expect(getPreviewDialogState().open).toBe(true));
    expect(getPreviewBodyState()?.item?.id).toBe("fox-1");
    expect(new URLSearchParams(window.location.search).get("item")).toBe("fox-1");
  });

  // The preview invariant for list loads: Preview never shows an item of a list other than the one
  // requested. Each row is a history entry the viewer can go back or forward to while a limited
  // preview is open and a page of the same limited list is still loading; that stale answer must
  // not come back. Another list hides the preview at once; the same list keeps it until it loads.
  test.each([
    { view: "All Tags", url: "/viewer?section=tags", ids: null, hidden: true, shown: null },
    { view: "All (no item in the address)", url: "/viewer?view=list", ids: ["all-1"], hidden: true, shown: null },
    { view: "All, with the item in its list", url: "/viewer?view=list&item=fox-1", ids: ["fox-1", "all-1"], hidden: true, shown: "fox-1" },
    { view: "a folder without the item", url: "/viewer?view=list&folder=f1&item=fox-1", ids: ["folder-1"], hidden: true, shown: null },
    { view: "a folder with the item", url: "/viewer?view=list&folder=f1&item=fox-1", ids: ["fox-1"], hidden: true, shown: "fox-1" },
    { view: "a smart folder", url: "/viewer?view=list&smartFolder=s1&q=fox", ids: ["smart-1"], hidden: true, shown: null },
    { view: "another limited list", url: "/viewer?view=list&q=cat&item=fox-1", ids: ["cat-1"], hidden: true, shown: null },
    { view: "the same limited list, still with the item", url: "/viewer?view=list&q=fox&item=fox-1", ids: ["fox-1", "fox-2"], hidden: false, shown: "fox-1" },
    { view: "the same limited list, the item gone from it", url: "/viewer?view=list&q=fox&item=fox-1", ids: ["fox-2"], hidden: false, shown: null },
    { view: "a scope waiting for one rating", url: "/viewer?view=list&q=fox&rating=5,4&item=fox-1", ids: null, hidden: true, shown: null },
  ])("history navigation from an open limited preview to $view keeps Preview on the list requested", async ({ url, ids, hidden, shown }) => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?view=list&q=fox");
    const held: Array<() => void> = [];
    let hold = false;
    serveViewer({
      items: (params) => {
        const field = params.get("searchFields");
        // Before the navigation: the limited list. The first held request is the stale page.
        const answerIds = !hold ? ["fox-1", "fox-2"] : !held.length ? ["stale-1"] : ids ?? [];
        const answer = () => jsonResponse({ items: answerIds.map((id) => ({ id, ext: "jpg" })), total: answerIds.length, ...(field ? { searchFields: field } : {}) });
        if (!hold) return answer();
        return new Promise((resolve) => { held.push(() => resolve(answer())); });
      },
    });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["fox-1", "fox-2"]));
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    const { getPreviewBodyState } = await import("./viewer/previewBodyState");
    const surface = getResultSurfaceState();
    if (surface.kind !== "list") throw new Error("no list");
    surface.onOpenPreview(surface.items[0]);
    expect(getPreviewDialogState().open).toBe(true);

    // Another page of the same list is in flight (as on main, the preview stays while it loads),
    // then history moves on to the row's view.
    hold = true;
    history.replaceState(null, "", "/viewer?view=list&q=fox&page=2&item=fox-1");
    shellActions.handleUrlPop();
    expect(getPreviewDialogState().open).toBe(true);
    history.replaceState(null, "", url);
    shellActions.handleUrlPop();
    expect(getPreviewDialogState().open).toBe(!hidden);
    if (hidden) expect(getPreviewBodyState()?.item).toBeFalsy();
    if (url.includes("section=tags")) {
      expect(new URLSearchParams(window.location.search).has("item")).toBe(false);
      expect(getSearchControlsState()).toMatchObject({ appliedQuery: null, listQueryKey: "" });
    }

    // Every answer arrives, the stale one first: only the row's own list is shown.
    for (const release of held.splice(0)) release();
    await flushMicrotasks();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(ids === null ? expect.anything() : ids.length ? ids : "empty"));
    expect(shownIds(getResultSurfaceState())).not.toEqual(["stale-1"]);
    expect(getPreviewDialogState().open).toBe(shown !== null);
    expect(getPreviewBodyState()?.item?.id ?? null).toBe(shown);
    expect(new URLSearchParams(window.location.search).get("item")).toBe(shown);
  });

  test("history that only opens or closes the information panel keeps the same list and the same mounted item", async () => {
    history.replaceState(null, "", "/viewer?view=list&q=fox");
    const { listParams } = serveViewer({ items: () => jsonResponse({ items: [{ id: "long-text", ext: "txt" }, { id: "song", ext: "wav" }], total: 2 }) });
    const { getResultSurfaceState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["long-text", "song"]));
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    const { getPreviewBodyState } = await import("./viewer/previewBodyState");
    const surface = getResultSurfaceState();
    if (surface.kind !== "list") throw new Error("no list");
    surface.onOpenPreview(surface.items[1]);
    const body = getPreviewBodyState();
    expect(body?.item?.id).toBe("song");
    shellActions.togglePreviewInfo();
    expect(new URLSearchParams(window.location.search).get("info")).toBe("1");
    const requests = listParams().length;

    // Back from the panel, then Forward to it again.
    history.replaceState(null, "", "/viewer?view=list&q=fox&item=song");
    shellActions.handleUrlPop();
    expect(getPreviewDialogState()).toMatchObject({ open: true, infoOpen: false });
    expect(getPreviewBodyState()).toBe(body);
    history.replaceState(null, "", "/viewer?view=list&q=fox&item=song&info=1");
    shellActions.handleUrlPop();
    expect(getPreviewDialogState()).toMatchObject({ open: true, infoOpen: true });
    expect(getPreviewBodyState()).toBe(body);
    await flushMicrotasks();
    expect(listParams()).toHaveLength(requests);
    expect(getResultSurfaceState()).toBe(surface);
  });

  test.each([
    { link: "an item outside the list", url: "/viewer?view=list&q=fox&item=QA063&info=1", total: 2, item: null, info: null },
    { link: "an item outside the list, Name saved", url: "/viewer?view=list&q=fox&item=QA063&info=1", total: 2, item: null, info: null, field: "name" },
    { link: "an item of the list", url: "/viewer?view=list&q=fox&item=fox-2&info=1", total: 2, item: "fox-2", info: "1" },
    { link: "an item tiles may still load further down", url: "/viewer?q=fox&item=QA063", total: 40, item: "QA063", info: null },
  ])("a direct link to $link keeps the address only for an item the list can show", async ({ url, total, item, info, field }) => {
    if (field) window.localStorage.setItem("eagleSearchIn", field);
    history.replaceState(null, "", url);
    serveViewer({ items: (params) => jsonResponse({ items: [{ id: "fox-1", ext: "jpg" }, { id: "fox-2", ext: "jpg" }], total, ...(params.get("searchFields") ? { searchFields: params.get("searchFields") } : {}) }) });
    const { getResultSurfaceState } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["fox-1", "fox-2"]));
    const { getPreviewDialogState } = await import("./viewer/previewDialogState");
    await flushMicrotasks();
    const params = new URLSearchParams(window.location.search);
    expect(params.get("item")).toBe(item);
    expect(params.get("info")).toBe(info);
    expect(getPreviewDialogState().open).toBe(item === "fox-2");
  });

  test("clearing a saved field alone from an empty folder shows the empty result again without Clear filters, with no list request", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?folder=uncategorized");
    const { listParams } = serveViewer({ items: () => jsonResponse({ items: [], total: 0 }) });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(getResultSurfaceState()).toMatchObject({ kind: "empty", hasClearableFilters: true }));
    const before = listParams().length;
    const surface = getResultSurfaceState();
    if (surface.kind !== "empty") throw new Error("not empty");
    surface.onClearFilters();
    expect(window.localStorage.getItem("eagleSearchIn")).toBeNull();
    expect(getResultSurfaceState()).toMatchObject({ kind: "empty", hasClearableFilters: false });
    expect(getSearchControlsState().hasResettableFilters).toBe(false);
    await flushMicrotasks();
    expect(listParams()).toHaveLength(before);
  });

  test.each([
    ["no sort status (sorting turned off)", {}],
    ["a failed sort", { sort: { status: "failed" } }],
  ])("after a first-page sort fallback (%s) the slideshow snapshot carries the default order", async (_label, sortAnswer) => {
    history.replaceState(null, "", "/viewer?q=fox&ext=jpg&sort=name&order=asc");
    serveViewer({
      features: { searchFields: true, sort: true },
      items: () => jsonResponse({ items: [{ id: "default-order" }], total: 1, ...sortAnswer }),
    });
    const { getResultSurfaceState, getSearchControlsState } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["default-order"]));
    const { appliedQueryKey } = await import("./viewer/searchControlsState");
    const { appliedQuery, listQueryKey } = getSearchControlsState();
    expect(appliedQuery).toMatchObject({ query: "fox", sort: "", order: "" });
    // The launcher compares these: they must name the same (shown) list.
    expect(listQueryKey).toBe(appliedQueryKey(appliedQuery!));
  });

  test("search text of only spaces from the address is no limited search", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=%20%20&rating=5,4");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState, searchFields } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    expect(listParams()).toHaveLength(1);
    expect(listParams()[0].has("searchFields")).toBe(false);
    expect(listParams()[0].get("rating")).toBe("5,4");
    expect(getSearchControlsState().listSearchField).toBeNull();
    // Changing the field reloads nothing either.
    searchFields.setSearchField("url");
    expect(listParams()).toHaveLength(1);
  });

  test("Reset filters works when Search in is the only choice, without reloading the list", async () => {
    window.localStorage.setItem("eagleSearchIn", "url");
    const { listParams } = serveViewer();
    const { getResultSurfaceState, getSearchControlsState, searchFields, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(shownIds(getResultSurfaceState())).toEqual(["all"]));
    expect(getSearchControlsState().hasResettableFilters).toBe(true);
    const before = listParams().length;
    shellActions.resetFilters();
    expect(searchFields.getSearchField()).toBeNull();
    expect(window.localStorage.getItem("eagleSearchIn")).toBeNull();
    expect(getSearchControlsState().hasResettableFilters).toBe(false);
    expect(listParams()).toHaveLength(before);
  });

  test("a library switch ends the applied list: a deferred limited answer released after it is dropped", async () => {
    window.localStorage.setItem("eagleSearchIn", "name");
    history.replaceState(null, "", "/viewer?q=fox");
    let release!: () => void;
    let first = true;
    serveViewer({
      items: (params) => {
        if (first) {
          first = false;
          return new Promise((resolve) => { release = () => resolve(jsonResponse({ items: [{ id: "old-library" }], total: 1, searchFields: params.get("searchFields") })); });
        }
        return jsonResponse({ items: [], total: 0 });
      },
    });
    const { getResultSurfaceState, getSearchControlsState, shellActions } = await connectViewer();
    await vi.waitFor(() => expect(getSearchControlsState().listQueryKey).not.toBe(""));
    const epochKey = getSearchControlsState().listQueryKey;
    shellActions.submitLogout();
    await vi.waitFor(() => expect(getSearchControlsState().listQueryKey).toBe(""));
    release();
    await flushMicrotasks();
    expect(shownIds(getResultSurfaceState())).not.toEqual(["old-library"]);
    expect(getSearchControlsState().appliedQuery).toBeNull();
    expect(epochKey).not.toBe("");
  });
});

// Lets every promise already settled run its continuations (no timers involved).
async function flushMicrotasks() {
  for (let index = 0; index < 50; index += 1) await Promise.resolve();
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

function errorResponse(status: number, body: unknown) {
  return {
    ok: false,
    status,
    json: async () => body,
  } as Response;
}
