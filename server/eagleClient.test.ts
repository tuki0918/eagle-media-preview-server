import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

type RequestCall = { url: string; init: { method?: string; body: string } };

const require = createRequire(import.meta.url);
const {
  clampLimit,
  createEagleClient,
  createEagleLibrarySwitcher,
  normalizePaginatedResponse,
  parseRatingFilter,
  pathFromFileValue,
  resolveLibraryItemFile,
} = require("../dist/.generated/plugin-service/eagleClient.cjs");

test("clampLimit keeps page sizes bounded for large libraries", () => {
  assert.equal(clampLimit(0), 60);
  assert.equal(clampLimit(10), 30);
  assert.equal(clampLimit(30), 30);
  assert.equal(clampLimit(120), 120);
  assert.equal(clampLimit(5000), 1000);
});

test("the library switcher posts the path and reports Eagle's refusal", async () => {
  const calls: RequestCall[] = [];
  let payload: Record<string, unknown> = { status: "success" };
  const switcher = createEagleLibrarySwitcher({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse(payload);
    },
  });

  await switcher.switchLibrary("/Users/me/B.library");
  assert.equal(calls[0].url, "http://eagle.local:41595/api/library/switch");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { libraryPath: "/Users/me/B.library" });

  payload = { status: "error", message: "No such library" };
  await assert.rejects(switcher.switchLibrary("/Users/me/Missing.library"), /No such library/);
});

test("listItems uses V2 item/get with limited fields and offset", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    token: "secret-token",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [{ id: "abc" }], total: 200000, offset: 120, limit: 60 },
      });
    },
  });

  const result = await client.listItems({ offset: 120, limit: 60, ext: "jpg", rating: "4", keywords: "cat" });

  assert.equal(result.total, 200000);
  assert.equal(result.items[0].id, "abc");
  assert.equal(calls[0].url, "http://eagle.local:41595/api/v2/item/get?token=secret-token");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    offset: 120,
    limit: 60,
    ext: "jpg",
    rating: 4,
    keywords: ["cat"],
    fields: [
      "id",
      "name",
      "ext",
      "width",
      "height",
      "size",
      "duration",
      "star",
      "tags",
      "folders",
      "annotation",
      "url",
      "importedAt",
      "importTime",
      "importedTime",
      "createdAt",
      "createdTime",
      "creationTime",
      "birthTime",
      "btime",
      "modifiedAt",
      "modificationTime",
      "mtime",
      "lastModified",
      "noThumbnail",
      "noPreview",
      "fileURL",
      "thumbnailURL",
      "filePath",
      "thumbnailPath",
    ],
  });
});

test("itemExtensions scans only the requested folder", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    token: "secret-token",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({ status: "success", data: { data: [{ ext: "JPG" }, { ext: "png" }, { ext: "jpg" }], total: 3 } });
    },
  });

  assert.deepEqual(await client.itemExtensions({ folderId: "F1" }), [{ ext: "jpg", count: 2 }, { ext: "png", count: 1 }]);
  await client.itemExtensions({ isUnfiled: true });
  await client.itemExtensions({ isUntagged: true });
  await client.itemExtensions();
  const bodies = calls.map((call) => JSON.parse(call.init.body));
  assert.deepEqual(bodies[0], { folders: ["F1"], offset: 0, limit: 1000, fields: ["ext"] });
  assert.equal(bodies[1].isUnfiled, true);
  assert.equal(bodies[2].isUntagged, true);
  assert.deepEqual(bodies[3], { offset: 0, limit: 1000, fields: ["ext"] });
});

test("itemExtensions stops before the next page once asked to", async () => {
  let pages = 0;
  let stop = false;
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    token: "secret-token",
    fetchImpl: async () => {
      pages += 1;
      return jsonResponse({ status: "success", data: { data: Array.from({ length: 1000 }, () => ({ ext: " JPG " })), total: 5000 } });
    },
  });

  await assert.rejects(client.itemExtensions({
    onProgress: (counts: Array<{ count: number; ext: string }>) => {
      // Extensions are trimmed as well as lower-cased.
      assert.deepEqual(counts, [{ ext: "jpg", count: 1000 * pages }]);
      if (pages === 2) stop = true;
    },
    shouldStop: () => stop,
  }), /stopped/);
  assert.equal(pages, 2);
});

