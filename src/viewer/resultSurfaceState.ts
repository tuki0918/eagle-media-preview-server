import { DEFAULT_VIEW_MODE } from "./constants";
import type { ListFilters } from "./components/ResultList";
import type { EagleItem, ViewerMode } from "./types";

export interface ResultMessageAction {
  id?: string;
  label: string;
  onClick: () => void;
}

export type ResultSurfaceState =
  | {
    kind: "list";
    filters?: ListFilters;
    items: readonly EagleItem[];
    onOpenPreview: (item: EagleItem) => void;
    viewMode: ViewerMode;
  }
  | {
    /** Buttons under the message (e.g. Retry). */
    actions?: ReadonlyArray<ResultMessageAction>;
    className?: string;
    detail?: string;
    kind: "message";
    text: string;
    title?: string;
    viewMode: ViewerMode;
  }
  | {
    filterLabels?: readonly string[];
    hasActiveFilters: boolean;
    hasClearableFilters?: boolean;
    kind: "empty";
    onClearFilters: () => void;
    onShowAllItems?: () => void;
    viewMode: ViewerMode;
  };

const noopClear = () => {};
const listeners = new Set<() => void>();
let currentResultSurface: ResultSurfaceState = {
  hasActiveFilters: false,
  kind: "empty",
  onClearFilters: noopClear,
  viewMode: DEFAULT_VIEW_MODE,
};

export function getResultSurfaceState() {
  return currentResultSurface;
}

export function setResultSurfaceState(nextState: ResultSurfaceState) {
  currentResultSurface = nextState;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeResultSurfaceState(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
