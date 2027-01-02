// not Bend: SocialCalc's mutable operand stack, array charges and text budgets live here.
import concatKernel from './concat/kernel.mjs';

/**
 * Resource guards for the untrusted SocialCalc formula evaluator.
 *
 * Formula text and range references are room data. A tiny command such as
 * `REPT("x",1e99)`, `SUBSTITUTE("x","","y")`, or `SUM(A1:ZZ100000)`
 * must not pin a Durable Object isolate or allocate an attacker-selected
 * amount of memory. The upstream evaluator predates hostile multi-tenant
 * inputs, so install bounded drop-in handlers around the small set of
 * amplification primitives while preserving ordinary formula semantics.
 */

const MAX_FORMULA_TEXT_CHARS = 1_048_576;
const MAX_FORMULA_RANGE_CELLS = 200_000;
const MAX_FORMULA_COLUMN = 702; // SocialCalc A:ZZ parser ceiling.
const MAX_FORMULA_ROW = 100_000; // EtherCalc's maintained sheet ceiling.
const MAX_FORMULA_ITERATIONS = 10_000;
const MAX_FORMULA_NAME_DEPTH = 64; // Excel's ceiling for nested formula levels.
const MAX_FORMULA_SHEET_NAME_CHARS = 2_048; // Longest name a room can have.
const MAX_FORMULA_MADE_TEXT_CHARS = 64 * MAX_FORMULA_TEXT_CHARS;
const MAX_FORMULA_RECALC_TEXT_CHARS = 8 * 1024 * 1024;
const MAX_FORMULA_RECALC_RANGE_STEPS = 1_000_000;
const MAX_FORMULA_RECALC_NAME_CHARS = 4 * 1024 * 1024;
const MAX_FORMULA_RECALC_REFERENCE_CHARS = 64 * 1024 * 1024;
const MAX_FORMULA_RECALC_ORDER_STEPS = 10_000_000;
const MAX_FORMULA_RECALC_MATCH_STEPS = 100_000_000;
const MAX_FORMULA_RECALC_THROWS = 1_000;
const FORMULA_TEXT_CHARS_PER_RANGE_STEP = 64;
const FORMULA_SOLVER_ROUNDS_PER_RANGE_STEP = 5;
const FORMULA_FREE_REFERENCE_CHARS = 32; // Covers `$ZZ$100000:$ZZ$100000` (21).
const LIMIT_ERROR = 'Formula exceeds resource limits';
export const LIMIT_ERROR_RESULT_CHARS = 'e#VALUE!'.length + LIMIT_ERROR.length;
const SELECT_OPTION_MARKUP_CHARS = '<option></option>'.length;

// Kept at module scope on purpose. An Error holds on to the functions that
// were on the stack when it was created, and to everything they close over;
// made once per namespace, it would keep the data of whichever request first
// built a long-lived namespace alive for as long as that namespace.
const rangeBudgetExhausted = new Error(LIMIT_ERROR);

type FormulaOperand = {
  type: string;
  value: unknown;
  error?: string;
};

type FormulaStack = FormulaOperand[];

// What an IO (form-widget) function leaves in `sheet.ioParameterList[coord]`:
// its evaluated operands, plus SELECT's option markup and STYLE's CSS.
type IoParameters = FormulaStack & {
  html?: unknown[];
  css?: unknown;
  cssParameter?: unknown;
};

type IoSheet = {
  ioParameterList: Record<string, IoParameters>;
  ioEventTree: object;
  ioTimeTriggerList?: object;
};

type PanelSheet = {
  attribs: { lastrow: number; lastcol: number };
};

type FormulaFunction = (
  name: string,
  operand: FormulaStack,
  functionOperand: FormulaStack,
  sheet: unknown,
) => unknown;

type FormulaEntry = [FormulaFunction, ...unknown[]];

type RangeParts = {
  c1: number;
  c2: number;
  r1: number;
  r2: number;
};

type RangeSheet = {
  GetAssuredCell: (coord: string) => { datavalue?: unknown };
};

type DecodedRange = {
  sheetdata: RangeSheet;
  col1num: number;
  ncols: number;
  row1num: number;
  nrows: number;
};

// One cell-by-cell read of a range, decoded when its first cell was taken.
type RangeWalk = {
  range: RangeParts;
  prefix: string; // The range text without its continuation sequence.
  sheetSuffix: string; // `!name` for a range on another sheet, else empty.
  sheet: unknown; // The other sheet, if it could be found.
  offset: number; // The next cell to hand out, counted from 0.
  rest: FormulaOperand | null; // The stack entry standing for unread cells.
};

type FormulaApi = {
  SpendArray: (array: unknown) => { rows: number; cols: number; cells: FormulaOperand[][] };
  SpendArraySteps?: (steps: number) => void;
  FunctionList: Record<string, FormulaEntry>;
  PushOperand: (operand: FormulaStack, type: string, value: unknown) => void;
  OperandValueAndType: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  OperandAsText: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  OperandAsNumber: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  TopOfStackValueAndType: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  TestCriteria: (value: unknown, type: string, criteria: unknown) => boolean;
  EvaluatePolish: (
    parseInfo: unknown,
    reversePolish: unknown,
    sheet: unknown,
    allowRangeReturn?: boolean | symbol,
  ) => FormulaOperand;
  CalculateFunction: (
    name: string,
    operand: FormulaStack,
    sheet: unknown,
    coord: unknown,
  ) => unknown;
  getStandardizedList: (sheet: unknown, parameter: unknown) => string[];
  getStandardizedCoords: (sheet: unknown, parameter: unknown) => unknown;
  LookupName: (sheet: unknown, name: string, isEnd?: boolean) => FormulaOperand;
  SheetCache: { waitingForLoading: string | null };
  FindInSheetCache: (name: string) => unknown;
  OperandsAsCoordOnSheet: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  OperandsAsRangeOnSheet: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  OperandAsSheetName: (sheet: unknown, operand: FormulaStack) => FormulaOperand;
  StepThroughRangeDown: (
    operand: FormulaStack,
    rangeValue: string,
  ) => FormulaOperand | undefined;
  OrderRangeParts: (start: string, end: string) => RangeParts;
  DecodeRangeParts: (sheet: unknown, rangeValue: string) => DecodedRange | null;
  StoreIoEventFormula: (
    name: string,
    coord: unknown,
    functionOperand: FormulaStack,
    sheet: unknown,
    ioParameters: unknown,
  ) => boolean | undefined;
  LookupResultType: (left: string, right: string, table: unknown) => string;
  TypeLookupTable: {
    oneargnumeric: unknown;
    twoargnumeric: unknown;
    plus: unknown;
  };
  FunctionArgsError: (name: string, operand: FormulaStack) => unknown;
  FunctionSpecificError: (
    name: string,
    operand: FormulaStack,
    type: string,
    message: string,
  ) => unknown;
  CheckForErrorValue: (operand: FormulaStack, value: FormulaOperand) => boolean;
  WildcardMatch: (text: string, pattern: string) => boolean;
  StringFunctions: FormulaFunction;
  IoFunctions: FormulaFunction;
  SeriesFunctions: FormulaFunction;
  SumifsFunction: FormulaFunction;
  Math2Functions: FormulaFunction;
  RoundFunction: FormulaFunction;
  DDBFunction: FormulaFunction;
  InterestFunctions: FormulaFunction;
  IRRFunction: FormulaFunction;
};

type ValidationRule = {
  values?: unknown;
  formula?: unknown;
  bound1?: unknown;
  bound2?: unknown;
};

type ValidationApi = {
  DecodeRule: (encoded: unknown) => ValidationRule | null;
  EvaluateRule: (sheet: unknown, rule: ValidationRule, raw: string) => string;
  ResolveListValues: (sheet: unknown, rule: ValidationRule) => string[];
};

type CellPosition = { row: number; col: number };

