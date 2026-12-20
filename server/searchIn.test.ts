// "Search in" (`searchFields` on /api/items) through the real route, on both backends: the plugin
// through the Eagle client with Eagle's HTTP answers faked, the standalone server through fsBackend.
import { afterEach, test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createViewerServer } from "./viewerServer.js";

const require = createRequire(import.meta.url);
const { createEagleClient } = require("../dist/.generated/plugin-service/eagleClient.cjs");
const { createFsBackend } = require("../dist/.generated/plugin-service/fsBackend.cjs");

type Viewer = ReturnType<typeof createViewerServer>;
const viewers: Viewer[] = [];
const libraries: string[] = [];

afterEach(async () => {
  for (const viewer of viewers.splice(0)) await viewer.stop();
  for (const path of libraries.splice(0)) await rm(path, { recursive: true, force: true });
});

// --- Plugin: Eagle's HTTP API, faked ------------------------------------------------------------

interface EagleCall { path: string; body: Record<string, unknown> | null }

function fakeEagle(page: (body: Record<string, unknown>) => unknown = () => ({ data: [{ id: "x" }], total: 69, offset: 0, limit: 30 })) {
  const calls: EagleCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { body?: string } = {}) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path, body });
      const data = path === "/api/v2/app/info"
        ? { version: "4.0.0", buildVersion: "20260401" }
        : path === "/api/v2/library/info"
        ? { path: "/tmp/Probe.library", name: "Probe" }
        : path === "/api/v2/item/get"
        ? page(body)
        : path === "/api/v2/item/query"
        ? { data: [{ id: "all-fields" }], total: 1, offset: 0, limit: 30 }
        : path === "/api/v2/smartFolder/get"
        ? { id: "S1", name: "Smart", imageCount: 1, children: [] }
        : path === "/api/v2/smartFolder/getItems"
        ? { data: [{ id: "smart" }], total: 1, offset: 0, limit: 30 }
        : null;
      return new Response(JSON.stringify({ status: "success", data }), { headers: { "Content-Type": "application/json" } });
    },
  });
  const itemGets = () => calls.filter((call) => call.path === "/api/v2/item/get");
  const itemCalls = () => calls.filter((call) => call.path.startsWith("/api/v2/item/"));
  return { calls, client, itemCalls, itemGets };
}

