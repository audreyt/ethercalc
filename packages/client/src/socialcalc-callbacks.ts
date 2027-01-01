/**
 * Direct TypeScript port of `src/player-broadcast.ls`.
 *
 * Behavior preservation is load-bearing here — the SocialCalc runtime we
 * bundle on-page expects every hook below to be installed exactly once and
 * to forward to the captured "Orig" versions, or the toolbar + cell grid
 * stop updating (AGENTS.md §7 item 10).
 *
 * Call `installCallbacks(SocialCalc)` once, at startup, after
 * `SocialCalc.js` is on the page.  Calling it twice is a no-op — we guard
 * with `SocialCalc.OrigDoPositionCalculations` exactly like the legacy file
 * did (line 4).
 */
import {
  isSafeMultiSheetLink,
  MAX_CROSS_SHEET_REFS,
  MAX_MULTI_SHEET_TITLE_LENGTH,
  MAX_WS_ROOM_CHARS,
} from '@ethercalc/shared';
import type {
  BroadcastFn,
  SocialCalcGlobal,
  SheetObject,
  ECellInfo,
  CellElement,
} from './types.ts';

// ─── Helpers ─────────────────────────────────────────────────────────────

/**
 * Parse `window.location.search` into a flat map.  Direct port of the
 * `parseQuery` local at `player-broadcast.ls:7`.
 *
 * Exported separately so `main.ts` can share it (legacy code re-parsed from
 * `SocialCalc.requestParams`, but we want a single implementation).
 *
 * The server's `GET /:room` looks at this very query before it serves the
 * page, so the two must not read it differently.  Both go through
 * `URLSearchParams`: a key given twice keeps its first value, and a broken
 * percent escape is left in the value rather than making the key vanish.
 */
export function parseQuery(raw: string): Record<string, string> {
  const query: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (
      !key ||
      key === '__proto__' ||
      key === 'prototype' ||
      key === 'constructor'
    ) {
      continue;
    }
    query[key] ??= value;
  }
  return query;
}

export interface InstallOptions {
  /** The WS broadcast function from `ws-adapter.ts`. */
  broadcast: BroadcastFn;
  /** `window.location.search`, injected so Node tests can supply a fixture. */
  search?: string;
  /** Handle to the `window`-like host — tests can pass a stub. */
  win?: {
    CryptoJS?: { MD5: (s: string) => { toString: () => string } };
    __MULTI__?: { rows?: Array<{ link: string; title: string }> };
  };
}

// ─── Install (idempotent) ────────────────────────────────────────────────

/**
 * Install every player-broadcast hook onto the provided `SocialCalc` global.
 * Idempotent — if we've already run, all the `Orig*` sentinel fields are
 * populated and we bail out immediately.
 *
 * Returns `false` if the install was skipped (already installed), `true`
 * otherwise.  Caller uses this only in tests; production code ignores it.
 */
