// Guards for the AutoFilter and pivot records SocialCalc 3.3 added to a save.
// Both arrive as room data: a record may be malformed, name `__proto__`, or
// declare a range far larger than the sheet it sits in.

// Host policy, as in packages/socialcalc-headless/src/formula-limits.ts: the
// last row, the cells one range may cover, and the steps one pass may take.
const MAX_SOURCE_ROW = 100000;
const MAX_SOURCE_CELLS = 200000;
const MAX_PASS_STEPS = 1000000;
const MAX_CRITERION_CHARS = 255;
// Every pivot also scans the populated cells for collisions, which costs about
// an eighth of a step per cell.
const COLLISION_CELLS_PER_STEP = 8;

const FILTER_HELPERS = `  SC.RecordRange = function (range) {
    if (!/^\\$?[A-Z]{1,2}\\$?[1-9][0-9]{0,5}(?::\\$?[A-Z]{1,2}\\$?[1-9][0-9]{0,5})?$/i.test(range)) {
      return null;
    }
    var parsed = SocialCalc.ParseRange(range);
    return parsed.cr1.col <= parsed.cr2.col &&
      parsed.cr1.row <= parsed.cr2.row &&
      parsed.cr2.row <= ${MAX_SOURCE_ROW}
      ? parsed
      : null;
  };
  SC.DecodeAutoFilterCriterion = function (offset, encoded) {
    var criterion;
    var isTest = function (op) {
      return !op || typeof op == 'number' || (typeof op == 'string' && op.length <= ${MAX_CRITERION_CHARS});
    };
    if (!/^[0-9]{1,3}$/.test(offset) || offset - 0 >= 702) return null;
    try {
      criterion = JSON.parse(SocialCalc.decodeFromSave(encoded));
    } catch {
      return null;
    }
    return criterion &&
      typeof criterion == 'object' &&
      !Array.isArray(criterion) &&
      (!criterion.values || Array.isArray(criterion.values)) &&
      isTest(criterion.op) &&
      isTest(criterion.op2)
      ? criterion
      : null;
  };
`;

const PIVOT_HELPERS = `  SC.Pivot.IsAnchor = function (coord) {
    return (
      /^[A-Z]{1,2}[1-9][0-9]{0,4}$/.test(coord) &&
      SocialCalc.coordToCr(coord).row <= SC.Pivot.MAX_ROW
    );
  };
  SC.Pivot.NewBudget = function (sheet) {
    return {
      steps: ${MAX_PASS_STEPS},
      scan: Math.ceil(Object.keys(sheet.cells).length / ${COLLISION_CELLS_PER_STEP}),
    };
  };
  SC.Pivot.ChargeSource = function (definition, budget) {
    var range = SocialCalc.ParseRange(definition.source);
    var reads =
      definition.rowFields.length +
      definition.colFields.length +
      definition.valueFields.length +
      (definition.filters || []).length;
    var steps = (range.cr2.row - range.cr1.row) * reads + budget.scan;
    if (steps > budget.steps) return false;
    if (SC.ChargeRecordSteps) SC.ChargeRecordSteps(steps);
    budget.steps -= steps;
    return true;
  };
`;

function guardMaps(source, { replaceOnce, replaceInSection }) {
  let result = replaceOnce(
    source,
    '    sheet.autofilters = {};\n    sheet.tables = {};\n',
    '    sheet.autofilters = Object.create(null);\n    sheet.tables = Object.create(null);\n    sheet.pivots = Object.create(null);\n',
    'filter, table and pivot storage',
  );
  for (const name of ['shiftedPivotsIns', 'shiftedPivotsDel']) {
    result = replaceOnce(
      result,
      `          var ${name} = {};`,
      `          var ${name} = Object.create(null);`,
      'shifted pivot storage',
    );
  }
  result = replaceInSection(
    result,
    'SC.CollectAutoFilterColumnValues = function',
    'SC.AdjustAutoFilterRangesForStructuralEdit = function',
    '    var seen = {};',
    '    var seen = Object.create(null);',
    'filter column values',
  );
  result = replaceInSection(
    result,
    'SC.BuildAutoFilterDropdownHtml = function',
    'SC.ShowAutoFilterDropdown = function',
    '    var checked = {};',
    '    var checked = Object.create(null);\n    var selected = existing && new Set(existing);',
    'filter dropdown state',
  );
  result = replaceInSection(
    result,
    'SC.BuildAutoFilterDropdownHtml = function',
    'SC.ShowAutoFilterDropdown = function',
    'existing ? existing.indexOf(values[vi]) != -1 : true;',
    'selected ? selected.has(values[vi]) : true;',
    'filter dropdown selection',
  );
  return replaceInSection(
    result,
    'SC.Pivot.BuildTable = function',
    'SC.Pivot.ColumnHeaderLabel = function',
    '    var headerCol = {};\n    var usedNames = {};',
    '    var headerCol = Object.create(null);\n    var usedNames = Object.create(null);',
    'pivot field storage',
  );
}