type SocialCalcFormulaHost = {
  Formula?: FormulaApi;
  DataValidation?: ValidationApi;
  ChargeRecordSteps?: (steps: number) => void;
  ChargeFormatCells?: (cells: number) => void;
  CondFmtRuleMatches?: (sheet: unknown, rule: { formula?: string }, cell: unknown, coord: string) => boolean;
  ParseRange?: (range: string) => { cr1: CellPosition; cr2: CellPosition };
  Constants?: Record<string, string>;
  crToCoord?: (column: number, row: number) => string;
  RecalcSheet?: (sheet: unknown) => unknown;
  RecalcTimerRoutine?: () => unknown;
  RecalcDirectAllowed?: (reference: string, parseInfo: object) => boolean;
  RecalcRangeAllowed?: (range: RangeParts, parseInfo: object) => boolean;
  MeterSiblingCells?: (cells: Record<string, { datavalue?: unknown; valuetype?: unknown }>) => typeof cells;
  ChargeTextRead?: (value: unknown) => void;
  LoadEditorSettings?: (editor: unknown, save: string, flags: unknown) => unknown;
  RecalcPanelLayout?: (sheet: PanelSheet, shown: PanelSheet) => void;
  RecalcBudgetsSpent?: () => number;
  RecalcInfo?: {
    currentState: number;
    state: { idle: number };
    sheet: { recalcdata?: unknown } | null;
    queue: unknown[];
  };
};

const installed = new WeakSet<object>();
const sharedRecalcBudgets = new WeakMap<
  object,
  <T>(work: () => T, multiplier?: number) => T
>();

/**
 * A command ran out of work during validation, filtering or pivot refresh.
 * Its outcome is unknown, so the caller has to discard the sheet.
 */
export class CommandWorkLimitError extends Error {}
export class FormatLimitError extends Error {}

/**
 * Run synchronous `work` with every recalculation and data-validation check it
 * starts on `host` drawing on one shared budget (scaled by `multiplier`)
 * instead of a fresh set each.
 */
export function withSharedRecalcBudget<T>(
  host: object,
  work: () => T,
  multiplier = 1,
): T {
  const share = sharedRecalcBudgets.get(host);
  return share ? share(work, multiplier) : work();
}

export function limitError(type = 'e#VALUE!'): FormulaOperand {
  return { type, value: 0, error: LIMIT_ERROR };
}

export function textLength(text: unknown): number {
  return typeof text === 'string' ? text.length : 0;
}

/**
 * Returns `text` backed by a buffer that belongs to it alone. From 13
 * characters on, V8 does not copy a substring: it hands out a view that keeps
 * the whole string it was cut from alive. A short text stored on the sheet
 * could so pin megabytes of released text that no budget ever counted.
 * Prepending a character and slicing it off again forces a real copy.
 */
function ownText<T>(text: T): T {
  return typeof text === 'string' ? (` ${text}`.slice(1) as T) : text;
}

/**
 * A result carries up to three strings, and recalculation stores all of them
 * in the cell, where every save writes them out again: besides the value,
 * `type` is the valuetype of whichever cell the formula read, and `error`
 * quotes room data such as the sheet name of an unavailable `name!A1`.
 */
function boundedOperand(value: FormulaOperand): FormulaOperand {
  return Math.max(
    textLength(value.value),
    textLength(value.type),
    textLength(value.error),
  ) > MAX_FORMULA_TEXT_CHARS
    ? limitError()
    : value;
}

function ioOperandLength(parameters: IoParameters = []): number {
  let chars = 0;
  for (const { value, type, error } of parameters) chars += textLength(value) + textLength(type) + textLength(error);
  return chars;
}

function ioMarkupLength(parameters: IoParameters = []): number {
  let chars = textLength(parameters.css) + textLength(parameters.cssParameter);
  for (const text of parameters.html ?? []) chars += textLength(text);
  return chars;
}

function ownOperandText(operand: FormulaOperand): void {
  operand.value = ownText(operand.value);
  operand.type = ownText(operand.type);
  operand.error &&= ownText(operand.error);
}

function ownIoText(parameters: IoParameters): void {
  parameters.forEach(ownOperandText);
  parameters.html &&= parameters.html.map(ownText);
  parameters.css &&= ownText(parameters.css);
  parameters.cssParameter &&= ownText(parameters.cssParameter);
}

/**
 * Every recalculation makes its IO functions register on the sheet again,
 * inside that recalculation's budgets, but the engine never takes back what
 * an erased, replaced or refused formula registered. Start each one clean.
 * Time triggers are the exception: one is scheduled anew whenever its times
 * are not listed yet, so the next recalculation can still read, through the
 * prototype, what the previous one listed, and nothing from before that.
 */
function forgetIoFormulas(sheet: IoSheet): void {
  sheet.ioParameterList = {};
  sheet.ioEventTree = Object.create(null) as object;
  sheet.ioTimeTriggerList = Object.create({ ...sheet.ioTimeTriggerList }) as object;
}

/**
 * Linear-time drop-in for `text.indexOf(pattern, position)`.
 *
 * Both strings are room data of up to MAX_FORMULA_TEXT_CHARS each, and the
 * native search is O(text × pattern) in the worst case: a long pattern that
 * almost matches at every offset costs minutes of isolate CPU. Knuth-Morris-
 * Pratt looks at each text character at most twice regardless of content.
 */
function linearIndexOf(
  pattern: string,
): (text: string, position: number) => number {
  const length = pattern.length;
  const fallback = new Int32Array(length);
  for (let index = 1, matched = 0; index < length; index += 1) {
    const code = pattern.charCodeAt(index);
    while (matched > 0 && code !== pattern.charCodeAt(matched)) {
      matched = fallback[matched - 1]!;
    }
    if (code === pattern.charCodeAt(matched)) matched += 1;
    fallback[index] = matched;
  }
  return (text, position) => {
    const start = Math.min(Math.max(Math.trunc(position) || 0, 0), text.length);
    if (length === 0) return start;
    let matched = 0;
    for (let index = start; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      while (matched > 0 && code !== pattern.charCodeAt(matched)) {
        matched = fallback[matched - 1]!;
      }
      if (code === pattern.charCodeAt(matched)) matched += 1;
      if (matched === length) return index - length + 1;
    }
    return -1;
  };
}

function replaceHandler(
  formula: FormulaApi,
  names: readonly string[],
  original: FormulaFunction,
  replacement: FormulaFunction,
): void {
  for (const name of names) {
    const entry = formula.FunctionList[name];
    if (entry?.[0] === original) entry[0] = replacement;
  }
}

function decodedRange(
  formula: FormulaApi,
  rangeValue: unknown,
): (RangeParts & { start: string; end: string; cells: number }) | null {
  if (typeof rangeValue !== 'string') return null;
  const firstPipe = rangeValue.indexOf('|');
  const secondPipe = rangeValue.indexOf('|', firstPipe + 1);
  if (firstPipe < 1 || secondPipe < 0) return null;

  let start = rangeValue.slice(0, firstPipe);
  let end = rangeValue.slice(firstPipe + 1, secondPipe);
  const startSheet = start.indexOf('!');
  const endSheet = end.indexOf('!');
  if (startSheet >= 0) start = start.slice(0, startSheet);
  if (endSheet >= 0) end = end.slice(0, endSheet);

  const parts = formula.OrderRangeParts(start, end);
  const values = [parts.c1, parts.c2, parts.r1, parts.r2];
  if (!values.every((value) => Number.isSafeInteger(value))) return null;
  const columns = parts.c2 - parts.c1 + 1;
  const rows = parts.r2 - parts.r1 + 1;
  const cells = columns * rows;
  return { ...parts, start, end, cells };
}

function rangeCells(range: RangeParts): number {
  return (range.c2 - range.c1 + 1) * (range.r2 - range.r1 + 1);
}

function rectangleIsAllowed(range: RangeParts): boolean {
  const cells = rangeCells(range);
  return (
    range.c1 >= 1 &&
    range.c2 <= MAX_FORMULA_COLUMN &&
    range.r1 >= 1 &&
    range.r2 <= MAX_FORMULA_ROW &&
    cells >= 1 &&
    cells <= MAX_FORMULA_RANGE_CELLS
  );
}

function rangeIsAllowed(formula: FormulaApi, rangeValue: unknown): boolean {
  const range = decodedRange(formula, rangeValue);
  return range !== null && rectangleIsAllowed(range);
}

/**
 * Install once on a newly-created SocialCalc namespace: the isolate-local
 * one of the headless engine, and the page's, which evaluates the same room
 * data in every visitor's tab.
 *
 * Given a `lifetimeMultiplier`, the namespace never gets a fresh budget per
 * recalculation: everything it evaluates, for as long as it exists, is
 * charged to a single budget scaled by that factor.
 */
