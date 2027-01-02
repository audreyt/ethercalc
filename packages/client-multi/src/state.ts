// not Bend: React state around the workbook's rows; ./tab-strip/kernel.mjs decides which tab stays selected when they change.
/**
 * App-state reducer for the multi-sheet client.
 *
 * Chose plain `useReducer` over Zustand: our state is a single small record
 * (one active index + the Foldr's row list), and the reducer is trivial.
 * Adding Zustand would impose a runtime dependency + provider wiring for no
 * test-ergonomics win. See `FINDINGS.md` for the full rationale.
 */

import type { HackFoldr, FoldrRow } from './Foldr.ts';
import tabStripKernel, { type Selected } from './tab-strip/kernel.mjs';

export interface AppState {
  readonly foldr: HackFoldr;
  /** Index of the active tab; clamped at render time to foldr.lastIndex. */
  readonly activeIndex: number;
  /** Link of the active tab's sheet, whose index changes when a peer edits the workbook. */
  readonly activeLink: string | undefined;
  /**
   * Monotonically incremented whenever `foldr` mutates in-place. React can't
   * see mutation, so components subscribe to this to force re-render.
   */
  readonly rev: number;
}

export type AppAction =
  | { type: 'setActive'; index: number }
  | { type: 'bumpRev' }
  | { type: 'bumpRev+setActive'; index: number }
  | { type: 'syncToc' };

export function createInitialState(foldr: HackFoldr): AppState {
  return { foldr, activeIndex: 0, activeLink: foldr.rows[0]?.link, rev: 0 };
}

function selectTab(state: AppState, index: number): AppState {
  return { ...state, activeIndex: index, activeLink: state.foldr.rows[index]?.link };
}

/** Select the active sheet's tab wherever it is among the rows as they are now. */
function followSheet(state: AppState): AppState {
  const selected = state.foldr.rows.reduceRight<Selected>(
    (tail, { link }) => ({ $: 'Con', head: link === state.activeLink, tail }),
    { $: 'Nil' },
  );
  return selectTab(state, tabStripKernel.selected_tab(selected, Math.max(0, state.activeIndex)));
}

export function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'setActive':
      return selectTab(state, action.index);
    case 'bumpRev+setActive':
      return selectTab({ ...state, rev: state.rev + 1 }, action.index);
    case 'bumpRev':
    case 'syncToc':
      return followSheet({ ...state, rev: state.rev + 1 });
  }
}

/**
 * Compute the next sheet's `{prefix, n, linkPrefix}` given the foldr's
 * current rows. Mirrors the legacy `on-add` logic.
 *
 *   prefix     — default "Sheet"; if the last row's title is `([_a-zA-Z]+)(\d+)`,
 *                the captured word becomes the prefix and the digit the
 *                starting number, unless that number is too large to count
 *                up from exactly (then the defaults are kept).
 *   linkPrefix — default `/{Index}.`; if the last row's link matches
 *                `^(\/[^=]+\.|\/sheet(?=\d))`, that match becomes the link
 *                prefix.
 *   n          — the first integer starting at `(next or 1)` that produces a
 *                `prefix+n` title and a `linkPrefix+n` link not already in
 *                the row list.
 */
export function computeNextRow(foldr: HackFoldr, index: string): FoldrRow {
  let prefix = 'Sheet';
  let nextSheet = foldr.size() + 1;
  let linkPrefix = `/${index}.`;

  const last = foldr.lastRow();
  const lastTitle = last.title ?? '';
  const lastLink = last.link ?? '';
  const titleMatch = /^([_a-zA-Z]+)(\d+)$/.exec(lastTitle);
  if (titleMatch && titleMatch[1] !== undefined && titleMatch[2] !== undefined) {
    const start = parseInt(titleMatch[2], 10);
    // The loop below takes at most one step per existing title or link. Only
    // count up from the title's number while every such step stays exact:
    // from 2^53 on, `n + 1 === n` and the loop would never leave a taken name.
    if (start <= Number.MAX_SAFE_INTEGER - 2 * foldr.size()) {
      prefix = titleMatch[1];
      nextSheet = start;
    }
  }
  const linkMatch = /^(\/[^=]+\.|\/sheet(?=\d))/.exec(lastLink);
  if (linkMatch && linkMatch[1] !== undefined) {
    linkPrefix = linkMatch[1];
  }

  const titles = foldr.titles();
  const links = foldr.links();
  while (
    titles.includes(`${prefix}${nextSheet}`) ||
    links.includes(`${linkPrefix}${nextSheet}`)
  ) {
    nextSheet += 1;
  }
  return {
    link: `${linkPrefix}${nextSheet}`,
    title: `${prefix}${nextSheet}`,
    row: 0, // filled in by Foldr.push from the server response.
  };
}

/**
 * True when `candidate` (case-insensitive) is already among `titles`.
 * Mirrors the legacy duplicate-check in `on-rename`, except we skip
 * `exceptIndex` so renaming a tab to its current title (or changing
 * case only) is allowed.
 */
export function titleTaken(
  titles: readonly string[],
  candidate: string,
  exceptIndex?: number,
): boolean {
  const lc = candidate.toLowerCase();
  return titles.some(
    (t, i) => i !== exceptIndex && t.toLowerCase() === lc,
  );
}
