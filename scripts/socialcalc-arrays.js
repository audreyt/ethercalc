// not Bend: match upstream JS evaluation frames and connect their existing budget hooks.
// Dynamic arrays, spills and lambdas, new in SocialCalc 3.3.
//
// Upstream caps the size of one array, but a few characters of formula can
// build, copy or walk arrays any number of times, and a lambda that calls
// itself twice doubles its work at each of 200 levels. Every pass of a
// recalculation therefore gets one step budget, kept on its RecalcData; an
// evaluation outside a recalculation (validation, conditional formats) gets
// its own. A formula that outruns it becomes #NUM!, or #SPILL! if only its
// output does not fit.
//
// All charges go through `Formula.SpendArraySteps(steps)`, so a host can wrap
// that one function to draw on a wider budget as well.

// One pass: a five-operator MAP over the largest spill (100,000 cells) fits.
const MAX_ARRAY_STEPS = 2_500_000;
// Cells all spills of one pass may add: the worker's largest new sheet.
const MAX_SPILLED_CELLS = 200_000;
// One array: the largest range formula-limits.ts lets a formula read.
const MAX_ARRAY_CELLS = 200_000;
// Visiting a cell for its text or its position is cheaper than evaluating one.
const TEXT_CHARS_PER_STEP = 64;
const CELLS_SCANNED_PER_STEP = 8;

const ARRAY_BUDGET = `  FormulaMut.ArrayLimit = new Error('Formula exceeds resource limits');
  FormulaMut.arraywork = null;
  FormulaMut.SpendArraySteps = function (steps) {
    var work = FormulaMut.arraywork;
    if (!work) return;
    if (!(steps <= work.arraysteps)) throw FormulaMut.ArrayLimit;
    work.arraysteps -= steps;
  };
  FormulaMut.SpendArraySize = function (rows, cols) {
    if (!(rows * cols <= ${MAX_ARRAY_CELLS})) throw FormulaMut.ArrayLimit;
    FormulaMut.SpendArraySteps(rows * cols);
  };
  FormulaMut.SpendArray = function (array) {
    FormulaMut.SpendArraySize(array.rows, array.cols);
    var chars = 0;
    for (var r = 0; r < array.rows; r++)
      for (var c = 0; c < array.cols; c++) {
        var value = array.cells[r][c].value;
        if (typeof value === 'string') chars += value.length;
      }
    FormulaMut.SpendArraySteps(Math.floor(chars / ${TEXT_CHARS_PER_STEP}));
    return array;
  };
  FormulaMut.evaluate_parsed_formula = function (parseinfo, sheet, allowrangereturn) {
    var scf = SocialCalc.Formula;
    if (scf.arraywork) return scf.EvaluateParsedFormula(parseinfo, sheet, allowrangereturn);
    scf.arraywork = { arraysteps: ${MAX_ARRAY_STEPS} };
    try {
      return scf.EvaluateParsedFormula(parseinfo, sheet, allowrangereturn);
    } catch (e) {
      if (e !== scf.ArrayLimit) throw e;
      delete sheet.checknamecirc;
      return { value: 0, type: 'e#NUM!', error: e.message };
    } finally {
      scf.arraywork = null;
    }
  };
  FormulaMut.EvaluateParsedFormula = function (parseinfo, sheet, allowrangereturn) {`;