test("listItems omits rating when the filter is not specified", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [], total: 0, offset: 0, limit: 60 },
      });
    },
  });

  await client.listItems({ rating: null });

  assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body), "rating"), false);
});

test("parseRatingFilter normalizes multi-select ratings", () => {
  assert.deepEqual(parseRatingFilter(null), []);
  assert.deepEqual(parseRatingFilter("4"), [4]);
  assert.deepEqual(parseRatingFilter("0,3,5,3,7,x"), [5, 3, 0]);
  assert.deepEqual(parseRatingFilter([1, "2"]), [2, 1]);
});

test("listItems pages across rating groups when several ratings are selected", async () => {
  const totals: Record<number, number> = { 5: 2, 3: 40, 0: 100 };
  const bodies: Array<Record<string, unknown>> = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (_url: string, init: { method?: string; body: string }) => {
      const body = JSON.parse(init.body);
      bodies.push(body);
      const total = totals[body.rating as number];
      const start = Math.min(body.offset, total);
      const end = Math.min(body.offset + body.limit, total);
      const data = Array.from({ length: end - start }, (_, index) => ({ id: `r${body.rating}-${start + index}` }));
      return jsonResponse({ status: "success", data: { data, total, offset: body.offset, limit: body.limit } });
    },
  });

  const result = await client.listItems({ offset: 30, limit: 30, ext: "jpg", rating: "0,5,3" });

  assert.equal(result.total, 142);
  assert.equal(result.offset, 30);
  assert.equal(result.items.length, 30);
  // ★5 holds items 0-1, ★3 holds 2-41, "no rating" starts at 42.
  assert.equal(result.items[0].id, "r3-28");
  assert.equal(result.items[11].id, "r3-39");
  assert.equal(result.items[12].id, "r0-0");
  assert.equal(result.items[29].id, "r0-17");
  assert.ok(bodies.every((body) => body.ext === "jpg"));
  assert.deepEqual(
    bodies.filter((body) => body.limit !== 1).map((body) => [body.rating, body.offset, body.limit]),
    [[3, 28, 12], [0, 0, 18]],
  );
});

// "Search in": exactly one item/get, with the field in the shape Eagle reads (a wrong type is ignored
// by Eagle, which then answers every item).
function searchInClient() {
  const bodies: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      urls.push(url);
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ status: "success", data: { data: [{ id: "x" }], total: 69, offset: 30, limit: 30 } });
    },
  });
  return { bodies, client, urls };
}

test("listItems sends Search in Name as Eagle's keywords array, one item/get", async () => {
  const { bodies, client, urls } = searchInClient();
  const result = await client.listItems({ offset: 30, limit: 30, nameWords: ["red", "", "fox"], folderId: "F1", ext: "jpg", rating: "3", tags: ["wild"] });
  assert.deepEqual(result, { items: [{ id: "x" }], total: 69, offset: 30, limit: 30 });
  assert.equal(urls.length, 1);
  assert.match(urls[0], /\/api\/v2\/item\/get/);
  const { fields, ...body } = bodies[0];
  assert.ok(Array.isArray(fields));
  assert.deepEqual(body, { offset: 30, limit: 30, folders: ["F1"], ext: "jpg", keywords: ["red", "fox"], tags: ["wild"], rating: 3 });
});

test("listItems sends Search in Note and URL as one string each", async () => {
  const note = searchInClient();
  await note.client.listItems({ annotation: "red fox\nline", rating: "0" });
  const { fields: _noteFields, ...noteBody } = note.bodies[0];
  assert.deepEqual(noteBody, { offset: 0, limit: 30, annotation: "red fox\nline", rating: 0 });

  const url = searchInClient();
  await url.client.listItems({ url: "example.com/?a=b&c", isUnfiled: true });
  const { fields: _urlFields, ...urlBody } = url.bodies[0];
  assert.deepEqual(urlBody, { offset: 0, limit: 30, isUnfiled: true, url: "example.com/?a=b&c" });
  assert.equal(note.bodies.length + url.bodies.length, 2);
});