function guardFilters(source, { replaceOnce, replaceInSection }) {
  let result = replaceInSection(
    source,
    'SC.ParseSheetSave = function',
    'SC.CellFromStringParts = function',
    `          if (sheetobj.autofilters[SocialCalc.decodeFromSave(parts[1])]) {
            sheetobj.autofilters[SocialCalc.decodeFromSave(parts[1])].criteria[parts[2] - 0] =
              JSON.parse(SocialCalc.decodeFromSave(parts[3]));
          }`,
    `          var savedFilter = sheetobj.autofilters[SocialCalc.decodeFromSave(parts[1])];
          var savedCriterion = SocialCalc.DecodeAutoFilterCriterion(parts[2], parts[3]);
          if (savedFilter && savedCriterion) savedFilter.criteria[parts[2] - 0] = savedCriterion;`,
    'saved filter criterion',
  );
  result = replaceOnce(
    result,
    `            try {
              sheet.autofilters[name].criteria[afOffset] = JSON.parse(
                SocialCalc.decodeFromSave(rest),
              );
            } catch {
              errortext = scc.s_escUnknownSheetCmd + cmdstr;
              break;
            }`,
    `            var afCriterion = SocialCalc.DecodeAutoFilterCriterion(colnext, rest);
            if (!afCriterion) {
              errortext = scc.s_escUnknownSheetCmd + cmdstr;
              break;
            }
            sheet.autofilters[name].criteria[afOffset] = afCriterion;`,
    'filter criterion command',
  );
  // A selection may list as many values as the column has rows.
  result = replaceOnce(
    result,
    '  SC.AutoFilterCellFailsCriterion = function (sheet, criterion, cr) {',
    `${FILTER_HELPERS}  SC.AutoFilterCellFailsCriterion = function (sheet, criterion, cr, selected) {`,
    'filter record helpers',
  );
  result = replaceInSection(
    result,
    'SC.AutoFilterCellFailsCriterion = function',
    'SC.RecomputeAutoFilter = function',
    `      var found = false;
      for (var i = 0; i < criterion.values.length; i++) {
        if (criterion.values[i] === displaytext) {
          found = true;
          break;
        }
      }
      if (!found) return true;`,
    '      if (!(selected || new Set(criterion.values)).has(displaytext)) return true;',
    'filter selection',
  );
  // A filter whose range is invalid or does not fit what is left of the pass
  // hides nothing. Its record is kept, so a later edit can bring it back.
  const recompute = [
    'SC.RecomputeAutoFilter = function',
    'SC.CollectAutoFilterColumnValues = function',
  ];
  result = replaceInSection(
    result,
    ...recompute,
    `SC.RecomputeAutoFilter = function (sheet, filterId) {
    var def = sheet.autofilters[filterId];
    if (!def) return;
    var prange = SocialCalc.ParseRange(def.range);
    var cr1 = prange.cr1,
      cr2 = prange.cr2;
    var headerRow = cr1.row;
    var lastRow = cr2.row;`,
    `SC.RecomputeAutoFilter = function (sheet, filterId, budget = ${MAX_PASS_STEPS}) {
    var def = sheet.autofilters[filterId];
    if (!def) return 0;
    var prange = SocialCalc.RecordRange(def.range);
    var offsets = Object.keys(def.criteria);
    var steps = prange ? (prange.cr2.row - prange.cr1.row) * Math.max(offsets.length, 1) : 0;
    if (!prange || steps > budget) {
      prange = SocialCalc.ParseRange('A1');
      steps = 0;
    }
    if (SC.ChargeRecordSteps) SC.ChargeRecordSteps(steps);
    var cr1 = prange.cr1,
      cr2 = prange.cr2;
    var headerRow = cr1.row;
    var lastRow = cr2.row;
    var selections = {};
    offsets.forEach(function (key) {
      if (def.criteria[key].values) selections[key] = new Set(def.criteria[key].values);
    });`,
    'filter walk',
  );
  result = replaceInSection(
    result,
    ...recompute,
    'SocialCalc.AutoFilterCellFailsCriterion(sheet, def.criteria[offsetKey], cr)',
    'SocialCalc.AutoFilterCellFailsCriterion(sheet, def.criteria[offsetKey], cr, selections[offsetKey])',
    'filter walk selection',
  );
  result = replaceInSection(
    result,
    ...recompute,
    '    def.ownedRows = newOwnedRows;\n',
    '    def.ownedRows = newOwnedRows;\n    return steps;\n',
    'filter walk steps',
  );
  result = replaceInSection(
    result,
    ...recompute,
    `    for (var id in sheet.autofilters) {
      SocialCalc.RecomputeAutoFilter(sheet, id);
    }`,
    `    var budget = ${MAX_PASS_STEPS};
    for (var id in sheet.autofilters) {
      budget -= SocialCalc.RecomputeAutoFilter(sheet, id, budget);
    }`,
    'filter pass',
  );
  return replaceInSection(
    result,
    'SC.CollectAutoFilterColumnValues = function',
    'SC.AdjustAutoFilterRangesForStructuralEdit = function',
    '    var prange = SocialCalc.ParseRange(def.range);\n',
    '    var prange = SocialCalc.RecordRange(def.range);\n    if (!prange) return [];\n',
    'filter dropdown walk',
  );
}

