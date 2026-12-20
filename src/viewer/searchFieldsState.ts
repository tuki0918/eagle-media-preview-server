// "Search in": the one field the search box is limited to, or null for All fields (the default,
// the server's own full search). Remembered in this browser under `eagleSearchIn`.
// Adapted from tuki0918/search-fields (22c9991, 741c66f, 746e75f), now a single choice.
export type SearchField = "name" | "annotation" | "url";

export const SEARCH_FIELD_OPTIONS: ReadonlyArray<{ field: SearchField; label: string }> = [
  { field: "name", label: "Name" },
  { field: "annotation", label: "Note" },
  { field: "url", label: "URL" },
];

const SEARCH_IN_STORAGE_KEY = "eagleSearchIn";
const KNOWN = new Set<string>(SEARCH_FIELD_OPTIONS.map((option) => option.field));
const listeners = new Set<() => void>();
let searchField: SearchField | null = readStoredSearchField();

/** A known field, or null (All fields) for anything else. */
export function normalizeSearchField(value: unknown): SearchField | null {
  return typeof value === "string" && KNOWN.has(value) ? value as SearchField : null;
}

export function getSearchField() {
  return searchField;
}

/** Sets the choice and remembers it; null (All fields) forgets it. Storage errors keep the choice in memory. */
export function setSearchField(next: SearchField | null) {
  const normalized = normalizeSearchField(next);
  try {
    if (normalized) window.localStorage.setItem(SEARCH_IN_STORAGE_KEY, normalized);
    else window.localStorage.removeItem(SEARCH_IN_STORAGE_KEY);
  } catch {
    // Keep the in-memory choice when storage is unavailable.
  }
  update(normalized);
}

export function initializeSearchField() {
  update(readStoredSearchField());
}

export function subscribeSearchField(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** "Name", "Note" or "URL"; "All fields" by default. */
export function searchFieldLabel(field: SearchField | null) {
  if (!field) return "All fields";
  return SEARCH_FIELD_OPTIONS.find((option) => option.field === field)?.label || field;
}

function update(next: SearchField | null) {
  if (next === searchField) return;
  searchField = next;
  for (const listener of listeners) listener();
}

// Absent, unknown or unreadable means All fields. The old unreleased key `eagleSearchFields` is ignored.
function readStoredSearchField(): SearchField | null {
  try {
    if (typeof window === "undefined") return null;
    return normalizeSearchField(window.localStorage.getItem(SEARCH_IN_STORAGE_KEY));
  } catch {
    return null;
  }
}