export function installFormulaLimits(rawHost: unknown, lifetimeMultiplier?: number): void {
  if (rawHost === null || typeof rawHost !== 'object') return;
  const host = rawHost as SocialCalcFormulaHost;
  const formula = host.Formula;
  if (!formula || installed.has(formula)) return;
  installed.add(formula);

  type BudgetSnapshot = {
    text: number | null;
    range: number | null;
    textRead: number | null;
    siblingText: number | null;
    textMade: number | null;
    iterations: number | null;
    names: number | null;
    references: number | null;
    order: number | null;
    direct: number | null;
    unordered: WeakSet<object>;
    match: number | null;
    throws: number | null;
  };

  let textBudget: number | null = null;
  let rangeStepBudget: number | null = null;
  let textReadBudget: number | null = null;
  let siblingTextBudget: number | null = null;
  let textMadeBudget: number | null = null;
  let iterationBudget: number | null = null;
  let nameBudget: number | null = null;
  let referenceBudget: number | null = null;
  let directBudget: number | null = null;
  let orderStepBudget: number | null = null;
  let unorderedFormulas = new WeakSet<object>();
  let matchBudget: number | null = null;
  let throwBudget: number | null = null;

  // A formula can hide a refusal (`ISERROR(...)`), and a validation rule in
  // `warn` mode lets its error through, so note that one happened.
  let budgetRefused = false;
  const overBudget = (amount: number, budget: number | null): boolean => {
    if (budget === null || amount <= budget) return false;
    budgetRefused = true;
    return true;
  };

  const captureBudgets = (): BudgetSnapshot => ({
    text: textBudget,
    range: rangeStepBudget,
    textRead: textReadBudget,
    siblingText: siblingTextBudget,
    textMade: textMadeBudget,
    iterations: iterationBudget,
    names: nameBudget,
    references: referenceBudget,
    order: orderStepBudget,
    direct: directBudget,
    unordered: unorderedFormulas,
    match: matchBudget,
    throws: throwBudget,
  });

  const restoreBudgets = (snapshot: BudgetSnapshot): void => {
    textBudget = snapshot.text;
    rangeStepBudget = snapshot.range;
    textReadBudget = snapshot.textRead;
    siblingTextBudget = snapshot.siblingText;
    textMadeBudget = snapshot.textMade;
    iterationBudget = snapshot.iterations;
    nameBudget = snapshot.names;
    referenceBudget = snapshot.references;
    orderStepBudget = snapshot.order;
    directBudget = snapshot.direct;
    unorderedFormulas = snapshot.unordered;
    matchBudget = snapshot.match;
    throwBudget = snapshot.throws;
  };

  const resetBudgets = (): void => {
    textBudget = null;
    rangeStepBudget = null;
    textReadBudget = null;
    siblingTextBudget = null;
    textMadeBudget = null;
    iterationBudget = null;
    nameBudget = null;
    referenceBudget = null;
    orderStepBudget = null;
    directBudget = null;
    unorderedFormulas = new WeakSet();
    matchBudget = null;
    throwBudget = null;
  };

  const startBudgets = (multiplier = 1): void => {
    textBudget = MAX_FORMULA_RECALC_TEXT_CHARS * multiplier;
    rangeStepBudget = MAX_FORMULA_RECALC_RANGE_STEPS * multiplier;
    textReadBudget = MAX_FORMULA_RECALC_RANGE_STEPS * multiplier;
    siblingTextBudget = MAX_FORMULA_RECALC_REFERENCE_CHARS * multiplier;
    textMadeBudget = MAX_FORMULA_RECALC_RANGE_STEPS * (multiplier + 1);
    iterationBudget = MAX_FORMULA_ITERATIONS * multiplier;
    nameBudget = MAX_FORMULA_RECALC_NAME_CHARS * multiplier;
    referenceBudget = MAX_FORMULA_RECALC_REFERENCE_CHARS * multiplier;
    orderStepBudget = MAX_FORMULA_RECALC_ORDER_STEPS * multiplier;
    directBudget = MAX_FORMULA_RECALC_ORDER_STEPS * multiplier;
    unorderedFormulas = new WeakSet();
    matchBudget = MAX_FORMULA_RECALC_MATCH_STEPS * multiplier;
    throwBudget = MAX_FORMULA_RECALC_THROWS * multiplier;
  };

  // How much the recalculations that have ended used so far, counted in sets
  // of budgets: each adds the share it took of whichever budget it drained
  // most. It only ever grows; a page reads it to ration further passes.
  let budgetsSpent = 0;
  const chargeFinishedRecalc = (): void => {
    if (textBudget === null) return;
    budgetsSpent += Math.max(
      1 - textBudget / MAX_FORMULA_RECALC_TEXT_CHARS,
      1 - rangeStepBudget! / MAX_FORMULA_RECALC_RANGE_STEPS,
      1 - textReadBudget! / MAX_FORMULA_RECALC_RANGE_STEPS,
      1 - siblingTextBudget! / MAX_FORMULA_RECALC_REFERENCE_CHARS,
      1 - iterationBudget! / MAX_FORMULA_ITERATIONS,
      1 - nameBudget! / MAX_FORMULA_RECALC_NAME_CHARS,
      1 - directBudget! / MAX_FORMULA_RECALC_ORDER_STEPS,
      1 - orderStepBudget! / MAX_FORMULA_RECALC_ORDER_STEPS,
      1 - matchBudget! / MAX_FORMULA_RECALC_MATCH_STEPS,
    );
  };
  host.RecalcBudgetsSpent = () => budgetsSpent;

  // The headless engine's timers are synchronous, so its recalculation is
  // over when RecalcSheet returns. A page's continues in timer slices, and
  // across the wait for a referenced sheet, until RecalcInfo is idle again;
  // its budgets have to last as long.
  const recalcInProgress = (): boolean => {
    const info = host.RecalcInfo;
    return info !== undefined && info.currentState !== info.state.idle;
  };

  // Upstream returns RecalcInfo to idle only at the normal end of a
  // recalculation, and RecalcSheet merely queues the sheet in any other
  // state. Clear the in-flight state if anything throws so later passes run.
  const abandonRecalc = (): void => {
    const info = host.RecalcInfo;
    if (!info) return;
    if (info.sheet) delete info.sheet.recalcdata;
    info.sheet = null;
    info.queue = [];
    info.currentState = info.state.idle;
    formula.SheetCache.waitingForLoading = null;
  };

  let budgetIsShared = lifetimeMultiplier !== undefined;
  if (budgetIsShared) startBudgets(lifetimeMultiplier);
  const withRecalcBudget = <T>(
    shared: boolean,
    sheet: IoSheet | null,
    multiplier: number,
    work: () => T,
  ): T => {
    if (budgetIsShared || recalcInProgress()) {
      if (sheet && !recalcInProgress()) forgetIoFormulas(sheet);
      return work();
    }
    chargeFinishedRecalc(); // A pass that ended by dequeuing this sheet.
    const previous = captureBudgets();
    startBudgets(multiplier);
    if (sheet) forgetIoFormulas(sheet);
    budgetIsShared = shared;
    try {
      return work();
    } catch (error) {
      abandonRecalc();
      throw error;
    } finally {
      if (!recalcInProgress()) {
        restoreBudgets(previous);
        budgetIsShared = false;
      }
    }
  };
  sharedRecalcBudgets.set(host, (work, multiplier = 1) =>
    withRecalcBudget(true, null, multiplier, work),
  );

  const originalRecalcSheet = host.RecalcSheet;
  if (typeof originalRecalcSheet === 'function') {
    host.RecalcSheet = (sheet) =>
      withRecalcBudget(false, sheet as IoSheet, 1, () => {
        try {
          return originalRecalcSheet.call(host, sheet);
        } finally {
          // Copy when the whole recalculation is over, never per function
          // call: STYLE adds to the entry before it, so a per-call copy would
          // redo text that was charged only once.
          Object.values((sheet as IoSheet).ioParameterList).forEach(ownIoText);
        }
      });
  }

  const originalRecalcTimerRoutine = host.RecalcTimerRoutine;
  if (typeof originalRecalcTimerRoutine === 'function') {
    host.RecalcTimerRoutine = () => {
      // RecalcLoadedSheet starts the recalculation of a referenced sheet
      // here, without RecalcSheet. Do not wipe an active shared budget.
      if (!budgetIsShared && textBudget === null) startBudgets();
      try {
        return originalRecalcTimerRoutine.call(host);
      } catch (error) {
        abandonRecalc();
        throw error;
      } finally {
        if (!budgetIsShared && !recalcInProgress()) {
          chargeFinishedRecalc();
          resetBudgets();
        }
      }
    };
  }

  // Sort and graph ranges may be names, and a page resolves them, formula
  // and all, while no recalculation runs. Such work is charged to the set of
  // budgets in force, or else to one started here that ends when it returns.
  const withBudgets = <T>(work: () => T): T => {
    if (textBudget !== null) return work();
    startBudgets();
    try {
      return work();
    } finally {
      resetBudgets();
    }
  };

  // One load shares a set: a save can hold many name-resolving `sort:` lines.
  const originalLoadEditorSettings = host.LoadEditorSettings;
  if (typeof originalLoadEditorSettings === 'function') {
    host.LoadEditorSettings = (editor, save, flags) =>
      withBudgets(() =>
        originalLoadEditorSettings.call(host, editor, save, flags),
      );
  }

  // Before evaluating, recalculation orders the formulas by visiting every
  // coordinate of each same-sheet range they mention. A range the evaluator
  // refuses anyway needs no ordering. One that no longer fits the recalc's
  // order budget is not walked either, and its formula becomes an error
  // rather than reading inputs that may not have been calculated yet.
  host.RecalcRangeAllowed = (range, parseInfo) => {
    if (!rectangleIsAllowed(range)) return false;
    if (orderStepBudget === null) return true;
    const cells = rangeCells(range);
    if (cells > orderStepBudget) {
      unorderedFormulas.add(parseInfo);
      return false;
    }
    orderStepBudget -= cells;
    return true;
  };
  // Charge direct edges (including resolved names) separately. Walking a
  // range also visits its first coordinate as a standalone operand. Neither
  // counter retains the graph, and only this parse record gets a refusal.
  host.RecalcDirectAllowed = (reference, parseInfo) => {
    if (directBudget === null) return true;
    const steps = 1 + Math.floor(reference.length / FORMULA_TEXT_CHARS_PER_RANGE_STEP);
    if (steps > directBudget) {
      unorderedFormulas.add(parseInfo);
      return false;
    }
    directBudget -= steps;
    return true;
  };

  const originalPushOperand = formula.PushOperand;
  formula.PushOperand = (operand, type, value) => {
    if (typeof value === 'string' && value.length > MAX_FORMULA_TEXT_CHARS) {
      originalPushOperand.call(formula, operand, 'e#VALUE!', 0);
      return;
    }
    // A range pushed here is the next step through one whose text paid on
    // its way into the formula (as a name or a sheet name), not a new text.
    if (type !== 'range') spendMadeText(textLength(value));
    originalPushOperand.call(formula, operand, type, value);
  };

  // Whatever reads a text or walks a range charges against the recalculation
  // budgets, unwinding to CalculateFunction or EvaluatePolish when spent.
  const spendRangeSteps = (steps: number): void => {
    if (rangeStepBudget === null) return;
    if (overBudget(steps, rangeStepBudget)) throw rangeBudgetExhausted;
    rangeStepBudget -= steps;
  };
  const spendTextSteps = (value: unknown): void => {
    if (typeof value !== 'string' || textReadBudget === null) return;
    const steps = Math.floor(value.length / FORMULA_TEXT_CHARS_PER_RANGE_STEP);
    if (overBudget(steps, textReadBudget)) throw rangeBudgetExhausted;
    textReadBudget -= steps;
  };
  // Action formulas read their trigger inside the patched engine, which
  // bills the text through this hook before working on it.
  host.ChargeTextRead = spendTextSteps;

  // The parser owns this table; wrap it once after parsing, never a live
  // local sheet. Direct operands, range helpers and lookups all read the
  // table, even those which do not call GetAssuredCell. Keep ordinary text
  // and range charging intact. No list of previous values or keys is kept.
  host.MeterSiblingCells = cells => new Proxy(cells, {
    get(target, key, receiver) {
      const cell = Reflect.get(target, key, receiver);
      if (siblingTextBudget !== null && cell) {
        const chars = textLength(cell.datavalue) + textLength(cell.valuetype);
        if (overBudget(chars, siblingTextBudget)) throw rangeBudgetExhausted;
        siblingTextBudget -= chars;
      }
      return cell;
    },
  });

  // The text of a reference is scanned at each use, and the formula that uses
  // it does not bound its length: a name may spell B1 as `B$$$...$1`, a sheet
  // name may come from a cell, and every level of `s!(s!(...))` appends that
  // name again. Charge whatever exceeds an ordinary reference's length.
  const referenceFits = (reference: unknown): boolean => {
    const chars = textLength(reference) - FORMULA_FREE_REFERENCE_CHARS;
    if (referenceBudget === null || chars <= 0) return true;
    if (chars > referenceBudget) return false;
    referenceBudget -= chars;
    return true;
  };
  const spendReferenceChars = (reference: unknown): void => {
    if (!referenceFits(reference)) throw rangeBudgetExhausted;
  };

  const originalFindInSheetCache = formula.FindInSheetCache;
  formula.FindInSheetCache = (name) => {
    if (name.length > MAX_FORMULA_SHEET_NAME_CHARS) return null;
    spendTextSteps(name);
    spendReferenceChars(name);
    return originalFindInSheetCache.call(formula, name);
  };

  const originalOperandsAsCoordOnSheet = formula.OperandsAsCoordOnSheet;
  formula.OperandsAsCoordOnSheet = (sheet, operand) => {
    spendReferenceChars(operand[operand.length - 1]!.value);
    return originalOperandsAsCoordOnSheet.call(formula, sheet, operand);
  };

  // Reading is too late a moment to charge text: a function may return far
  // more than it read (SUBSTITUTE), and all the arguments of a call sit on
  // the operand stack until the first of them is read, which may be never.
  // So text also pays as it comes into being, twice over: against what the
  // formula under evaluation may hold at once (the names it mentions draw on
  // the same allowance), and against a recalculation budget kept apart from
  // textReadBudget, sized for everything that one lets be read and one more
  // allowance for results that are stored or thrown away unread.
  let formulaMadeBudget: number | null = null;
  const spendMadeText = (chars: number): void => {
    if (formulaMadeBudget === null) return;
    if (overBudget(chars, formulaMadeBudget)) throw rangeBudgetExhausted;
    formulaMadeBudget -= chars;
    if (textMadeBudget === null) return;
    const steps = Math.floor(chars / FORMULA_TEXT_CHARS_PER_RANGE_STEP);
    if (overBudget(steps, textMadeBudget)) throw rangeBudgetExhausted;
    textMadeBudget -= steps;
  };

  const originalOperandValueAndType = formula.OperandValueAndType;
  formula.OperandValueAndType = (sheet, operand) => {
    const result = boundedOperand(
      originalOperandValueAndType.call(formula, sheet, operand),
    );
    spendTextSteps(result.value);
    return result;
  };

  // In `A1!B1` the sheet name comes from a cell that upstream fetches itself,
  // then lower-cases and quotes in its error message.
  const originalOperandAsSheetName = formula.OperandAsSheetName;
  formula.OperandAsSheetName = (sheet, operand) => {
    const result = originalOperandAsSheetName.call(formula, sheet, operand);
    spendTextSteps(result.value);
    spendMadeText(textLength(result.value));
    return result;
  };

  // Event registration indexes every cell of its range without reading any.
  // Event registration indexes every cell of its range without reading any,
  // as the form view does for every panel that PANEL or SPLASH puts on show.
  let indexingCells = false;
  const originalStoreIoEventFormula = formula.StoreIoEventFormula;
  formula.StoreIoEventFormula = (
    name,
    coord,
    functionOperand,
    sheet,
    ioParameters,
  ) => {
    indexingCells = true;
    try {
      return originalStoreIoEventFormula.call(
        formula,
        name,
        coord,
        functionOperand,
        sheet,
        ioParameters,
      );
    } finally {
      indexingCells = false;
    }
  };
  const originalGetStandardizedCoords = formula.getStandardizedCoords;
  formula.getStandardizedCoords = (sheet, parameter) => {
    indexingCells = true;
    try {
      return originalGetStandardizedCoords.call(formula, sheet, parameter);
    } finally {
      indexingCells = false;
    }
  };

  // Each call then walks all rows and columns of the formula's own sheet to
  // hide or show them, and refits the sheet on the page, which can be another.
  host.RecalcPanelLayout = (sheet, shown) => {
    spendRangeSteps(
      Math.max(0, sheet.attribs.lastrow, shown.attribs.lastrow) +
        Math.max(MAX_FORMULA_COLUMN, sheet.attribs.lastcol),
    );
  };

  // Upstream strips the sheet from the first corner alone; a `!sheet` suffix
  // left on the second one is parsed as extra column letters and row digits.
  const originalOrderRangeParts = formula.OrderRangeParts;
  formula.OrderRangeParts = (start, end) =>
    originalOrderRangeParts.call(formula, start, end.split('!', 1)[0]!);

  // Functions iterate over the rectangle decoded here, some of them without
  // reading any cell, and a range need not have passed the `:` or name check:
  // `sheet!range` and widgets insert a sheet name, which may hold a `|`. A
  // single row is exempt because the column ceiling bounds it on any row; a
  // widget's one-cell reference and INDEX with a fractional row rely on that.
  const rangeRefused = new Error(LIMIT_ERROR);
  const originalDecodeRangeParts = formula.DecodeRangeParts;
  formula.DecodeRangeParts = (sheet, rangeValue) => {
    const range = originalDecodeRangeParts.call(formula, sheet, rangeValue);
    if (range === null) return range;
    if (
      range.nrows !== 1 &&
      !rectangleIsAllowed({
        c1: range.col1num,
        c2: range.col1num + range.ncols - 1,
        r1: range.row1num,
        r2: range.row1num + range.nrows - 1,
      })
    ) {
      throw rangeRefused;
    }
    if (indexingCells) {
      spendRangeSteps(range.ncols * range.nrows);
      return range;
    }
    const cells = range.sheetdata;
    const view = Object.create(cells) as RangeSheet;
    view.GetAssuredCell = (coord) => {
      spendRangeSteps(1);
      const cell = cells.GetAssuredCell(coord);
      spendTextSteps(cell.datavalue);
      return cell;
    };
    range.sheetdata = view;
    return range;
  };

  const originalTestCriteria = formula.TestCriteria;
  formula.TestCriteria = (value, type, criteria) => {
    spendTextSteps(criteria);
    return originalTestCriteria.call(formula, value, type, criteria);
  };

  // A recalculation catches whatever one cell's evaluation throws and goes on
  // with the next cell. An error raised by the JavaScript engine is far dearer
  // than an evaluation, and no formula can be known to raise one before it has
  // run, so a recalculation that has used up its throws evaluates no more.
  const originalEvaluatePolish = formula.EvaluatePolish;
  formula.EvaluatePolish = (parseInfo, reversePolish, sheet, allowRangeReturn) => {
    if (unorderedFormulas.has(parseInfo as object)) return limitError('e#NUM!');
    if (throwBudget !== null && throwBudget < 1) return limitError('e#NUM!');
    const outermost = formulaMadeBudget === null;
    if (outermost) formulaMadeBudget = MAX_FORMULA_MADE_TEXT_CHARS;
    let evaluated: FormulaOperand;
    try {
      evaluated = originalEvaluatePolish.call(
        formula,
        parseInfo,
        reversePolish,
        sheet,
        allowRangeReturn,
      );
    } catch (error) {
      // The engine keeps an IO function's operands before running it, they are
      // charged only once it returns, and a recalc survives every exception.
      // Inside a defined name there is no coord, so the key is "undefined".
      const coord = (parseInfo as { coord?: unknown } | null)?.coord;
      const kept = (sheet as Partial<IoSheet> | null)?.ioParameterList;
      if (kept) delete kept[String(coord)];
      if (error !== rangeBudgetExhausted && error !== rangeRefused) {
        if (throwBudget !== null) throwBudget -= 1;
        throw error;
      }
      return limitError('e#NUM!');
    } finally {
      if (outermost) formulaMadeBudget = null;
    }
    const result = boundedOperand(evaluated);
    if (textBudget === null) return result;
    const length =
      textLength(result.value) +
      textLength(result.type) +
      textLength(result.error);
    // Replacing a result no longer than the limit error itself would save
    // nothing, so numbers and short errors survive an exhausted budget.
    if (length > LIMIT_ERROR_RESULT_CHARS) {
      if (overBudget(length, textBudget)) return limitError();
      textBudget -= length;
    }
    ownOperandText(result);
    return result;
  };

  // Charge IO parameter text kept on the sheet against `textBudget`.
  let ioListRefused = false;
  const originalCalculateFunction = formula.CalculateFunction;
  formula.CalculateFunction = (name, operand, sheet, coord) => {
    if (
      textBudget === null ||
      formula.FunctionList[name]?.[0] !== formula.IoFunctions
    ) {
      try {
        return originalCalculateFunction.call(
          formula,
          name,
          operand,
          sheet,
          coord,
        );
      } catch (error) {
        // Only this call becomes an error value; IF and ISERROR may drop it.
        if (error !== rangeRefused) throw error;
        operand.push(limitError('e#NUM!'));
        return '';
      }
    }

    const kept = (sheet as IoSheet).ioParameterList;
    const coordKey = String(coord);
    const previous = kept[coordKey];
    const charged = ioMarkupLength(previous);
    ioListRefused = false;
    const error = originalCalculateFunction.call(
      formula,
      name,
      operand,
      sheet,
      coord,
    );
    // STYLE extends the entry an earlier function in the formula stored. The
    // operands of a stored entry are never altered, and a formula may make any
    // number of calls that keep them, so they are measured only by the call
    // that stored them; every call measures just the markup it can change.
    const parameters = kept[coordKey];
    const chars =
      ioMarkupLength(parameters) +
      (parameters === previous ? -charged : ioOperandLength(parameters));
    if (!ioListRefused && !overBudget(chars, textBudget)) {
      textBudget -= Math.max(0, chars);
      return error;
    }
    delete kept[coordKey];
    operand[operand.length - 1] = limitError();
    return LIMIT_ERROR;
  };

  // SELECT, STYLE and PANEL read their list straight from the cells, and
  // SELECT joins it into that markup. Refuse a list that could not be kept
  // before the markup is built.
  const originalGetStandardizedList = formula.getStandardizedList;
  formula.getStandardizedList = (sheet, parameter) => {
    const list = originalGetStandardizedList.call(formula, sheet, parameter);
    let chars = 0;
    for (const item of list) chars += item.length + SELECT_OPTION_MARKUP_CHARS;
    ioListRefused = overBudget(chars, textBudget);
    return ioListRefused ? [] : list;
  };

  const originalOperandsAsRangeOnSheet = formula.OperandsAsRangeOnSheet;
  formula.OperandsAsRangeOnSheet = (sheet, operand) => {
    const result = originalOperandsAsRangeOnSheet.call(formula, sheet, operand);
    return result.type === 'range' && !rangeIsAllowed(formula, result.value)
      ? limitError('e#NUM!')
      : result;
  };

  // Upstream re-parses and re-evaluates a formula-valued name at every
  // reference, so `b = a+a`, `c = b+b`, ... costs 2^n evaluations, and
  // deep chains can overflow the call stack. Cache each name per outermost
  // lookup, bound recursion depth, charge evaluated definitions and every
  // reference a name hands out, and clear circular-name state if an
  // evaluation throws. Recalculation ordering looks names up as well, and a
  // throw there would leave the cell out, so refusals are returned instead.
  const originalLookupName = formula.LookupName;
  let nameValues: Map<unknown, FormulaOperand> | null = null;
  let nameDepth = 0;
  // A name that stands for a reference yields text as long as its
  // definition, and every mention goes on to resolve or step a copy of its
  // own, whether the name was evaluated just now or comes from the cache.
  const chargedName = (result: FormulaOperand): FormulaOperand => {
    if (result.type === 'range' || result.type === 'coord') {
      spendMadeText(textLength(result.value));
    }
    return result;
  };
  const boundedName = (result: FormulaOperand): FormulaOperand =>
    result.type === 'range' && !rangeIsAllowed(formula, result.value)
      ? limitError('e#NUM!')
      : chargedName(result);
  formula.LookupName = (sheet, name, isEnd) => {
    if (nameDepth >= MAX_FORMULA_NAME_DEPTH) return limitError('e#NAME?');
    const walk = sheet as {
      checknamecirc?: unknown;
      names: Record<string, { definition?: unknown } | undefined>;
    };
    const entry = walk.names[name.toUpperCase()];
    const definition = entry?.definition;
    if (typeof definition !== 'string' || definition.charAt(0) !== '=') {
      if (!referenceFits(definition)) return limitError('e#NUM!');
      return boundedName(originalLookupName.call(formula, sheet, name, isEnd));
    }
    if (nameBudget === null) {
      return withBudgets(() => formula.LookupName(sheet, name, isEnd));
    }

    const outermost = nameValues === null;
    const values = (nameValues ??= new Map());
    const startsWalk = walk.checknamecirc === undefined;
    nameDepth += 1;
    try {
      // Callers mutate the operand they get back; hand out and keep copies.
      const known = values.get(entry);
      if (known) {
        // Reusing a value skips its evaluation, yet the caller may still
        // work on the whole text.
        spendTextSteps(known.value);
        return known.type === 'range' && !referenceFits(known.value)
          ? limitError('e#NUM!')
          : chargedName({ ...known });
      }
      if (nameBudget !== null) {
        if (overBudget(definition.length, nameBudget)) return limitError('e#NUM!');
        nameBudget -= definition.length;
      }
      const result = boundedName(
        originalLookupName.call(formula, sheet, name, isEnd),
      );
      // A circular reference stores its error here first; the evaluation it
      // interrupted then replaces that with the name's own result.
      values.set(entry, { ...result });
      return result;
    } catch (error) {
      if (startsWalk) delete walk.checknamecirc;
      throw error;
    } finally {
      nameDepth -= 1;
      if (outermost) nameValues = null;
    }
  };

  // Upstream restarts at the range origin for every item, making an N-cell
  // aggregate O(N²), and it scans the range text and looks its sheet up again
  // for each of them. Decode a range when its first cell is taken, then
  // address the cells that follow directly.
  const rangeWalks = new WeakMap<FormulaStack, RangeWalk>();
  const stepThroughWalk = (
    operand: FormulaStack,
    walk: RangeWalk,
    sheetSuffix: string,
  ): FormulaOperand => {
    if (rangeStepBudget !== null) {
      if (overBudget(1, rangeStepBudget)) return limitError('e#NUM!');
      rangeStepBudget -= 1;
    }
    const { range } = walk;
    const columns = range.c2 - range.c1 + 1;
    const row = range.r1 + Math.floor(walk.offset / columns);
    const column = range.c1 + (walk.offset % columns);
    walk.offset += 1;
    walk.rest = null;
    if (walk.offset < rangeCells(range)) {
      walk.rest = { type: 'range', value: `${walk.prefix}${walk.offset}` };
      operand.push(walk.rest);
    }
    return {
      type: 'coord',
      value: `${host.crToCoord?.(column, row) ?? `${column}:${row}`}${sheetSuffix}`,
    };
  };

  formula.StepThroughRangeDown = (operand, rangeValue) => {
    spendReferenceChars(rangeValue);
    const range = decodedRange(formula, rangeValue);
    if (!range) return limitError('e#REF!');
    if (!rectangleIsAllowed(range)) return limitError('e#NUM!');

    const firstPipe = rangeValue.indexOf('|');
    const secondPipe = rangeValue.indexOf('|', firstPipe + 1);
    const rawSequence = Number(rangeValue.slice(secondPipe + 1));
    if (!Number.isFinite(rawSequence) || rawSequence < 0) {
      return limitError('e#NUM!');
    }
    const offset = Math.floor(rawSequence);
    if (offset >= range.cells) return undefined;

    const sheetSuffix = rangeValue.slice(range.start.length, firstPipe);
    const walk: RangeWalk = {
      range,
      prefix: rangeValue.slice(0, secondPipe + 1),
      sheetSuffix,
      sheet: sheetSuffix ? formula.FindInSheetCache(sheetSuffix.slice(1)) : null,
      offset,
      rest: null,
    };
    rangeWalks.set(operand, walk);
    return stepThroughWalk(operand, walk, sheetSuffix);
  };

  const chargedOperandValueAndType = formula.OperandValueAndType;
  formula.OperandValueAndType = (sheet, operand) => {
    const walk = rangeWalks.get(operand);
    if (!walk || walk.rest !== operand[operand.length - 1]) {
      return chargedOperandValueAndType(sheet, operand);
    }
    operand.pop();
    // Keep the suffix of a sheet that was not found: upstream reports it.
    const cell = stepThroughWalk(operand, walk, walk.sheet ? '' : walk.sheetSuffix);
    if (cell.type !== 'coord') return cell;
    operand.push(cell);
    return chargedOperandValueAndType(walk.sheet ?? sheet, operand);
  };

  const originalStringFunctions = formula.StringFunctions;
  const boundedStringFunctions: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    if (name !== 'FIND' && name !== 'REPT' && name !== 'SUBSTITUTE') {
      return originalStringFunctions.call(
        formula,
        name,
        operand,
        functionOperand,
        sheet,
      );
    }

    const expected = name === 'REPT' ? 2 : undefined;
    if (
      (expected !== undefined && functionOperand.length !== expected) ||
      (name === 'FIND' &&
        functionOperand.length !== 2 &&
        functionOperand.length !== 3) ||
      (name === 'SUBSTITUTE' &&
        functionOperand.length !== 3 &&
        functionOperand.length !== 4)
    ) {
      return originalStringFunctions.call(
        formula,
        name,
        operand,
        functionOperand,
        sheet,
      );
    }

    if (name === 'REPT') {
      const text = formula.OperandAsText(sheet, functionOperand);
      const countValue = formula.OperandAsNumber(sheet, functionOperand);
      if (text.type.startsWith('e')) {
        formula.PushOperand(operand, text.type, 0);
        return;
      }
      if (countValue.type.startsWith('e')) {
        formula.PushOperand(operand, countValue.type, 0);
        return;
      }
      const rawText = String(text.value);
      const rawCount = Number(countValue.value);
      if (rawCount < 0) {
        formula.PushOperand(operand, 'e#VALUE!', 'Negative count');
        return;
      }
      if (rawText.length === 0) {
        formula.PushOperand(operand, 't', '');
        return;
      }
      const count = Math.ceil(rawCount);
      const resultLength = rawText.length * count;
      if (
        !Number.isSafeInteger(count) ||
        count > Math.floor(MAX_FORMULA_TEXT_CHARS / rawText.length) ||
        overBudget(resultLength, textBudget)
      ) {
        formula.PushOperand(operand, 'e#VALUE!', 0);
        return;
      }
      formula.PushOperand(operand, 't', rawText.repeat(count));
      return;
    }

    if (name === 'FIND') {
      const needle = formula.OperandAsText(sheet, functionOperand);
      const haystack = formula.OperandAsText(sheet, functionOperand);
      const startValue =
        functionOperand.length === 1
          ? formula.OperandAsNumber(sheet, functionOperand)
          : null;
      for (const value of [needle, haystack, startValue]) {
        if (value?.type.startsWith('e')) {
          formula.PushOperand(operand, value.type, 0);
          return;
        }
      }
      const offset = startValue === null ? 0 : Number(startValue.value) - 1;
      if (offset < 0) {
        formula.PushOperand(operand, 'e#VALUE!', 'Start is before string');
        return;
      }
      const found = linearIndexOf(String(needle.value))(
        String(haystack.value),
        offset,
      );
      if (found < 0) {
        formula.PushOperand(operand, 'e#VALUE!', 'Not found');
        return;
      }
      formula.PushOperand(operand, 'n', found + 1);
      return;
    }

    const full = formula.OperandAsText(sheet, functionOperand);
    const oldValue = formula.OperandAsText(sheet, functionOperand);
    const replacementValue = formula.OperandAsText(sheet, functionOperand);
    const whichValue =
      functionOperand.length === 1
        ? formula.OperandAsNumber(sheet, functionOperand)
        : null;
    for (const value of [full, oldValue, replacementValue, whichValue]) {
      if (value?.type.startsWith('e')) {
        formula.PushOperand(operand, value.type, 0);
        return;
      }
    }

    const fullText = String(full.value);
    const oldText = String(oldValue.value);
    const replacement = String(replacementValue.value);
    const which = whichValue === null ? 0 : Number(whichValue.value);
    if (which <= 0 && whichValue !== null) {
      formula.PushOperand(operand, 'e#VALUE!', 'Non-positive instance number');
      return;
    }
    // The upstream loop never advances for an empty search string. Treat it
    // as a no-op, matching spreadsheet users' least-surprising expectation.
    if (oldText.length === 0) {
      const refused = overBudget(fullText.length, textBudget);
      formula.PushOperand(
        operand,
        refused ? 'e#VALUE!' : 't',
        refused ? 0 : fullText,
      );
      return;
    }

    const indexOfOldText = linearIndexOf(oldText);
    const positions: number[] = [];
    let occurrences = 0;
    let position = 0;
    let selectedPosition = -1;
    while (position <= fullText.length) {
      const found = indexOfOldText(fullText, position);
      if (found < 0) break;
      occurrences += 1;
      if (which === 0) {
        positions.push(found);
      } else if (occurrences === which) {
        selectedPosition = found;
        break;
      }
      position = found + oldText.length;
    }

    let resultLength = fullText.length;
    if (which === 0) {
      resultLength += occurrences * (replacement.length - oldText.length);
    } else if (selectedPosition >= 0) {
      resultLength += replacement.length - oldText.length;
    }
    if (
      !Number.isSafeInteger(resultLength) ||
      resultLength > MAX_FORMULA_TEXT_CHARS ||
      overBudget(resultLength, textBudget)
    ) {
      formula.PushOperand(operand, 'e#VALUE!', 0);
      return;
    }
    spendMadeText(resultLength); // Paid ahead of the build, not at the push.

    // Splice at the offsets found above instead of searching a second time
    // (`replaceAll` would repeat the worst case, and expands `$&` patterns
    // that the length check did not account for).
    let result = fullText;
    if (which === 0) {
      const parts: string[] = [];
      let start = 0;
      for (const found of positions) {
        parts.push(fullText.slice(start, found));
        start = found + oldText.length;
      }
      parts.push(fullText.slice(start));
      result = parts.join(replacement);
    } else if (selectedPosition >= 0) {
      result =
        fullText.slice(0, selectedPosition) +
        replacement +
        fullText.slice(selectedPosition + oldText.length);
    }
    originalPushOperand.call(formula, operand, 't', result);
  };
  formula.StringFunctions = boundedStringFunctions;
  replaceHandler(
    formula,
    ['FIND', 'REPT', 'SUBSTITUTE'],
    originalStringFunctions,
    boundedStringFunctions,
  );

  const originalSeriesFunctions = formula.SeriesFunctions;
  const boundedSeriesFunctions: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    if (name !== 'CONCAT' && name !== 'CONCATENATE') {
      return originalSeriesFunctions.call(
        formula,
        name,
        operand,
        functionOperand,
        sheet,
      );
    }
    let result = '';
    while (functionOperand.length > 0) {
      const value = formula.OperandValueAndType(sheet, functionOperand);
      const kind = value.type.charAt(0);
      const action = concatKernel.concat_action(
        value.type === 'array', value.type === 'lambda', kind === 'b', kind === 'e',
      );
      switch (action.$) {
        case 'Expand': {
          // Charge the read before expanding. The next operand is popped from
          // the end, so push in reverse row-major order, as SeriesFunctions does.
          const array = formula.SpendArray(value.value);
          for (let row = array.rows - 1; row >= 0; row--) {
            for (let col = array.cols - 1; col >= 0; col--) {
              const cell = array.cells[row]![col]!;
              functionOperand.push({ type: cell.type, value: cell.value });
            }
          }
          continue;
        }
        case 'Skip':
          continue;
        case 'Reject':
          formula.PushOperand(operand, 'e#VALUE!', 0);
          return;
        case 'Append':
          break;
        default:
          throw new Error('Unknown CONCAT action');
      }
      const next = String(value.value);
      if (
        next.length > MAX_FORMULA_TEXT_CHARS - result.length ||
        overBudget(result.length + next.length, textBudget)
      ) {
        formula.PushOperand(operand, 'e#VALUE!', 0);
        return;
      }
      result += next;
    }
    formula.PushOperand(operand, 't', result);
  };
  formula.SeriesFunctions = boundedSeriesFunctions;
  replaceHandler(
    formula,
    ['CONCAT', 'CONCATENATE'],
    originalSeriesFunctions,
    boundedSeriesFunctions,
  );

  // Upstream reads every criteria operand once per sum-range cell, including
  // operands that ran out before the sum range did. Settle spent operands
  // once so cells x criteria cannot bypass range step limits.
  const originalSumifsFunction = formula.SumifsFunction;
  const boundedSumifsFunction: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    const sumRange = formula.TopOfStackValueAndType(sheet, functionOperand);
    if (sumRange.type !== 'coord' && sumRange.type !== 'range') {
      formula.FunctionArgsError(name, operand);
      return 0;
    }
    let pairs: { cells: FormulaStack; criteria: unknown }[] = [];
    while (functionOperand.length > 0) {
      const range = formula.TopOfStackValueAndType(sheet, functionOperand);
      const criteria = formula.OperandAsText(sheet, functionOperand);
      if (range.type !== 'coord' && range.type !== 'range') {
        formula.FunctionArgsError(name, operand);
        return 0;
      }
      pairs.push({
        cells: [range],
        criteria: criteria.type.charAt(0) === 'e' ? null : criteria.value,
      });
    }

    const sumCells: FormulaStack = [sumRange];
    let sum = 0;
    let resultType = '';
    while (sumCells.length > 0) {
      const value = formula.OperandValueAndType(sheet, sumCells);
      let matches = true;
      let spent = false;
      for (const { cells, criteria } of pairs) {
        const candidate = formula.OperandValueAndType(sheet, cells);
        if (cells.length === 0) spent = true;
        if (
          matches &&
          !formula.TestCriteria(candidate.value, candidate.type, criteria)
        ) {
          matches = false;
        }
      }
      if (matches) {
        const kind = value.type.charAt(0);
        if (kind === 'n') {
          sum += Number(value.value);
          resultType = formula.LookupResultType(
            value.type,
            resultType || value.type,
            formula.TypeLookupTable.plus,
          );
        } else if (kind === 'e' && resultType.charAt(0) !== 'e') {
          resultType = value.type;
        }
      }
      if (!spent) continue;

      const live: typeof pairs = [];
      let unmatchable = false;
      for (const pair of pairs) {
        if (pair.cells.length > 0) {
          live.push(pair);
          continue;
        }
        const empty = formula.OperandValueAndType(sheet, pair.cells);
        if (!formula.TestCriteria(empty.value, empty.type, pair.criteria)) {
          unmatchable = true;
          break;
        }
      }
      if (unmatchable) break;
      pairs = live;
    }
    formula.PushOperand(operand, resultType || 'n', sum);
  };
  formula.SumifsFunction = boundedSumifsFunction;
  replaceHandler(
    formula,
    ['SUMIFS'],
    originalSumifsFunction,
    boundedSumifsFunction,
  );

  const originalMath2Functions = formula.Math2Functions;
  const boundedMath2Functions: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    if (name !== 'TRUNC') {
      return originalMath2Functions.call(
        formula,
        name,
        operand,
        functionOperand,
        sheet,
      );
    }
    const number = formula.OperandAsNumber(sheet, functionOperand);
    const precisionValue = formula.OperandAsNumber(sheet, functionOperand);
    const result: FormulaOperand = {
      type: formula.LookupResultType(
        number.type,
        precisionValue.type,
        formula.TypeLookupTable.twoargnumeric,
      ),
      value: 0,
    };
    if (result.type === 'n') {
      const precision = Number(precisionValue.value);
      const value = Number(number.value);
      if (!Number.isFinite(precision)) {
        result.type = 'e#NUM!';
      } else if (precision >= 0) {
        const digits = Math.floor(precision);
        result.value =
          digits > 308
            ? value
            : Math.floor(Math.abs(value) * 10 ** digits) / 10 ** digits;
      } else {
        const digits = Math.floor(-precision);
        result.value =
          digits > 308
            ? 0
            : Math.floor(Math.abs(value) / 10 ** digits) * 10 ** digits;
      }
      if (value < 0) result.value = -Number(result.value);
    }
    operand.push(result);
    return null;
  };
  formula.Math2Functions = boundedMath2Functions;
  replaceHandler(
    formula,
    ['TRUNC'],
    originalMath2Functions,
    boundedMath2Functions,
  );

  const originalRoundFunction = formula.RoundFunction;
  const boundedRoundFunction: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    const value = formula.OperandValueAndType(sheet, functionOperand);
    const resultType = formula.LookupResultType(
      value.type,
      value.type,
      formula.TypeLookupTable.oneargnumeric,
    );
    let precisionValue: FormulaOperand;
    if (functionOperand.length === 1) {
      precisionValue = formula.OperandValueAndType(sheet, functionOperand);
      if (precisionValue.type.charAt(0) !== 'n') {
        return formula.FunctionSpecificError(
          name,
          operand,
          'e#NUM!',
          host.Constants?.s_sheetfuncroundsecondarg ?? 'Invalid precision',
        );
      }
    } else if (functionOperand.length !== 0) {
      return formula.FunctionArgsError(name, operand);
    } else {
      precisionValue = { value: 0, type: 'n' };
    }

    let result: unknown = 0;
    if (resultType === 'n') {
      const precision = Number(precisionValue.value);
      const number = Number(value.value);
      if (!Number.isFinite(precision)) {
        formula.PushOperand(operand, 'e#NUM!', 0);
        return;
      }
      if (precision === 0) {
        result = Math.round(number);
      } else if (precision > 0) {
        const digits = Math.floor(precision);
        result =
          digits > 308
            ? number
            : Math.round(number * 10 ** digits) / 10 ** digits;
      } else {
        const digits = Math.floor(-precision);
        result =
          digits > 308
            ? 0
            : Math.round(number / 10 ** digits) * 10 ** digits;
      }
    }
    formula.PushOperand(operand, resultType, result);
  };
  formula.RoundFunction = boundedRoundFunction;
  replaceHandler(
    formula,
    ['ROUND'],
    originalRoundFunction,
    boundedRoundFunction,
  );

  const originalDdbFunction = formula.DDBFunction;
  const boundedDdbFunction: FormulaFunction = (
    name,
    operand,
    functionOperand,
    sheet,
  ) => {
    const cost = formula.OperandAsNumber(sheet, functionOperand);
    const salvage = formula.OperandAsNumber(sheet, functionOperand);
    const lifetime = formula.OperandAsNumber(sheet, functionOperand);
    const period = formula.OperandAsNumber(sheet, functionOperand);
    for (const value of [cost, salvage, lifetime, period]) {
      if (formula.CheckForErrorValue(operand, value)) return;
    }
    if (Number(lifetime.value) < 1) {
      return formula.FunctionSpecificError(
        name,
        operand,
        'e#NUM!',
        host.Constants?.s_sheetfuncddblife ?? 'Invalid lifetime',
      );
    }
    const method =
      functionOperand.length > 0
        ? formula.OperandAsNumber(sheet, functionOperand)
        : { value: 2, type: 'n' };
    if (functionOperand.length !== 0) {
      return formula.FunctionArgsError(name, operand);
    }
    if (formula.CheckForErrorValue(operand, method)) return;

    const iterations = Math.max(
      0,
      Math.floor(Math.min(Number(period.value), Number(lifetime.value))),
    );
    if (
      !Number.isSafeInteger(iterations) ||
      iterations > MAX_FORMULA_ITERATIONS ||
      overBudget(iterations, iterationBudget)
    ) {
      formula.PushOperand(operand, 'e#NUM!', 0);
      return;
    }
    if (iterationBudget !== null) iterationBudget -= iterations;
    let depreciation = 0;
    let accumulated = 0;
    for (let index = 1; index <= iterations; index += 1) {
      depreciation =
        (Number(cost.value) - accumulated) *
        (Number(method.value) / Number(lifetime.value));
      if (
        Number(cost.value) - accumulated - depreciation <
        Number(salvage.value)
      ) {
        depreciation =
          Number(cost.value) - accumulated - Number(salvage.value);
      }
      accumulated += depreciation;
    }
    formula.PushOperand(operand, 'n$', depreciation);
  };
  formula.DDBFunction = boundedDdbFunction;
  replaceHandler(
    formula,
    ['DDB'],
    originalDdbFunction,
    boundedDdbFunction,
  );

  // Upstream's RATE and IRR iterate for as many as `maxloop` rounds on every
  // call, even when their operands cost nothing to read. Price each call as
  // a whole search, in range steps: the iteration budget fits only 100 RATEs.
  for (const [name, solver, maxloop] of [
    ['RATE', formula.InterestFunctions, 100],
    ['IRR', formula.IRRFunction, 20],
  ] as const) {
    replaceHandler(formula, [name], solver, (...args) => {
      spendRangeSteps(maxloop / FORMULA_SOLVER_ROUNDS_PER_RANGE_STEP);
      return solver.apply(formula, args);
    });
  }

  // The patched engine matches wildcard criteria in at most text length
  // times criteria length steps; both are room data, so charge that work to
  // the recalculation. Past the budget a value no longer meets the criteria.
  const originalWildcardMatch = formula.WildcardMatch;
  formula.WildcardMatch = (text, pattern) => {
    const steps = (text.length + 1) * (pattern.length + 1);
    if (
      steps > MAX_FORMULA_RECALC_MATCH_STEPS ||
      overBudget(steps, matchBudget)
    ) {
      return false;
    }
    if (matchBudget !== null) matchBudget -= steps;
    return originalWildcardMatch.call(formula, text, pattern);
  };

  // Validation and formatting call the evaluator separately for each cell.
  // Charge their array work across calls as well as within each invocation.
  const spendArray = formula.SpendArraySteps;
  if (spendArray) {
    formula.SpendArraySteps = (steps) => {
      if (budgetIsShared && !recalcInProgress()) spendRangeSteps(steps);
      spendArray.call(formula, steps);
    };
  }

  // A static HTML export may evaluate the same conditional formula once per
  // displayed cell. Keep one budget across the render, including duplicate
  // counts from ranges that the evaluator never sees.
  const matches = host.CondFmtRuleMatches;
  if (matches) {
    host.ChargeFormatCells = (cells) => {
      if (rangeStepBudget === null) return;
      if (overBudget(cells, rangeStepBudget)) throw new FormatLimitError();
      rangeStepBudget -= cells;
    };
    host.CondFmtRuleMatches = (sheet, rule, cell, coord) => {
      if (!budgetIsShared) return matches.call(host, sheet, rule, cell, coord);
      const chars = textLength(rule.formula);
      if (overBudget(chars, nameBudget)) throw new FormatLimitError();
      nameBudget! -= chars;
      budgetRefused = false;
      const matched = matches.call(host, sheet, rule, cell, coord);
      if (budgetRefused) throw new FormatLimitError();
      return matched;
    };
  }

  // Commands check a proposed value against its cell's validation rule before
  // any recalculation starts, once per cell they write. Charge those checks
  // to the budgets too: a command batch shares one set, and a check outside a
  // batch (the page's editor) gets its own.
  const validation = host.DataValidation;
  if (!validation) return;

  // A command can trigger multiple independent passes before RecalcSheet.
  // Their local budgets alone would start afresh on every refresh.
  host.ChargeRecordSteps = (steps) => {
    if (!budgetIsShared || recalcInProgress() || rangeStepBudget === null) return;
    if (overBudget(steps, rangeStepBudget)) throw new CommandWorkLimitError(LIMIT_ERROR);
    rangeStepBudget -= steps;
  };

  const originalDecodeRule = validation.DecodeRule;
  validation.DecodeRule = (encoded) => {
    if (budgetIsShared) {
      try {
        spendTextSteps(encoded);
      } catch {
        throw new CommandWorkLimitError(LIMIT_ERROR);
      }
    }
    return originalDecodeRule.call(validation, encoded);
  };

  // A list rule walks its source range without the formula evaluator.
  const originalResolveListValues = validation.ResolveListValues;
  validation.ResolveListValues = (sheet, rule) => {
    const parseRange = host.ParseRange!;
    host.ParseRange = (text) => {
      const range = parseRange.call(host, text);
      const columns = Math.max(0, range.cr2.col - range.cr1.col + 1);
      const rows = Math.max(0, range.cr2.row - range.cr1.row + 1);
      if (columns * rows > MAX_FORMULA_RANGE_CELLS) {
        return { cr1: range.cr1, cr2: { row: 0, col: 0 } };
      }
      spendRangeSteps(columns * rows);
      return range;
    };
    try {
      const values = originalResolveListValues.call(validation, sheet, rule);
      // The rule's own values were charged when it was decoded.
      if (values !== rule.values) values.forEach(spendTextSteps);
      return values;
    } finally {
      host.ParseRange = parseRange;
    }
  };

  const originalEvaluateRule = validation.EvaluateRule;
  validation.EvaluateRule = (sheet, rule, raw) =>
    withRecalcBudget(false, null, 1, () => {
      budgetRefused = false;
      let outcome = 'reject';
      try {
        spendTextSteps(raw);
        // Every check parses the rule's formulas again, like a formula name.
        const formulaChars =
          textLength(rule.formula) +
          textLength(rule.bound1) +
          textLength(rule.bound2);
        if (overBudget(formulaChars, nameBudget)) throw rangeBudgetExhausted;
        nameBudget! -= formulaChars;
        outcome = originalEvaluateRule.call(validation, sheet, rule, raw);
      } catch (error) {
        if (error !== rangeBudgetExhausted && error !== rangeRefused) throw error;
      }
      if (!budgetRefused) return outcome;
      if (budgetIsShared) throw new CommandWorkLimitError(LIMIT_ERROR);
      return 'reject';
    });
}
