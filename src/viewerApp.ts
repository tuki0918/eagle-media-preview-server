import { clearTagCovers } from "./viewer/tagCovers";
import { clearFolderCovers } from "./viewer/folderCovers";
import { setTagListState } from "./viewer/tagListState";
import type { TagOverviewResponse } from "./viewer/tagOverview";
import {
  LIBRARY_EMPTY_LABEL,
  RECENT_FOLDERS_STORAGE_KEY,
  RECENT_TAGS_STORAGE_KEY,
  browserImageExts,
  pdfPreviewExts,
  playableAudioExts,
  playableVideoExts,
  textPreviewExts,
  UNCATEGORIZED_FOLDER_ID,
  UNTAGGED_FOLDER_ID,
  urlPreviewExts,
} from "./viewer/constants";
import { ApiError, debounce, errorMessage, getJson, postJson, setConnectedLibraryId, setMediaFallbackCheck, subscribeRequestOutcome, type RequestOutcome } from "./viewer/api";
import {
  displayFileName,
  applyFolderCountChanges,
  flattenFolders,
  folderCountBaselines,
  folderIds,
  isTimedMedia,
  normalizeRating,
  normalizeTag,
  originalFileName,
  previewFileName,
} from "./viewer/format";
import { activeFilterLabels, hasActiveFilters, hasResettableFilters, parseRatingFilter, resetFilterState } from "./viewer/filters";
import { appliedSearchField, itemMatchesFolderFilter, itemQueryParams } from "./viewer/itemQuery";
import { getSearchField, searchFieldLabel, setSearchField, subscribeSearchField, type SearchField } from "./viewer/searchFieldsState";
import { setLoginConnectState } from "./viewer/loginConnectState";
import {
  folderSuggestionItems as buildFolderSuggestionItems,
  groupedTagSuggestionItems,
  type MetadataSuggestion,
  type RemoteTag,
  readRecentList,
  rememberRecentValues,
  tagSuggestionItems as buildTagSuggestionItems,
} from "./viewer/metadata";
import { setLibraryFooterName } from "./viewer/libraryFooterState";
import { getEagleStatus, setEagleStatus } from "./viewer/eagleStatusState";
import { setLibraryName } from "./viewer/libraryNameState";
import { getPickedLibraryId, refreshLibraryList, setPickedLibraryId } from "./viewer/libraryListState";
import { setServerReadOnly } from "./viewer/readOnlyState";
import { showOfflinePage } from "./viewer/offlinePage";
import {
  currentFetchLimit as getCurrentFetchLimit,
  pageButtonList,
  totalPages,
} from "./viewer/pagination";
import { setPagerState } from "./viewer/pagerState";
import { appliedQueryKey, setSearchControlsState, type AppliedQuery } from "./viewer/searchControlsState";
import { getResultSurfaceState, setResultSurfaceState } from "./viewer/resultSurfaceState";
import { setPreviewInfoState, clearPreviewInfoState } from "./viewer/previewInfoState";
import { setPreviewTextState } from "./viewer/previewTextState";
import { type PreviewBodyKind } from "./viewer/components/PreviewBody";
import { clearPreviewBodyState, setPreviewBodyState } from "./viewer/previewBodyState";
import { setTagChipsState } from "./viewer/tagChipsState";
import {
  clearTagSuggestionsState,
  setTagSuggestionsState,
} from "./viewer/tagSuggestionsState";
import { previewDetailRows } from "./viewer/previewDetails";
import {
  getPreviewDialogState,
  resetPreviewDialogState,
  setPreviewDialogInfoOpen,
  setPreviewDialogState,
} from "./viewer/previewDialogState";
import { setResultsStatusState } from "./viewer/resultsStatusState";
import {
  getTilesSentinelElement,
  setTilesSentinelState,
} from "./viewer/tilesSentinelState";
import {
  clearPreviewRatingState,
  setPreviewRatingState,
} from "./viewer/previewRatingState";
import { followUploadedItems } from "./viewer/uploadRefresh";
import { setViewerShellActions } from "./viewer/shellActions";
import { getShellView, setShellView } from "./viewer/shellVisibility";
import { state } from "./viewer/state";
import { showErrorToast, showSuccessToast } from "./viewer/toasts";
import {
  canLoadMoreTiles,
  shouldShowTileSentinel,
  tileSentinelText,
} from "./viewer/tileLoading";
import type {
  ConnectResponse,
  HealthResponse,
  SortIndexState,
  AuthStatusResponse,
  EagleItem,
  ItemPatch,
  LoadFoldersResponse,
  LoadItemsOptions,
  LoadItemsResponse,
  LoadSmartFoldersResponse,
  OpenPreviewOptions,
  TagSuggestionApiItem,
  ViewerPermissions,
} from "./viewer/types";
import { buildViewerUrl, currentPage, parseViewerUrlState } from "./viewer/urlState";
import {
  isViewerMode,
  needsViewModeReload,
  readSavedViewerMode,
  writeSavedViewerMode,
} from "./viewer/viewMode";

let connectMessageText = "";
let connectMessageIsError = false;
let connectBusy = false;
let authAuthenticated = false;
let authRequired = false;
let authUser: NonNullable<AuthStatusResponse["user"]> | null = null;
let serverReachable = true;
let currentLibraryId = "";
let sessionMaxAgeSeconds = 7 * 24 * 60 * 60;
let allFoldersTotal = 0;
let availableExts: string[] = [];
// Scanning a large library for its extensions takes many Eagle requests, so it waits until the
// type menu is first opened instead of competing with the initial item load.
let itemTypesRequestId = 0;
let uploadRefreshRun = 0;
let uploadMaxBytes: number | undefined;
// Experimental sort, offered only when the server says it has it on.
let sortAvailable = false;
// With the experimental sort, the server builds its index in the background; sorting stays
// disabled until /api/health reports it ready, while everything else is usable.
let sortIndex: SortIndexState | null = null;
let sortIndexTimer: ReturnType<typeof setTimeout> | null = null;
// The sort the shown list was loaded with ("" for Eagle's order; null before the first page).
// Later pages of the same list (tiles loading more, the pager) keep it, so sorting becoming ready
// or unavailable meanwhile never mixes two orders in one list.
let listSort: typeof state.sort | null = null;
// What the shown list is (filters, sort, page size, view); a later page continues it only while
// these are unchanged, so going back in history to another list's page 3 is a new list.
let listKey = "";
// Sorting became ready while a preview was open: the list is reloaded, sorted, once it closes.
let sortReloadPending = false;
// While the server builds its index, a sorted list is asked for again this often.
const SORT_INDEXING_RETRY_MS = 1500;
// "Search in": offered only when the server says it can limit a search to one field.
let searchFieldsAvailable = false;
// Advanced by every connect and every sign-out or library switch; a list belongs to one session.
let viewerSessionEpoch = 0;
// The field the current list was asked for (null for All fields), shown in the header.
let listSearchField: SearchField | null = null;
// The list as last loaded successfully (the slideshow plays only this), and the key of the list
// asked for or shown now ("" when there is none). See loadItems.
let appliedQuery: AppliedQuery | null = null;
let listQueryKey = "";
// An open preview was hidden while a different list loads (see hidePreviewUntilListLoads).
let previewHiddenForList = false;
// The list on screen once it has loaded ("" while one loads): history that changes only the shown
// item's information panel is applied to it without loading it again.
let shownList = "";
let itemTypesState: "idle" | "loading" | "loaded" = "idle";
// The type menu lists what the open folder holds, so its extensions belong to this folder.
let itemTypesFolderId = "";
// The server reads the library folder itself (the standalone server): its type counts are kept
// current from disk and cheap to ask for, and changes reach it without this viewer knowing, so the
// type menu asks again each time it opens.
let itemTypesFollowLibrary = false;
// Where the items on screen start; tiles add pages after it, so 0 means they run from the first item.
let loadedItemsOffset = 0;
// Set when the items on screen may not be the whole list, so they can't be taken as the folder's
// contents: items were added or removed while tiles loaded more (a later page repeats an item or
// reports another total, so pages shifted), a page came back empty before the total was reached, or
// the server sorted them with an index that is missing items.
let loadedItemsTruncated = false;
let allFoldersTotalRequestId = 0;
let uncategorizedTotal = 0;
let untaggedTotal = 0;
let tagsTotal = 0;
let shortcutCountsRequestId = 0;
let eagleStatusTimer: ReturnType<typeof setInterval> | null = null;
let eagleStatusRequestId = 0;
let eagleStatusCheckInFlight: Promise<void> | null = null;
// Bumped whenever status polling stops, so work started for an earlier viewer session can tell it ended.
let eagleStatusSession = 0;
let unsubscribeEagleStatusRequests: (() => void) | null = null;
const EAGLE_STATUS_POLL_INTERVAL_MS = 30_000;
const SORT_INDEX_CHECK_MS = 2000;
const SORT_INDEX_FAILED_CHECK_MS = 15_000;
// Long enough for Eagle's local API, short enough that a stopped server shows as offline quickly.
const EAGLE_STATUS_TIMEOUT_MS = 5_000;
const pendingRatingItemIds = new Set<string>();
const DEFAULT_DOCUMENT_TITLE = "Media Library";
const OFFLINE_PAGE_TITLE = "Media Library is offline";
const LIBRARY_NOT_SHARED_MESSAGE = "This library isn't shared right now. Please try again later.";
const LIBRARY_CHANGED_MESSAGE = "The media server switched to a different library.";
const LIBRARY_FORBIDDEN_MESSAGE = "Your account can't open the library that's open right now. Ask the person who set up this media library for access, or sign in as another user.";
const changeSearch = debounce((query: string) => {
  applyFilterChange({ query: query.trim() });
  loadTagSuggestions();
}, 220);