export function installCallbacks(
  SocialCalc: SocialCalcGlobal,
  opts: InstallOptions,
): boolean {
  if (SocialCalc.OrigDoPositionCalculations) return false;

  const search = opts.search ?? '';
  SocialCalc.requestParams = parseQuery(search);

  // 1. DoPositionCalculations — wake the server into sending presence.
  const origPos = SocialCalc.DoPositionCalculations;
  if (origPos) SocialCalc.OrigDoPositionCalculations = origPos;
  SocialCalc.DoPositionCalculations = function (this: unknown, ...args: unknown[]): unknown {
    const ret = origPos?.apply(SocialCalc, args);
    SocialCalc.Callbacks.broadcast?.('ask.ecell');
    return ret;
  };

  // 2. Snapshot-aware settings load — gated on CryptoJS being on the page.
  const cryptoHost = opts.win ?? {};
  if (cryptoHost.CryptoJS) {
    const md5 = (s: string): string => cryptoHost.CryptoJS!.MD5(s).toString();
    SocialCalc.hadSnapshot = true;
    const origLoad = SocialCalc.LoadEditorSettings;
    if (origLoad) SocialCalc.OrigLoadEditorSettings = origLoad;
    SocialCalc.LoadEditorSettings = (editor, str, flags) => {
      editor.SettingsCallbacks.ethercalc = {
        save: (): string =>
          `ethercalc:${md5(editor.context.sheetobj.CreateSheetSave())}\n`,
        load: (ed, _setting, line): void => {
          const hash = line.replace(/^\w+:/, '');
          if (hash === md5(ed.context.sheetobj.CreateSheetSave())) {
            SocialCalc.hadSnapshot = false;
          } else {
            SocialCalc.hadSnapshot = true;
          }
        },
      };
      // Restore the original so we only rewrite callbacks once per room.
      /* istanbul ignore else */
      if (origLoad) SocialCalc.LoadEditorSettings = origLoad;
      else delete SocialCalc.LoadEditorSettings;
      origLoad?.(editor, str, flags);
    };
  } else {
    SocialCalc.hadSnapshot = false;
  }

  // 3. Guard SizeSSDiv against null parent nodes (post-hibernation edge).
  const origSize = SocialCalc.SizeSSDiv;
  if (origSize) SocialCalc.OrigSizeSSDiv = origSize;
  SocialCalc.SizeSSDiv = (spreadsheet) => {
    if (!spreadsheet || !spreadsheet.parentNode) return;
    origSize?.(spreadsheet);
  };

  // 4. Rewrite ScheduleSheetCommands — broadcast every user action.
  // SocialCalc.Sheet::ScheduleSheetCommands in the legacy source sets up a
  // bound method on every sheet instance.  We do the same here.
  if (SocialCalc.Sheet && SocialCalc.Sheet.prototype) {
    SocialCalc.Sheet.prototype.ScheduleSheetCommands = function (
      this: SheetObject,
      ...rest: [string, boolean, boolean]
    ): void {
      SocialCalc.ScheduleSheetCommands?.(this, rest[0], rest[1], rest[2]);
    };
  }
  const origSched = SocialCalc.ScheduleSheetCommands;
  if (origSched) SocialCalc.OrigScheduleSheetCommands = origSched;
  SocialCalc.ScheduleSheetCommands = (sheet, cmdstr, saveundo, isRemote) => {
    let cmd = cmdstr.replace(/\n\n+/g, '\n');
    if (!/\S/.test(cmd)) return;
    // `settimetrigger` (EMAILAT/EMAILATIF) and `sendemail` (EMAILONEDIT) are
    // emitted by recalculation based on sheet formulas, not user edits:
    // running them locally generates `cmdend`/`ask.ecell` floods while
    // scheduling/sending is handled server-side. Keep remote playback and
    // multi-line batches intact: an engine-built `sendemail` never spans
    // lines, because `patch-socialcalc.js` encodes line breaks in cell text.
    if (!isRemote && !cmd.includes('\n') && /^(?:settimetrigger|sendemail)(?:\s|$)/.test(cmd)) {
      return;
    }
    const isLocalMutation =
      !isRemote && cmd !== 'redisplay' && cmd !== 'recalc';
    // A viewer may still receive remote snapshot/log commands, but it must
    // never apply a local command optimistically: the server would reject
    // it and leave the browser's SocialCalc model divergent from storage.
    if (isLocalMutation && SocialCalc._view) return;
    if (isLocalMutation) {
      // Multi-sheet rewrite of `$Title.A1` → `"index.1"!A1`.  Matches
      // `player-broadcast.ls:58`.
      const multi = (opts.win as { __MULTI__?: { rows?: Array<{ link: string; title: string }> } } | undefined)
        ?.__MULTI__;
      if (multi?.rows?.length && /set \w+ formula /.test(cmd)) {
        for (const { link, title } of multi.rows) {
          if (
            !isSafeMultiSheetLink(link) ||
            title.length === 0 ||
            title.length > MAX_MULTI_SHEET_TITLE_LENGTH
          ) {
            continue;
          }
          const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const re = new RegExp(`\\$${escapedTitle}\\.([A-Z]+[1-9][0-9]*)`, 'ig');
          cmd = cmd.replace(re, (_match, coord: string) => `"${link.slice(1)}"!${coord}`);
        }
      }
      SocialCalc.Callbacks.broadcast?.('execute', {
        cmdstr: cmd,
        saveundo,
        room: sheet._room,
      });
    }
    origSched?.(sheet, cmd, saveundo, isRemote);
  };
  // An edited EMAILONEDIT trigger cell would only queue a `sendemail` that is
  // dropped above; with no `cmdend` for it the editor would remain `busy`.
  // The engine's `TriggerIoAction.Email` runs between recalculations, where
  // no formula budget applies, and copies every cell of every argument an
  // EMAIL* formula stored. All it yields here is `sendemail` commands that
  // mail nothing, so replace it outright: `setemailparameters` reaches it
  // from the Ctrl+S prompt as well as from edits. `EditedTriggerCell` must
  // not queue that command either, since nothing would then send the
  // `cmdend` the editor waits for and it would remain busy.
  if (SocialCalc.TriggerIoAction) SocialCalc.TriggerIoAction.Email = () => [];
  SocialCalc.EditedTriggerCell = () => {};

  // 5. MoveECell override — broadcast cursor moves + track peer highlights.
  SocialCalc.MoveECell = (editor, targetCell) => {
    const highlights = editor.context.highlights;
    let newcell = targetCell;
    if (editor.ecell) {
      if (editor.ecell.coord === newcell) return newcell;
      SocialCalc.Callbacks.broadcast?.('ecell', {
        original: editor.ecell.coord,
        ecell: newcell,
      });
      const origCell = SocialCalc.GetEditorCellElement?.(
        editor,
        editor.ecell.row,
        editor.ecell.col,
      );
      delete highlights[editor.ecell.coord];
      const range2 = editor.range2;
      if (
        range2.hasrange &&
        editor.ecell.row >= range2.top &&
        editor.ecell.row <= range2.bottom &&
        editor.ecell.col >= range2.left &&
        editor.ecell.col <= range2.right
      ) {
        highlights[editor.ecell.coord] = 'range2';
      }
      editor.UpdateCellCSS(origCell, editor.ecell.row, editor.ecell.col);
      editor.SetECellHeaders('');
      editor.cellhandles.ShowCellHandles(false);
    } else {
      SocialCalc.Callbacks.broadcast?.('ecell', { ecell: newcell });
    }
    newcell = editor.context.cellskip[newcell] ?? newcell;
    const cr = SocialCalc.coordToCr!(newcell) as ECellInfo;
    editor.ecell = cr;
    editor.ecell.coord = newcell;
    const cell: CellElement | undefined = SocialCalc.GetEditorCellElement?.(
      editor,
      editor.ecell.row,
      editor.ecell.col,
    );
    highlights[newcell] = 'cursor';
    for (const f of Object.keys(editor.MoveECellCallback)) {
      editor.MoveECellCallback[f]!(editor);
    }
    editor.UpdateCellCSS(cell, editor.ecell.row, editor.ecell.col);
    editor.SetECellHeaders('selected');
    for (const f of Object.keys(editor.StatusCallback)) {
      const sc = editor.StatusCallback[f]!;
      sc.func(editor, 'moveecell', newcell, sc.params);
    }
    if (editor.busy) {
      editor.ensureecell = true;
    } else {
      editor.ensureecell = false;
      editor.EnsureECellVisible();
    }
    return newcell;
  };

  return true;
}