function guardPivotRecords(source, { replaceOnce, replaceInSection }) {
  let result = replaceInSection(
    source,
    'SC.ParseSheetSave = function',
    'SC.CellFromStringParts = function',
    `          sheetobj.pivots = sheetobj.pivots || {};
          sheetobj.pivots[parts[1]] = JSON.parse(SocialCalc.decodeFromSave(parts[2]));`,
    `          if (!SocialCalc.Pivot.IsAnchor(parts[1])) break;
          try {
            sheetobj.pivots[parts[1]] = JSON.parse(SocialCalc.decodeFromSave(parts[2]));
          } catch {
            // Skip only this record: the lines after it are still good.
          }`,
    'saved pivot',
  );
  result = replaceInSection(
    result,
    "      case 'definepivot':",
    "      case 'deletepivot':",
    `        cr1 = SocialCalc.coordToCr(what);
        if (!(cr1.col >= 1 && cr1.row >= 1)) {`,
    '        if (!SocialCalc.Pivot.IsAnchor(what)) {',
    'pivot command anchor',
  );
  result = replaceOnce(
    result,
    '  SC.Pivot.ValidateDefinition = function (definition) {',
    `${PIVOT_HELPERS}  SC.Pivot.ValidateDefinition = function (definition) {`,
    'pivot record helpers',
  );
  const validate = ['SC.Pivot.ValidateDefinition = function', 'SC.Pivot.IntersectMembers = function'];
  result = replaceInSection(
    result,
    ...validate,
    '    var r = SocialCalc.ParseRange(definition.source);\n',
    `    var r = SocialCalc.RecordRange(definition.source);
    if (!r) return 'Invalid pivot source range';
    if ((r.cr2.col - r.cr1.col + 1) * (r.cr2.row - r.cr1.row + 1) > ${MAX_SOURCE_CELLS})
      return 'Pivot source exceeds ${MAX_SOURCE_CELLS} cells';
`,
    'pivot source range',
  );
  result = replaceInSection(
    result,
    ...validate,
    '!SC.Pivot.VALID_AGG[vf.agg]',
    "typeof vf.agg !== 'string' || !Object.prototype.hasOwnProperty.call(SC.Pivot.VALID_AGG, vf.agg)",
    'pivot aggregation',
  );
  // A saved anchor states how many cells its output covers, and clearing or
  // refreshing the pivot visits all of them. Real outputs never overlap, so
  // together they cannot cover more cells than the sheet holds.
  return replaceInSection(
    result,
    'SC.Pivot.SanitizePivots = function',
    'sheet.renderneeded = true;',
    '    var key;\n',
    `    var key;
    var unclaimed = Object.keys(sheet.cells).length;
    for (key in sheet.cells) {
      var output = sheet.cells[key];
      if (output.pivotrows == null && output.pivotcols == null) continue;
      var outputAt = SocialCalc.coordToCr(key);
      if (
        valid[key] &&
        output.pivotrows * output.pivotcols <= unclaimed &&
        SC.Pivot.PlanPivotStatus(
          outputAt.col,
          outputAt.row,
          output.pivotrows,
          output.pivotcols,
          SC.Pivot.MAX_COL,
          SC.Pivot.MAX_ROW,
          SC.Pivot.MAX_CELLS,
        ) === 0
      ) {
        unclaimed -= output.pivotrows * output.pivotcols;
      } else {
        delete output.pivotrows;
        delete output.pivotcols;
      }
    }
`,
    'saved pivot output',
  );
}

