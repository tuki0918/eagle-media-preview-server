import { useSyncExternalStore } from "react";
import { ChevronDownIcon, TextSearchIcon } from "lucide-react";
import { DropdownMenu as DropdownMenuPrimitive } from "radix-ui";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import {
  SEARCH_FIELD_OPTIONS,
  getSearchField,
  normalizeSearchField,
  searchFieldLabel,
  setSearchField,
  subscribeSearchField,
  type SearchField,
} from "../searchFieldsState";
import { filterIndicatorClassName, filterOptionClassName } from "./SearchControls";

interface SearchFieldsMenuProps {
  /** Off where the search text is ignored (smart folders). */
  disabled?: boolean;
  /** For stories and tests; the viewer reads the stored choice. */
  field?: SearchField | null;
}

// What the search syntax does only in All fields (main's paths are unchanged, see the README).
export const SEARCH_IN_SYNTAX_NOTE = "OR, -word and quotes work in All fields only (without filters or a custom sort)";

/**
 * "Search in": the one field the search box matches. All fields is the default; any other choice is
 * named on the button, on a slightly darker fill, so it is clear why results differ.
 * Adapted from tuki0918/search-fields (22c9991, 27da7bf, 741c66f, 1079eb9) as a single choice.
 */
export function SearchFieldsMenu({ disabled = false, field }: SearchFieldsMenuProps) {
  const stored = useSyncExternalStore(subscribeSearchField, getSearchField, getSearchField);
  const selected = field === undefined ? stored : field;
  const limited = Boolean(selected);
  const label = searchFieldLabel(selected);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          id="searchFieldsButton"
          type="button"
          data-limited={limited ? "true" : undefined}
          className={cn(
            "search-fields-button inline-flex min-h-[46px] max-w-[220px] shrink-0 items-center gap-1.5 rounded-xl border border-input bg-card px-3 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-muted/30 disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-muted max-[540px]:min-h-11 max-[540px]:max-w-[132px] max-[540px]:px-2.5",
            // Limited: a slightly darker fill on the normal border, with the choice named on the button.
            limited && "bg-muted hover:bg-muted/80",
          )}
          aria-label={`Search in: ${label}`}
          title={`Search in: ${label}`}
        >
          <TextSearchIcon className="size-4 shrink-0" aria-hidden="true" />
          {/* Shown at every width (truncated when narrow), so the choice stays visible once the menu closes. */}
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDownIcon className="size-3.5 shrink-0 opacity-70" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      {/* data-filter-menu: a choice made here (the menu is portaled) leaves the search panel open. */}
      <DropdownMenuContent id="searchFieldsMenu" data-filter-menu="" align="end" sideOffset={6} className="w-64 rounded-xl p-1.5">
        <DropdownMenuLabel className="px-2 text-xs font-medium text-muted-foreground">Search in</DropdownMenuLabel>
        <DropdownMenuPrimitive.RadioGroup value={selected ?? "all"} onValueChange={(value) => setSearchField(normalizeSearchField(value))}>
          {[{ field: "all", label: "All fields" }, ...SEARCH_FIELD_OPTIONS].map((option) => (
            <DropdownMenuPrimitive.RadioItem
              key={option.field}
              data-slot="dropdown-menu-radio-item"
              data-search-field={option.field}
              className={filterOptionClassName}
              value={option.field}
            >
              <span className={cn(filterIndicatorClassName, "rounded-full")} aria-hidden="true">
                <DropdownMenuPrimitive.ItemIndicator>
                  <span className="block size-1.5 rounded-full bg-primary-foreground" />
                </DropdownMenuPrimitive.ItemIndicator>
              </span>
              <span className="truncate">{option.label}</span>
            </DropdownMenuPrimitive.RadioItem>
          ))}
        </DropdownMenuPrimitive.RadioGroup>
        <DropdownMenuSeparator />
        <p className="px-2 py-1.5 text-xs leading-snug text-muted-foreground">{SEARCH_IN_SYNTAX_NOTE}</p>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
