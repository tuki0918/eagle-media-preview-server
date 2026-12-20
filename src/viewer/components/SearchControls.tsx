import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ArrowDownWideNarrowIcon, ArrowUpNarrowWideIcon, CheckIcon, FunnelXIcon, Search, SearchSlashIcon, XIcon } from "lucide-react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { parseRatingFilter, ratingFilterSummary, toggleRatingFilter } from "../filters";
import { MEDIA_TYPE_OPTIONS, RATING_OPTIONS } from "../shellConfig";
import { DEFAULT_SORT_LABEL, SORT_OPTIONS, defaultSortOrder, effectiveSortOrder, sortDirectionLabel, sortLabel, type SortKey, type SortOrder } from "../sort";
import { getTagListState, setTagSearchQuery, subscribeTagListState } from "../tagListState";
import {
  getSearchControlsState,
  subscribeSearchControlsState,
} from "../searchControlsState";
import {
  changeMediaType,
  openMediaTypes,
  changeRating,
  changeSearchQuery,
  changeSort,
  focusSearch,
  handleSearchKeyDown,
  handleSearchOutsidePointerDown,
  resetFilters,
  toggleFilters,
} from "../shellActions";
import { SearchIcon } from "./Icons";
import { SearchFieldsMenu } from "./SearchFieldsMenu";
import { TagChips } from "./TagChips";
import { TagSuggestions } from "./TagSuggestions";

interface SearchControlsProps {
  availableExts?: readonly string[];
  availableExtsLoading?: boolean;
  availableExtsLoaded?: boolean;
  filtersOpen?: boolean;
  hasActiveFilters?: boolean;
  hasResettableFilters?: boolean;
  searchQuery?: string;
  selectedExt?: string;
  selectedRating?: string;
  sortAvailable?: boolean;
  sortPreparing?: string;
  selectedSort?: SortKey;
  selectedOrder?: "" | SortOrder;
}

const selectClassName =
  "select-arrow h-11 w-full appearance-none rounded-xl border border-input bg-card py-0 pl-3 pr-10 text-base text-foreground shadow-sm hover:bg-muted/30 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 min-[720px]:text-sm";

export function SearchControls({
  filtersOpen,
  hasActiveFilters,
  hasResettableFilters,
  searchQuery,
  selectedExt,
  selectedRating,
}: SearchControlsProps) {
  const state = useSyncExternalStore(subscribeSearchControlsState, getSearchControlsState, getSearchControlsState);
  const displayFiltersOpen = filtersOpen ?? state.filtersOpen;
  const displayHasActiveFilters = hasActiveFilters ?? state.hasActiveFilters;
  const displayHasResettableFilters = hasResettableFilters ?? (hasActiveFilters === undefined ? state.hasResettableFilters : displayHasActiveFilters);
  const displaySearchQuery = searchQuery ?? state.searchQuery;
  const displaySelectedExt = selectedExt ?? state.selectedExt;
  const displaySelectedRating = selectedRating ?? state.selectedRating;

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      handleSearchOutsidePointerDown(event.target);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  return (
    <section
      className="controls search-panel pointer-events-auto grid w-full gap-3 rounded-lg border border-border bg-[color-mix(in_srgb,var(--popover)_80%,transparent)] p-3 text-popover-foreground shadow-[0_18px_48px_-16px_rgba(15,23,42,0.35)] backdrop-blur-xl backdrop-saturate-150 min-[720px]:rounded-2xl"
      aria-label="Search and filters"
      hidden={!displayFiltersOpen}
    >
      <div className="search-row grid items-stretch gap-3 max-[540px]:gap-2">
        <div className="flex min-w-0 items-stretch gap-2">
          <InputGroup className="search-box min-h-[46px] min-w-0 flex-1 rounded-xl transition-colors hover:bg-muted/20 max-[540px]:min-h-11">
            <SearchInput value={displaySearchQuery} />
            <InputGroupAddon>
              <Search />
            </InputGroupAddon>
            <TagSuggestions />
          </InputGroup>
          {/* "Search in": only when the server offers it; off in smart folders, which ignore the text. */}
          {state.searchFieldsAvailable ? <SearchFieldsMenu disabled={Boolean(state.selectedSmartFolderId)} /> : null}
        </div>
        <TagChips />
      </div>

      <AdvancedFilters
        availableExts={state.availableExts}
        availableExtsLoading={state.availableExtsLoading}
        availableExtsLoaded={state.availableExtsLoaded}
        filtersOpen={displayFiltersOpen}
        hasActiveFilters={displayHasActiveFilters}
        hasResettableFilters={displayHasResettableFilters}
        selectedExt={displaySelectedExt}
        selectedRating={displaySelectedRating}
        sortAvailable={state.sortAvailable}
        sortPreparing={state.sortPreparing}
        selectedSort={state.selectedSort}
        selectedOrder={state.selectedOrder}
      />
    </section>
  );
}