/**
 * Install the `broadcast` entry-point onto `SocialCalc.Callbacks`.
 *
 * Two-arg signature matches the legacy `SocialCalc.Callbacks.broadcast` that
 * the whole stack dereferences — see `AGENTS.md` §7 item 10.
 */
export function installBroadcast(
  SocialCalc: SocialCalcGlobal,
  broadcast: BroadcastFn,
): void {
  SocialCalc.Callbacks = SocialCalc.Callbacks ?? {};
  SocialCalc.Callbacks.broadcast = broadcast;
}

/** Roughly how long a single recalculation that stays within its formula budgets can run. */
export const RECALC_ALLOWANCE_MS = 2_000;
/** After this long, an `ask.recalc` without a reply stops delaying the replies that did come. */
export const RECALC_REPLY_TIMEOUT_MS = 30_000;

/**
 * Wire `SocialCalc.RecalcInfo.LoadSheet(ref)` → `ask.recalc` broadcast.
 * Matches the clause in `player.ls:84`.
 *
 * SocialCalc calls the loader once per distinct sheet name it meets in a
 * formula and does not wait for the reply, and every reply is a full
 * snapshot that gets parsed into its own `Formula.SheetCache` entry. Sheet
 * content is untrusted, so the number of distinct names is capped at
 * `MAX_CROSS_SHEET_REFS` — the bound the server's `hydrateCrossSheetRefs`
 * applies to the same work. A name past the cap, or one longer than the
 * server takes in a `room` field, is not requested, so the reference stays
 * unresolved, which is also what the server computes. A name that was
 * already admitted may be asked for again (forced recalc). Like
 * `SheetCache`, the admitted set lasts as long as the page.
 *
 * Declining the request is not enough on its own: the same verdict must be
 * given in `FindInSheetCache`. When a lookup misses there, SocialCalc
 * suspends the recalculation, caches the name and then evaluates that very
 * cell once more. A formula whose sheet name is different on each evaluation
 * (`(RAND()&"")!A1`) would therefore never let the recalculation end, and
 * the editor would stay busy with the user's edits held back.
 * A reply does not recalculate anything by itself. The recalculations that
 * replies make necessary (every copy once, then the sheet that refers to
 * them) each get a full set of formula budgets, so the loader holds them back
 * until no reply is expected any more and pays for all of them out of one
 * allowance: half a set of budgets, plus `RECALC_ALLOWANCE_MS` for what the
 * budgets do not count (listing cells, rendering). Only a recalculation of
 * the sheet with some other cause renews it. When it runs out, the remaining
 * copies are read as saved, as the server reads them, the sheet still gets
 * one recalculation if it had none yet, and replies that come later stay in
 * the cache until the next one.
 */