export function initViewer() {
  return init();
}

async function init() {
  subscribeSearchField(() => {
    renderSearchControlButtons();
    if (getShellView() !== "viewer" || !searchFieldsAvailable || state.section !== "items" || !state.query.trim() || state.smartFolderId) return;
    // The search text is matched against another field now: a new list, from page one.
    state.offset = 0;
    resetPreviewState();
    syncUrlState({ replace: true });
    void loadItems();
  });
  restoreUrlState();
  restoreViewMode();
  await loadAuthStatus();
  setViewerShellActions({
    connect,
    libraryChanged: changeLibrary,
    logout,
    urlPopped: () => {
      changeSearch.cancel();
      const shownItemId = isPreviewDialogOpen() ? state.previewItemId : "";
      restoreUrlState();
      applyControlsFromState();
      if (getShellView() !== "viewer") return;
      // Only the information panel of the item shown changed (Back from it on a phone): the list and
      // the item stay mounted, its reader, media and position included.
      if (shownItemId && shownItemId === state.previewItemId && shownList === shownListIdentity()) {
        setPreviewDialogInfoOpen(state.previewInfoOpen);
        return;
      }
      loadItems();
    },
    searchChanged: changeSearch,
    searchFocused: (query: string) => {
      if (query.trim()) loadTagSuggestions();
    },
    searchKeyDown: (key: string) => {
      if (key === "Escape") {
        hideTagSuggestions();
      }
    },
    searchOutsidePointerDown: (target) => {
      const element = target as Element | null;
      if (element?.closest(".search-box")) return;
      hideTagSuggestions();
      // The toggle button handles its own click, so closing here would just reopen the panel.
      if (!state.filtersOpen || element?.closest(".controls, #toggleFiltersButton, [data-filter-menu]")) return;
      state.filtersOpen = false;
      syncAdvancedFiltersUi();
      syncUrlState();
    },
    folderChanged: (folderId: string) => {
      applyFilterChange({ folderId, smartFolderId: "" });
    },
    smartFolderChanged: (smartFolderId: string) => {
      // Smart folders ignore search and filters, so their panel can't stay open.
      if (smartFolderId) state.filtersOpen = false;
      applyFilterChange({ folderId: "", smartFolderId });
    },
    tagsOpened: openTagList,
    allItemsOpened: openAllItems,
    mediaTypeChanged: (ext: string) => {
      applyFilterChange({ ext });
    },
    mediaTypesOpened: () => {
      void loadItemTypes({ refresh: itemTypesFollowLibrary });
    },
    ratingChanged: (rating: string) => {
      applyFilterChange({ rating });
    },
    sortChanged: (sort, order) => {
      applyFilterChange({ sort, order });
    },
    pageSizeChanged: (limit: number) => {
      applyFilterChange({ limit });
    },
    toggleFilters: () => {
      if (state.smartFolderId) return;
      state.filtersOpen = !state.filtersOpen;
      syncAdvancedFiltersUi();
      syncUrlState();
    },
    resetFilters,
    goToPreviousPage: () => {
      state.offset = Math.max(0, state.offset - state.limit);
      resetPreviewState();
      syncUrlState();
      loadItems();
    },
    goToNextPage: () => {
      state.offset += state.limit;
      resetPreviewState();
      syncUrlState();
      loadItems();
    },
    setViewMode,
    closePreview,
    stepPreview,
    togglePreviewInfo,
    previewPointerDown: closePreviewInfoFromOutside,
    uploadError: handleAuthError,
    uploadsFinished: refreshAfterUploads,
    previewClosed: () => {
      if (isPreviewDialogOpen()) {
        closePreview();
        return;
      }
      clearPreviewContents();
    },
    previewDoubleClicked: (target, preventDefault) => {
      if ((target as Element | null)?.closest("button")) {
        preventDefault();
      }
    },
  });
  showLogin();
  if (serverReachable) await showOfflinePageIfLibraryNotShared();
}

// Checked at startup so visitors land on the offline page instead of discovering it after Connect.
async function showOfflinePageIfLibraryNotShared() {
  try {
    const data = await getJson<{ libraryStatus?: string | null }>("/api/library-status");
    if (data.libraryStatus === "not_shared") handleLibraryNotShared();
    else if (data.libraryStatus === "forbidden") handleLibraryForbidden();
  } catch {
    // Older servers lack this route; Connect still reports an unshared library.
  }
}

async function connect(credentials?: { password: string; username: string }) {
  setConnectMessage(authRequired && !authAuthenticated ? "Signing in" : "Connecting", false);
  setConnectBusy(true);
  let loginAttempted = false;
  let signedInThisAttempt = false;

  try {
    if (authRequired && !authAuthenticated) {
      const username = String(credentials?.username || "").trim();
      const password = String(credentials?.password || "");
      if (!username || !password) {
        throw new Error("Enter username and password.");
      }
      loginAttempted = true;
      const login = await postJson<AuthStatusResponse>("/api/auth/login", { username, password });
      authAuthenticated = Boolean(login.authenticated);
      authUser = login.user ?? null;
      sessionMaxAgeSeconds = normalizeSessionMaxAgeSeconds(login.sessionMaxAgeSeconds);
      state.permissions = normalizePermissions(login.permissions, authAuthenticated);
      signedInThisAttempt = authAuthenticated;
      renderLoginConnect();
      setConnectMessage("Connecting", false);
    }
    // A server serving several libraries opens the one picked last; others ignore the id here.
    if (!currentLibraryId) setConnectedLibraryId(getPickedLibraryId());
    const data = await postJson<ConnectResponse>("/api/connect", {});
    serverReachable = true;
    showViewer(data);
    void refreshLibraryList(currentLibraryId);
    await Promise.all([loadFolders(), loadSmartFolders(), loadItems(), loadAllFoldersTotal(), loadShortcutCounts()]);
  } catch (error) {
    if (signedInThisAttempt && handlePostLoginAuthError(error)) return;
    if (loginAttempted && !signedInThisAttempt && isLoginAuthFailure(error)) {
      showLogin();
      setConnectMessage(connectErrorMessage(error), true);
      return;
    }
    if (handleAuthError(error)) return;
    if (isLibraryNotSharedError(error)) {
      handleLibraryNotShared();
      return;
    }
    if (isLibraryForbiddenError(error)) {
      handleLibraryForbidden();
      return;
    }
    if (isEagleConnectionError(error)) serverReachable = false;
    showLogin();
    setConnectMessage(connectErrorMessage(error), true);
  } finally {
    setConnectBusy(false);
  }
}

// Opens another library of a server that serves several: everything shown from the current one is
// dropped, and the viewer connects again with the new library's id.
function changeLibrary(libraryId: string) {
  if (!libraryId || libraryId === currentLibraryId) return;
  setPickedLibraryId(libraryId);
  clearViewerSessionState();
  // The list stays on screen while the new library connects, so it shows that something is coming.
  renderMessage("Loading", "loading");
  void connect();
}

async function logout() {
  changeSearch.cancel();
  setConnectMessage("", false);
  setConnectBusy(true);
  try {
    const logoutStatus = await postJson<AuthStatusResponse>("/api/auth/logout", {});
    const nextAuthRequired = Boolean(logoutStatus.required);
    clearAuthState(nextAuthRequired);
    sessionMaxAgeSeconds = normalizeSessionMaxAgeSeconds(logoutStatus.sessionMaxAgeSeconds);
    state.permissions = normalizePermissions(logoutStatus.permissions, !nextAuthRequired);
    clearViewerSessionState();
    renderLoginConnect();
    showLogin();
  } catch (error) {
    setConnectMessage(errorMessage(error), true);
  } finally {
    setConnectBusy(false);
  }
}

async function loadAuthStatus() {
  try {
    const data = await getJson<AuthStatusResponse>("/api/auth/status");
    serverReachable = true;
    authAuthenticated = Boolean(data.authenticated);
    authRequired = Boolean(data.required);
    authUser = data.user ?? null;
    sessionMaxAgeSeconds = normalizeSessionMaxAgeSeconds(data.sessionMaxAgeSeconds);
    state.permissions = normalizePermissions(data.permissions, !authRequired || authAuthenticated);
  } catch {
    serverReachable = false;
    clearAuthState(false);
  }
  renderLoginConnect();
}

function defaultPermissions(read = true): ViewerPermissions {
  return {
    read,
    upload: false,
    writeMetadata: false,
    writeRating: false,
  };
}

function normalizePermissions(value: AuthStatusResponse["permissions"], readFallback = true): ViewerPermissions {
  return {
    ...defaultPermissions(readFallback),
    read: Boolean(value?.read ?? readFallback),
    upload: Boolean(value?.upload),
    writeMetadata: Boolean(value?.writeMetadata),
    writeRating: Boolean(value?.writeRating),
  };
}

function normalizeSessionMaxAgeSeconds(value: unknown) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 7 * 24 * 60 * 60;
}

function clearAuthState(nextAuthRequired: boolean) {
  authAuthenticated = false;
  authRequired = nextAuthRequired;
  authUser = null;
  state.permissions = defaultPermissions(!authRequired);
}

function handleAuthError(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 401) return false;
  clearAuthState(true);
  clearViewerSessionState();
  renderLoginConnect();
  showLogin();
  setConnectMessage("Your session expired. Sign in again.", true);
  return true;
}

function handlePostLoginAuthError(error: unknown) {
  if (!(error instanceof ApiError) || error.status !== 401) return false;
  clearAuthState(true);
  clearViewerSessionState();
  renderLoginConnect();
  showLogin();
  setConnectMessage("Sign-in succeeded, but the browser did not keep the session cookie. Allow cookies for this address and try again.", true);
  return true;
}