test("listItems leaves out empty or mistyped Search in values, and never splits a limited search by rating", async () => {
  const { bodies, client } = searchInClient();
  await client.listItems({ nameWords: [""], annotation: "", url: 5 as unknown as string });
  assert.ok(!("keywords" in bodies[0]) && !("annotation" in bodies[0]) && !("url" in bodies[0]));
  await assert.rejects(client.listItems({ annotation: "x", rating: "3,0" }), /one rating at a time/);
  await assert.rejects(client.listItems({ nameWords: ["x"], rating: "5,4" }), /one rating at a time/);
  assert.equal(bodies.length, 1);
});

test("listItems sends multiple tag filters with keywords", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [], total: 0, offset: 0, limit: 60 },
      });
    },
  });

  await client.listItems({ keywords: "cat", tags: ["photo", "favorite"] });

  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.keywords, ["cat"]);
  assert.deepEqual(body.tags, ["photo", "favorite"]);
});

test("listItems supports uncategorized filtering without folder ids", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [], total: 0, offset: 0, limit: 60 },
      });
    },
  });

  await client.listItems({ folderId: "__uncategorized__", isUnfiled: true });

  assert.deepEqual(JSON.parse(calls[0].init.body), {
    offset: 0,
    limit: 30,
    isUnfiled: true,
    fields: [
      "id",
      "name",
      "ext",
      "width",
      "height",
      "size",
      "duration",
      "star",
      "tags",
      "folders",
      "annotation",
      "url",
      "importedAt",
      "importTime",
      "importedTime",
      "createdAt",
      "createdTime",
      "creationTime",
      "birthTime",
      "btime",
      "modifiedAt",
      "modificationTime",
      "mtime",
      "lastModified",
      "noThumbnail",
      "noPreview",
      "fileURL",
      "thumbnailURL",
      "filePath",
      "thumbnailPath",
    ],
  });
});

test("listItems supports untagged filtering without local scanning", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [], total: 0, offset: 0, limit: 60 },
      });
    },
  });

  await client.listItems({ isUntagged: true });

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.isUntagged, true);
  assert.equal(Object.hasOwn(body, "folders"), false);
});

test("searchItems uses V2 item/query", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [], total: 0, offset: 0, limit: 50 },
      });
    },
  });

  await client.searchItems({ query: "cat OR dog", offset: 0, limit: 50 });

  assert.equal(calls[0].url, "http://localhost:41595/api/v2/item/query");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    query: "cat OR dog",
    offset: 0,
    limit: 50,
  });
});

test("listTags uses V2 tag/get with a bounded name query", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { data: [{ name: "photo", count: 12 }], total: 1, offset: 0, limit: 20 },
      });
    },
  });

  const result = await client.listTags({ query: " pho ", limit: 20 });

  assert.deepEqual(result.items, [{ name: "photo", count: 12 }]);
  assert.equal(result.total, 1);
  assert.equal(calls[0].url, "http://localhost:41595/api/v2/tag/get?name=pho&offset=0&limit=20");
  assert.equal(calls[0].init.method, "GET");
});

test("tagOverview pages through tags, tag groups, and starred tags", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      const { pathname, searchParams } = new URL(url);
      const offset = Number(searchParams.get("offset"));
      if (pathname === "/api/v2/tag/get") {
        const data = offset === 0
          ? Array.from({ length: 1000 }, (_, index) => ({ name: `tag-${index}`, imageCount: 1 }))
          : [{ name: "last", imageCount: 2 }];
        return jsonResponse({ status: "success", data: { data, total: 1001, offset, limit: 1000 } });
      }
      if (pathname === "/api/v2/tagGroup/get") {
        return jsonResponse({ status: "success", data: { data: [{ id: "g1", name: "Group", tags: ["last"] }], total: 1, offset, limit: 1000 } });
      }
      return jsonResponse({ status: "success", data: { data: [{ name: "last", imageCount: 2 }], total: 1, offset, limit: 1000 } });
    },
  });

  const result = await client.tagOverview();

  assert.equal(result.tags.length, 1001);
  assert.deepEqual(result.tags.at(-1), { name: "last", imageCount: 2 });
  assert.deepEqual(result.groups, [{ id: "g1", name: "Group", tags: ["last"] }]);
  assert.deepEqual(result.starred, [{ name: "last", imageCount: 2 }]);
  assert.deepEqual(calls.map((call) => call.url).sort(), [
    "http://localhost:41595/api/v2/tag/get?offset=0&limit=1000",
    "http://localhost:41595/api/v2/tag/get?offset=1000&limit=1000",
    "http://localhost:41595/api/v2/tag/getStarredTags?offset=0&limit=1000",
    "http://localhost:41595/api/v2/tagGroup/get?offset=0&limit=1000",
  ]);
});