/** Applies to 3.4 sources already patched with contained recalculation errors. */
export function patchArrays(source, { replaceOnce, replaceInSection, replaceEvery }) {
  // Every `set` checks its target against spills and pivots by visiting the
  // whole sheet. A lone cell can only match its own key, unless a save spelled
  // the column in lower case; wider ranges keep the scan, whose order decides
  // which error is reported.
  let result = replaceOnce(
    source,
    '  SC.PrepareSpillMutation = function (sheet, ranges, blockAnchors) {',
    `  SC.SpillMutationCells = function (sheet, ranges) {
    var cr1 = ranges[0] && ranges[0].cr1,
      cr2 = ranges[0] && ranges[0].cr2;
    if (
      ranges.length !== 1 ||
      cr1.col !== cr2.col ||
      cr1.row !== cr2.row ||
      !(cr1.col >= 1 && cr1.col <= 702 && cr1.row >= 1 && cr1.row <= 1e15)
    )
      return sheet.cells;
    var coord = SocialCalc.crToCoord(cr1.col, cr1.row),
      last = coord.search(/[0-9]/) - 1,
      lower = coord.toLowerCase(),
      found = Object.create(null);
    if (
      sheet.cells[lower] ||
      (last && sheet.cells[coord.charAt(0) + lower.slice(1)]) ||
      (last && sheet.cells[lower.charAt(0) + coord.slice(1)])
    )
      return sheet.cells;
    if (sheet.cells[coord]) found[coord] = sheet.cells[coord];
    return found;
  };
  SC.PrepareSpillMutation = function (sheet, ranges, blockAnchors) {`,
    'spill mutation cells',
  );
  result = replaceInSection(
    result,
    'SC.PrepareSpillMutation = function',
    'SC.MaterializeSpill = function',
    '    for (coord in sheet.cells) {\n      cell = sheet.cells[coord];',
    '    var scanned = SC.SpillMutationCells(sheet, parsed);\n    for (coord in scanned) {\n      cell = scanned[coord];',
    'spill mutation scan',
  );

  // A saved anchor states its own size, and clearing it visits that many
  // coordinates. A real spill saved all its children, so together the anchors
  // cannot claim more cells than the sheet has.
  const sanitize = ['SC.SanitizeSpills = function', 'SC.RowEffectivelyHidden = function'];
  result = replaceInSection(
    result,
    ...sanitize,
    '    var valid = {};\n',
    '    var valid = {},\n      unclaimed = Object.keys(sheet.cells).length;\n',
    'saved spill total',
  );
  result = replaceInSection(
    result,
    ...sanitize,
    '      if (ok) valid[key] = true;\n      else {',
    `      if (ok) {
        unclaimed -= cell.spillrows * cell.spillcols - 1;
        ok = unclaimed >= 0;
        if (!ok) unclaimed += cell.spillrows * cell.spillcols - 1;
      }
      if (ok) valid[key] = true;
      else {`,
    'saved spill size',
  );

  // Placing a spill visits every cell of the sheet, checks each of its own
  // values and writes it to a cell that every later save repeats. A lambda can return an array, a range or another lambda per element;
  // such operand kinds must not become the value type of a cell.
  const spill = ['SC.MaterializeSpill = function', 'SC.Sheet = function'];
  result = replaceInSection(
    result,
    ...spill,
    "            return v && typeof v.type === 'string' && 'value' in v;",
    `            return (
              v &&
              typeof v.type === 'string' &&
              !/^(?:array|coord|lambda|name|range|start)$/.test(v.type) &&
              'value' in v
            );`,
    'spilled value type',
  );
  result = replaceInSection(
    result,
    ...spill,
    '    var oldrows = anchor.spillrows || 0,',
    `    var scf = SocialCalc.Formula;
    scf.arraywork = sheet.recalcdata || null;
    try {
      scf.SpendArraySteps(
        (scf.arraywork ? Math.ceil(scf.arraywork.celllist.length / ${CELLS_SCANNED_PER_STEP}) : 0) +
          2 * av.rows * av.cols,
      );
      if (scf.arraywork) {
        if (av.rows * av.cols - 1 > scf.arraywork.spillcells) throw scf.ArrayLimit;
        scf.arraywork.spillcells -= av.rows * av.cols - 1;
      }
    } catch {
      SC.ClearSpill(sheet, anchor);
      return null;
    } finally {
      scf.arraywork = null;
    }
    var oldrows = anchor.spillrows || 0,`,
    'spill budget',
  );

  result = replaceInSection(
    result,
    'SC.RecalcData = function',
    'SC.RecalcCheckInfo = function',
    '    this.count = 0;\n',
    `    this.count = 0;\n    this.arraysteps = ${MAX_ARRAY_STEPS};\n    this.spillcells = ${MAX_SPILLED_CELLS};\n`,
    'recalc array budget',
  );
  result = replaceInSection(
    result,
    'SC.RecalcTimerRoutine = function',
    'SC.RecalcCheckCell = function',
    `      try {
        eresult = scf.evaluate_parsed_formula(cell.parseinfo, sheet, false);
      } catch (e) {
        delete sheet.checknamecirc;
        eresult = { value: 0, type: 'e#VALUE!', error: 'Formula failed' };
      }`,
    `      scf.arraywork = recalcdata;
      try {
        eresult = scf.evaluate_parsed_formula(cell.parseinfo, sheet, false);
      } catch (e) {
        delete sheet.checknamecirc;
        if (e === scf.ArrayLimit) {
          eresult = { value: 0, type: 'e#NUM!', error: e.message };
        } else {
          eresult = { value: 0, type: 'e#VALUE!', error: 'Formula failed' };
        }
      } finally {
        scf.arraywork = null;
      }`,
    'recalc array work',
  );
  result = replaceOnce(
    result,
    '  FormulaMut.evaluate_parsed_formula = function (parseinfo, sheet, allowrangereturn) {',
    ARRAY_BUDGET,
    'array budget',
  );

  // Only the upstream work sentinel maps to the array-limit diagnostic.
  // Keep the separate counter, unwinding and real numeric overflow unchanged.
  result = replaceInSection(
    result,
    'function withLambdaBudget(',
    'FormulaMut.evaluate_parsed_formula = function',
    '        error: SocialCalc.Constants.s_calcerrnumericoverflow,',
    '        error: SocialCalc.Formula.ArrayLimit.message,',
    'lambda work diagnostic',
  );

  // Lambda bodies, LET values and lazy IF branches are all evaluated here, and
  // each name in them is looked up through every frame of the scope.
  result = replaceInSection(
    result,
    'FormulaMut.EvaluateFormulaTokens = function',
    'FormulaMut.InvokeLambda = function',
    '    var previousScope = sheet.formulaScope;\n',
    '    scf.SpendArraySteps(1 + Math.ceil(tokens.length * (1 + scope.length / 8)));\n    var previousScope = sheet.formulaScope;\n',
    'lambda budget',
  );

  // Array functions take their inputs through MaterializeArray. Reading
  // existing cells with GetAssuredCell charges formula-limits.ts' range and
  // text budgets as well; blank cells must not be created by a read.
  const materialize = ['FormulaMut.MaterializeArray = function', 'FormulaMut.CompareTypedCells = function'];
  result = replaceInSection(
    result,
    ...materialize,
    "    if (value.type == 'array') return value.value;",
    "    if (value.type == 'array') return FormulaMut.SpendArray(value.value);",
    'array operand budget',
  );
  result = replaceInSection(
    result,
    ...materialize,
    '    var cells = [];\n',
    '    FormulaMut.SpendArraySize(info.nrows, info.ncols);\n    var cells = [];\n',
    'array range budget',
  );
  result = replaceInSection(
    result,
    ...materialize,
    '        var cell = info.sheetdata.cells[SocialCalc.crToCoord(info.col1num + c, info.row1num + r)];\n',
    `        var coord = SocialCalc.crToCoord(info.col1num + c, info.row1num + r);
        var cell = info.sheetdata.cells[coord] && info.sheetdata.GetAssuredCell(coord);
`,
    'array range read',
  );
  result = replaceInSection(
    result,
    'FormulaMut.SeriesFunctions = function',
    "FormulaMut.FunctionList['",
    '        var arr = value1.value;\n',
    '        var arr = scf.SpendArray(value1.value);\n',
    'series array budget',
  );

  // New in 3.4: an operator over a range or an array computes every cell before
  // anything takes the result, so charge the size of the result first.
  for (const [start, end, size, label] of [
    ['function evaluateRangePair(', 'function toArrayOperand(', 'rows, cols', 'range operator size'],
    ['function evaluateArrayUnary(', 'function evalArrayBinaryCell(', 'arr.rows, arr.cols', 'array sign size'],
    ['function evaluateArrayBinary(', 'FormulaMut.EvaluatePolish = function', 'outR, outC', 'array operator size'],
  ]) {
    result = replaceInSection(
      result,
      start,
      end,
      '    const cells = [];\n',
      `    F.SpendArraySize(${size});\n    const cells = [];\n`,
      label,
    );
  }

  // Outputs that can be larger than the inputs.
  for (const [original, charge, label] of [
    ['      var makeCells = [];\n', '      scf.SpendArraySize(rowCount, colCount);\n', 'MAKEARRAY size'],
    [
      '      var chosenCells = [];\n',
      '      scf.SpendArraySize(picked.length, chooseByCol ? array.rows : array.cols);\n',
      'CHOOSE size',
    ],
    [
      '    var cells = pieces.map(function (p) {\n',
      '    scf.SpendArraySize(1, pieces.length);\n',
      'SPLIT size',
    ],
    [
      '    var cells = grid.map(function (row) {\n',
      '    scf.SpendArraySize(grid.length, maxCols);\n',
      'TEXTSPLIT size',
    ],
    [
      '    var rows = array.cells.map(function (row, index) {\n',
      '    scf.SpendArraySteps(array.rows * sortKeys.length);\n',
      'SORT keys',
    ],
  ]) {
    result = replaceOnce(result, original, charge + original, label);
  }
  result = replaceInSection(
    result,
    'FormulaMut.ArrayShapeFunctions = function',
    "if (fname == 'SEQUENCE') {",
    '    var pushArray = function (value) {\n',
    '    var pushArray = function (value) {\n      scf.SpendArraySize(value.rows, value.cols);\n',
    'array shape size',
  );

  // Appending row by row copies everything collected so far for each row.
  return replaceEvery(
    result,
    /\.cells\.reduce\(function \(acc, row\) \{\s*return acc\.concat\(row\);\s*\}, \[\]\)/g,
    '.cells.flat()',
    5,
    'array flattening',
  );
}