function isLoginAuthFailure(error: unknown) {
  return error instanceof ApiError && error.status === 401;
}

function isLibraryNotSharedError(error: unknown) {
  return error instanceof ApiError && error.code === "LIBRARY_NOT_SHARED";
}

function isLibraryForbiddenError(error: unknown) {
  return error instanceof ApiError && error.code === "LIBRARY_FORBIDDEN";
}

// The open library is shared, but not with this account. The visitor stays signed in on the
// connect screen, so Connect works again once a library they may open is open, or they can switch users.
function handleLibraryForbidden() {
  clearViewerSessionState();
  showLogin();
  setConnectMessage(LIBRARY_FORBIDDEN_MESSAGE, true);
}

// The host opened a library that is not shared: drop what was loaded and show the offline page.
function handleLibraryNotShared() {
  clearViewerSessionState();
  showLogin();
  showOfflinePage({ reason: "library-not-shared", title: OFFLINE_PAGE_TITLE, message: LIBRARY_NOT_SHARED_MESSAGE });
}

// Eagle switched to another shared library; folders and items from the old one are invalid,
// so drop them and let the visitor reconnect on purpose.
function handleLibraryChanged() {
  clearViewerSessionState();
  showLogin();
  setConnectMessage(LIBRARY_CHANGED_MESSAGE, false);
}

function libraryChangedSinceConnect(libraryId: string) {
  return Boolean(currentLibraryId && libraryId && libraryId !== currentLibraryId);
}

function connectErrorMessage(error: unknown) {
  if (isLibraryNotSharedError(error)) return LIBRARY_NOT_SHARED_MESSAGE;
  if (isLibraryForbiddenError(error)) return LIBRARY_FORBIDDEN_MESSAGE;
  const message = errorMessage(error);
  if (isEagleConnectionError(error, message)) {
    return "Can't reach the media server right now. Please try again in a bit.";
  }
  if (error instanceof ApiError && error.status >= 500) {
    return "The media server isn't responding right now. Please try again in a bit.";
  }
  return message;
}

function loadErrorMessage(error: unknown) {
  if (isLibraryNotSharedError(error)) {
    return {
      title: "Library not shared",
      text: "The library open on the media server isn't shared.",
      detail: "Please try again later.",
    };
  }
  const message = errorMessage(error);
  if (isEagleConnectionError(error, message)) {
    return {
      title: "Media server unavailable",
      text: "Couldn't load items from the media server.",
      detail: "Please try again in a bit.",
    };
  }
  if (error instanceof ApiError && error.status >= 500) {
    return {
      title: "Unable to load this library",
      text: "Something went wrong while loading items.",
      detail: "Please try again in a bit.",
    };
  }
  return {
    title: "Unable to load items",
    text: message,
    detail: "",
  };
}

function isEagleConnectionError(error: unknown, message = errorMessage(error)) {
  if (error instanceof ApiError && error.status === 502) return true;
  return /unable to connect to eagle api|eagle unavailable|econnrefused|failed to fetch|networkerror/i.test(message);
}

function showLogin() {
  document.title = DEFAULT_DOCUMENT_TITLE;
  setShellView("login");
  stopEagleStatusPolling();
}

function showViewer(data: ConnectResponse) {
  setShellView("viewer");
  setLibraryFooterName(libraryLabel(data));
  setLibraryName(data.library?.name || "");
  currentLibraryId = data.library?.id || "";
  setConnectedLibraryId(currentLibraryId);
  setServerReadOnly(data.readOnly === true);
  itemTypesFollowLibrary = (data.app as { standalone?: unknown } | undefined)?.standalone === true;
  uploadMaxBytes = data.uploadMaxBytes;
  sortAvailable = data.features?.sort === true;
  // The saved choice is kept on a server without the feature; it just isn't applied there.
  searchFieldsAvailable = data.features?.searchFields === true;
  invalidateAppliedView({ newSession: true });
  // A sort from a bookmarked URL means nothing on a server without the experimental sort.
  if (!sortAvailable) Object.assign(state, { sort: "", order: "" });
  sortIndex = sortAvailable ? data.sortIndex ?? null : null;
  listSort = null;
  sortReloadPending = false;
  setEagleStatus(data.app ? "online" : "offline");
  startEagleStatusPolling();
  scheduleSortIndexCheck();
  document.title = libraryTitle(data);
  resetViewerResults();
  resetTagList();
  renderSearchControlButtons();
  applyControlsFromState();
  updateStatus();
  updatePager();
}

function clearViewerSessionState() {
  changeSearch.cancel();
  state.requestId += 1;
  shownList = "";
  // Ends every surface of the old session's list, the slideshow included.
  invalidateAppliedView({ newSession: true });
  uploadRefreshRun += 1;
  allFoldersTotalRequestId += 1;
  allFoldersTotal = 0;
  shortcutCountsRequestId += 1;
  uncategorizedTotal = 0;
  untaggedTotal = 0;
  tagsTotal = 0;
  availableExts = [];
  itemTypesRequestId += 1;
  itemTypesState = "idle";
  itemTypesFolderId = "";
  resetViewerResults({ resetOffset: true });
  renderMessage("");
  resetTagList();
  Object.assign(state, resetFilterState());
  hideTagSuggestions();
  resetTileAutoLoading();
  closePreview({ skipHistory: true });
  syncUrlState({ replace: true });
  setLibraryFooterName("");
  setLibraryName("");
  currentLibraryId = "";
  setConnectedLibraryId("");
  setServerReadOnly(false);
  stopEagleStatusPolling();
  renderTagChips();
  renderSearchControlButtons();
  updateStatus();
  updatePager();
}

function resetViewerResults({ resetOffset = false }: { resetOffset?: boolean } = {}) {
  clearFolderCovers();
  pendingRatingItemIds.clear();
  state.tilesLoadingMore = false;
  state.items = [];
  state.folders = [];
  state.smartFolders = [];
  state.total = 0;
  if (resetOffset) state.offset = 0;
}

function setConnectMessage(message: string, isError: boolean) {
  connectMessageText = message;
  connectMessageIsError = isError;
  renderLoginConnect();
}

function setConnectBusy(isBusy: boolean) {
  connectBusy = isBusy;
  renderLoginConnect();
}

function renderLoginConnect() {
  setLoginConnectState({
    authenticated: authAuthenticated,
    authRequired,
    disabled: connectBusy,
    isError: connectMessageIsError,
    message: connectMessageText,
    serverStatus: serverReachable ? "online" : "error",
    sessionMaxAgeSeconds,
    user: authUser,
  });
}

function startEagleStatusPolling() {
  if (eagleStatusTimer) return;
  setMediaFallbackCheck(async () => {
    const libraryId = currentLibraryId;
    const session = eagleStatusSession;
    if (getShellView() !== "viewer") return false;
    // Health checks pause while the tab is hidden, so decide once it is shown again
    // rather than leaving an image that failed in the background broken for good.
    await whenDocumentVisible();
    // Sign-out or a library switch while waiting ends this viewer session; never
    // send a health request on its behalf.
    if (session !== eagleStatusSession || getShellView() !== "viewer") return false;
    await checkEagleStatus();
    return getShellView() === "viewer" && getEagleStatus() === "online" && currentLibraryId === libraryId;
  });
  eagleStatusTimer = setInterval(checkEagleStatus, EAGLE_STATUS_POLL_INTERVAL_MS);
  unsubscribeEagleStatusRequests = subscribeRequestOutcome(recheckEagleStatusAfterRequest);
  document.addEventListener("error", recheckEagleStatusAfterMediaError, true);
  document.addEventListener("visibilitychange", checkEagleStatusWhenVisible);
  window.addEventListener("online", checkEagleStatus);
}

function sortReady() {
  return sortAvailable && sortIndex?.status === "ready";
}

function limitedSortLabel() {
  const field = searchFieldLabel(currentAppliedSearchField());
  return itemTypesFollowLibrary ? `Default order while searching in ${field}` : `Eagle order while searching in ${field}`;
}

function sortPreparingLabel() {
  if (!sortAvailable || sortReady()) return "";
  if (sortIndex?.status === "failed") return "Sort unavailable";
  const loaded = Number(sortIndex?.loaded || 0);
  const total = Number(sortIndex?.total || 0);
  return total > 0 ? `Preparing sort… ${Math.min(100, Math.floor((loaded / total) * 100))}%` : "Preparing sort…";
}

// Health is polled every 30 seconds; while the index is being built it is asked sooner, so the
// sort control follows the progress and turns on soon after the build ends.
function scheduleSortIndexCheck() {
  if (sortIndexTimer) clearTimeout(sortIndexTimer);
  sortIndexTimer = null;
  if (!sortAvailable || sortReady()) return;
  sortIndexTimer = setTimeout(() => {
    sortIndexTimer = null;
    void checkEagleStatus();
  }, sortIndex?.status === "failed" ? SORT_INDEX_FAILED_CHECK_MS : SORT_INDEX_CHECK_MS);
}

function applySortIndex(next: SortIndexState | undefined) {
  if (!sortAvailable) return;
  const wasReady = sortReady();
  const previousLabel = sortPreparingLabel();
  sortIndex = next ?? null;
  if (wasReady !== sortReady() || previousLabel !== sortPreparingLabel()) renderSearchControlButtons();
  // A sort kept from the URL was shown in Eagle's order until now; show it sorted, from the top.
  // A preview stays open until it is closed (reloading would empty the list behind it).
  // A limited search is always in the backend's own order, so it isn't reloaded.
  if (!wasReady && sortReady() && state.sort && state.section === "items" && listSort !== null && listSort !== state.sort && !limitedSearchActive()) {
    if (isPreviewDialogOpen()) sortReloadPending = true;
    else reloadSortedList();
  }
  scheduleSortIndexCheck();
}