test("tagCoverItem fetches the first item for a tag with minimal fields", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({ status: "success", data: { data: [{ id: "item-1", ext: "png" }], total: 4, offset: 0, limit: 1 } });
    },
  });

  assert.deepEqual(await client.tagCoverItem(" tree "), { id: "item-1", ext: "png" });
  assert.equal(calls[0].url, "http://localhost:41595/api/v2/item/get");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    tags: ["tree"],
    offset: 0,
    limit: 1,
    fields: ["id", "name", "ext", "noThumbnail"],
  });
  await assert.rejects(client.tagCoverItem(" "), /tag is required/);
});

test("smartFolders lists V2 smart folders", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: [
          { id: "smart-1", name: "Large Images", imageCount: 42, children: [] },
        ],
      });
    },
  });

  const result = await client.smartFolders();

  assert.deepEqual(result.items, [{ id: "smart-1", name: "Large Images", imageCount: 42, children: [] }]);
  assert.equal(calls[0].url, "http://localhost:41595/api/v2/smartFolder/get");
  assert.equal(calls[0].init.method, "GET");
});

test("smartFolderItems fetches matching items with requested fields", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=smart-1") {
        return jsonResponse({
          status: "success",
          data: {
            id: "smart-1",
            name: "Hero PNG",
            conditions: [],
            children: [],
          },
        });
      }
      return jsonResponse({
        status: "success",
        data: [{ id: "item-1", name: "Hero", ext: "png" }],
      });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "smart-1", offset: 0, limit: 60 });

  assert.deepEqual(result.items, [{ id: "item-1", name: "Hero", ext: "png" }]);
  assert.equal(result.total, 1);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=smart-1",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-1&offset=0&limit=60",
  ]);
  assert.equal(calls[1].init.method, "GET");
});

test("smartFolderItems forwards offset and limit without double slicing paged Eagle results", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=smart-1") {
        return jsonResponse({
          status: "success",
          data: {
            id: "smart-1",
            name: "Many Items",
            conditions: [{ key: "star", value: 4 }],
            imageCount: 240,
            children: [],
          },
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-1&offset=150&limit=30") {
        return jsonResponse({
          status: "success",
          data: { data: [{ id: "item-151" }], total: 240, offset: 150, limit: 30 },
        });
      }
      return jsonResponse({ status: "success", data: [] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "smart-1", offset: 150, limit: 30 });

  assert.deepEqual(result.items, [{ id: "item-151" }]);
  assert.equal(result.total, 240);
  assert.equal(result.offset, 150);
  assert.equal(result.limit, 30);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=smart-1",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-1&offset=150&limit=30",
  ]);
});

test("smartFolderItems aggregates child smart folders for groups", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=group-1") {
        return jsonResponse({
          status: "success",
          data: {
            id: "group-1",
            name: "Review",
            conditions: [],
            icon: "grid",
            children: [
              { id: "smart-a", name: "Wide", conditions: [{ key: "width", value: 1200 }], imageCount: 2 },
              { id: "nested", name: "Nested", conditions: [], icon: "grid", children: [{ id: "smart-b", name: "Tall", conditions: [{ key: "height", value: 1200 }], imageCount: 2 }] },
            ],
          },
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-a&offset=0&limit=1000") {
        return jsonResponse({ status: "success", data: [{ id: "shared" }, { id: "wide" }] });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-b&offset=0&limit=1000") {
        return jsonResponse({ status: "success", data: [{ id: "shared" }, { id: "tall" }] });
      }
      return jsonResponse({ status: "success", data: [] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "group-1", offset: 0, limit: 30 });

  assert.deepEqual(result.items, [{ id: "shared" }, { id: "wide" }, { id: "tall" }]);
  assert.equal(result.total, 3);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=group-1",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-a&offset=0&limit=1000",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-b&offset=0&limit=1000",
  ]);
});

