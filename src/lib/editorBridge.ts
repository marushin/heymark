// How the rest of the app talks to whichever view is on screen (viewer, WYSIWYG or source
// editor) without knowing which one it is. The mounted view registers itself here.

export interface FindAdapter {
  /** Highlight every match and return how many there are. */
  search: (query: string, caseSensitive: boolean) => number;
  /** Make match `index` (0-based) the current one and scroll it into view. */
  goTo: (index: number) => void;
  /** Editors only. Both return false/0 if nothing was replaced. */
  replace?: (index: number, text: string) => boolean;
  replaceAll?: (text: string) => number;
  clear: () => void;
}

export interface ViewBridge {
  /** Push edits the editor still holds (it reports changes with a delay) into the store. */
  flush?: () => void;
  find?: FindAdapter;
  /** Scroll to the n-th heading of the document (0-based, document order). */
  goToHeading?: (index: number) => void;
}

let current: ViewBridge | null = null;
const listeners = new Set<() => void>();

/** Register the mounted view. Returns the function that unregisters it. */
export const registerView = (view: ViewBridge): (() => void) => {
  current = view;
  listeners.forEach((l) => l());
  return () => {
    if (current === view) {
      current = null;
      listeners.forEach((l) => l());
    }
  };
};

/** Forget the mounted view because its text is outdated; the next one registers when it mounts. */
export const detachView = (): void => {
  current = null;
};

export const getView = (): ViewBridge | null => current;
export const flushEditor = (): void => current?.flush?.();

/** Called whenever another view is mounted (for example to repeat a search in it). */
export const onViewChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