function currentListKey() {
  return JSON.stringify([state.query, state.tags, state.folderId, state.smartFolderId, state.ext, state.rating, state.sort, state.order, state.limit, state.viewMode, currentAppliedSearchField()]);
}

// The field the search is limited to, when the server offers it; null for All fields.
function currentSearchField() {
  return searchFieldsAvailable ? getSearchField() : null;
}

// The field the next request is limited to (null when none), as itemQueryParams sends it.
function currentAppliedSearchField() {
  return appliedSearchField({ query: state.query, smartFolderId: state.smartFolderId, searchField: currentSearchField() });
}

function limitedSearchActive() {
  return state.section === "items" && currentAppliedSearchField() !== null;
}

function querySnapshot(searchField: SearchField | null, sort: typeof state.sort): AppliedQuery {
  return {
    libraryId: currentLibraryId,
    sessionEpoch: viewerSessionEpoch,
    query: state.query,
    searchField,
    tags: [...state.tags],
    folderId: state.folderId,
    smartFolderId: state.smartFolderId,
    ext: state.ext,
    rating: state.rating,
    sort,
    order: sort ? state.order : "",
  };
}

// The shown list no longer applies (a connect, sign-out or library switch, a failed limited search,
// or Search in waiting for one rating): nothing may play from it any more, so the slideshow closes
// (its launcher compares listQueryKey). Preview is closed by the callers that need it.
function invalidateAppliedView({ newSession = false }: { newSession?: boolean } = {}) {
  if (newSession) viewerSessionEpoch += 1;
  appliedQuery = null;
  listQueryKey = "";
  renderSearchControlButtons();
}

// Preview steps through the shown list, so it closes with it (and leaves the address bar).
function closePreviewOfInvalidList() {
  previewHiddenForList = false;
  resetPreviewState();
  // History may already have cleared the item (All Tags has none) while the dialog still shows it.
  if (isPreviewDialogOpen()) closePreview({ skipHistory: true });
  syncUrlState({ replace: true });
}

// Hides an open preview while another list loads, keeping state.previewItemId (the item the address
// asks for): syncPreviewFromState shows it again if the new list has it.
function hidePreviewUntilListLoads() {
  if (!isPreviewDialogOpen()) return;
  resetPreviewDialogState();
  clearPreviewContents();
  previewHiddenForList = true;
}

// Search in counts for Reset filters when the server offers it and a field is chosen.
function searchFieldResettable() {
  return searchFieldsAvailable && getSearchField() !== null;
}

function searchAllFieldsInstead() {
  setSearchField(null);
}

// Search in can't combine several ratings (each would be its own Eagle request): nothing is asked
// for, and every filter stays as it is until the user picks one rating or All fields.
function renderOneRatingNotice(field: SearchField) {
  invalidateAppliedView();
  closePreviewOfInvalidList();
  // The filter panel overlays the results; on a narrow screen it would cover the notice's action.
  // It closes (every filter is kept), and focus moves to the action once it is shown.
  if (state.filtersOpen) {
    state.filtersOpen = false;
    syncUrlState({ replace: true });
  }
  resetTileAutoLoading();
  state.tilesLoadingMore = false;
  state.items = [];
  state.total = 0;
  setResultSurfaceState({
    kind: "message",
    className: "empty",
    title: `Search in ${searchFieldLabel(field)}`,
    text: `Search in ${searchFieldLabel(field)} works with one rating at a time.`,
    actions: [{ id: "searchAllFields", label: "Search all fields", onClick: searchAllFieldsInstead }],
    viewMode: state.viewMode,
  });
  renderSearchControlButtons();
  updateStatus();
  updatePager();
  window.setTimeout(() => document.getElementById("searchAllFields")?.focus({ preventScroll: true }), 0);
}

// A limited search that failed: its message names the scope, which is kept; only the user's click
// switches to All fields.
function renderScopedLoadError(field: SearchField, error: unknown) {
  console.error("Failed to load items:", error);
  setResultSurfaceState({
    kind: "message",
    className: "error",
    title: `Search in ${searchFieldLabel(field)} failed`,
    text: scopedErrorText(error),
    actions: [
      { id: "searchRetry", label: "Retry", onClick: () => { void loadItems(); } },
      { id: "searchAllFields", label: "Search all fields", onClick: searchAllFieldsInstead },
    ],
    viewMode: state.viewMode,
  });
}

function scopedErrorText(error: unknown) {
  if (error instanceof ApiError && error.code === "SEARCH_FIELDS_UNSUPPORTED") return "This server can't limit a search to one field.";
  return loadErrorMessage(error).text;
}

function reloadSortedList() {
  sortReloadPending = false;
  state.offset = 0;
  // The page shown goes back to the first, so the URL (?page=) must say so too.
  syncUrlState({ replace: true });
  void loadItems();
}

function stopEagleStatusPolling() {
  if (sortIndexTimer) clearTimeout(sortIndexTimer);
  sortIndexTimer = null;
  eagleStatusRequestId += 1;
  eagleStatusSession += 1;
  eagleStatusCheckInFlight = null;
  releaseDocumentVisibleWaiters();
  setMediaFallbackCheck(async () => false);
  if (eagleStatusTimer) clearInterval(eagleStatusTimer);
  eagleStatusTimer = null;
  unsubscribeEagleStatusRequests?.();
  unsubscribeEagleStatusRequests = null;
  document.removeEventListener("error", recheckEagleStatusAfterMediaError, true);
  document.removeEventListener("visibilitychange", checkEagleStatusWhenVisible);
  window.removeEventListener("online", checkEagleStatus);
  setEagleStatus("checking");
}

let documentVisible: { promise: Promise<void>; release: () => void } | null = null;

// One shared listener serves every media error that waits for the tab to be shown.
function whenDocumentVisible(): Promise<void> {
  if (document.visibilityState !== "hidden") return Promise.resolve();
  if (!documentVisible) {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    const onChange = () => {
      if (document.visibilityState !== "hidden") release();
    };
    const release = () => {
      document.removeEventListener("visibilitychange", onChange);
      documentVisible = null;
      resolve();
    };
    document.addEventListener("visibilitychange", onChange);
    documentVisible = { promise, release };
  }
  return documentVisible.promise;
}

// Lets waiters finish (they then see the ended session) and drops the listener.
function releaseDocumentVisibleWaiters() {
  documentVisible?.release();
}

function checkEagleStatusWhenVisible() {
  if (document.visibilityState === "visible") void checkEagleStatus();
}

// Reacts to regular API traffic so the dot changes without waiting for the next poll.
function recheckEagleStatusAfterRequest({ libraryId, ok, status, url }: RequestOutcome) {
  if (libraryChangedSinceConnect(libraryId)) {
    handleLibraryChanged();
    return;
  }
  if (url.startsWith("/api/health")) return;
  // 409 means the server refused an answer because Eagle switched libraries mid-request; 403 may
  // mean the library open now is not shared with this account.
  if (status === 409 || status === 403) {
    void checkEagleStatus();
    return;
  }
  const failedLikeOffline = !ok && (status === 0 || status >= 500);
  const current = getEagleStatus();
  if ((failedLikeOffline && current !== "offline") || (ok && current === "offline")) {
    void checkEagleStatus();
  }
}

// Media elements hide the server's 409 for a switched library, so a failed load of a pinned media
// URL triggers a status check; health then reports the new library id.
function recheckEagleStatusAfterMediaError(event: Event) {
  const target = event.target as { currentSrc?: string; src?: string } | null;
  const src = target?.currentSrc || target?.src || "";
  if (typeof src === "string" && /[?&]library=/.test(src)) void checkEagleStatus();
}

function checkEagleStatus(): Promise<void> {
  if (document.visibilityState === "hidden") return Promise.resolve();
  if (eagleStatusCheckInFlight) return eagleStatusCheckInFlight;
  // Timers, event listeners and media fallbacks share this promise and some ignore it,
  // so it must never reject; performEagleStatusCheck already reports failures as status.
  const check = performEagleStatusCheck().catch(() => {});
  eagleStatusCheckInFlight = check;
  void check.finally(() => {
    if (eagleStatusCheckInFlight === check) eagleStatusCheckInFlight = null;
  });
  return check;
}

async function performEagleStatusCheck() {
  const requestId = ++eagleStatusRequestId;
  try {
    const data = await getJson<HealthResponse>("/api/health", { timeoutMs: EAGLE_STATUS_TIMEOUT_MS });
    if (requestId !== eagleStatusRequestId) return;
    if (data.libraryStatus === "not_shared") {
      handleLibraryNotShared();
      return;
    }
    if (data.libraryStatus === "forbidden") {
      handleLibraryForbidden();
      return;
    }
    if (libraryChangedSinceConnect(data.library?.id || "")) {
      handleLibraryChanged();
      return;
    }
    setEagleStatus(data.app ? "online" : "offline");
    setServerReadOnly(data.readOnly === true);
    if (data.permissions) applyHealthPermissions(data);
    applySortIndex(data.sortIndex);
    // Follows the server (a restart can turn Search in off). The shown list stays as it is; a stale
    // limited request is refused by the server and shown as a Search in failure.
    const searchFields = data.features?.searchFields === true;
    if (searchFields !== searchFieldsAvailable) {
      searchFieldsAvailable = searchFields;
      renderSearchControlButtons();
    }
  } catch (error) {
    if (requestId !== eagleStatusRequestId) return;
    if (handleAuthError(error)) return;
    // The preview server itself being unreachable also means Eagle cannot be reached.
    setEagleStatus("offline");
  }
}

