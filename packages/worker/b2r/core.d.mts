// Raw numeric exports, not trusted booleans or event tags. Only the host
// adapter in src/lib/sheet-core.ts interprets these numbers.
export declare const core: {
  readonly column: (prefix: number, letter: number) => number;
  readonly letters: (index: number) => number;
  readonly span: (a: number, b: number) => number;
  readonly rectangle: (r1: number, c1: number, r2: number, c2: number) => number;
  readonly tiled: (a: number, b: number, c: number, d: number) => number;
  readonly paste_end: (start: number, extent: number) => number;
  readonly paste_charge: (rows: number, cols: number, remaining: number) => number;
  readonly charge: (spent: number, work: number, cap: number) => number;
  readonly high_water: (previous: number, size: number) => number;
  readonly fits: (previous: number, proposed: number, cap: number) => number;
  readonly delimiter: (quoted: number, code: number, next: number) => number;
  readonly consumed: (event: number) => number;
  readonly quoted_after: (quoted: number, event: number) => number;
  readonly columns_after: (columns: number, event: number) => number;
  readonly field_after: (size: number, event: number) => number;
  readonly final_row: (size: number, quoted: number, last: number) => number;
  readonly grid_fits: (rows: number, cols: number, rowCap: number, colCap: number, areaCap: number) => number;
  readonly repeated: (spent: number, rows: number, cols: number) => number;
  readonly workbook_refusal: (cells: number, merged: number, text: number, grid: number,
    cellCap: number, textCap: number, gridCap: number) => number;
  readonly room_wipe_mode: (accessKind: number, hasAcl: number, hasParent: number) => number;
  readonly wipe_deletes_key: (wipeMode: number, keyKind: number) => number;
  readonly image_request_action: (isImageDest: number, assetOk: number, isImageMime: number) => number;
  readonly private_copy_sanitize_mode: (sourceIsPrivate: number, targetIsPrivate: number) => number;
};