export function SearchInput({ value = "" }: { value?: string }) {
  const [inputValue, setInputValue] = useState(value);

  useEffect(() => {
    setInputValue(value);
  }, [value]);

  return (
    <>
      <InputGroupInput
        id="searchInput"
        className={cn("unified-search-input min-w-0 pl-10", inputValue ? "pr-12" : "pr-3")}
        type="search"
        placeholder="Search title or tag"
        autoComplete="off"
        aria-label="Search text or tag"
        value={inputValue}
        onChange={(event) => {
          setInputValue(event.currentTarget.value);
          changeSearchQuery(event);
        }}
        onFocus={focusSearch}
        onKeyDown={handleSearchKeyDown}
      />
      {inputValue ? (
        <SearchClearButton
          id="clearSearchButton"
          label="Clear search text"
          onClear={() => {
            setInputValue("");
            changeSearchQuery({ currentTarget: { value: "" } });
            focusInputById("searchInput");
          }}
        />
      ) : null}
    </>
  );
}

// Our own clear button replaces the browser's "×" (missing in Firefox, tiny on touch screens) so every search box behaves the same.
function SearchClearButton({ id, label, onClear }: { id: string; label: string; onClear: () => void }) {
  return (
    <InputGroupAddon align="inline-end" className="right-1.5">
      <Button
        id={id}
        className="size-8 rounded-full text-muted-foreground hover:text-foreground max-[540px]:size-9"
        variant="ghost"
        size="icon-sm"
        type="button"
        aria-label={label}
        title={label}
        onClick={onClear}
      >
        <XIcon />
      </Button>
    </InputGroupAddon>
  );
}

// The shared Input primitive doesn't forward refs (React 18), so look the box up by id.
function focusInputById(id: string) {
  document.getElementById(id)?.focus();
}

