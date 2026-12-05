const { fileURLToPath } = require("url");
const { readdir } = require("fs").promises;
const { extname, isAbsolute, join, relative, resolve } = require("path");

import type { Dirent } from "fs";

type SearchParams = Record<string, unknown>;

interface RequestOptions {
  body?: unknown;
  method?: string;
  searchParams?: SearchParams;
}

interface EagleClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  token?: string;
}

interface PageOptions {
  limit?: unknown;
  offset?: unknown;
}

interface ListItemsOptions extends PageOptions {
  ext?: unknown;
  folderId?: unknown;
  isUntagged?: boolean;
  isUnfiled?: boolean;
  keywords?: unknown;
  rating?: unknown;
  tags?: unknown;
  // "Search in" (one field at a time, docs/EAGLE_PLUGIN_SPEC.md): passed to item/get as they are.
  /** Search in Name: every word must be in the name (Eagle's `keywords` array). */
  nameWords?: readonly string[];
  /** Search in Note: one substring of the note (Eagle's `annotation`). */
  annotation?: string;
  /** Search in URL: one substring of the source URL (Eagle's `url`). */
  url?: string;
}

interface UpdateMetadataInput {
  annotation?: unknown;
  folders?: unknown;
  tags?: unknown;
  url?: unknown;
}

interface SearchItemsOptions extends PageOptions {
  query: string;
}

interface SmartFolderItemsOptions extends PageOptions {
  smartFolderId?: unknown;
}

interface ListTagsOptions extends PageOptions {
  query?: unknown;
}

interface EagleApiEnvelope {
  data?: unknown;
  message?: unknown;
  status?: unknown;
}

interface EagleItemFileInput {
  ext?: unknown;
  id?: unknown;
}

interface ResolveLibraryItemFileInput {
  item?: EagleItemFileInput | null;
  kind: "file" | "thumb";
  libraryPath?: string;
}

const ITEM_FIELDS = [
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
];

interface AddItemFromPathInput {
  folderId?: string;
  name: string;
  path: string;
  tags?: string[];
}

const MAX_ERROR_BODY_LENGTH = 240;
const MAX_SMART_FOLDER_ITEMS_PAGE_SIZE = 1000;
// What Advanced Sort's index sorts and filters by, and lastModified to compare with mtime.json.
const SORT_INDEX_FIELDS = ["id", "name", "ext", "width", "height", "size", "duration", "star", "btime", "mtime", "modificationTime", "lastModified", "tags", "folders", "isDeleted"];
const EXTENSION_SCAN_PAGE_SIZE = 1000;
const MAX_EXTENSION_SCAN_ITEMS = 200_000;
const TAG_OVERVIEW_PAGE_SIZE = 1000;
const MAX_TAG_OVERVIEW_ITEMS = 50_000;
const TAG_COVER_FIELDS = ["id", "name", "ext", "noThumbnail"];
const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

class EagleRequestError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "EagleRequestError";
    this.status = status;
  }
}

function clampLimit(value: unknown, fallback = 60) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.max(parsed, 30), 1000);
}

// Accepts "4", "5,4,0" or [5, 4]; returns unique 0-5 ratings, highest first with "no rating" (0) last.
function parseRatingFilter(value: unknown): number[] {
  if (value === undefined || value === null || value === "") return [];
  const parts = Array.isArray(value) ? value : String(value).split(",");
  const ratings = new Set<number>();
  for (const part of parts) {
    const text = String(part).trim();
    if (!text) continue;
    const rating = Number(text);
    if (Number.isInteger(rating) && rating >= 0 && rating <= 5) ratings.add(rating);
  }
  return [...ratings].sort((left, right) => (left === 0 ? 1 : right === 0 ? -1 : right - left));
}

// The item/get fields of a "Search in" request: `keywords` (Name, non-empty words), `annotation`
// (Note) or `url` (URL), each a non-empty string. Anything else is left out.
function searchInBody({ nameWords, annotation, url }: Pick<ListItemsOptions, "annotation" | "nameWords" | "url">) {
  const body: { annotation?: string; keywords?: string[]; url?: string } = {};
  const words = Array.isArray(nameWords) ? nameWords.filter((word): word is string => typeof word === "string" && word !== "") : [];
  if (words.length) body.keywords = words;
  if (typeof annotation === "string" && annotation) body.annotation = annotation;
  if (typeof url === "string" && url) body.url = url;
  return body;
}