async function start(options: Record<string, unknown>) {
  const viewer = createViewerServer({ host: "127.0.0.1", port: 0, viewerPassword: "", ...options });
  viewers.push(viewer);
  await viewer.start();
  const origin = `http://127.0.0.1:${viewer.status().port}`;
  const health = await (await fetch(`${origin}/api/health`)).json();
  const headers = { "X-Library-Id": health.library.id };
  const items = async (query: string) => {
    const response = await fetch(`${origin}/api/items?${query}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  const connect = async () => (await fetch(`${origin}/api/connect`, { method: "POST", headers: { ...headers, Origin: origin, "Content-Type": "application/json" }, body: "{}" })).json();
  return { connect, health, items, origin };
}

const withoutFields = ({ fields: _fields, ...body }: Record<string, unknown>) => body;

test("plugin: each field alone is one item/get with Eagle's field, answered as Eagle's page", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });

  const name = await items("q=%20Red%E3%80%80fox%20%20photo%20&searchFields=name&offset=30&limit=30");
  assert.equal(name.status, 200);
  assert.deepEqual(name.body, { items: [{ id: "x" }], total: 69, offset: 0, limit: 30, searchFields: "name" });
  // Words split on any whitespace, U+3000 included.
  assert.deepEqual(withoutFields(eagle.itemGets()[0].body!), { offset: 30, limit: 30, keywords: ["Red", "fox", "photo"] });

  await items("q=%20red%20fox%20&searchFields=annotation");
  assert.deepEqual(withoutFields(eagle.itemGets()[1].body!), { offset: 0, limit: 30, annotation: "red fox" });

  await items("q=example.com%2F%3Fa%3Db%26c&searchFields=url");
  assert.deepEqual(withoutFields(eagle.itemGets()[2].body!), { offset: 0, limit: 30, url: "example.com/?a=b&c" });

  // Literal text: operators are not interpreted.
  await items(`q=${encodeURIComponent('-y OR "q"')}&searchFields=annotation`);
  assert.deepEqual(withoutFields(eagle.itemGets()[3].body!), { offset: 0, limit: 30, annotation: '-y OR "q"' });

  assert.equal(eagle.itemCalls().length, 4);
  assert.ok(eagle.itemGets().every((call) => !("ratings" in call.body!)));
});

test("plugin: a limited search ANDs every filter in the same call, ignores sort, and passes paging through", async () => {
  const eagle = fakeEagle((body) => ({ data: [{ id: "deep" }], total: 1234, offset: body.offset, limit: body.limit }));
  const { items } = await start({ eagleClient: eagle.client, experimentalSort: true });
  const page = await items("q=fox&searchFields=name&folderId=F1&ext=jpg&rating=3&tags=wild&tags=red&sort=name&order=asc&offset=1200&limit=30");
  assert.equal(page.status, 200);
  assert.deepEqual(page.body, { items: [{ id: "deep" }], total: 1234, offset: 1200, limit: 30, searchFields: "name" });
  assert.equal("sort" in page.body, false);
  assert.deepEqual(eagle.itemCalls().map((call) => call.path), ["/api/v2/item/get"]);
  assert.deepEqual(withoutFields(eagle.itemGets()[0].body!), {
    offset: 1200, limit: 30, folders: ["F1"], ext: "jpg", keywords: ["fox"], tags: ["wild", "red"], rating: 3,
  });

  // Unfiled and Untagged, and route bounds applied before Eagle is asked.
  await items("q=x&searchFields=url&folderId=__uncategorized__&rating=0&limit=5000&offset=9999999");
  assert.deepEqual(withoutFields(eagle.itemGets()[1].body!), { offset: 1000000, limit: 1000, isUnfiled: true, url: "x", rating: 0 });
  await items("q=x&searchFields=annotation&folderId=__untagged__&limit=0&offset=-5");
  assert.deepEqual(withoutFields(eagle.itemGets()[2].body!), { offset: 0, limit: 30, isUntagged: true, annotation: "x" });
});

test("plugin: pages of a limited search are Eagle's own, disjoint, with one total and Eagle's order", async () => {
  // A page-specific Eagle: 70 matches, newest first, two sharing a time and one with no date.
  const all = Array.from({ length: 70 }, (_, index) => ({ id: `m${index}`, ...(index === 69 ? {} : { modificationTime: index === 1 ? 1000 : 1000 - index }) }));
  const eagle = fakeEagle((body) => {
    const offset = Number(body.offset);
    const limit = Number(body.limit);
    return { data: all.slice(offset, offset + limit), total: all.length, offset, limit };
  });
  const { items } = await start({ eagleClient: eagle.client });
  const pages = [await items("q=red%20fox&searchFields=name&offset=0&limit=30"), await items("q=red%20fox&searchFields=name&offset=30&limit=30"), await items("q=red%20fox&searchFields=name&offset=60&limit=30")];
  assert.deepEqual(pages.map((page) => page.body.total), [70, 70, 70]);
  assert.deepEqual(pages.map((page) => page.body.items.length), [30, 30, 10]);
  // Exactly Eagle's items in Eagle's order (ties and a missing date included): nothing re-sorted or dropped.
  assert.deepEqual(pages.flatMap((page) => page.body.items), all);
  assert.deepEqual(eagle.itemGets().map((call) => [call.body!.offset, call.body!.limit, call.body!.keywords]), [[0, 30, ["red", "fox"]], [30, 30, ["red", "fox"]], [60, 30, ["red", "fox"]]]);
  assert.equal(eagle.itemCalls().length, 3);
});

test("plugin: the extension is forwarded exactly as given (Eagle compares the stored value as it is)", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });
  await items("q=fox&searchFields=annotation&ext=PNG");
  await items("q=fox&searchFields=annotation&ext=png");
  assert.deepEqual(eagle.itemGets().map((call) => call.body!.ext), ["PNG", "png"]);
});

test("plugin: a valid field in a smart folder is ignored: the smart folder's own listing, no echo, no item/get", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });
  const answer = await items("q=fox&searchFields=name&smartFolderId=S1&rating=5,4");
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.items, [{ id: "smart" }]);
  assert.equal("searchFields" in answer.body, false);
  assert.equal(eagle.itemGets().length, 0);
  assert.equal(eagle.calls.filter((call) => call.path === "/api/v2/smartFolder/getItems").length, 1);
});

test("plugin: without searchFields, or when it doesn't apply, the listing is main's", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });
  // All fields: Eagle's item/query, no echo.
  const all = await items("q=fox");
  assert.deepEqual(all.body, { items: [{ id: "all-fields" }], total: 1, offset: 0, limit: 30 });
  // All fields with a filter: one name substring.
  await items("q=red%20fox&ext=jpg");
  assert.deepEqual(withoutFields(eagle.itemGets()[0].body!), { offset: 0, limit: 30, ext: "jpg", keywords: ["red fox"] });
  // A blank query: searchFields is checked but ignored (smart folders: see the test above).
  const blank = await items("q=%20%20&searchFields=url");
  assert.equal(blank.status, 200);
  assert.equal("searchFields" in blank.body, false);
  assert.deepEqual(withoutFields(eagle.itemGets()[1].body!), { offset: 0, limit: 30 });
  // All fields with several ratings is still split by rating, as on main.
  await items("q=fox&ext=jpg&rating=5,0");
  assert.ok(eagle.itemGets().length > 3);
});

test("invalid searchFields is refused before anything else, with no Eagle request", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });
  for (const query of [
    "q=fox&searchFields=",
    "q=fox&searchFields=comments",
    "q=fox&searchFields=name,url",
    "q=fox&searchFields=Name",
    "q=fox&searchFields=name&searchFields=name",
    "q=fox&searchFields=name&searchFields=url",
    "searchFields=bogus",
    "q=fox&searchFields=bogus&smartFolderId=S1",
    "q=fox&searchFields=bogus&rating=5,4",
  ]) {
    const answer = await items(query);
    assert.equal(answer.status, 400, query);
    assert.equal(answer.body.code, "INVALID_SEARCH_FIELDS", query);
  }
  assert.equal(eagle.itemCalls().length, 0);
});

test("several ratings with a limited search are refused (SEARCH_FIELDS_ONE_RATING), with no Eagle request", async () => {
  const eagle = fakeEagle();
  const { items } = await start({ eagleClient: eagle.client });
  for (const field of ["name", "annotation", "url"]) {
    const answer = await items(`q=fox&searchFields=${field}&rating=5,0`);
    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, "SEARCH_FIELDS_ONE_RATING");
    assert.equal("searchFields" in answer.body, false);
  }
  assert.equal(eagle.itemCalls().length, 0);
  // The same rating twice, or a rating with junk, is one rating.
  assert.equal((await items("q=fox&searchFields=name&rating=3,3,x")).status, 200);
  assert.equal(withoutFields(eagle.itemGets()[0].body!).rating, 3);
  assert.equal(eagle.itemCalls().length, 1);
});

test("plugin with Search in switched off: not advertised, and a limited request is refused with no item/get", async () => {
  const eagle = fakeEagle();
  const { connect, health, items } = await start({ eagleClient: eagle.client, pluginSearchIn: false, experimentalSort: true });
  assert.equal(health.features?.searchFields, undefined);
  assert.deepEqual((await connect()).features, { sort: true });
  const answer = await items("q=fox&searchFields=annotation");
  assert.equal(answer.status, 400);
  assert.equal(answer.body.code, "SEARCH_FIELDS_UNSUPPORTED");
  assert.equal("searchFields" in answer.body, false);
  assert.equal(eagle.itemCalls().length, 0);
  // Ordinary listings keep working.
  assert.equal((await items("q=fox")).status, 200);
});

test("plugin with Search in on (the default) advertises it on connect and health", async () => {
  const eagle = fakeEagle();
  const { connect, health } = await start({ eagleClient: eagle.client });
  assert.deepEqual(health.features, { searchFields: true });
  assert.deepEqual((await connect()).features, { searchFields: true });
  assert.equal(eagle.itemCalls().length, 0);
});

// --- Standalone: fsBackend ------------------------------------------------------------------------

interface TestItem { id: string; name: string; modificationTime: number; ext?: string; star?: number; tags?: string[]; folders?: string[]; annotation?: string; url?: string }

const FOLDERS = [
  { id: "OPEN", name: "Open", children: [], password: "" },
  { id: "LOCK", name: "Locked", children: [{ id: "INNER", name: "Inner", children: [] }], password: "secret" },
];

async function createLibrary(items: TestItem[]) {
  const libraryPath = join(await mkdtemp(join(tmpdir(), "search-in-")), "Probe.library");
  libraries.push(libraryPath);
  await mkdir(join(libraryPath, "images"), { recursive: true });
  await writeFile(join(libraryPath, "metadata.json"), JSON.stringify({ folders: FOLDERS, smartFolders: [], quickAccess: [], tagsGroups: [], modificationTime: 1, applicationVersion: "4.0.0" }));
  await writeFile(join(libraryPath, "tags.json"), JSON.stringify({ historyTags: [], starredTags: [] }));
  const mtime: Record<string, number> = {};
  for (const item of items) {
    const dir = join(libraryPath, "images", `${item.id}.info`);
    await mkdir(dir, { recursive: true });
    const ext = item.ext ?? "png";
    await writeFile(join(dir, "metadata.json"), JSON.stringify({ ext, tags: [], folders: [], isDeleted: false, ...item }));
    await writeFile(join(dir, `${item.name}.${ext}`), "file");
    mtime[item.id] = item.modificationTime;
  }
  await writeFile(join(libraryPath, "mtime.json"), JSON.stringify({ ...mtime, all: items.length }));
  return libraryPath;
}

const PROBE_ITEMS: TestItem[] = [
  { id: "OPEN1", name: "zprobe open", folders: ["OPEN"], star: 3, tags: ["t"], modificationTime: 50, annotation: "zprobe note", url: "https://zprobe.example/open" },
  { id: "NONE1", name: "zprobe none", modificationTime: 40, annotation: "ZPROBE", url: "https://zprobe.example/none" },
  { id: "LOCK1", name: "zprobe lock", folders: ["LOCK"], star: 3, tags: ["t"], modificationTime: 90, annotation: "zprobe", url: "https://zprobe.example/lock" },
  { id: "CHILD1", name: "zprobe child", folders: ["INNER"], modificationTime: 80, annotation: "zprobe", url: "https://zprobe.example/child" },
  { id: "MIXED1", name: "zprobe mixed", folders: ["OPEN", "LOCK"], star: 3, tags: ["t"], modificationTime: 70, annotation: "zprobe", url: "https://zprobe.example/mixed" },
];
const ids = (body: { items: Array<{ id: string }> }) => body.items.map((item) => item.id);

test("standalone: each field alone through the route, never listing or counting locked items", async () => {
  const { connect, health, items } = await start({ backend: createFsBackend({ libraryPath: await createLibrary(PROBE_ITEMS) }) });
  assert.deepEqual(health.features, { searchFields: true });
  assert.deepEqual((await connect()).features, { searchFields: true });
  for (const [query, expected] of [
    ["q=ZPROBE&searchFields=name", ["OPEN1", "NONE1"]],
    ["q=open%20zprobe&searchFields=name", ["OPEN1"]],
    ["q=zprobe&searchFields=annotation", ["OPEN1", "NONE1"]],
    ["q=zprobe%20note&searchFields=annotation", ["OPEN1"]],
    ["q=note%20zprobe&searchFields=annotation", []],
    ["q=zprobe.example&searchFields=url", ["OPEN1", "NONE1"]],
    ["q=zprobe&searchFields=name&folderId=OPEN", ["OPEN1"]],
    ["q=zprobe&searchFields=annotation&tags=t&rating=3", ["OPEN1"]],
    ["q=zprobe&searchFields=url&folderId=LOCK", []],
    ["q=zprobe&searchFields=url&folderId=INNER", []],
  ] as const) {
    const answer = await items(query);
    assert.equal(answer.status, 200, query);
    assert.deepEqual(ids(answer.body), expected, query);
    assert.equal(answer.body.total, expected.length, query);
    assert.equal(answer.body.searchFields, new URLSearchParams(query).get("searchFields"), query);
  }
});

test("standalone: paging a limited search gives disjoint pages with one total; several ratings are refused", async () => {
  // 40 of 45 items match, so pages of 30 (the backend's minimum, like Eagle's) really page.
  const many: TestItem[] = Array.from({ length: 45 }, (_, index) => ({
    id: `P${String(index).padStart(2, "0")}`, name: index % 9 === 8 ? `other ${index}` : `hit ${index}`, modificationTime: 1000 - index, star: index % 2 ? 4 : 0,
  }));
  const { items } = await start({ backend: createFsBackend({ libraryPath: await createLibrary(many) }) });
  const expected = many.filter((item) => item.name.startsWith("hit")).map((item) => item.id);
  assert.equal(expected.length, 40);
  const first = await items("q=hit&searchFields=name&offset=0&limit=30");
  const second = await items("q=hit&searchFields=name&offset=30&limit=30");
  assert.deepEqual([first.body.total, second.body.total], [40, 40]);
  assert.deepEqual(ids(first.body), expected.slice(0, 30));
  assert.deepEqual(ids(second.body), expected.slice(30));
  assert.equal(ids(first.body).filter((id) => ids(second.body).includes(id)).length, 0);
  assert.deepEqual(ids((await items("q=hit&searchFields=name&offset=500")).body), []);
  assert.equal((await items("q=hit&searchFields=name&offset=500")).body.total, 40);

  const rating = await items("q=hit&searchFields=name&rating=4,0");
  assert.equal(rating.status, 400);
  assert.equal(rating.body.code, "SEARCH_FIELDS_ONE_RATING");
  assert.deepEqual(ids((await items("q=hit&searchFields=name&rating=0")).body), expected.filter((id) => Number(id.slice(1)) % 2 === 0));
});

test("standalone: tied and missing dates are listed and counted (order among them is the backend's), and the extension is matched without case", async () => {
  const dated: TestItem[] = [
    { id: "T1", name: "zz tie one", ext: "PNG", modificationTime: 500, annotation: "zz note", url: "https://zz.example/1" },
    { id: "T2", name: "zz tie two", ext: "png", modificationTime: 500, annotation: "zz note", url: "https://zz.example/2" },
    { id: "N0", name: "zz no date", ext: "jpg", annotation: "zz note", url: "https://zz.example/0" } as TestItem,
    { id: "X1", name: "other", modificationTime: 900 },
  ];
  delete (dated[2] as Partial<TestItem>).modificationTime;
  const { items } = await start({ backend: createFsBackend({ libraryPath: await createLibrary(dated) }) });
  for (const field of ["name", "annotation", "url"]) {
    const query = field === "url" ? "zz.example" : "zz";
    const answer = await items(`q=${query}&searchFields=${field}`);
    // Membership and total only: the backend's order among equal or missing dates is a documented difference.
    assert.deepEqual([...ids(answer.body)].sort(), ["N0", "T1", "T2"], field);
    assert.equal(answer.body.total, 3, field);
    // Stored "PNG" and "png" both match either spelling here; Eagle compares the stored value exactly.
    assert.deepEqual([...ids((await items(`q=${query}&searchFields=${field}&ext=png`)).body)].sort(), ["T1", "T2"], field);
    assert.deepEqual([...ids((await items(`q=${query}&searchFields=${field}&ext=PNG`)).body)].sort(), ["T1", "T2"], field);
  }
});

test("standalone: a valid field in a smart folder is ignored (no echo)", async () => {
  const { items } = await start({ backend: createFsBackend({ libraryPath: await createLibrary(PROBE_ITEMS) }) });
  const answer = await items("q=zprobe&searchFields=name&smartFolderId=S1&rating=5,4");
  assert.equal(answer.status, 200);
  assert.equal("searchFields" in answer.body, false);
});

test("standalone: All fields is unchanged by the feature", async () => {
  const { items } = await start({ backend: createFsBackend({ libraryPath: await createLibrary(PROBE_ITEMS) }) });
  // All fields searches notes, URL and more (item/query); limited Name does not.
  const all = await items("q=note");
  assert.deepEqual(ids(all.body), ["OPEN1"]);
  assert.equal("searchFields" in all.body, false);
  assert.deepEqual(ids((await items("q=note&searchFields=name")).body), []);
});
