import { core, MAX_SOCIALCALC_COL } from './sheet-core.ts';

/** Uppercase ASCII letters (validated by the command or workbook parser). */
export function columnNumber(letters: string): number {
  let value = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    // Workbook addresses can exceed the SocialCalc grid. Do not truncate
    // a long, possibly inexact JS accumulator by passing it to Wasm as i32.
    value = value <= 0xffff_ffff
      ? core.column(value, code)
      : value * 26 + (code - 64);
  }
  return value;
}

/** SheetJS counts from zero. Export may also see columns beyond SocialCalc. */
export function encodeColumn(index: number): string {
  // Infinity would never decrease in the out-of-grid suffix loop.
  if (!Number.isFinite(index)) return '';
  let suffix = '';
  while (index >= 0) {
    if (index < MAX_SOCIALCALC_COL && Number.isInteger(index)) {
      const packed = core.letters(index);
      return (packed < 256
        ? String.fromCharCode(packed)
        : String.fromCharCode(packed >>> 8, packed & 255)) + suffix;
    }
    suffix = String.fromCharCode(65 + (index % 26)) + suffix;
    index = Math.floor(index / 26) - 1;
  }
  return suffix;
}