test("smartFolderItems fetches parent results when a smart folder has conditions and children", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=smart-with-child") {
        return jsonResponse({
          status: "success",
          data: {
            id: "smart-with-child",
            name: "Rated",
            conditions: [{ rules: [{ property: "rating", method: "equal", value: "4" }] }],
            imageCount: 6,
            children: [
              { id: "child-css", name: "CSS", conditions: [{ rules: [{ property: "type", method: "equal", value: "css" }] }], imageCount: 1 },
            ],
          },
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-with-child&offset=0&limit=90") {
        return jsonResponse({ status: "success", data: [{ id: "one" }, { id: "two" }, { id: "three" }, { id: "four" }, { id: "five" }, { id: "six" }] });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=child-css") {
        return jsonResponse({ status: "success", data: [{ id: "child-only" }] });
      }
      return jsonResponse({ status: "success", data: [] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "smart-with-child", offset: 0, limit: 90 });

  assert.deepEqual(result.items.map((item: { id?: string }) => item.id), ["one", "two", "three", "four", "five", "six"]);
  assert.equal(result.total, 6);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=smart-with-child",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=smart-with-child&offset=0&limit=90",
  ]);
});

test("smartFolderItems treats child containers as groups and skips zero-count leaves", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=container-1") {
        return jsonResponse({
          status: "success",
          data: {
            id: "container-1",
            name: "abc",
            conditions: [],
            imageCount: 0,
            children: [
              { id: "group-leaf", name: "Untitled", icon: "grid", conditions: [{ key: "name", value: "b" }], imageCount: 1, children: [] },
              { id: "empty-leaf", name: "Empty", conditions: [{ key: "name", value: "c" }], imageCount: 0, children: [] },
            ],
          },
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=group-leaf&offset=0&limit=1000") {
        return jsonResponse({ status: "success", data: [{ id: "only-item" }] });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=empty-leaf") {
        return jsonResponse({ status: "success", data: [{ id: "should-not-fetch" }] });
      }
      return jsonResponse({ status: "success", data: [{ id: "all-items-fallback" }] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "container-1", offset: 0, limit: 30 });

  assert.deepEqual(result.items, [{ id: "only-item" }]);
  assert.equal(result.total, 1);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=container-1",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=group-leaf&offset=0&limit=1000",
  ]);
});

test("smartFolderItems returns empty for zero-count smart folders without querying items", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=empty-1") {
        return jsonResponse({
          status: "success",
          data: { id: "empty-1", name: "Empty", conditions: [{ key: "name", value: "none" }], imageCount: 0, children: [] },
        });
      }
      return jsonResponse({ status: "success", data: [{ id: "all-items-fallback" }] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "empty-1", offset: 0, limit: 30 });

  assert.deepEqual(result.items, []);
  assert.equal(result.total, 0);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=empty-1",
  ]);
});

test("smartFolderItems resolves nested groups from the smart folder tree when detail omits children", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=MQNQUGZMZ6KDU") {
        return jsonResponse({
          status: "success",
          data: { id: "MQNQUGZMZ6KDU", name: "group" },
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/get") {
        return jsonResponse({
          status: "success",
          data: [
            {
              id: "MQNQUGZMZ6KDU",
              name: "group",
              icon: "grid",
              imageCount: 0,
              children: [
                {
                  id: "MQNQV7J68TLN7",
                  name: "abc",
                  imageCount: 1,
                  children: [
                    { id: "MQNR1QIEIS2VI", name: "Untitled", icon: "grid", imageCount: 1, children: [] },
                    { id: "MQNR1HSUDLH7E", name: "Empty A", imageCount: 0, children: [] },
                    { id: "MQNR1MEHIAFFE", name: "Empty B", imageCount: 0, children: [] },
                  ],
                },
              ],
            },
          ],
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=MQNR1QIEIS2VI&offset=0&limit=1000") {
        return jsonResponse({ status: "success", data: [{ id: "only-group-item" }] });
      }
      return jsonResponse({ status: "success", data: [{ id: "all-items-fallback" }] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "MQNQUGZMZ6KDU", offset: 0, limit: 90 });

  assert.deepEqual(result.items, [{ id: "only-group-item" }]);
  assert.equal(result.total, 1);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=MQNQUGZMZ6KDU",
    "http://localhost:41595/api/v2/smartFolder/get",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=MQNR1QIEIS2VI&offset=0&limit=1000",
  ]);
});