function applyHealthPermissions(data: HealthResponse) {
  const permissions = normalizePermissions(data.permissions, state.permissions.read);
  if (permissions.upload === state.permissions.upload && data.uploadMaxBytes === uploadMaxBytes) return;
  if (state.permissions.upload && !permissions.upload) showErrorToast("You can no longer upload files");
  state.permissions = permissions;
  uploadMaxBytes = data.uploadMaxBytes;
  renderSearchControlButtons();
}

function libraryLabel(data: ConnectResponse) {
  return data.library?.name || LIBRARY_EMPTY_LABEL;
}

function libraryTitle(data: ConnectResponse) {
  const name = data.library?.name || LIBRARY_EMPTY_LABEL;
  return `${name} - Media Library`;
}

async function loadFolders() {
  try {
    const data = await getJson<LoadFoldersResponse>("/api/folders");
    state.folders = flattenFolders(data.items);
    renderSearchControlButtons();
  } catch (error) {
    if (handleAuthError(error)) return;
    state.folders = [];
    // Folder loading is optional; item browsing still works without it.
  }
}

// Another folder holds other extensions: forget the ones found so far, so the menu asks again.
function syncItemTypesFolder() {
  if (itemTypesFolderId === state.folderId) return;
  itemTypesFolderId = state.folderId;
  itemTypesRequestId += 1;
  itemTypesState = "idle";
  availableExts = [];
  renderSearchControlButtons();
}

// Items were added or edited: the extensions found may be out of date, so the menu asks again when it
// next opens (or the reloaded list, if it shows the whole folder, gives them).
function forgetItemTypes() {
  itemTypesRequestId += 1;
  itemTypesState = "idle";
  renderSearchControlButtons();
}