export function AdvancedFilters({
  availableExts = [],
  availableExtsLoading = false,
  availableExtsLoaded = false,
  filtersOpen = false,
  hasActiveFilters = false,
  hasResettableFilters = hasActiveFilters,
  selectedExt = "",
  selectedRating = "",
  sortAvailable = false,
  sortPreparing = "",
  selectedSort = "",
  selectedOrder = "",
}: Pick<SearchControlsProps, "availableExts" | "availableExtsLoading" | "availableExtsLoaded" | "filtersOpen" | "hasActiveFilters" | "hasResettableFilters" | "selectedExt" | "selectedRating" | "sortAvailable" | "sortPreparing" | "selectedSort" | "selectedOrder">) {
  const extOptions = mediaTypeOptions(availableExts, selectedExt, availableExtsLoading, availableExtsLoaded);
  // The sort menu stays in place while the server prepares its index, disabled.
  const sortShown = sortAvailable || Boolean(sortPreparing);
  return (
    <div
      id="advancedFilters"
      // Phones stack the menus and keep reset at the end of the last row: type, then rating, then
      // sort next to reset when the sort menu is there, or rating next to reset when it isn't.
      // A search panel too narrow for three menus plus the sort direction buttons moves sort to its
      // own row next to reset (see .filter-row-sort in styles.css).
      className={cn(
        "filter-row grid items-center gap-4 max-[540px]:grid-cols-[minmax(0,1fr)_auto] max-[540px]:gap-3",
        sortShown && "filter-row-sort",
        sortShown ? "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]",
      )}
      hidden={!filtersOpen}
    >
      <div className="min-w-0 max-[540px]:col-span-2">
        <TypeFilter loading={availableExtsLoading} options={extOptions} selectedExt={selectedExt} />
      </div>
      <div className={cn("min-w-0", sortShown && "max-[540px]:col-span-2")}>
        <RatingFilter selectedRating={selectedRating} />
      </div>
      {sortShown ? (
        <div className="min-w-0">
          <SortFilter selectedSort={selectedSort} selectedOrder={selectedOrder} preparing={sortAvailable ? "" : sortPreparing} />
        </div>
      ) : null}
      <div className="flex justify-end">
        <ResetFiltersButton hasResettableFilters={hasResettableFilters} />
      </div>
    </div>
  );
}

export const filterOptionClassName =
  "group/option flex cursor-default items-center gap-2.5 rounded-lg px-2 py-2 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground";
export const filterIndicatorClassName =
  "flex size-4 shrink-0 items-center justify-center border border-input bg-background text-primary-foreground transition-colors group-data-[state=checked]/option:border-primary group-data-[state=checked]/option:bg-primary";

// Shared by the type and rating filters: a select-styled trigger opening a menu of options.
function FilterMenu({
  id,
  label,
  summary,
  summaryText,
  children,
  disabled = false,
  onOpenChange,
}: {
  disabled?: boolean;
  id: string;
  label: string;
  summary: ReactNode;
  summaryText: string;
  children: ReactNode;
  onOpenChange?: (open: boolean) => void;
}) {
  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange}>
      {/* The trigger needs `disabled` itself: it opens on pointerdown, which browsers still deliver
          to a disabled button, and checks only its own prop. */}
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          id={id}
          type="button"
          className={cn(selectClassName, "flex min-w-0 items-center text-left disabled:cursor-not-allowed disabled:opacity-60")}
          disabled={disabled}
          aria-label={`${label}: ${summaryText}`}
          title={summaryText}
        >
          {/* Clipped to the field, so a long label never runs under the arrow. */}
          <span className="flex min-w-0 overflow-hidden">{summary}</span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        id={`${id}Menu`}
        data-filter-menu=""
        align="start"
        className="max-h-[min(360px,var(--radix-dropdown-menu-content-available-height))] w-[max(var(--radix-dropdown-menu-trigger-width),12rem)] rounded-xl p-1.5"
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Eagle filters by a single extension, so the type menu picks one value (radio) and closes.
function TypeFilter({ loading = false, options, selectedExt }: { loading?: boolean; options: readonly string[]; selectedExt: string }) {
  const summaryText = selectedExt ? selectedExt.toUpperCase() : "All types";
  return (
    <FilterMenu
      id="extSelect"
      label="Type"
      summary={<span className="truncate">{summaryText}</span>}
      summaryText={summaryText}
      onOpenChange={(open) => {
        if (open) openMediaTypes();
      }}
    >
      {loading ? (
        <div className="type-filter-loading flex items-center gap-2.5 px-2 py-2 text-sm text-muted-foreground" role="status">
          <span className="loading-spinner block size-4 shrink-0 animate-spin rounded-full border-2 border-[color-mix(in_srgb,var(--muted-foreground)_25%,transparent)] border-t-muted-foreground" aria-hidden="true" />
          Loading types...
        </div>
      ) : null}
      <DropdownMenuPrimitive.RadioGroup value={selectedExt} onValueChange={changeMediaType}>
        {["", ...options].map((ext) => (
          <DropdownMenuPrimitive.RadioItem key={ext || "all"} data-slot="dropdown-menu-radio-item" className={filterOptionClassName} value={ext}>
            <span className={cn(filterIndicatorClassName, "rounded-full")} aria-hidden="true">
              <DropdownMenuPrimitive.ItemIndicator>
                <span className="block size-1.5 rounded-full bg-primary-foreground" />
              </DropdownMenuPrimitive.ItemIndicator>
            </span>
            <span className="truncate">{ext ? ext.toUpperCase() : "All types"}</span>
          </DropdownMenuPrimitive.RadioItem>
        ))}
      </DropdownMenuPrimitive.RadioGroup>
    </FilterMenu>
  );
}