test("smartFolderItems uses the requested nested smart folder when the detail endpoint returns a tree", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      if (url === "http://localhost:41595/api/v2/smartFolder/get?id=MQNQV7J68TLN7") {
        return jsonResponse({
          status: "success",
          data: [
            {
              id: "MQNQUGZMZ6KDU",
              name: "group",
              icon: "grid",
              imageCount: 0,
              children: [
                {
                  id: "MQNQV7J68TLN7",
                  name: "abc",
                  imageCount: 1,
                  children: [
                    { id: "MQNR1QIEIS2VI", name: "Untitled", icon: "grid", imageCount: 1, children: [] },
                  ],
                },
                { id: "MQNSIBLING0001", name: "Sibling", imageCount: 1, children: [] },
              ],
            },
          ],
        });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=MQNR1QIEIS2VI&offset=0&limit=1000") {
        return jsonResponse({ status: "success", data: [{ id: "nested-item" }] });
      }
      if (url === "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=MQNSIBLING0001") {
        return jsonResponse({ status: "success", data: [{ id: "sibling-item" }] });
      }
      return jsonResponse({ status: "success", data: [{ id: "wrong-folder-item" }] });
    },
  });

  const result = await client.smartFolderItems({ smartFolderId: "MQNQV7J68TLN7", offset: 0, limit: 90 });

  assert.deepEqual(result.items, [{ id: "nested-item" }]);
  assert.equal(result.total, 1);
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:41595/api/v2/smartFolder/get?id=MQNQV7J68TLN7",
    "http://localhost:41595/api/v2/smartFolder/getItems?smartFolderId=MQNR1QIEIS2VI&offset=0&limit=1000",
  ]);
});

test("createEagleClient does not expose library switching or history", () => {
  const client = createEagleClient({ baseUrl: "http://localhost:41595" });

  assert.equal("switchLibrary" in client, false);
  assert.equal("libraryHistory" in client, false);
});

test("updateItemStar uses V2 item/update with a 0-5 star value", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { id: "abc", star: 4 },
      });
    },
  });

  const result = await client.updateItemStar("abc", 4);

  assert.equal(result.star, 4);
  assert.equal(calls[0].url, "http://localhost:41595/api/v2/item/update");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { id: "abc", star: 4 });
});

test("updateItemStar rejects values outside 0-5", async () => {
  const client = createEagleClient();
  await assert.rejects(() => client.updateItemStar("abc", 6), /0-5/);
  await assert.rejects(() => client.updateItemStar("abc", 2.5), /0-5/);
  await assert.rejects(() => client.updateItemStar("abc", "4x"), /0-5/);
});

test("updateItemMetadata uses V2 item/update with tags and folders", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({
        status: "success",
        data: { id: "abc", tags: ["cat"], folders: ["folder-1"] },
      });
    },
  });

  const result = await client.updateItemMetadata("abc", {
    tags: ["cat", " cat ", ""],
    folders: ["folder-1"],
  });

  assert.deepEqual(result.tags, ["cat"]);
  assert.equal(calls[0].url, "http://localhost:41595/api/v2/item/update");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    id: "abc",
    tags: ["cat"],
    folders: ["folder-1"],
  });
});

test("updateItemMetadata sends annotation and url, including empty values that clear them", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({ status: "success", data: { id: "abc" } });
    },
  });

  await client.updateItemMetadata("abc", { annotation: " A note ", url: "https://example.com " });
  await client.updateItemMetadata("abc", { annotation: "", url: "" });

  assert.deepEqual(calls.map((call) => JSON.parse(call.init.body)), [
    { id: "abc", annotation: "A note", url: "https://example.com" },
    { id: "abc", annotation: "", url: "" },
  ]);
  await assert.rejects(() => client.updateItemMetadata("abc", { annotation: 1 }), /annotation must be a string/);
  await assert.rejects(() => client.updateItemMetadata("abc", {}), /tags, folders, annotation, or url is required/);
});

test("client surfaces Eagle HTTP error messages", async () => {
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    token: "bad-token",
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      async text() {
        return JSON.stringify({
          status: "error",
          message: "Unauthorized: Access is denied due to invalid token.",
        });
      },
    }),
  });

  await assert.rejects(
    () => client.appInfo(),
    /Unauthorized: Access is denied due to invalid token/,
  );
});

