// not Bend: puts title text together; which candidate a sheet gets and where text is cut are decided in ./sheet-title/kernel.mjs and ./import-bounds/kernel.mjs.
import { MAX_MULTI_SHEET_TITLE_LENGTH } from '@ethercalc/shared';

import importBoundsKernel from './import-bounds/kernel.mjs';
import sheetTitleKernel from './sheet-title/kernel.mjs';

/** At most `budget` UTF-16 units of `text`, never ending inside a surrogate pair. */
export function cutText(text: string, budget: number): string {
  const lastHiByte = text.charCodeAt(budget - 1) >>> 8; // 0 where there is no such unit
  return text.slice(0, importBoundsKernel.safe_utf16_prefix_len(text.length, budget, lastHiByte));
}

/**
 * Titles for new sheets, numbered from `firstNumber`. A sheet gets the title it
 * asks for unless one in `current`, or a new one before it, has that title in
 * any letter case. Then it gets `<title>_<number>` with its own number or, when
 * that is in use too, the next one up. Clients refuse a title longer than
 * `MAX_MULTI_SHEET_TITLE_LENGTH`, so the number takes the place of its end.
 */
export function allocateSheetTitles(
  preferred: readonly string[],
  firstNumber: number,
  current: readonly string[],
): string[] {
  const used = new Set(current.map((title) => title.toLowerCase()));
  return preferred.map((wanted, offset) => {
    const own = firstNumber + offset;
    const plain = cutText(wanted.trim() || `Sheet${own}`, MAX_MULTI_SHEET_TITLE_LENGTH);
    const candidate = (at: number): string => {
      if (at === 0) return plain;
      const suffix = `_${own + at - 1}`;
      return cutText(plain, MAX_MULTI_SHEET_TITLE_LENGTH - suffix.length) + suffix;
    };
    // Numbered candidates all differ, but one can equal a long plain title. So
    // the used titles take `used.size + 1` of these at most, and one is free.
    // Feed one candidate at a time: first_free on a singleton returns
    // zero to take it, or one to advance. Never construct the unused tail.
    let at = 0;
    let title: string;
    do {
      title = candidate(at);
      const advance = sheetTitleKernel.first_free({
        $: 'Con', head: used.has(title.toLowerCase()), tail: { $: 'Nil' },
      });
      if (!advance) break;
      at += advance;
    } while (at <= used.size + 1);
    used.add(title.toLowerCase());
    return title;
  });
}