function RatingFilter({ selectedRating }: { selectedRating: string }) {
  const selected = parseRatingFilter(selectedRating);
  const summaryText = ratingFilterSummary(selectedRating);
  return (
    <FilterMenu
      id="ratingSelect"
      label="Rating"
      summary={<RatingFilterSummary ratings={selected} summary={summaryText} />}
      summaryText={summaryText}
    >
      {RATING_OPTIONS.map((rating) => (
        <DropdownMenuPrimitive.CheckboxItem
          key={rating}
          data-slot="dropdown-menu-checkbox-item"
          className={filterOptionClassName}
          checked={selected.includes(rating)}
          aria-label={rating === 0 ? "No rating" : `${rating} stars`}
          // Keep the menu open so several ratings can be picked in one go.
          onSelect={(event) => event.preventDefault()}
          onCheckedChange={() => changeRating(toggleRatingFilter(selectedRating, rating))}
        >
          <span className={cn(filterIndicatorClassName, "rounded-[5px]")} aria-hidden="true">
            <DropdownMenuPrimitive.ItemIndicator>
              <CheckIcon className="size-3" strokeWidth={3} />
            </DropdownMenuPrimitive.ItemIndicator>
          </span>
          <RatingFilterLabel rating={rating} />
        </DropdownMenuPrimitive.CheckboxItem>
      ))}
    </FilterMenu>
  );
}

const sortDirectionButtonClassName =
  "grid h-full w-9 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40 aria-pressed:bg-muted aria-pressed:text-foreground [&_svg]:size-4";