test("client includes non-json Eagle HTTP error bodies", async () => {
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async () => ({
      ok: false,
      status: 502,
      async text() {
        return "<html><body>Bad Gateway</body></html>";
      },
    }),
  });

  await assert.rejects(
    () => client.appInfo(),
    /Eagle HTTP 502: <html><body>Bad Gateway<\/body><\/html>/,
  );
});

test("client reports empty Eagle HTTP error bodies with status", async () => {
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      async text() {
        return "";
      },
    }),
  });

  await assert.rejects(() => client.appInfo(), /Eagle HTTP 500/);
});

test("client reports invalid JSON from successful Eagle responses", async () => {
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return "<html><body>Eagle is starting</body></html>";
      },
    }),
  });

  await assert.rejects(
    () => client.appInfo(),
    /Invalid JSON from Eagle HTTP 200: <html><body>Eagle is starting<\/body><\/html>/,
  );
});

test("client aborts Eagle requests that exceed the configured timeout", async () => {
  let aborted = false;
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    requestTimeoutMs: 10,
    fetchImpl: ((_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const handleAbort = () => {
        aborted = true;
        reject(signal?.reason || new Error("aborted"));
      };
      if (signal?.aborted) handleAbort();
      else signal?.addEventListener("abort", handleAbort, { once: true });
    })) as typeof fetch,
  });

  await assert.rejects(
    () => client.appInfo(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /timed out after 10ms/);
      assert.equal((error as Error & { status?: number }).status, 504);
      return true;
    },
  );
  assert.equal(aborted, true);
});

test("client rejects chunked Eagle responses above the configured size limit", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("12345"));
      controller.close();
    },
  });
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    maxResponseBytes: 4,
    fetchImpl: (async () => new Response(body, { status: 200 })) as typeof fetch,
  });

  await assert.rejects(
    () => client.appInfo(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /exceeded the 4-byte limit/);
      assert.equal((error as Error & { status?: number }).status, 502);
      return true;
    },
  );
});

test("normalizePaginatedResponse rejects Eagle errors", () => {
  assert.throws(
    () => normalizePaginatedResponse({ status: "error", message: "Eagle is closed" }),
    /Eagle is closed/,
  );
});

test("pathFromFileValue decodes Eagle URL-encoded filesystem paths", () => {
  assert.equal(
    pathFromFileValue("/Users/me/SPACE.library/images/abc.info/Group%2013.svg"),
    "/Users/me/SPACE.library/images/abc.info/Group 13.svg",
  );
});

test("pathFromFileValue ignores malformed file URLs", () => {
  assert.equal(pathFromFileValue("file://%zz"), "");
});

test("resolveLibraryItemFile finds the original file inside an Eagle item folder", async () => {
  const libraryPath = await mkdtemp(join(tmpdir(), "eagle-library-"));
  const itemDir = join(libraryPath, "images", "ITEM123.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(itemDir, "metadata.json"), "{}");
  await writeFile(join(itemDir, "sample_thumbnail.png"), "thumb");
  await writeFile(join(itemDir, "sample.avi"), "video");

  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "ITEM123", name: "sample", ext: "avi" },
      kind: "file",
    }),
    join(itemDir, "sample.avi"),
  );
  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "ITEM123", name: "sample", ext: "avi" },
      kind: "thumb",
    }),
    join(itemDir, "sample_thumbnail.png"),
  );
});

test("resolveLibraryItemFile accepts item extensions with a leading dot", async () => {
  const libraryPath = await mkdtemp(join(tmpdir(), "eagle-library-dot-ext-"));
  const itemDir = join(libraryPath, "images", "ITEM123.info");
  await mkdir(itemDir, { recursive: true });
  await writeFile(join(itemDir, "sample.jpg"), "image");

  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "ITEM123", name: "sample", ext: ".jpg" },
      kind: "file",
    }),
    join(itemDir, "sample.jpg"),
  );
});

test("resolveLibraryItemFile returns empty when an Eagle item folder is unavailable", async () => {
  const libraryPath = await mkdtemp(join(tmpdir(), "eagle-library-missing-item-"));

  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "MISSING", ext: "png" },
      kind: "file",
    }),
    "",
  );
});

