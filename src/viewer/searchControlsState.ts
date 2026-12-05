import type { SearchField } from "./searchFieldsState";
import type { SortKey, SortOrder } from "./sort";
import type { EagleFolder, EagleSmartFolder, ViewerSection } from "./types";

export interface SearchControlsState {
  allFoldersTotal: number;
  /** The user may add files to the library. */
  canUpload?: boolean;
  /** The server's limit per file, known once connected. */
  uploadMaxBytes?: number;
  /** File extensions present in the current library; empty until loaded. */
  availableExts?: readonly string[];
  /** True while the library's extensions are being fetched. */
  availableExtsLoading?: boolean;
  /** True once the extensions are known, so an empty list means there are none (not that they failed). */
  availableExtsLoaded?: boolean;
  filtersOpen: boolean;
  folders: readonly EagleFolder[];
  hasActiveFilters: boolean;
  hasResettableFilters: boolean;
  searchQuery: string;
  /** The server can limit the search to one field ("Search in"). */
  searchFieldsAvailable?: boolean;
  /** The field the current list's search is limited to (null for All fields, no text or a smart folder). */
  listSearchField?: SearchField | null;
  /** The list as last loaded successfully; the slideshow plays only this (null until one is shown). */
  appliedQuery?: AppliedQuery | null;
  /**
   * The list asked for or shown now ("" when there is none, such as after a sign-out or while
   * Search in waits for one rating). A slideshow of another list is closed.
   */
  listQueryKey?: string;
  section?: ViewerSection;
  selectedExt: string;
  selectedFolderId: string;
  selectedLimit: number;
  selectedRating: string;
  selectedSmartFolderId: string;
  /** Experimental sort: usable only when the server has it on and its library index is ready. */
  sortAvailable?: boolean;
  /** While the server's index is being built: the sort control is shown disabled with this text. */
  sortPreparing?: string;
  selectedSort?: SortKey;
  selectedOrder?: "" | SortOrder;
  smartFolders: readonly EagleSmartFolder[];
  /** Sidebar shortcut totals; 0 hides the count. */
  tagsTotal?: number;
  uncategorizedTotal?: number;
  untaggedTotal?: number;
}

/** One list exactly as it was asked for: its library, viewer session, search, filters and order. */
export interface AppliedQuery {
  libraryId: string;
  sessionEpoch: number;
  query: string;
  searchField: SearchField | null;
  tags: readonly string[];
  folderId: string;
  smartFolderId: string;
  ext: string;
  rating: string;
  /** The order the list was loaded in ("" for the backend's own). */
  sort: SortKey;
  order: "" | SortOrder;
}

/** Identifies a list: the same key is the same list, in the same library and viewer session. */
export function appliedQueryKey(query: AppliedQuery) {
  return JSON.stringify([query.libraryId, query.sessionEpoch, query.query, query.searchField, query.tags, query.folderId, query.smartFolderId, query.ext, query.rating, query.sort, query.order]);
}

const listeners = new Set<() => void>();
let currentSearchControls: SearchControlsState = {
  allFoldersTotal: 0,
  filtersOpen: false,
  folders: [],
  hasActiveFilters: false,
  hasResettableFilters: false,
  searchQuery: "",
  section: "items",
  selectedExt: "",
  selectedFolderId: "",
  selectedLimit: 30,
  selectedRating: "",
  selectedSmartFolderId: "",
  smartFolders: [],
};

export function getSearchControlsState() {
  return currentSearchControls;
}

export function setSearchControlsState(nextState: SearchControlsState) {
  currentSearchControls = nextState;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeSearchControlsState(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