// A folder shown in full with no other filter already holds all its extensions, so the menu needs
// no request. Any other filter (the type itself included) narrows the items, so those lists keep
// what was found for the folder.
function useLoadedItemTypes() {
  if (state.smartFolderId || state.query || state.tags.length || state.ext || state.rating !== "") return;
  if (loadedItemsOffset !== 0 || loadedItemsTruncated || state.items.length < state.total) return;
  syncItemTypesFolder();
  const exts = [...new Set(state.items.map((item) => String(item.ext || "").trim().toLowerCase()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right));
  const changed = itemTypesState !== "loaded" || exts.join("\n") !== availableExts.join("\n");
  itemTypesRequestId += 1;
  itemTypesState = "loaded";
  availableExts = exts;
  if (changed) renderSearchControlButtons();
}

// With `refresh`, extensions already loaded are asked for again in the background: the menu keeps
// showing them, and updates when the answer comes.
async function loadItemTypes({ refresh = false }: { refresh?: boolean } = {}) {
  syncItemTypesFolder();
  if (itemTypesState === "loading") return;
  if (itemTypesState === "loaded" && !refresh) return;
  const inBackground = itemTypesState === "loaded";
  const requestId = ++itemTypesRequestId;
  if (!inBackground) {
    itemTypesState = "loading";
    renderSearchControlButtons();
  }
  const query = itemTypesFolderId ? `?${new URLSearchParams({ folderId: itemTypesFolderId }).toString()}` : "";
  try {
    // The server answers with the extensions found so far until its scan is complete.
    for (;;) {
      const data = await getJson<{ complete?: boolean; items?: Array<{ ext?: string }> }>(`/api/item-types${query}`);
      if (requestId !== itemTypesRequestId) return;
      availableExts = (data.items || []).map((entry) => String(entry.ext || "").toLowerCase()).filter(Boolean);
      if (data.complete !== false) break;
      renderSearchControlButtons();
    }
    itemTypesState = "loaded";
  } catch (error) {
    if (requestId !== itemTypesRequestId) return;
    // A refresh that fails keeps what was shown.
    if (inBackground) {
      handleAuthError(error);
      return;
    }
    // Let the next menu open retry.
    itemTypesState = "idle";
    if (handleAuthError(error)) return;
    availableExts = [];
  }
  renderSearchControlButtons();
}

async function loadSmartFolders() {
  try {
    const data = await getJson<LoadSmartFoldersResponse>("/api/smart-folders");
    state.smartFolders = flattenFolders(data.items);
    renderSearchControlButtons();
  } catch (error) {
    if (handleAuthError(error)) return;
    state.smartFolders = [];
    renderSearchControlButtons();
  }
}

// Every list load (a filter, a page, history Back/Forward, All Tags, a retry) passes here, and keeps
// the preview invariant for list loads: Preview never shows an item of a list other than the one
// requested. Another list (another applied query, or All Tags) hides an open preview at once; after
// a load the item the address asks for (state.previewItemId) is shown if the list has it, and
// otherwise leaves the address. The same list (another page, a reload) keeps the preview until then.
async function loadItems({ append = false }: LoadItemsOptions = {}) {
  if (!append) shownList = "";
  if (state.section === "tags") {
    // No item list here: answers for the one left are dropped, nothing plays from it, and Preview
    // closes (the dialog is mounted outside the Items layout, so leaving it doesn't dismiss it).
    state.requestId += 1;
    resetTileAutoLoading();
    invalidateAppliedView();
    listSearchField = null;
    closePreviewOfInvalidList();
    await Promise.all([loadTagOverview(), loadAllFoldersTotal()]);
    return;
  }
  const requestId = ++state.requestId;
  syncItemTypesFolder();
  const searchField = currentAppliedSearchField();
  if (searchField && parseRatingFilter(state.rating).length > 1) {
    // The request id above was advanced, so an older answer still in flight is dropped too.
    listSearchField = searchField;
    renderOneRatingNotice(searchField);
    return;
  }
  if (append) {
    state.tilesLoadingMore = true;
  } else {
    resetTileAutoLoading();
    state.tilesLoadingMore = false;
    state.items = [];
    renderMessage("Loading", "loading");
  }
  updatePager();

  // A fresh list (its first page, or another list's page) takes the sort as it stands; later pages
  // of the same list keep the list's own.
  const key = currentListKey();
  const continuesList = (append || state.offset > 0) && listSort !== null && listKey === key;
  // A limited search is always in the backend's own order (no sort is sent).
  const sort = continuesList ? listSort! : sortReady() && !searchField ? state.sort : "";
  listSort = sort;
  listKey = key;
  if (!continuesList && (sort === state.sort || searchField)) sortReloadPending = false;
  const params = itemQueryParams({
    ...state,
    sort,
    limit: currentFetchLimit(),
    searchField,
  });
  // A fresh list replaces the applied one only once it loads; until then nothing plays from it.
  let snapshot = continuesList ? null : querySnapshot(searchField, sort);
  if (snapshot) {
    const nextKey = appliedQueryKey(snapshot);
    if (nextKey !== listQueryKey) hidePreviewUntilListLoads();
    appliedQuery = null;
    listQueryKey = nextKey;
    listSearchField = searchField;
    renderSearchControlButtons();
  }

  try {
    let data = await getJson<LoadItemsResponse>(`/api/items?${params.toString()}`);
    if (requestId !== state.requestId) return;
    // An older server ignores searchFields and answers every item: never shown as limited.
    if (searchField && data.searchFields !== searchField) throw new Error("This server didn't limit the search to one field.");
    // Sorting is offered only once the server's index is ready, but a viewer left open while the
    // server restarts still believes it is ready until its next health check; the server then
    // answers in Eagle's order, which is not shown so that pages of two different orders never mix.
    while (data.sort?.status === "indexing") {
      if (!append) {
        setResultSurfaceState({
          kind: "message",
          text: sortIndexingMessage(data.sort),
          className: "loading",
          viewMode: state.viewMode,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, SORT_INDEXING_RETRY_MS));
      if (requestId !== state.requestId) return;
      data = await getJson<LoadItemsResponse>(`/api/items?${params.toString()}`);
      if (requestId !== state.requestId) return;
    }
    // A sorted request answered without a sort status means the server no longer sorts (Advanced
    // Sort was turned off and the server restarted).
    const sortTurnedOff = params.has("sort") && !data.sort;
    if (data.sort?.status === "failed" || sortTurnedOff) {
      // The server answered in the default order. Drop the sort so that every later page (tiles
      // loading more, the next page) is in that same order, even once the server could sort again.
      if (sortTurnedOff) sortAvailable = false;
      Object.assign(state, { sort: "", order: "" });
      listSort = "";
      // The list is shown in the default order, so that is the list the slideshow may play.
      if (snapshot) {
        snapshot = { ...snapshot, sort: "", order: "" };
        listQueryKey = appliedQueryKey(snapshot);
      }
      if (append || state.offset > 0) state.offset = 0;
      syncUrlState({ replace: true });
      renderSearchControlButtons();
      showErrorToast(sortTurnedOff ? "Sorting was turned off; showing the default order." : "Sorting is unavailable right now; showing the default order.");
      if (append || params.get("offset") !== "0") {
        // The pages already shown (or the ones before this one) are sorted, so start the list over,
        // from the top, in the default order.
        void loadItems();
        return;
      }
    }
    const items = data.items || [];
    const previousTotal = state.total;
    state.total = Number(data.total || 0);
    if (!append && !hasActiveFilters(state)) {
      const previousAllFoldersTotal = allFoldersTotal;
      allFoldersTotal = state.total;
      if (previousAllFoldersTotal !== allFoldersTotal) renderSearchControlButtons();
    } else if (!append) {
      loadAllFoldersTotal();
    }
    if (!append) loadedItemsTruncated = false;
    if (data.sort?.complete === false) loadedItemsTruncated = true;
    if (append) {
      const shown = new Set(state.items.map((item) => String(item.id || "")));
      if (state.total !== previousTotal || items.some((item) => shown.has(String(item.id || "")))) loadedItemsTruncated = true;
    }
    if (append && !items.length) {
      if (state.items.length < state.total) loadedItemsTruncated = true;
      state.total = state.items.length;
    }
    state.items = append ? [...state.items, ...items] : items;
    if (!append) loadedItemsOffset = Number(params.get("offset") || 0);
    state.tilesLoadingMore = false;
    useLoadedItemTypes();
    if (append) {
      render();
    } else {
      render();
      refreshOpenedFolderCounts();
      if (state.viewMode === "tiles" && new URLSearchParams(window.location.search).has("page")) {
        syncUrlState({ replace: true });
      }
    }
    if (snapshot) {
      appliedQuery = snapshot;
      renderSearchControlButtons();
    }
    if (!append) shownList = shownListIdentity();
    const wantedItemId = state.previewItemId;
    syncPreviewFromState();
    // An item the address asks for that this list doesn't have (the item of the list left, or a
    // stale link) leaves the address too, unless tiles may still load it further down.
    previewHiddenForList = false;
    if (wantedItemId && !isPreviewDialogOpen() && !(state.viewMode === "tiles" && state.items.length < state.total)) {
      closePreviewOfInvalidList();
    }
  } catch (error) {
    if (requestId !== state.requestId) return;
    if (handleAuthError(error)) return;
    state.tilesLoadingMore = false;
    if (append) {
      renderTilesSentinel(searchField ? `Search in ${searchFieldLabel(searchField)} failed: ${errorMessage(error)}` : errorMessage(error));
      updatePager();
      return;
    }
    state.items = [];
    state.total = 0;
    if (previewHiddenForList) closePreviewOfInvalidList();
    if (searchField && !(error instanceof ApiError && (error.code === "LIBRARY_CHANGED" || isLibraryNotSharedError(error) || isLibraryForbiddenError(error)))) {
      invalidateAppliedView();
      closePreviewOfInvalidList();
      renderScopedLoadError(searchField, error);
    } else {
      renderLoadError(error);
    }
    updateStatus();
    updatePager();
    setupTileAutoLoading();
  }
}

function sortIndexingMessage(progress: NonNullable<LoadItemsResponse["sort"]>) {
  const loaded = Number(progress.loaded || 0);
  const total = Number(progress.total || 0);
  return total > 0
    ? `Scanning library… ${loaded.toLocaleString()} / ${total.toLocaleString()} items`
    : "Scanning library…";
}

async function loadAllFoldersTotal() {
  if (allFoldersTotal > 0 || (!hasActiveFilters(state) && state.section !== "tags")) return;
  const requestId = ++allFoldersTotalRequestId;
  try {
    const params = new URLSearchParams({ offset: "0", limit: "1" });
    const data = await getJson<LoadItemsResponse>(`/api/items?${params.toString()}`);
    if (requestId !== allFoldersTotalRequestId) return;
    const previousAllFoldersTotal = allFoldersTotal;
    allFoldersTotal = Number(data.total || 0);
    if (previousAllFoldersTotal !== allFoldersTotal) renderSearchControlButtons();
  } catch (error) {
    if (requestId === allFoldersTotalRequestId) handleAuthError(error);
  }
}

// Totals for the sidebar shortcuts; each request asks for a single item and reads only `total`.
async function loadShortcutCounts() {
  const requestId = ++shortcutCountsRequestId;
  const itemsTotal = (folderId: string) =>
    getJson<LoadItemsResponse>(`/api/items?${new URLSearchParams({ offset: "0", limit: "1", folderId }).toString()}`);
  const [uncategorized, untagged, tags] = await Promise.allSettled([
    itemsTotal(UNCATEGORIZED_FOLDER_ID),
    itemsTotal(UNTAGGED_FOLDER_ID),
    getJson<{ total?: number }>(`/api/tags?${new URLSearchParams({ limit: "1" }).toString()}`),
  ]);
  if (requestId !== shortcutCountsRequestId) return;
  for (const result of [uncategorized, untagged, tags]) {
    if (result.status === "rejected" && handleAuthError(result.reason)) return;
  }
  uncategorizedTotal = uncategorized.status === "fulfilled" ? Number(uncategorized.value.total || 0) : 0;
  untaggedTotal = untagged.status === "fulfilled" ? Number(untagged.value.total || 0) : 0;
  tagsTotal = tags.status === "fulfilled" ? Number(tags.value.total || 0) : 0;
  renderSearchControlButtons();
}

function refreshAfterUploads() {
  // The last upload can answer just after the visitor left the viewer.
  if (getShellView() !== "viewer") return;
  const run = ++uploadRefreshRun;
  followUploadedItems({
    isCurrent: () => run === uploadRefreshRun,
    readTotal: async () => {
      const params = new URLSearchParams({ offset: "0", limit: "1" });
      const data = await getJson<LoadItemsResponse>(`/api/items?${params.toString()}`);
      return Number(data.total || 0);
    },
    refresh: (total) => {
      // Set here because loadAllFoldersTotal keeps a total it already has.
      allFoldersTotal = total;
      pickerTagOverview = null;
      forgetItemTypes();
      void loadFolders();
      void loadSmartFolders();
      void loadShortcutCounts();
      // Reloading empties the list, which would close a preview opened in the meantime.
      if (!isPreviewDialogOpen()) void loadItems();
    },
  }).catch((error) => {
    handleAuthError(error);
  });
}

function refreshOpenedFolderCounts() {
  if (state.smartFolderId) {
    void loadSmartFolders();
  } else if (state.folderId) {
    void loadFolders();
  }
}

function render() {
  if (!state.items.length) {
    renderEmptyState();
    updateStatus();
    updatePager();
    setupTileAutoLoading();
    return;
  }

  setResultSurfaceState({
    kind: "list",
    // Smart folders ignore tag and type filters, so their labels stay plain text.
    filters: state.smartFolderId ? undefined : {
      activeExt: state.ext,
      activeTags: state.tags,
      onToggleExt: toggleExtFilter,
      onToggleTag: toggleTagFilter,
    },
    items: state.items,
    onOpenPreview: openPreview,
    viewMode: state.viewMode,
  });
  updateStatus();
  updatePager();
  setupTileAutoLoading();
}

function openPreview(item: EagleItem, { replaceHistory = false, skipHistory = false }: OpenPreviewOptions = {}) {
  state.previewItemId = String(item.id || "");
  setPreviewTextState({
    displayName: displayFileName(item),
    originalName: originalFileName(item),
  });
  clearPreviewBodyState();
  renderPreviewRating(item);
  renderPreviewDetails(item);

  const { kind, srcKind } = previewBodyForItem(item);
  const index = state.items.findIndex((entry) => entry.id === item.id);
  setPreviewDialogState({
    hasNext: index >= 0 && index < state.items.length - 1,
    hasPrevious: index > 0,
    infoOpen: state.previewInfoOpen,
    mode: kind,
    open: true,
  });
  setPreviewBodyState({ item, kind, srcKind });
  // The browser may answer the preview from its cache, so ask the server whether it is still up
  // and still on the connected library.
  if (eagleStatusTimer) void checkEagleStatus();

  if (!skipHistory) syncUrlState({ replace: replaceHistory });
}

function stepPreview(delta: number) {
  if (!state.previewItemId) return;
  const index = state.items.findIndex((entry) => entry.id === state.previewItemId);
  const next = index >= 0 ? state.items[index + delta] : undefined;
  if (next) openPreview(next, { replaceHistory: true });
}

function previewBodyForItem(item: EagleItem): { kind: PreviewBodyKind; srcKind?: "file" | "thumb" } {
  const ext = (item.ext || "").toLowerCase();
  if (playableVideoExts.has(ext)) return { kind: "video" };
  if (playableAudioExts.has(ext)) return { kind: "audio" };
  if (textPreviewExts.has(ext)) return { kind: "text" };
  if (pdfPreviewExts.has(ext)) return { kind: "pdf" };
  if (urlPreviewExts.has(ext)) return { kind: "url" };
  if (isTimedMedia(item)) return { kind: "unsupported" };
  return { kind: "image", srcKind: browserImageExts.has(ext) ? "file" : "thumb" };
}

function setViewMode(mode: string) {
  if (!isViewerMode(mode)) return;
  if (state.viewMode === mode) return;
  const previousMode = state.viewMode;
  state.viewMode = mode;
  writeSavedViewerMode(mode);
  if (needsViewModeReload(previousMode, mode)) {
    state.offset = 0;
    resetPreviewState();
    syncUrlState();
    loadItems();
    return;
  }
  syncUrlState();
  render();
}

function restoreViewMode() {
  if (new URLSearchParams(window.location.search).has("view")) {
    updateStatus();
    return;
  }
  state.viewMode = readSavedViewerMode();
  updateStatus();
}

function closePreview({ skipHistory = false }: OpenPreviewOptions = {}) {
  resetPreviewDialogState();
  state.previewItemId = "";
  state.previewInfoOpen = false;
  clearPreviewContents();
  if (!skipHistory) syncUrlState();
  if (sortReloadPending && state.section === "items" && sortReady() && !limitedSearchActive()) reloadSortedList();
}

function togglePreviewInfo() {
  setPreviewInfoOpen(!state.previewInfoOpen);
}

function closePreviewInfoFromOutside(target: EventTarget | null) {
  if (!state.previewInfoOpen) return;
  if ((target as Element | null)?.closest(".preview-info, #toggleInfoPreview")) return;
  setPreviewInfoOpen(false);
}

function setPreviewInfoOpen(isOpen: boolean) {
  state.previewInfoOpen = isOpen;
  setPreviewDialogInfoOpen(isOpen);
  syncUrlState();
}

function restoreUrlState() {
  state.restoringHistory = true;
  try {
    Object.assign(state, parseViewerUrlState(window.location.search));
  } finally {
    state.restoringHistory = false;
  }
}

function applyControlsFromState() {
  renderTagChips();
  syncAdvancedFiltersUi();
  syncResetFiltersButton();
  updateStatus();
}

function applyFilterChange(patch: Partial<Pick<typeof state, "query" | "tags" | "folderId" | "smartFolderId" | "ext" | "rating" | "sort" | "order" | "limit">>) {
  Object.assign(state, patch, { offset: 0, section: "items" });
  resetPreviewState();
  syncResetFiltersButton();
  syncUrlState();
  loadItems();
}

function syncUrlState({ replace = false }: { replace?: boolean } = {}) {
  if (state.restoringHistory) return;
  const nextUrl = buildViewerUrl(window.location.pathname, state);
  const currentUrl = `${window.location.pathname}${window.location.search}`;
  if (nextUrl === currentUrl) return;
  const method = replace ? "replaceState" : "pushState";
  history[method](null, "", nextUrl);
}

function addTagFilter(value: unknown) {
  const tag = normalizeTag(value);
  if (!tag || state.tags.includes(tag)) {
    renderSearchControlButtons();
    hideTagSuggestions();
    return;
  }
  applyFilterChange({ query: "", tags: [...state.tags, tag] });
  renderTagChips();
  hideTagSuggestions();
}

// List rows toggle filters in place, keeping whatever the search box already holds.
function toggleTagFilter(tag: string) {
  if (state.tags.includes(tag)) {
    removeTagFilter(tag);
    return;
  }
  applyFilterChange({ tags: [...state.tags, tag] });
  renderTagChips();
}

function toggleExtFilter(ext: string) {
  applyFilterChange({ ext: state.ext === ext ? "" : ext });
}

function removeTagFilter(tag: string) {
  applyFilterChange({ tags: state.tags.filter((entry) => entry !== tag) });
  renderTagChips();
}

function renderTagChips() {
  setTagChipsState({
    tags: state.tags,
    onRemove: removeTagFilter,
  });
  syncResetFiltersButton();
}

async function loadTagSuggestions() {
  const query = state.query.trim();
  const requestId = ++state.tagSuggestionsRequestId;
  if (!query) {
    hideTagSuggestions();
    return;
  }

  const params = new URLSearchParams({ q: query, limit: "20" });
  try {
    const data = await getJson<{ items?: TagSuggestionApiItem[] }>(`/api/tags?${params.toString()}`);
    if (requestId !== state.tagSuggestionsRequestId) return;
    const items = Array.isArray(data.items) ? data.items : [];
    renderTagSuggestions(items.filter((item) => item?.name && !state.tags.includes(item.name)));
  } catch (error) {
    if (requestId === state.tagSuggestionsRequestId && handleAuthError(error)) return;
    if (requestId === state.tagSuggestionsRequestId) hideTagSuggestions();
  }
}

function renderTagSuggestions(items: readonly TagSuggestionApiItem[]) {
  if (!items.length) {
    hideTagSuggestions();
    return;
  }

  setTagSuggestionsState({
    hidden: false,
    items,
    onSelect: addTagFilter,
  });
}

function hideTagSuggestions() {
  state.tagSuggestionsRequestId += 1;
  clearTagSuggestionsState();
}

function syncAdvancedFiltersUi() {
  renderSearchControlButtons();
}

function syncResetFiltersButton() {
  renderSearchControlButtons();
}

function renderSearchControlButtons() {
  setSearchControlsState({
    allFoldersTotal,
    canUpload: state.permissions.upload,
    uploadMaxBytes,
    availableExts,
    availableExtsLoading: itemTypesState === "loading",
    availableExtsLoaded: itemTypesState === "loaded",
    tagsTotal,
    uncategorizedTotal,
    untaggedTotal,
    filtersOpen: state.filtersOpen,
    folders: state.folders,
    hasActiveFilters: hasActiveFilters(state),
    hasResettableFilters: hasResettableFilters(state) || searchFieldResettable(),
    searchQuery: state.query,
    section: state.section,
    selectedExt: state.ext,
    selectedFolderId: state.folderId,
    selectedLimit: state.limit,
    selectedRating: state.rating,
    selectedSmartFolderId: state.smartFolderId,
    searchFieldsAvailable,
    listSearchField,
    appliedQuery,
    listQueryKey,
    // A limited search is in the backend's own order: the sort control says so and keeps the choice.
    sortAvailable: sortReady() && !limitedSearchActive(),
    sortPreparing: sortAvailable && limitedSearchActive() ? limitedSortLabel() : sortPreparingLabel(),
    selectedSort: state.sort,
    selectedOrder: state.order,
    smartFolders: state.smartFolders,
  });
}

function resetPreviewState() {
  if (!state.previewItemId && !state.previewInfoOpen) return;
  state.previewItemId = "";
  state.previewInfoOpen = false;
  if (isPreviewDialogOpen()) {
    closePreview({ skipHistory: true });
  }
}

function shownListIdentity() {
  return JSON.stringify([state.section, currentListKey(), state.offset]);
}

function syncPreviewFromState() {
  if (!state.previewItemId) {
    if (isPreviewDialogOpen()) closePreview({ skipHistory: true });
    return;
  }
  const item = state.items.find((entry) => entry.id === state.previewItemId);
  if (!item) {
    if (isPreviewDialogOpen()) closePreview({ skipHistory: true });
    return;
  }
  openPreview(item, { skipHistory: true });
}

function clearPreviewContents() {
  clearPreviewInfoState();
  clearPreviewBodyState();
  clearPreviewRatingState();
  setPreviewTextState({
    displayName: "",
    originalName: "",
  });
}

async function setItemStar(item: EagleItem, star: number) {
  if (!state.permissions.writeRating) return;
  const itemId = String(item.id || "");
  if (!itemId || pendingRatingItemIds.has(itemId)) return;
  const previous = normalizeRating(item.star);
  pendingRatingItemIds.add(itemId);
  item.star = star;
  updateItemInState(itemId, { star });
  render();
  if (isCurrentPreviewItem(itemId)) renderPreviewRating(item);

  try {
    const data = await postJson<{ star?: unknown }>(`/api/items/${encodeURIComponent(itemId)}/star`, { star });
    const savedStar = normalizeRating(data.star ?? star);
    item.star = savedStar;
    updateItemInState(itemId, { star: savedStar });
    showSuccessToast("Rating saved", {
      description: ratingSavedDescription(savedStar),
    });
  } catch (error) {
    item.star = previous;
    updateItemInState(itemId, { star: previous });
    if (handleAuthError(error)) return;
    showErrorToast("Unable to save rating", {
      description: errorMessage(error),
    });
  } finally {
    pendingRatingItemIds.delete(itemId);
    render();
    if (isCurrentPreviewItem(itemId)) renderPreviewRating(item);
  }
}

function renderPreviewRating(item: EagleItem) {
  setPreviewRatingState({
    canEdit: state.permissions.writeRating,
    item,
    onSelect: (star) => setItemStar(item, star),
    saving: pendingRatingItemIds.has(String(item.id || "")),
  });
}

function ratingSavedDescription(star: number) {
  if (star <= 0) return "Rating was cleared.";
  return `Rating was set to ${star}.`;
}

function isPreviewDialogOpen() {
  return getPreviewDialogState().open;
}

function isCurrentPreviewItem(itemId: string) {
  return isPreviewDialogOpen() && state.previewItemId === itemId;
}

function updateItemInState(id: string, patch: ItemPatch) {
  const target = state.items.find((item) => item.id === id);
  if (target) Object.assign(target, patch);
}

function updateStatus() {
  setResultsStatusState({
    total: state.total,
    viewMode: state.viewMode,
  });
}

function updatePager() {
  const isTiles = state.viewMode === "tiles";
  renderTilesSentinel(isTiles ? tileSentinelText(tileLoadingState()) : "Loading more");
  const current = currentPage(state);
  const pageCount = totalPages(state.total, state.limit);
  setPagerState({
    current,
    hidden: isTiles || (pageCount <= 1 && state.offset <= 0),
    nextDisabled: state.offset + state.limit >= state.total,
    onSelectPage: goToPage,
    pages: pageButtonList(current, pageCount),
    previousDisabled: state.offset <= 0,
  });
}

function renderTilesSentinel(text = "Loading more") {
  setTilesSentinelState({
    hidden: !shouldShowTileSentinel(tileLoadingState()),
    text,
  });
}

function setupTileAutoLoading() {
  resetTileAutoLoading();
  if (!shouldShowTileSentinel(tileLoadingState()) || typeof IntersectionObserver === "undefined") return;
  state.tilesObserver = new IntersectionObserver((entries) => {
    if (!entries.some((entry) => entry.isIntersecting)) return;
    loadMoreTiles();
  }, { rootMargin: "600px 0px" });
  const tilesSentinel = getTilesSentinelElement();
  if (tilesSentinel) state.tilesObserver.observe(tilesSentinel);
}

function resetTileAutoLoading() {
  if (state.tilesObserver) {
    state.tilesObserver.disconnect();
    state.tilesObserver = null;
  }
}

function loadMoreTiles() {
  if (!canLoadMoreTiles(tileLoadingState())) return;
  state.offset = state.items.length;
  syncUrlState({ replace: true });
  loadItems({ append: true });
}

function tileLoadingState() {
  return {
    viewMode: state.viewMode,
    itemCount: state.items.length,
    total: state.total,
    tilesLoadingMore: state.tilesLoadingMore,
  };
}

function currentFetchLimit() {
  return getCurrentFetchLimit({
    viewMode: state.viewMode,
    tags: state.tags,
    limit: state.limit,
  });
}

function goToPage(page: number) {
  state.offset = (page - 1) * state.limit;
  resetPreviewState();
  syncUrlState();
  loadItems();
}

function renderPreviewDetails(item: EagleItem) {
  setPreviewInfoState({
    item,
    detailRows: previewDetailRows(item),
    canEditMetadata: state.permissions.writeMetadata,
    folders: state.folders,
    onTagSuggestions: tagSuggestionItems,
    onFolderSuggestions: folderSuggestionItems,
    onSaveMetadata: savePreviewMetadata,
    onSaveItemText: savePreviewItemText,
  });
}

async function savePreviewItemText(item: EagleItem, field: "annotation" | "url", value: string) {
  if (!state.permissions.writeMetadata) {
    throw new Error("Metadata editing is not allowed for this viewer");
  }
  const itemId = String(item.id || "");
  try {
    const data = await postJson<{ annotation?: unknown; url?: unknown }>(
      `/api/items/${encodeURIComponent(itemId)}/metadata`,
      field === "annotation" ? { annotation: value } : { url: value },
    );
    const saved = typeof data[field] === "string" ? data[field] : value;
    const patch = { [field]: saved };
    Object.assign(item, patch);
    updateItemInState(itemId, patch);
    // List rows show the note and URL, so they pick up the new value right away.
    render();
    if (isCurrentPreviewItem(itemId)) renderPreviewDetails(item);
    return saved;
  } catch (error) {
    handleAuthError(error);
    throw error instanceof Error ? error : new Error(errorMessage(error));
  }
}

async function savePreviewMetadata(item: EagleItem, { tags, folders }: { tags: string[]; folders: string[] }, field: "tags" | "folders") {
  if (!state.permissions.writeMetadata) {
    throw new Error("Metadata editing is not allowed for this viewer");
  }
  const previousFolderIds = folderIds(item.folders);
  const folderBaselines = folderCountBaselines(state.folders);
  const itemId = String(item.id || "");
  try {
    const data = await postJson<{
      tags?: unknown;
      folders?: unknown;
    }>(`/api/items/${encodeURIComponent(String(item.id || ""))}/metadata`, field === "tags" ? { tags } : { folders });
    const patch = {
      tags: Array.isArray(data.tags) ? data.tags : tags,
      folders: Array.isArray(data.folders) ? data.folders : folders,
    };
    rememberRecentValues(RECENT_TAGS_STORAGE_KEY, patch.tags);
    pickerTagOverview = null;
    rememberRecentValues(RECENT_FOLDERS_STORAGE_KEY, patch.folders);
    Object.assign(item, patch);
    updateItemInState(itemId, patch);
    removeItemIfOutsideCurrentFolderFilter(item);
    forgetItemTypes();
    applyMetadataFolderCountChanges(previousFolderIds, patch.folders);
    render();
    await loadFolders();
    applyMetadataFolderCountChanges(previousFolderIds, patch.folders, folderBaselines);
    void loadShortcutCounts();
    if (isCurrentPreviewItem(itemId)) renderPreviewDetails(item);
    return patch;
  } catch (error) {
    handleAuthError(error);
    throw error instanceof Error ? error : new Error(errorMessage(error));
  }
}

function removeItemIfOutsideCurrentFolderFilter(item: EagleItem) {
  if (itemMatchesFolderFilter(item, state)) return;
  const itemId = String(item.id || "");
  const previousLength = state.items.length;
  state.items = state.items.filter((entry) => String(entry.id || "") !== itemId);
  if (state.items.length !== previousLength) {
    state.total = Math.max(0, state.total - (previousLength - state.items.length));
  }
}

function applyMetadataFolderCountChanges(
  previousFolderIds: readonly string[],
  nextFolderIds: readonly string[],
  baselines?: ReadonlyMap<string, number>,
) {
  state.folders = applyFolderCountChanges(state.folders, previousFolderIds, nextFolderIds, baselines);
  renderSearchControlButtons();
}

// The tag picker reuses one overview per library until metadata is saved, instead of fetching per keystroke.
let pickerTagOverview: Promise<TagOverviewResponse> | null = null;

function loadPickerTagOverview() {
  if (!pickerTagOverview) {
    const request = getJson<TagOverviewResponse>("/api/tag-overview");
    pickerTagOverview = request;
    request.catch(() => {
      if (pickerTagOverview === request) pickerTagOverview = null;
    });
  }
  return pickerTagOverview;
}

function tagSuggestionItems(query: string, selectedValues: string[]): Promise<MetadataSuggestion[]> | MetadataSuggestion[] {
  const recentTags = readRecentList(RECENT_TAGS_STORAGE_KEY);
  return loadPickerTagOverview()
    .then((overview) => groupedTagSuggestionItems({ query, recentTags, overview }))
    .catch((error) => {
      if (handleAuthError(error)) return [];
      return searchedTagSuggestionItems(query, selectedValues, recentTags);
    });
}

function searchedTagSuggestionItems(query: string, selectedValues: string[], recentTags: string[]): Promise<MetadataSuggestion[]> | MetadataSuggestion[] {
  if (!query) {
    return buildTagSuggestionItems({ query, selectedValues, recentTags });
  }
  const params = new URLSearchParams({ q: query, limit: "20" });
  return getJson<{ items?: RemoteTag[] }>(`/api/tags?${params.toString()}`)
    .then((data: { items?: RemoteTag[] }) => {
      const remote = Array.isArray(data.items) ? data.items : [];
      return buildTagSuggestionItems({ query, selectedValues, recentTags, remoteTags: remote });
    })
    .catch((error) => {
      handleAuthError(error);
      return buildTagSuggestionItems({ query, selectedValues, recentTags });
    });
}

function folderSuggestionItems(query: string, selectedValues: string[]) {
  return buildFolderSuggestionItems({
    query,
    selectedValues,
    recentFolderIds: readRecentList(RECENT_FOLDERS_STORAGE_KEY),
    folders: state.folders,
  });
}

function renderLoadError(error: unknown) {
  // Server messages are technical, so keep them in the console instead of on screen.
  console.error("Failed to load items:", error);
  const message = loadErrorMessage(error);
  setResultSurfaceState({
    kind: "message",
    className: "error",
    title: message.title,
    text: message.text,
    detail: message.detail,
    viewMode: state.viewMode,
  });
}

function renderMessage(text: string, className = "empty") {
  setResultSurfaceState({ kind: "message", text, className, viewMode: state.viewMode });
}

function renderEmptyState() {
  setResultSurfaceState({
    kind: "empty",
    filterLabels: activeFilterLabels({ ...state, searchField: listSearchField }),
    hasActiveFilters: hasActiveFilters(state),
    hasClearableFilters: hasResettableFilters(state) || searchFieldResettable(),
    onClearFilters: resetFilters,
    onShowAllItems: openAllItems,
    viewMode: state.viewMode,
  });
}

function openAllItems() {
  changeSearch.cancel();
  hideTagSuggestions();
  resetTagList();
  state.filtersOpen = false;
  applyFilterChange(resetFilterState());
  renderTagChips();
  renderSearchControlButtons();
  window.scrollTo({ top: 0 });
}

function openTagList() {
  changeSearch.cancel();
  hideTagSuggestions();
  Object.assign(state, resetFilterState(), { section: "tags", filtersOpen: false });
  resetPreviewState();
  renderTagChips();
  renderSearchControlButtons();
  syncUrlState();
  void loadItems();
}

function selectTagFromList(tag: string) {
  applyFilterChange({ query: "", tags: [tag], folderId: "", smartFolderId: "" });
  renderTagChips();
  renderSearchControlButtons();
  window.scrollTo({ top: 0 });
}

let tagOverviewRequestId = 0;

async function loadTagOverview() {
  const requestId = ++tagOverviewRequestId;
  renderSearchControlButtons();
  setTagListState({ error: "", onSelectTag: selectTagFromList, query: "", status: "loading" });
  try {
    const overview = await getJson<TagOverviewResponse>("/api/tag-overview");
    if (requestId !== tagOverviewRequestId) return;
    clearTagCovers();
    setTagListState({ overview, status: "ready" });
  } catch (error) {
    if (requestId !== tagOverviewRequestId) return;
    if (handleAuthError(error)) return;
    setTagListState({ error: errorMessage(error), status: "error" });
  }
}

function resetTagList() {
  tagOverviewRequestId += 1;
  pickerTagOverview = null;
  clearTagCovers();
  setTagListState({ error: "", overview: null, status: "idle" });
}

// Reset filters and Clear filters: every filter, Search in included (back to All fields).
function resetFilters() {
  if (!hasResettableFilters(state)) {
    // Only Search in differs from the default: the search box is empty, so the list stays as it is.
    // An empty result offered Clear for it, so it is shown again without that action.
    if (searchFieldResettable()) setSearchField(null);
    if (getResultSurfaceState().kind === "empty") renderEmptyState();
    return;
  }
  Object.assign(state, resetFilterState(state));
  // After the query is cleared, so the Search in listener has nothing to reload: one list below.
  setSearchField(null);
  renderTagChips();
  syncResetFiltersButton();
  syncUrlState();
  loadItems();
}