test("resolveLibraryItemFile rejects item ids that escape the library image folder", async () => {
  const libraryPath = await mkdtemp(join(tmpdir(), "eagle-library-escape-"));
  const escapedDir = join(libraryPath, "ESCAPED.info");
  await mkdir(escapedDir, { recursive: true });
  await writeFile(join(escapedDir, "secret.jpg"), "secret");

  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "../ESCAPED", ext: "jpg" },
      kind: "file",
    }),
    "",
  );
  assert.equal(
    await resolveLibraryItemFile({
      libraryPath,
      item: { id: "nested/ITEM123", ext: "jpg" },
      kind: "file",
    }),
    "",
  );
});

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify(body);
    },
  };
}

test("addItemFromPath posts the file path, name, folder, and tags to Eagle", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({ status: "success", data: { id: "NEWITEM1" } });
    },
  });

  assert.deepEqual(await client.addItemFromPath({ path: "/tmp/a.png", name: "a", folderId: "F1", tags: ["x", "x", " y "] }), { id: "NEWITEM1" });
  await client.addItemFromPath({ path: "/tmp/b.png", name: "b", folderId: "", tags: [] });

  assert.equal(calls[0].url, "http://localhost:41595/api/v2/item/add");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { path: "/tmp/a.png", name: "a", folders: ["F1"], tags: ["x", "y"] });
  assert.deepEqual(JSON.parse(calls[1].init.body), { path: "/tmp/b.png", name: "b" });
});

test("addItemFromPath surfaces an error status from Eagle", async () => {
  const client = createEagleClient({
    baseUrl: "http://localhost:41595",
    fetchImpl: async () => jsonResponse({ status: "error", message: "Import failed" }),
  });

  await assert.rejects(() => client.addItemFromPath({ path: "/tmp/a.png", name: "a" }), /Import failed/);
});

test("itemsByIds asks item/get for the ids and returns them in the given order, dropping missing ones", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      // Eagle answers newest-first, whatever order the ids were sent in.
      return jsonResponse({ status: "success", data: { data: [{ id: "C" }, { id: "A" }], total: 2, offset: 0, limit: 3 } });
    },
  });

  assert.deepEqual(await client.itemsByIds(["A", "B", "C"]), [{ id: "A" }, { id: "C" }]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://eagle.local:41595/api/v2/item/get");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.ids, ["A", "B", "C"]);
  assert.equal(body.offset, 0);
  assert.equal(body.limit, 3);
  assert.ok(body.fields.includes("id"));
});

test("sortIndexItems asks item/get for at most 1000 ids with only the fields the sort index uses", async () => {
  const calls: RequestCall[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (url: string, init: { method?: string; body: string }) => {
      calls.push({ url, init });
      return jsonResponse({ status: "success", data: { data: [{ id: "C", name: "c" }], total: 1, offset: 0, limit: 1000 } });
    },
  });

  assert.deepEqual(await client.sortIndexItems([]), []);
  assert.equal(calls.length, 0);
  const ids = Array.from({ length: 1200 }, (_, i) => `I${i}`);
  // Eagle's answer is passed on as it is; ids it left out (in the trash, say) are simply missing.
  assert.deepEqual(await client.sortIndexItems(ids), [{ id: "C", name: "c" }]);
  assert.equal(calls[0].url, "http://eagle.local:41595/api/v2/item/get");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.ids, ids.slice(0, 1000));
  assert.equal(body.limit, 1000);
  assert.deepEqual(body.fields, ["id", "name", "ext", "width", "height", "size", "duration", "star", "btime", "mtime", "modificationTime", "lastModified", "tags", "folders", "isDeleted"]);
});

test("itemsByIds sends nothing for no ids and at most 1000 ids", async () => {
  const sent: number[] = [];
  const client = createEagleClient({
    baseUrl: "http://eagle.local:41595",
    fetchImpl: async (_url: string, init: { method?: string; body: string }) => {
      sent.push(JSON.parse(init.body).ids.length);
      return jsonResponse({ status: "success", data: { data: [], total: 0, offset: 0, limit: 0 } });
    },
  });

  assert.deepEqual(await client.itemsByIds([]), []);
  assert.deepEqual(sent, []);
  await client.itemsByIds(Array.from({ length: 1500 }, (_, i) => `id${i}`));
  assert.deepEqual(sent, [1000]);
});