function boundPivotWork(source, { replaceOnce, replaceInSection }) {
  const build = ['SC.Pivot.BuildTable = function', 'SC.Pivot.ColumnHeaderLabel = function'];
  let result = replaceInSection(
    source,
    ...build,
    '    var filters = definition.filters || [];\n',
    `    var filters = definition.filters || [];
    var filterValues = filters.map(function (f) {
      return new Set(f.values);
    });
`,
    'pivot filter values',
  );
  result = replaceInSection(
    result,
    ...build,
    'if (filters[i].values.indexOf(gk.label) < 0) included = false;',
    'if (!filterValues[i].has(gk.label)) included = false;',
    'pivot filter match',
  );
  // Upstream intersects each output row with every column group, and copies
  // the running outer group for each row group: both quadratic in the source.
  const render = ['SC.Pivot.RenderGrid = function', 'SC.Pivot.RefreshPivot = function'];
  result = replaceInSection(
    result,
    ...render,
    `    var emitDataRow = function (labelCells, members) {
      var out = labelCells.slice();
`,
    `    var memberColGroup = [];
    colGroups.forEach(function (group, index) {
      group.members.forEach(function (member) {
        memberColGroup[member] = index;
      });
    });
    var emitDataRow = function (labelCells, members) {
      var out = labelCells.slice();
      var scopedMembers = colGroups.map(function () {
        return [];
      });
      members.forEach(function (member) {
        scopedMembers[memberColGroup[member]].push(member);
      });
`,
    'pivot column scoping',
  );
  result = replaceInSection(
    result,
    ...render,
    'SC.Pivot.IntersectMembers(members, colGroups[cg].members)',
    'scopedMembers[cg]',
    'pivot scoped members',
  );
  result = replaceInSection(
    result,
    ...render,
    '      outerMembers = outerMembers.concat(group.members);\n',
    `      if (showSubtotals) {
        group.members.forEach(function (member) {
          outerMembers.push(member);
        });
      }
`,
    'pivot subtotal members',
  );
  const refresh = ['SC.Pivot.RefreshPivot = function', 'SC.Pivot.RefreshAllPivots = function'];
  result = replaceOnce(
    result,
    'SC.Pivot.RefreshPivot = function (sheet, anchor) {',
    'SC.Pivot.RefreshPivot = function (sheet, anchor, budget = SC.Pivot.NewBudget(sheet)) {',
    'pivot refresh budget',
  );
  result = replaceInSection(
    result,
    ...refresh,
    '    if (verr) return fail(verr);\n',
    `    if (verr) return fail(verr);
    if (!SC.Pivot.ChargeSource(definition, budget))
      return fail('#PIVOT! (source exceeds resource limits)');
`,
    'pivot source charge',
  );
  // The header, row groups and column groups alone give the smallest possible
  // output. Check it before building a grid that could only be thrown away.
  result = replaceInSection(
    result,
    ...refresh,
    `    var rendered = SC.Pivot.RenderGrid(built, definition);
    var grid = rendered.grid;
    var rows = rendered.rows,
      cols = rendered.cols;
    var cr = SocialCalc.coordToCr(anchor);
`,
    `    var cr = SocialCalc.coordToCr(anchor);
    var minRows = built.rowGroups.length + 1;
    var minCols =
      Math.max(definition.rowFields.length, 1) +
      built.colGroups.length * definition.valueFields.length;
    if (
      SC.Pivot.PlanPivotStatus(
        cr.col,
        cr.row,
        minRows,
        minCols,
        SC.Pivot.MAX_COL,
        SC.Pivot.MAX_ROW,
        SC.Pivot.MAX_CELLS,
      ) !== 0
    )
      return fail('#PIVOT! (output does not fit: at least ' + minRows + 'x' + minCols + ')');
    var rendered = SC.Pivot.RenderGrid(built, definition);
    var grid = rendered.grid;
    var rows = rendered.rows,
      cols = rendered.cols;
`,
    'pivot output bound',
  );
  return replaceOnce(
    result,
    '    for (anchor in sheet.pivots) SC.Pivot.RefreshPivot(sheet, anchor);',
    `    var budget = SC.Pivot.NewBudget(sheet);
    for (anchor in sheet.pivots) SC.Pivot.RefreshPivot(sheet, anchor, budget);`,
    'pivot refresh pass',
  );
}

/** Apply to a SocialCalc 3.3 UMD, after the shared transforms. */
export function patchRecords(source, helpers) {
  return [guardMaps, guardFilters, guardPivotRecords, boundPivotWork].reduce(
    (result, guard) => guard(result, helpers),
    source,
  );
}