export function installRecalcLoader(
  SocialCalc: SocialCalcGlobal,
  broadcast: BroadcastFn,
  connected: () => boolean,
  setTimeoutFn: (fn: () => void, ms: number) => unknown,
): void {
  const info = SocialCalc.RecalcInfo;
  info.LoadSheetCache = {};
  const requested = new Set<string>();
  const mayRequest = (name: string): boolean =>
    requested.has(name) ||
    (requested.size < MAX_CROSS_SHEET_REFS && name.length <= MAX_WS_ROOM_CHARS);
  const formula = SocialCalc.Formula;
  const origFind = formula?.FindInSheetCache;
  if (formula && origFind) {
    formula.FindInSheetCache = (ref) => (mayRequest(ref.toLowerCase()) ? origFind(ref) : null);
  }
  // Unanswered names → `true` once the request went out on a socket, `false`
  // while it is waiting in the send queue.
  const expected = new Map<string, boolean>();
  const ask = (name: string): void => {
    if (!mayRequest(name)) return;
    requested.add(name);
    broadcast('ask.recalc', { room: name });
    expected.set(name, connected());
    setTimeoutFn(() => info.LoadSheetReply?.(name), RECALC_REPLY_TIMEOUT_MS);
  };
  info.LoadSheet = (ref: string): void => {
    // Legacy guard — the LS source checked `ref is /[^.=_a-zA-Z0-9]/`; in
    // JS `is` always yields false against a regex object, so the clause was
    // a dead-code no-op.  We preserve the _actual_ legacy behavior by never
    // rejecting on the name's characters, but we still lowercase.
    const normalized = ref.toLowerCase();
    ask(normalized);
    for (const name of sheetNamesInWaitingFormula(SocialCalc)) {
      if (!mayRequest(name) || name === normalized || SocialCalc.Formula?.SheetCache?.sheets?.[name]) continue;
      SocialCalc.Formula?.AddSheetToCache?.(name, '');
      ask(name);
    }
  };

  const recalcSheet = SocialCalc.RecalcSheet;
  const idle = (): boolean => info.currentState === info.state?.idle;
  const copies: SheetObject[] = [];
  let referrer: SheetObject | undefined;
  let stale = false;
  let repeated = false;
  let spentBefore: number | undefined;
  let busyMs = 0;
  const recalcNext = (): void => {
    if (!referrer || expected.size > 0 || !idle()) return;
    const spent = SocialCalc.RecalcBudgetsSpent?.() ?? 0;
    if (spentBefore === undefined) {
      spentBefore = spent;
      busyMs = 0;
    }
    const affordable = spent - spentBefore < 0.5 && busyMs < RECALC_ALLOWANCE_MS;
    if (!affordable) copies.length = 0;
    const copy = copies.shift();
    if (copy) {
      recalcSheet?.(copy);
    } else if (stale && (affordable || !repeated)) {
      stale = false;
      repeated = true;
      recalcSheet?.(referrer);
    }
  };
  // A recalculation that anything but a reply asked for (an edit, a new
  // snapshot) is what opens a fresh allowance.
  SocialCalc.RecalcSheet = (sheet) => {
    if (sheet === referrer && idle()) {
      stale &&= copies.length > 0;
      repeated = false;
      spentBefore = undefined;
    }
    recalcSheet?.(sheet);
  };
  for (const step of ['RecalcTimerRoutine', 'DoRenderStep', 'DoPositionCalculations'] as const) {
    const original = SocialCalc[step];
    SocialCalc[step] = (...args) => {
      const started = Date.now();
      try {
        return original?.apply(SocialCalc, args);
      } finally {
        busyMs += Date.now() - started;
        recalcNext();
      }
    };
  }
  info.LoadSheetReply = (room, copy, outdated) => {
    expected.delete(room);
    if (copy && copy.attribs?.recalc !== 'off') {
      // What the server saved has every reference to the sheet's own name
      // unresolved, so this copy gains the most from being recalculated and
      // goes to the front.
      if (room === SocialCalc._room?.toLowerCase()) copies.unshift(copy);
      else copies.push(copy);
    }
    if (outdated) {
      referrer = outdated;
      stale = true;
    }
    recalcNext();
  };
  // When a socket goes, so does every request that was sent on it.
  info.LoadSheetSocket = (open) => {
    for (const [name, sent] of expected) {
      if (sent) expected.delete(name);
      else expected.set(name, open);
    }
    recalcNext();
  };
}