function normalizeOffset(value: unknown) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return parsed;
}

function clampTagLimit(value: unknown) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 20;
  return Math.min(parsed, 100);
}

function parseJsonResponseText(text: string) {
  try {
    return { ok: true, payload: JSON.parse(text) };
  } catch {
    return { ok: false, payload: null };
  }
}

function formatResponseBodySnippet(text: string) {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const snippet = normalized.length > MAX_ERROR_BODY_LENGTH
    ? `${normalized.slice(0, MAX_ERROR_BODY_LENGTH)}...`
    : normalized;
  return `: ${snippet}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

/** An item's extension as the viewer lists and filters it: trimmed and lower-cased. */
function normalizeExtension(value: unknown) {
  return String(value || "").trim().toLowerCase();
}

/** Extension counts in extension order, the order the type menu lists them in. */
function sortedExtensionCounts(counts: ReadonlyMap<string, number>) {
  return [...counts.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([ext, count]) => ({ ext, count }));
}

function positiveInteger(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

async function readResponseText(response: Response, maxResponseBytes: number) {
  const declaredLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
    throw responseTooLargeError(maxResponseBytes);
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxResponseBytes) {
      throw responseTooLargeError(maxResponseBytes);
    }
    return text;
  }

  const decoder = new TextDecoder();
  let receivedBytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxResponseBytes) {
        await reader.cancel().catch(() => {});
        throw responseTooLargeError(maxResponseBytes);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

function responseTooLargeError(maxResponseBytes: number) {
  return new EagleRequestError(
    502,
    `Eagle response exceeded the ${maxResponseBytes}-byte limit`,
  );
}

function createEagleRequest({
  baseUrl = process.env.EAGLE_BASE_URL || "http://localhost:41595",
  token = process.env.EAGLE_TOKEN || "",
  fetchImpl = globalThis.fetch,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
}: EagleClientOptions = {}) {
  const root = baseUrl.replace(/\/+$/, "");
  const responseLimit = positiveInteger(maxResponseBytes, DEFAULT_MAX_RESPONSE_BYTES);
  const timeoutMs = positiveInteger(requestTimeoutMs, DEFAULT_REQUEST_TIMEOUT_MS);

  async function request(pathname: string, { method = "GET", body, searchParams }: RequestOptions = {}) {
    const url = new URL(`${root}${pathname}`);
    if (token) url.searchParams.set("token", token);
    if (searchParams) {
      for (const [key, value] of Object.entries(searchParams)) {
        if (value !== undefined && value !== null && value !== "") {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), timeoutMs);
    timeout.unref?.();
    const requestInit = {
      method,
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: abortController.signal,
    };
    let response: Response;
    let responseText: string;
    try {
      response = await fetchImpl(url.toString(), requestInit);
      responseText = await readResponseText(response, responseLimit);
    } catch (error) {
      if (error instanceof EagleRequestError) throw error;
      if (abortController.signal.aborted) {
        throw new EagleRequestError(504, `Eagle request timed out after ${timeoutMs}ms`);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new EagleRequestError(502, `Unable to reach Eagle API${detail ? `: ${detail}` : ""}`);
    } finally {
      clearTimeout(timeout);
    }

    const parsed = parseJsonResponseText(responseText);
    if (!response.ok) {
      const message = parsed.ok && isRecord(parsed.payload) && typeof parsed.payload.message === "string"
        ? parsed.payload.message
        : "";
      throw new Error(message || `Eagle HTTP ${response.status}${formatResponseBodySnippet(responseText)}`);
    }
    if (!parsed.ok) {
      throw new Error(`Invalid JSON from Eagle HTTP ${response.status}${formatResponseBodySnippet(responseText)}`);
    }

    return parsed.payload;
  }

  return request;
}

// Apart from createEagleClient so that the viewer server, which is handed that client, has no way
// to switch libraries. Only the server window uses this.
function createEagleLibrarySwitcher(options: EagleClientOptions = {}) {
  const request = createEagleRequest(options);
  return {
    async switchLibrary(libraryPath: string) {
      return unwrapData(await request("/api/library/switch", { method: "POST", body: { libraryPath } }));
    },
  };
}

function createEagleClient(options: EagleClientOptions = {}) {
  const request = createEagleRequest(options);

  async function allPages(pathname: string) {
    const items: unknown[] = [];
    for (let offset = 0; offset < MAX_TAG_OVERVIEW_ITEMS; offset += TAG_OVERVIEW_PAGE_SIZE) {
      const page = normalizePaginatedResponse(
        await request(pathname, { searchParams: { offset, limit: TAG_OVERVIEW_PAGE_SIZE } }),
      );
      items.push(...page.items);
      if (page.items.length < TAG_OVERVIEW_PAGE_SIZE || items.length >= page.total) break;
    }
    return items;
  }

  // Eagle's item/get accepts a single rating, so a multi-rating filter is served as
  // consecutive groups (highest rating first) and paginated across them.
  async function listItemsForRatings(baseBody: { limit: number; offset: number } & Record<string, unknown>, ratings: number[]) {
    const { offset, limit } = baseBody;
    const totals = await Promise.all(ratings.map(async (rating) => {
      const page = normalizePaginatedResponse(
        await request("/api/v2/item/get", { method: "POST", body: { ...baseBody, rating, offset: 0, limit: 1, fields: ["id"] } }),
      );
      return page.total;
    }));
    const slices: Array<{ limit: number; offset: number; rating: number }> = [];
    let groupStart = 0;
    for (const [index, rating] of ratings.entries()) {
      const groupEnd = groupStart + totals[index];
      const start = Math.max(offset, groupStart);
      const end = Math.min(offset + limit, groupEnd);
      if (start < end) slices.push({ rating, offset: start - groupStart, limit: end - start });
      groupStart = groupEnd;
    }
    const pages = await Promise.all(slices.map(async (slice) => normalizePaginatedResponse(
      await request("/api/v2/item/get", { method: "POST", body: { ...baseBody, ...slice } }),
    ).items.slice(0, slice.limit)));
    return { items: pages.flat(), total: groupStart, offset, limit };
  }

  return {
    async appInfo() {
      return unwrapData(await request("/api/v2/app/info"));
    },

    async libraryInfo() {
      return unwrapData(await request("/api/v2/library/info"));
    },

    async folders({ offset = 0, limit = 1000 }: PageOptions = {}) {
      return normalizePaginatedResponse(
        await request("/api/v2/folder/get", {
          searchParams: { offset: normalizeOffset(offset), limit: clampLimit(limit, 1000) },
        }),
      );
    },

    async smartFolders() {
      return normalizePaginatedResponse(await request("/api/v2/smartFolder/get"));
    },

    async listItems({ offset = 0, limit = 30, folderId, isUntagged = false, isUnfiled = false, ext, rating, keywords, tags, nameWords, annotation, url }: ListItemsOptions = {}) {
      const body: {
        annotation?: string;
        ext?: unknown;
        fields: readonly string[];
        folders?: unknown[];
        isUntagged?: boolean;
        isUnfiled?: boolean;
        keywords?: unknown[];
        limit: number;
        offset: number;
        rating?: number;
        tags?: string[];
        url?: string;
      } = {
        offset: normalizeOffset(offset),
        limit: clampLimit(limit),
        fields: ITEM_FIELDS,
      };
      if (isUnfiled) {
        body.isUnfiled = true;
      } else if (isUntagged) {
        body.isUntagged = true;
      } else if (folderId) {
        body.folders = [folderId];
      }
      if (ext) body.ext = ext;
      if (keywords) body.keywords = Array.isArray(keywords) ? keywords : [keywords];
      // Eagle ignores a field of the wrong type and answers every item, so only clean values go out.
      const searchIn = searchInBody({ nameWords, annotation, url });
      Object.assign(body, searchIn);
      const cleanTags = (Array.isArray(tags) ? tags : [tags]).map((tag) => String(tag || "").trim()).filter(Boolean);
      if (cleanTags.length) body.tags = cleanTags;

      const ratings = parseRatingFilter(rating);
      // A limited search is always exactly one item/get; the server refuses several ratings first.
      if (ratings.length > 1 && Object.keys(searchIn).length) throw new Error("Search in works with one rating at a time");
      if (ratings.length > 1) return listItemsForRatings(body, ratings);
      if (ratings.length === 1) body.rating = ratings[0];

      return normalizePaginatedResponse(
        await request("/api/v2/item/get", { method: "POST", body }),
      );
    },

    async searchItems({ query, offset = 0, limit = 30 }: SearchItemsOptions) {
      return normalizePaginatedResponse(
        await request("/api/v2/item/query", {
          method: "POST",
          body: { query, offset: normalizeOffset(offset), limit: clampLimit(limit) },
        }),
      );
    },

    async smartFolderItems({ smartFolderId, offset = 0, limit = 30 }: SmartFolderItemsOptions = {}) {
      const id = String(smartFolderId || "").trim();
      if (!id) throw new Error("smartFolderId is required");
      const pageOffset = normalizeOffset(offset);
      const pageLimit = clampLimit(limit);
      const smartFolder = await resolveSmartFolder(id);
      const sourceIds = isSmartFolderGroup(smartFolder) ? smartFolderGroupLeafIds(smartFolder) : [];
      if (sourceIds.length) {
        const result = mergePaginatedItemResponses(await Promise.all(sourceIds.map((sourceId) => allSmartFolderItemsResponse(sourceId))));
        return {
          ...result,
          items: result.items.slice(pageOffset, pageOffset + pageLimit),
          total: result.total || result.items.length,
          offset: pageOffset,
          limit: pageLimit,
        };
      }
      const result = isZeroCountSmartFolder(smartFolder)
        ? emptyPaginatedResponse()
        : await smartFolderItemsResponse(id, { offset: pageOffset, limit: pageLimit });
      return {
        ...result,
        items: result.offset === pageOffset
          ? result.items
          : result.items.slice(pageOffset, pageOffset + pageLimit),
        total: result.total || result.items.length,
        offset: pageOffset,
        limit: pageLimit,
      };

      async function smartFolderItemsResponse(sourceId: string, page: Required<PageOptions>) {
        return normalizePaginatedResponse(
          await request("/api/v2/smartFolder/getItems", {
            searchParams: {
              smartFolderId: sourceId,
              offset: normalizeOffset(page.offset),
              limit: clampLimit(page.limit),
            },
          }),
        );
      }

      async function allSmartFolderItemsResponse(sourceId: string) {
        const items: unknown[] = [];
        let total = 0;
        let nextOffset = 0;
        while (true) {
          const page = await smartFolderItemsResponse(sourceId, {
            offset: nextOffset,
            limit: MAX_SMART_FOLDER_ITEMS_PAGE_SIZE,
          });
          items.push(...page.items);
          total = page.total || items.length;
          if (
            !page.items.length ||
            !page.total ||
            items.length >= page.total ||
            page.items.length < MAX_SMART_FOLDER_ITEMS_PAGE_SIZE ||
            page.offset !== nextOffset
          ) {
            break;
          }
          nextOffset += MAX_SMART_FOLDER_ITEMS_PAGE_SIZE;
        }
        return { items, total: total || items.length, offset: 0, limit: items.length };
      }

      async function resolveSmartFolder(sourceId: string) {
        const detail = unwrapSmartFolderById(await request("/api/v2/smartFolder/get", { searchParams: { id: sourceId } }), sourceId);
        if (hasSmartFolderResolutionData(detail)) return detail;
        const tree = unwrapSmartFolderList(await request("/api/v2/smartFolder/get"));
        return findSmartFolderById(tree, sourceId) || detail;
      }
    },

    async listTags({ query = "", offset = 0, limit = 20 }: ListTagsOptions = {}) {
      return normalizePaginatedResponse(
        await request("/api/v2/tag/get", {
          searchParams: {
            name: String(query || "").trim(),
            offset: normalizeOffset(offset),
            limit: clampTagLimit(limit),
          },
        }),
      );
    },

    // Starred tags and tag groups are read-only here: the HTTP API has no endpoint to change them.
    async tagOverview() {
      const [tags, groups, starred] = await Promise.all([
        allPages("/api/v2/tag/get"),
        allPages("/api/v2/tagGroup/get"),
        allPages("/api/v2/tag/getStarredTags"),
      ]);
      return { tags, groups, starred };
    },

    async tagCoverItem(tag: string) {
      const name = String(tag || "").trim();
      if (!name) throw new Error("tag is required");
      const page = normalizePaginatedResponse(
        await request("/api/v2/item/get", {
          method: "POST",
          body: { tags: [name], offset: 0, limit: 1, fields: TAG_COVER_FIELDS },
        }),
      );
      return page.items[0] ?? null;
    },

    // Counts the extensions of every item in the scope: one folder, the unfiled or untagged items, or
    // (with no scope) the whole library.
    // `shouldStop` is asked before each further page; when it answers true the scan rejects.
    async itemExtensions({ folderId, isUnfiled = false, isUntagged = false, maxItems = MAX_EXTENSION_SCAN_ITEMS, onProgress, shouldStop }: {
      folderId?: string | null;
      isUnfiled?: boolean;
      isUntagged?: boolean;
      maxItems?: number;
      onProgress?: (extensions: Array<{ count: number; ext: string }>) => void;
      shouldStop?: () => boolean;
    } = {}) {
      const scope = isUnfiled ? { isUnfiled: true } : isUntagged ? { isUntagged: true } : folderId ? { folders: [folderId] } : {};
      const counts = new Map<string, number>();
      for (let offset = 0; offset < maxItems; offset += EXTENSION_SCAN_PAGE_SIZE) {
        if (offset > 0 && shouldStop?.()) throw new Error("The item type scan was stopped");
        const page = normalizePaginatedResponse(
          await request("/api/v2/item/get", {
            method: "POST",
            body: { ...scope, offset, limit: EXTENSION_SCAN_PAGE_SIZE, fields: ["ext"] },
          }),
        );
        for (const item of page.items) {
          const ext = isRecord(item) ? normalizeExtension(item.ext) : "";
          if (ext) counts.set(ext, (counts.get(ext) || 0) + 1);
        }
        if (page.items.length < EXTENSION_SCAN_PAGE_SIZE || offset + page.items.length >= page.total) break;
        onProgress?.(sortedExtensionCounts(counts));
      }
      return sortedExtensionCounts(counts);
    },

    async itemById(id: string) {
      return unwrapData(
        await request("/api/v2/item/get", {
          method: "POST",
          body: { id, fields: ITEM_FIELDS },
        }),
      );
    },

    // For Advanced Sort's index: only the fields it needs, in Eagle's order. Eagle leaves out items in
    // the trash and ids it doesn't know.
    async sortIndexItems(ids: string[]) {
      const wanted = ids.slice(0, MAX_SMART_FOLDER_ITEMS_PAGE_SIZE);
      if (!wanted.length) return [];
      return normalizePaginatedResponse(
        await request("/api/v2/item/get", {
          method: "POST",
          body: { ids: wanted, fields: SORT_INDEX_FIELDS, offset: 0, limit: wanted.length },
        }),
      ).items;
    },

    // Eagle answers `ids` newest-first like any item/get, so the items come back in the given order.
    async itemsByIds(ids: string[]) {
      const wanted = ids.slice(0, MAX_SMART_FOLDER_ITEMS_PAGE_SIZE);
      if (!wanted.length) return [];
      const page = normalizePaginatedResponse(
        await request("/api/v2/item/get", {
          method: "POST",
          body: { ids: wanted, fields: ITEM_FIELDS, offset: 0, limit: wanted.length },
        }),
      );
      const byId = new Map(page.items.map((item) => [itemKey(item), item]));
      return wanted.map((id) => byId.get(id)).filter((item) => item !== undefined);
    },

    async legacyThumbnailPath(id: string) {
      return unwrapData(await request("/api/item/thumbnail", { searchParams: { id } }));
    },

    async addItemFromPath({ path, name, folderId, tags = [] }: AddItemFromPathInput) {
      if (!path) throw new Error("path is required");
      if (!name) throw new Error("name is required");
      return unwrapData(
        await request("/api/v2/item/add", {
          method: "POST",
          body: {
            path,
            name,
            ...(folderId ? { folders: [folderId] } : {}),
            ...(tags.length ? { tags: normalizeStringArray(tags, "tags") } : {}),
          },
        }),
      );
    },

    async updateItemStar(id: string, star: unknown) {
      const parsedStar = Number(star);
      if (!Number.isInteger(parsedStar) || parsedStar < 0 || parsedStar > 5) {
        throw new Error("star must be an integer from 0-5");
      }
      return unwrapData(
        await request("/api/v2/item/update", {
          method: "POST",
          body: { id, star: parsedStar },
        }),
      );
    },

    async updateItemMetadata(id: string, { annotation, folders, tags, url }: UpdateMetadataInput = {}) {
      const body: { annotation?: string; folders?: string[]; id: unknown; tags?: string[]; url?: string } = { id };
      if (tags !== undefined) body.tags = normalizeStringArray(tags, "tags");
      if (folders !== undefined) body.folders = normalizeStringArray(folders, "folders");
      if (annotation !== undefined) body.annotation = normalizeString(annotation, "annotation");
      if (url !== undefined) body.url = normalizeString(url, "url");
      if (!body.id) throw new Error("id is required");
      if (body.tags === undefined && body.folders === undefined && body.annotation === undefined && body.url === undefined) {
        throw new Error("tags, folders, annotation, or url is required");
      }
      return unwrapData(
        await request("/api/v2/item/update", {
          method: "POST",
          body,
        }),
      );
    },
  };
}

function normalizeString(value: unknown, fieldName: string) {
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  return value.trim();
}

function normalizeStringArray(value: unknown, fieldName: string) {
  if (!Array.isArray(value)) {
    throw new Error(`${fieldName} must be an array`);
  }
  return [...new Set(value.map((item) => String(item).trim()).filter(Boolean))];
}

function normalizePaginatedResponse(payload: unknown): { items: unknown[]; limit: number; offset: number; total: number } {
  const data = unwrapData(payload);
  if (Array.isArray(data)) {
    return { items: data, total: data.length, offset: 0, limit: data.length };
  }
  const page = isRecord(data) ? data : {};
  return {
    items: Array.isArray(page.data) ? page.data : [],
    total: typeof page.total === "number" && Number.isFinite(page.total) ? page.total : 0,
    offset: typeof page.offset === "number" && Number.isFinite(page.offset) ? page.offset : 0,
    limit: typeof page.limit === "number" && Number.isFinite(page.limit) ? page.limit : 0,
  };
}

function mergePaginatedItemResponses(responses: Array<{ items: unknown[]; limit: number; offset: number; total: number }>) {
  const seen = new Set<string>();
  const items: unknown[] = [];
  for (const response of responses) {
    for (const item of response.items) {
      const key = itemKey(item);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      items.push(item);
    }
  }
  return { items, total: items.length, offset: 0, limit: items.length };
}

function emptyPaginatedResponse() {
  return { items: [], total: 0, offset: 0, limit: 0 };
}

function itemKey(item: unknown) {
  if (isRecord(item) && typeof item.id === "string" && item.id) return item.id;
  return "";
}

function unwrapSmartFolder(payload: unknown) {
  const data = unwrapData(payload);
  if (Array.isArray(data)) return isRecord(data[0]) ? data[0] : {};
  return isRecord(data) ? data : {};
}

function unwrapSmartFolderById(payload: unknown, id: string) {
  const data = unwrapData(payload);
  if (Array.isArray(data)) return findSmartFolderById(data, id) || (isRecord(data[0]) ? data[0] : {});
  return isRecord(data) ? data : {};
}

function unwrapSmartFolderList(payload: unknown) {
  const data = unwrapData(payload);
  if (Array.isArray(data)) return data;
  if (isRecord(data) && Array.isArray(data.data)) return data.data;
  return [];
}

function hasSmartFolderResolutionData(folder: Record<string, unknown>) {
  return Array.isArray(folder.children) || typeof folder.imageCount === "number";
}

function findSmartFolderById(folders: unknown[], id: string): Record<string, unknown> | null {
  for (const folder of folders) {
    if (!isRecord(folder)) continue;
    if (folder.id === id) return folder;
    const children = Array.isArray(folder.children) ? folder.children : [];
    const match = findSmartFolderById(children, id);
    if (match) return match;
  }
  return null;
}

function smartFolderGroupLeafIds(folder: Record<string, unknown>) {
  const children = Array.isArray(folder.children) ? folder.children : [];
  if (!children.length) return [];
  const ids: string[] = [];
  collectSmartFolderLeafIds(children, ids);
  return ids;
}

function isSmartFolderGroup(folder: Record<string, unknown>) {
  const children = Array.isArray(folder.children) ? folder.children : [];
  const conditions = Array.isArray(folder.conditions) ? folder.conditions : [];
  return children.length > 0 && conditions.length === 0;
}

function collectSmartFolderLeafIds(folders: unknown[], ids: string[]) {
  for (const folder of folders) {
    if (!isRecord(folder)) continue;
    const children = Array.isArray(folder.children) ? folder.children : [];
    if (children.length) {
      collectSmartFolderLeafIds(children, ids);
      continue;
    }
    if (isZeroCountSmartFolder(folder)) continue;
    const id = typeof folder.id === "string" ? folder.id.trim() : "";
    if (id) ids.push(id);
  }
}

function isZeroCountSmartFolder(folder: Record<string, unknown>) {
  return typeof folder.imageCount === "number" && folder.imageCount <= 0;
}

function unwrapData(payload: unknown) {
  const envelope = isRecord(payload) ? payload as EagleApiEnvelope : {};
  if (envelope.status === "success") return envelope.data;
  throw new Error(typeof envelope.message === "string" && envelope.message ? envelope.message : "Unexpected Eagle API response");
}

function pathFromFileValue(value: unknown) {
  if (!value || typeof value !== "string") return "";
  if (value.startsWith("file://")) {
    try {
      return fileURLToPath(value);
    } catch {
      return "";
    }
  }
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

async function resolveLibraryItemFile({ libraryPath, item, kind }: ResolveLibraryItemFileInput) {
  if (!libraryPath || !item?.id) return "";
  const itemDir = resolveLibraryItemDir(libraryPath, item.id);
  if (!itemDir) return "";
  let entries: Dirent[];
  try {
    entries = await readdir(itemDir, { withFileTypes: true }) as Dirent[];
  } catch {
    return "";
  }
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);

  if (kind === "thumb") {
    const thumbnail = files.find((file) => /_thumbnail\.[a-z0-9]+$/i.test(file));
    if (thumbnail) return join(itemDir, thumbnail);
  }

  const normalizedExt = String(item.ext || "").trim().replace(/^\./, "").toLowerCase();
  const ext = normalizedExt ? `.${normalizedExt}` : "";
  const original = files.find((file) => {
    const lower = file.toLowerCase();
    return lower !== "metadata.json" && !/_thumbnail\.[a-z0-9]+$/i.test(lower) && (!ext || extname(lower) === ext);
  });

  return original ? join(itemDir, original) : "";
}

function resolveLibraryItemDir(libraryPath: string, itemId: unknown) {
  const cleanId = String(itemId || "").trim();
  if (!cleanId || /[\\/]/.test(cleanId) || cleanId === "." || cleanId === "..") return "";
  const imagesRoot = resolve(libraryPath, "images");
  const itemDir = resolve(imagesRoot, `${cleanId}.info`);
  const relativePath = relative(imagesRoot, itemDir);
  if (relativePath.startsWith("..") || isAbsolute(relativePath)) return "";
  return itemDir;
}
module.exports = { EagleRequestError, ITEM_FIELDS, TAG_COVER_FIELDS, clampLimit, clampTagLimit, normalizeExtension, normalizeOffset, normalizeStringArray, createEagleClient, createEagleLibrarySwitcher, normalizePaginatedResponse, parseRatingFilter, unwrapData, pathFromFileValue, resolveLibraryItemFile, sortedExtensionCounts };