// Experimental: the server sorts with its own index of the library (see docs/design/large-library-index.md).
// As in Eagle, the menu picks what to sort by and the buttons beside it pick the direction.
function SortFilter({ selectedSort, selectedOrder, preparing = "" }: { selectedSort: SortKey; selectedOrder: "" | SortOrder; preparing?: string }) {
  const summaryText = preparing || sortLabel(selectedSort);
  const order = effectiveSortOrder(selectedSort, selectedOrder);
  return (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1">
        <FilterMenu id="sortSelect" label="Sort (experimental)" disabled={Boolean(preparing)} summary={<span className="truncate">{summaryText}</span>} summaryText={summaryText}>
          <div className="flex items-center justify-between gap-2 px-2 pb-1 pt-1.5 text-xs text-muted-foreground">
            <span>Sort by</span>
            <span className="rounded-full border border-border px-1.5 py-px text-[10px] uppercase tracking-wide">Experimental</span>
          </div>
          {/* A new key starts in its own default direction. */}
          <DropdownMenuPrimitive.RadioGroup value={selectedSort} onValueChange={(value) => changeSort(value as SortKey, "")}>
            {[{ key: "" as SortKey, label: DEFAULT_SORT_LABEL }, ...SORT_OPTIONS].map((option) => (
              <DropdownMenuPrimitive.RadioItem key={option.key || "default"} data-slot="dropdown-menu-radio-item" className={filterOptionClassName} value={option.key}>
                <span className={cn(filterIndicatorClassName, "rounded-full")} aria-hidden="true">
                  <DropdownMenuPrimitive.ItemIndicator>
                    <span className="block size-1.5 rounded-full bg-primary-foreground" />
                  </DropdownMenuPrimitive.ItemIndicator>
                </span>
                <span className="truncate">{option.label}</span>
              </DropdownMenuPrimitive.RadioItem>
            ))}
          </DropdownMenuPrimitive.RadioGroup>
        </FilterMenu>
      </div>
      {/* Eagle's own order has no direction, so the buttons stay off until a key is picked. */}
      <div id="sortDirection" role="group" aria-label="Sort direction" className="flex h-11 shrink-0 items-center gap-0.5 rounded-xl border border-input bg-card p-1 shadow-sm">
        {(["asc", "desc"] as const).map((direction) => {
          const label = selectedSort ? sortDirectionLabel(selectedSort, direction) : direction === "asc" ? "Ascending" : "Descending";
          const Icon = direction === "asc" ? ArrowUpNarrowWideIcon : ArrowDownWideNarrowIcon;
          return (
            <button
              key={direction}
              type="button"
              className={sortDirectionButtonClassName}
              aria-label={label}
              title={label}
              aria-pressed={Boolean(selectedSort) && order === direction}
              disabled={!selectedSort || Boolean(preparing)}
              onClick={() => changeSort(selectedSort, direction === defaultSortOrder(selectedSort) ? "" : direction)}
            >
              <Icon aria-hidden="true" />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RatingFilterSummary({ ratings, summary }: { ratings: readonly number[]; summary: string }) {
  if (ratings.length === 1) return <RatingFilterLabel rating={ratings[0]} />;
  if (ratings.length > 1 && summary.startsWith("★")) {
    return (
      <span className="truncate">
        <span className="mr-1.5 text-foreground">★</span>
        {summary.slice(1)}
      </span>
    );
  }
  return <span className="truncate">{summary}</span>;
}

function RatingFilterLabel({ rating }: { rating: number }) {
  if (rating === 0) return <span className="shrink-0">None</span>;
  return (
    <span className="shrink-0 tracking-[0.08em]" aria-hidden="true">
      {[1, 2, 3, 4, 5].map((value) => (
        <span key={value} className={value <= rating ? "text-foreground" : "text-[color-mix(in_srgb,var(--muted-foreground)_35%,transparent)]"}>
          ★
        </span>
      ))}
    </span>
  );
}

// Only offer extensions that exist in the folder (fetched the first time the menu opens). While
// they load the menu grows as they are found; a folder found to hold none offers only "All types";
// if they fail (or were never asked for) it falls back to the defaults.
export function mediaTypeOptions(availableExts: readonly string[], selectedExt: string, loading = false, loaded = false): readonly string[] {
  const options = availableExts.length ? [...availableExts] : loading || loaded ? [] : [...MEDIA_TYPE_OPTIONS];
  if (selectedExt && !options.includes(selectedExt)) options.push(selectedExt);
  return options;
}

function ResetFiltersButton({ hasResettableFilters = false }: Pick<SearchControlsProps, "hasResettableFilters">) {
  return (
    <Button
      id="resetFiltersButton"
      className="icon-button filter-reset-button size-10 min-w-10 rounded-full disabled:opacity-50 max-[540px]:size-11 max-[540px]:min-w-11"
      variant="outline"
      size="icon-sm"
      type="button"
      aria-label="Reset filters"
      title="Reset filters"
      disabled={!hasResettableFilters}
      onClick={resetFilters}
    >
      <FunnelXIcon data-icon="inline-start" />
    </Button>
  );
}

export const SMART_FOLDER_FILTERS_UNAVAILABLE_LABEL = "Search and filters aren't available in smart folders";

// All Tags only has a text search, so its panel is just the search box (with its clear button).
export function TagSearchControls({ filtersOpen, query }: { filtersOpen?: boolean; query?: string }) {
  const tagState = useSyncExternalStore(subscribeTagListState, getTagListState, getTagListState);
  const searchState = useSyncExternalStore(subscribeSearchControlsState, getSearchControlsState, getSearchControlsState);
  const displayFiltersOpen = filtersOpen ?? searchState.filtersOpen;
  const displayQuery = query ?? tagState.query;
  // Opening the panel is a request to search, so put the caret straight in the box.
  useEffect(() => {
    if (displayFiltersOpen) focusInputById("tagSearchInput");
  }, [displayFiltersOpen]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      handleSearchOutsidePointerDown(event.target);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, []);

  return (
    <section
      id="tagSearchControls"
      className="controls pointer-events-auto grid w-full rounded-lg border border-border bg-[color-mix(in_srgb,var(--popover)_80%,transparent)] p-3 text-popover-foreground shadow-[0_18px_48px_-16px_rgba(15,23,42,0.35)] backdrop-blur-xl backdrop-saturate-150 min-[720px]:rounded-2xl"
      aria-label="Search tags"
      hidden={!displayFiltersOpen}
    >
      <InputGroup className="search-box min-h-[46px] rounded-xl transition-colors hover:bg-muted/20 max-[540px]:min-h-11">
        <InputGroupInput
          id="tagSearchInput"
          className={cn("min-w-0 pl-10", displayQuery ? "pr-12" : "pr-3")}
          type="search"
          placeholder="Search tags"
          aria-label="Search tags"
          autoComplete="off"
          value={displayQuery}
          onChange={(event) => setTagSearchQuery(event.currentTarget.value)}
        />
        <InputGroupAddon>
          <Search />
        </InputGroupAddon>
        {displayQuery ? (
          <SearchClearButton
            id="clearTagSearchButton"
            label="Clear tag search"
            onClear={() => {
              setTagSearchQuery("");
              focusInputById("tagSearchInput");
            }}
          />
        ) : null}
      </InputGroup>
    </section>
  );
}

export function SearchFiltersButton({
  activeFilters = [],
  filtersOpen = false,
  unavailableLabel,
}: Pick<SearchControlsProps, "filtersOpen"> & {
  activeFilters?: readonly string[];
  /** Set where search and filters have no effect (smart folders, All Tags); explains why the button is disabled. */
  unavailableLabel?: string;
}) {
  if (unavailableLabel) {
    return (
      <Button
        id="toggleFiltersButton"
        className="icon-button filter-toggle-button size-9 cursor-not-allowed rounded-full text-muted-foreground opacity-50 hover:bg-transparent hover:text-muted-foreground"
        variant="ghost"
        size="icon-sm"
        type="button"
        // aria-disabled (not disabled) keeps the hover title explaining why it can't be used.
        aria-disabled="true"
        aria-label={unavailableLabel}
        title={unavailableLabel}
      >
        <SearchSlashIcon className="size-[18px]" aria-hidden="true" />
      </Button>
    );
  }
  const baseLabel = filtersOpen ? "Hide advanced search options" : "Show advanced search options";
  const activeCount = activeFilters.length;
  const label = activeCount
    ? `${baseLabel} (${activeCount} ${activeCount === 1 ? "filter" : "filters"} active: ${activeFilters.join(", ")})`
    : baseLabel;
  return (
    <Button
      id="toggleFiltersButton"
      className={cn(
        "icon-button filter-toggle-button relative size-9 rounded-full text-muted-foreground hover:text-foreground",
        (filtersOpen || activeCount > 0) && "bg-muted text-foreground",
      )}
      variant="ghost"
      size="icon-sm"
      type="button"
      aria-label={label}
      aria-expanded={filtersOpen}
      aria-controls="advancedFilters"
      title={label}
      onClick={toggleFilters}
    >
      <SearchIcon />
      {activeCount ? (
        <span
          className="pointer-events-none absolute -right-0.5 -top-0.5 grid h-4 min-w-4 place-items-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-primary-foreground [font-variant-numeric:tabular-nums]"
          aria-hidden="true"
        >
          {activeCount}
        </span>
      ) : null}
    </Button>
  );
}