/**
 * The sheet names that the formula now waiting for a sheet writes out in
 * full. A function whose range lies on a sheet that is not loaded ends the
 * evaluation of its formula, so without this `COUNTIF(a!…)+COUNTIF(b!…)`
 * would give away only one name in each recalculation.
 */
function sheetNamesInWaitingFormula(SocialCalc: SocialCalcGlobal): string[] {
  const { TokenType, OperandAsSheetName } = SocialCalc.Formula ?? {};
  const sheet = SocialCalc.RecalcInfo.sheet;
  if (!sheet || !TokenType || !OperandAsSheetName) return [];
  const cell = sheet.cells[sheet.recalcdata!.nextcalc] as
    | { parseinfo?: Array<{ type: number; text: string }> }
    | undefined;
  const operandTypes = {
    [TokenType.coord]: 'coord',
    [TokenType.name]: 'name',
    [TokenType.string]: 't',
  };
  const names: string[] = [];
  cell?.parseinfo?.forEach((token, index, tokens) => {
    const type = operandTypes[token.type];
    const next = tokens[index + 1];
    if (!type || next?.type !== TokenType.op || next.text !== '!') return;
    try {
      const { value, error } = OperandAsSheetName(sheet, [{ type, value: token.text }]);
      if (!error && value && value.length <= MAX_WS_ROOM_CHARS) names.push(value.toLowerCase());
    } catch {
      // Resolving a defined name can throw; that is for the cell to report
      // when it is evaluated, and must not end the whole recalculation here.
    }
  });
  return names;
}

/** For tests: wipe every Orig* we installed so the next install() will run. */
export function uninstallCallbacks(SocialCalc: SocialCalcGlobal): void {
  if (SocialCalc.OrigDoPositionCalculations) {
    SocialCalc.DoPositionCalculations = SocialCalc.OrigDoPositionCalculations;
  }
  if (SocialCalc.OrigLoadEditorSettings) {
    SocialCalc.LoadEditorSettings = SocialCalc.OrigLoadEditorSettings;
  }
  if (SocialCalc.OrigSizeSSDiv) {
    SocialCalc.SizeSSDiv = SocialCalc.OrigSizeSSDiv;
  }
  if (SocialCalc.OrigScheduleSheetCommands) {
    SocialCalc.ScheduleSheetCommands = SocialCalc.OrigScheduleSheetCommands;
  }
  delete SocialCalc.OrigDoPositionCalculations;
  delete SocialCalc.OrigLoadEditorSettings;
  delete SocialCalc.OrigSizeSSDiv;
  delete SocialCalc.OrigScheduleSheetCommands;
  delete SocialCalc.requestParams;
  if (SocialCalc.Sheet?.prototype) {
    delete SocialCalc.Sheet.prototype.ScheduleSheetCommands;
  }
}
