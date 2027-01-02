// not Bend: splice the shared SocialCalc runtime into the browser and headless builds.
import { patchText } from './socialcalc-text.js';
import { patchRecords } from './socialcalc-records.js';
import { patchArrays } from './socialcalc-arrays.js';

function replaceOnce(source, original, replacement, label) {
  const first = source.indexOf(original);
  if (first < 0 || source.indexOf(original, first + original.length) >= 0) {
    throw new Error(`SocialCalc ${label} transform expected one match`);
  }
  return source.slice(0, first) + replacement + source.slice(first + original.length);
}

function replaceInSection(source, startMarker, endMarker, original, replacement, label) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  if (start < 0 || end < 0 || source.indexOf(startMarker, start + startMarker.length) >= 0) {
    throw new Error(`SocialCalc ${label} section changed`);
  }
  const section = source.slice(start, end);
  return source.slice(0, start) + replaceOnce(section, original, replacement, label) + source.slice(end);
}

function replaceEvery(source, pattern, replacement, expected, label) {
  if (typeof pattern === 'string') {
    const pieces = source.split(pattern);
    if (pieces.length !== expected + 1) {
      throw new Error(`SocialCalc ${label} transform expected ${expected} matches`);
    }
    return pieces.join(replacement);
  }
  if ((source.match(pattern) ?? []).length !== expected) {
    throw new Error(`SocialCalc ${label} transform expected ${expected} matches`);
  }
  return source.replace(pattern, replacement);
}

// Characters of number-format text whose parsed forms are kept at once, and the
// share each cached format is charged for its own records.
const MAX_PARSED_FORMAT_TEXT = 32768;
const PARSED_FORMAT_OVERHEAD = 32;
// Number formats longer than this are not applied; Excel has the same maximum.
const MAX_FORMAT_LENGTH = 255;

// Unescaped text between two save escapes is copied when it is no longer than this
// (a copy then costs no more than a reference), and copies are joined in batches of this size.
const MAX_COPIED_SAVE_TEXT = 24;
const MAX_PENDING_SAVE_PIECES = 4096;

// Rows above and columns left of a pane split are frozen: every render builds
// all of them, while the scrolling pane after the split is cut to the window.
const MAX_FROZEN_ROWS = 200;
const MAX_FROZEN_COLUMNS = 50;

// Longest value type (`ndt` is the longest real one), or widget name inside a
// type (`EMAILONEDITIF`), that is still tried as a key of a lookup table. The
// type is free text of any length, and from 16,384 characters on V8 derives a
// key's hash from its length only, so every lookup would compare the key with
// each interned string of that length.
const MAX_TYPE_KEY_TEXT = 32;

// Characters kept for a row height, a column width or a hide flag. A single
// stored value is shared by every row or column it was set or pasted on, and
// each of those compares, serializes or parses it over again.
const MAX_ROW_COLUMN_SETTING = 32;

// A cell's font is copied into the style of every cell rendered with it, and
// the default font reaches all of them, so a longer one is skipped as malformed.
const MAX_FONT_TEXT = 255;

// The scrolling pane normally ends with the window; usermaxrow may extend it, but
// only to this many rows. Hidden rows and columns are still built on every render,
// so both limits count them too.
const MAX_SCROLLING_ROWS = 1000;
const MAX_RENDERED_CELLS = 200000;

// The MIME boundary is chosen by whoever wrote the save, and each load escapes
// it and compiles it into a RegExp. SocialCalc emits 32 characters; RFC 2046 caps it at 70.
const MAX_SAVE_BOUNDARY_CHARS = 256;
// An Undo travels to the room as a single WebSocket frame, which may not pass
// `MAX_WS_FRAME_CHARS`; the room, user and auth fields beside the commands
// take a share of it.
const MAX_UNDO_FRAME = 1024 * 1024;
const UNDO_FRAME_ENVELOPE = 4096;
// An edit that covers more cells than this, or stretches a sheet past it, is one the
// server never stores. A copy only lives in the tab, so migrated rooms may copy more.
const MAX_EDIT_CELLS = 400000;
const MAX_COPY_CELLS = 4194304;

// rcColname() clamps every column number above ZZ (702) back to ZZ, so a scan
// that steps past hidden columns must stop there or it never ends once ZZ is hidden.
const HIDDEN_COLUMN_SCAN =
  /while \(\s*([\w.]+\.colattribs\.hide)\[\s*(\w+\.rcColname)\(([^()]+)\)\s*\]\s*==\s*'yes'\s*\) \{/g;

// A form widget's HTML is filled in a single pass so placeholder-like values
// are not rescanned and replacement patterns (`$&`, `` $` ``, `$'`) are verbatim.
// A cell argument is only looked up, never stored: a reference may carry any
// number of row digits, and whole-sheet commands parse every stored cell name.
const WIDGET_TEMPLATE_FILL = `        var checkedValue = html_display_value == 0 ? '' : 'checked';
        cell_html = cell_html.replace(/<%=checked%>/g, checkedValue);
        cell_html = cell_html.replace(/<%=formated_value%>/g, html_formated_value);
        cell_html = cell_html.replace(/<%=display_value%>/g, html_display_value);
        var parameterValue;
        if (parameters) {
          for (var index = 0; index < parameters.length; index++) {
            if (parameters[index].type == 'coord') {
              parameterValue = sheetobj.GetAssuredCell(parameters[index].value).datavalue;
            } else {
              parameterValue = parameters[index].value;
            }
            var paramRegExp = new RegExp('<%=parameter' + index + '_value%>', 'g');
            cell_html = cell_html.replace(paramRegExp, parameterValue);
          }
          if (parameters.html) {
            for (var htmlIndex = 0; htmlIndex < parameters.html.length; htmlIndex++) {
              var paramRegExp = new RegExp('<%=html' + htmlIndex + '_value%>', 'g');
              cell_html = cell_html.replace(paramRegExp, parameters.html[htmlIndex]);
            }
          }
          if (parameters.css) {
            cell_html = cell_html.replace(/^(<\\w+)(\\W)/, "$1 style='" + parameters.css + "'$2");
          }
        }
        return cell_html.replace(/<%=cell_reference%>/g, cr);
`;
const WIDGET_TEMPLATE_FILL_ONCE = `        var widgetValues = {
          checked: html_display_value == 0 ? '' : 'checked',
          formated_value: html_formated_value,
          display_value: html_display_value,
          cell_reference: cr,
        };
        var parameterValue;
        if (parameters) {
          for (var index = 0; index < parameters.length; index++) {
            if (parameters[index].type == 'coord') {
              var parameterCell = sheetobj.cells[SocialCalc.Formula.PlainCoord(parameters[index].value)];
              parameterValue = parameterCell ? parameterCell.datavalue : '';
            } else {
              parameterValue = parameters[index].value;
            }
            widgetValues['parameter' + index + '_value'] = parameterValue;
          }
          if (parameters.html) {
            for (var htmlIndex = 0; htmlIndex < parameters.html.length; htmlIndex++) {
              widgetValues['html' + htmlIndex + '_value'] = parameters.html[htmlIndex];
            }
          }
          if (parameters.css) {
            widgetValues.css = parameters.css;
            cell_html = cell_html.replace(/^(<\\w+)(\\W)/, "$1 style='<%=css%>'$2");
          }
        }
        return cell_html.replace(/<%=(\\w+)%>/g, function (placeholder, name) {
          return Object.prototype.hasOwnProperty.call(widgetValues, name)
            ? widgetValues[name]
            : placeholder;
        });
`;

export function patchSocialCalc(source) {
  let result = replaceOnce(
    source,
    '    sheet.cells = {};',
    '    sheet.cells = Object.create(null);',
    'cell storage',
  );
  // Missing save fields (`cell:A1:t`, `font:1`) split as `undefined`; normalize to ''.
  result = replaceInSection(
    result,
    'SC.decodeFromSave = function',
    'SC.decodeFromAjax = function',
    "    if (typeof s != 'string') return s;",
    "    if (s === undefined) return '';\n    if (typeof s != 'string') return s;",
    'missing saved field',
  );
  result = replaceInSection(
    result,
    'SC.ParseSheetSave = function',
    'SC.CellFromStringParts = function',
    '          sheetobj.fonts[parts[1] - 0] = parts[2];\n          sheetobj.fonthash[parts[2]] = parts[1] - 0;',
    "          sheetobj.fonts[parts[1] - 0] = parts[2] || '';\n          sheetobj.fonthash[parts[2] || ''] = parts[1] - 0;",
    'missing saved font',
  );
  // From 13 characters on, V8 hands out a substring as a view that keeps the
  // whole string it was cut from alive. A single field stored in a cell would
  // so pin the save it came from (a sibling's, the clipboard's, a sorted
  // cell's record) long after its release. Prepending a character and slicing
  // it off again gives each field a buffer of its own.
  result = replaceOnce(
    result,
    '  SC.ParseSheetSave = function (savedsheet, sheetobj) {',
    `  SC.SplitSaveFields = function (line) {
    return line.split(':').map(function (field) {
      return (' ' + field).slice(1);
    });
  };
  SC.ParseSheetSave = function (savedsheet, sheetobj) {`,
    'saved field storage',
  );
  result = replaceInSection(
    result,
    'SC.ParseSheetSave = function',
    'SC.CellFromStringParts = function',
    "      parts = line.split(':');",
    '      parts = SocialCalc.SplitSaveFields(line);',
    'saved line fields',
  );
  result = replaceOnce(
    result,
    "sortcells[sortedcr].split(':')",
    'SocialCalc.SplitSaveFields(sortcells[sortedcr])',
    'sorted cell fields',
  );
  // SocialCalc writes each style table as records 1..N in order: reject gaps,
  // and records for slot 0 or NaN, which is where an unstyled cell looks.
  for (const [record, table] of [
    ['layout', 'layouts'],
    ['font', 'fonts'],
    ['color', 'colors'],
    ['border', 'borderstyles'],
    ['cellformat', 'cellformats'],
    ['valueformat', 'valueformats'],
  ]) {
    result = replaceInSection(
      result,
      'SC.ParseSheetSave = function',
      'SC.CellFromStringParts = function',
      `\n        case '${record}':\n`,
      `\n        case '${record}':\n          if (!/^[1-9][0-9]*$/.test(parts[1])) break;\n          if (parts[1] - 0 > (sheetobj.${table}.length || 1)) break;\n`,
      `saved ${record} index`,
    );
  }
  // Skip row and column settings that are too long, at every place one is stored.
  for (const record of ['col', 'row']) {
    result = replaceInSection(
      result,
      'SC.ParseSheetSave = function',
      'SC.CellFromStringParts = function',
      `\n        case '${record}':\n`,
      `\n        case '${record}':\n          if (parts.some((part) => part.length > ${MAX_ROW_COLUMN_SETTING})) break;\n`,
      `saved ${record} setting`,
    );
  }
  result = replaceOnce(
    result,
    "                attribs.defaultcolwidth = parts[j++] + '';",
    `                v = parts[j++] + '';\n                if (v.length <= ${MAX_ROW_COLUMN_SETTING}) attribs.defaultcolwidth = v;`,
    'saved default column width',
  );
  for (const [branch, indent] of [
    ["case 'defaultcolwidth':\n", '              '],
    ['} else if (/^[a-z]{1,2}(:[a-z]{1,2})?$/i.test(what)) {\n', '          '],
    ['} else if (/^\\d+(:\\d+)?$/i.test(what)) {\n', '          '],
  ]) {
    result = replaceOnce(
      result,
      branch,
      `${branch}${indent}if (rest.length > ${MAX_ROW_COLUMN_SETTING}) break;\n`,
      'set row or column setting',
    );
  }
  // The cursor and the last pane are moved to a user maximum, and panes are
  // scanned one step at a time: only a whole column or row of the grid counts
  // as a maximum, and any other value means the sheet has none.
  result = replaceOnce(
    result,
    '  SC.ParseSheetSave = function',
    `  SC.UserMaximum = function (setting, value) {
    var limit = setting == 'usermaxcol' ? 702 : 1048576;
    return Number.isInteger(value) && value > 0 && value <= limit ? value : 0;
  };
  SC.ParseSheetSave = function`,
    'user maximum policy',
  );
  for (const setting of ['usermaxcol', 'usermaxrow']) {
    result = replaceOnce(
      result,
      `attribs.${setting} = parts[j++] - 0;`,
      `attribs.${setting} = SocialCalc.UserMaximum(t, parts[j++] - 0);`,
      `saved ${setting}`,
    );
  }
  result = replaceOnce(
    result,
    'attribs[attrib] = num > 0 ? num : 0;',
    'attribs[attrib] = SocialCalc.UserMaximum(attrib, num);',
    'set user maximum',
  );
  result = replaceOnce(
    result,
    "        case 'cell':\n          cell = sheetobj.GetAssuredCell(parts[1]);",
    "        case 'cell':\n          if (!/^[A-Za-z]+[1-9][0-9]*$/.test(parts[1] || '')) break;\n          cell = sheetobj.GetAssuredCell(parts[1]);",
    'saved cell parsing',
  );
  result = replaceOnce(
    result,
    "        case 'ecell':\n          editor.ecell = TableEditorSC.coordToCr(parts[1]);",
    "        case 'ecell':\n          if (!TableEditorSC.IsSavedEditorCoord(parts[1], 1, 1048576, 1, 702)) parts[1] = 'A1';\n          editor.ecell = TableEditorSC.coordToCr(parts[1]);",
    'saved cursor parsing',
  );
  // The range budget is spent per cell read. A criteria range that is only a header
  // lets no database row match, so its rows would be walked unread and unbilled.
  result = replaceOnce(
    result,
    '    for (i = 1; i < dbinfo.nrows; i++) {',
    '    for (i = 1; i < dbinfo.nrows && criteriainfo.nrows > 1; i++) {',
    'database rows without criteria',
  );
  result = replaceOnce(
    result,
    '    return this.cells[coord] || this.AddCell(new SocialCalc.Cell(coord));',
    "    if (!/^[A-Za-z]+[1-9][0-9]*$/.test(coord)) throw new Error('Invalid cell coordinate');\n    return Object.prototype.hasOwnProperty.call(this.cells, coord)\n      ? this.cells[coord]\n      : this.AddCell(new SocialCalc.Cell(coord));",
    'cell lookup',
  );
  // A command line or a saved edit section picks the callback to run by name.
  // With no prototype, `valueOf` or `__proto__` is one more unregistered name.
  for (const table of ['CmdExtensionCallbacks', 'SettingsCallbacks']) {
    result = replaceOnce(
      result,
      `    this.${table} = {};`,
      `    this.${table} = Object.create(null);`,
      `${table} storage`,
    );
  }
  // Action formulas file themselves under their trigger cell: keep ioEventTree
  // prototype-free and coordinate-keyed, and guard PlainCoord against numbers.
  result = replaceOnce(
    result,
    '    sheet.ioEventTree = {};',
    '    sheet.ioEventTree = Object.create(null);',
    'trigger cell storage',
  );
  for (const [original, replacement, label] of [
    [
      "    if (typeof sheet.ioEventTree === 'undefined') sheet.ioEventTree = {};",
      "    if (typeof sheet.ioEventTree === 'undefined') sheet.ioEventTree = Object.create(null);",
      'trigger cell storage fallback',
    ],
    [
      "        if (typeof list[index] === 'undefined') list[index] = {};",
      "        if (typeof list[index] === 'undefined') list[index] = Object.create(null);",
      'trigger cell actions',
    ],
    [
      "      var triggerTimeCellId =\n        typeof operand[0].value === 'string' ? SocialCalc.Formula.PlainCoord(operand[0].value) : '';",
      "      var triggerTimeCellId =\n        operand[0].type == 'coord' || operand[0].type == 'range'\n          ? SocialCalc.Formula.PlainCoord(operand[0].value)\n          : '';",
      'time trigger coordinate',
    ],
    // Text can hide under a number type: keep finite numbers only, and store
    // the list on every evaluation so a formula that is gone stops being listed.
    [
      "      if (\n        typeof sheet.ioTimeTriggerList[coord] === 'undefined' ||\n        SocialCalc.Formula.ArrayValuesEqual(\n          sheet.ioTimeTriggerList[coord],\n          currentTriggerTimeList,\n        ) == false\n      ) {\n        sheet.ioTimeTriggerList[coord] = currentTriggerTimeList;",
      "      currentTriggerTimeList = currentTriggerTimeList.filter(Number.isFinite);\n      var scheduledTimeList = sheet.ioTimeTriggerList[coord];\n      sheet.ioTimeTriggerList[coord] = currentTriggerTimeList;\n      if (\n        typeof scheduledTimeList === 'undefined' ||\n        SocialCalc.Formula.ArrayValuesEqual(scheduledTimeList, currentTriggerTimeList) == false\n      ) {",
      'time trigger list',
    ],
    [
      '        PushTriggerCord(sheet.ioEventTree, triggerCellId, coord);',
      '        if (/^[A-Za-z]+[1-9][0-9]*$/.test(triggerCellId))\n          PushTriggerCord(sheet.ioEventTree, triggerCellId, coord);',
      'trigger cell coordinate',
    ],
  ]) {
    result = replaceInSection(
      result,
      'FormulaMut.StoreIoEventFormula = function',
      'FormulaMut.Clone = function',
      original,
      replacement,
      label,
    );
  }
  // An action formula takes its trigger's value straight from the sheet, so no
  // operand reader sees it: bill the text before it is split, compared or
  // converted to a number.
  result = replaceOnce(
    result,
    '        result = cell.datavalue;\n',
    '        if (SocialCalc.ChargeTextRead) SocialCalc.ChargeTextRead(cell.datavalue);\n        result = cell.datavalue;\n',
    'trigger cell read',
  );
  result = replaceOnce(
    result,
    '        currentTriggerTimeList.push(operand[0].value);\n      }\n',
    '        currentTriggerTimeList.push(operand[0].value);\n      }\n      if (SocialCalc.ChargeTextRead) currentTriggerTimeList.forEach(SocialCalc.ChargeTextRead);\n',
    'trigger time read',
  );
  // A cell's value type must never be an evaluator operand kind or contain
  // record/line separators (`:`, CR, LF).
  result = replaceOnce(
    result,
    '  SC.CellFromStringParts = function (sheet, cell, parts, j) {',
    `  SC.SafeValueType = function (type) {
    if (!type) return '';
    return /^(?:coord|range|name|start)$/.test(type) || /[:\\r\\n]/.test(type)
      ? 'e#VALUE!'
      : type;
  };
  SC.CellFromStringParts = function (sheet, cell, parts, j) {`,
    'value type policy',
  );
  for (const tag of ['vt', 'vtf', 'vtc']) {
    result = replaceOnce(
      result,
      `        case '${tag}':\n          v = parts[j++];`,
      `        case '${tag}':\n          v = SocialCalc.SafeValueType(parts[j++] || '');`,
      'saved cell value type',
    );
  }
  // 3.3 also branches on 'text' to validate a proposed value. Only the
  // assignment branch parses the value type into pos, not dvPos.
  for (const [attrib, end] of [
    ['text', "} else if (attrib == 'formula') {"],
    ['constant', "} else if (attrib == 'empty') {"],
  ]) {
    result = replaceInSection(
      result,
      `} else if (attrib == '${attrib}') {\n                pos = rest.indexOf(' ');`,
      end,
      '                cell.valuetype = rest.substring(0, pos);',
      '                cell.valuetype = SocialCalc.SafeValueType(rest.substring(0, pos));',
      'set cell value type',
    );
  }
  // Under a numeric value type a cell holds a number; the save loader already
  // guarantees that. Readers do arithmetic on it cell by cell, whereas a fill
  // or paste gives every cell the same text at no cost. `set ... text` and
  // formula results were the last two writers able to leave text there.
  result = replaceInSection(
    result,
    'cell.datavalue = SocialCalc.decodeFromSave(rest.substring(pos + 1));',
    "} else if (attrib == 'formula') {",
    '                delete cell.displaystring;',
    `                if (cell.valuetype.charAt(0) == 'n') {
                  num = cell.datavalue - 0;
                  if (isFinite(num)) {
                    cell.datavalue = num;
                    cell.datatype = 'v';
                  } else {
                    cell.valuetype = scc.textdatadefaulttype;
                  }
                }
                delete cell.displaystring;`,
    'numeric text value',
  );
  result = replaceOnce(
    result,
    '      const numericIsNaN = isNaN(value);',
    '      value = value - 0;\n      const numericIsNaN = isNaN(value);',
    'numeric formula result',
  );
  // A constant cell can hold text too, so a fill series only steps from one
  // number to another.
  result = replaceOnce(
    result,
    '            if (valid_datatype(startcell.datatype) && valid_datatype(endcell.datatype)) {',
    `            if (
              valid_datatype(startcell.datatype) &&
              valid_datatype(endcell.datatype) &&
              startcell.valuetype.charAt(0) == 'n' &&
              endcell.valuetype.charAt(0) == 'n'
            ) {`,
    'fill series step',
  );
  result = replaceOnce(
    result,
    '              if (inc !== undefined) {',
    "              if (inc !== undefined && basecell.valuetype.charAt(0) == 'n') {",
    'fill series base',
  );
  // A `set` over a range reads its payload on the first cell and shares the result.
  for (const [original, replacement] of [
    [
      '                  value = SocialCalc.DetermineValueType(vrest);',
      '                  if (value === undefined) value = SocialCalc.DetermineValueType(vrest);',
    ],
    [
      '                cell.datavalue = SocialCalc.decodeFromSave(rest.substring(pos + 1));',
      '                if (value === undefined) value = SocialCalc.decodeFromSave(rest.substring(pos + 1));\n                cell.datavalue = value;',
    ],
    [
      "                  cell = new SocialCalc.Cell(cr);\n                  sheet.CellFromStringParts(cell, rest.split(':'), 1);\n                  sheet.cells[cr] = cell;",
      "                  if (!basecell) {\n                    basecell = new SocialCalc.Cell(cr);\n                    sheet.CellFromStringParts(basecell, rest.split(':'), 1);\n                  }\n                  sheet.cells[cr] = Object.assign(new SocialCalc.Cell(cr), basecell, { coord: cr });",
    ],
    [
      "                rest = rest.replace(/[^yY]/g, '').toLowerCase();\n                cell.mod = rest;",
      "                if (value === undefined) value = rest.replace(/[^yY]/g, '').toLowerCase();\n                cell.mod = value;",
    ],
    [
      '                cell.comment = SocialCalc.decodeFromSave(rest);',
      '                if (value === undefined) value = SocialCalc.decodeFromSave(rest);\n                cell.comment = value;',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, 'set payload');
  }
  result = replaceOnce(
    result,
    '          if (cols[i]) lastsortcol = i;',
    "          if (cols[i] && !/^[A-Za-z]{1,2}$/.test(cols[i])) throw new Error('Invalid sort column');\n          if (cols[i]) lastsortcol = i;",
    'sort key column',
  );
  result = replaceOnce(
    result,
    '          for (; value > 0; value--) {\n            f *= value;',
    '          for (; value > 0 && isFinite(f); value--) {\n            f *= value;',
    'factorial loop',
  );
  // A cell typed as a number can still carry a string (`set A1 text n ...`).
  // The recalc budgets pay for one read of it, so turn it into a number at that
  // read, like NPV, instead of on every pass of IRR's solver.
  result = replaceInSection(
    result,
    'FormulaMut.IRRFunction = function',
    "SocialCalc.Formula.FunctionList['IRR']",
    '        cashflows.push(value1.value);',
    '        cashflows.push(value1.value - 0);',
    'IRR cash flow',
  );
  result = replaceOnce(
    result,
    "        /(.+)\\*(.+)/,\n        '$1' + SocialCalc.Constants.defaultCellFontSize + '$2',",
    "        /^(.+)\\*(.+)/,\n        '$1' + SocialCalc.Constants.defaultCellFontSize + '$2',",
    'default font size',
  );
  result = replaceOnce(
    result,
    '              var matches = clipsheet.copiedfrom.match(/(.+):(.+)/);',
    '              var matches = clipsheet.copiedfrom.match(/^(.+):(.+)/);',
    'clipboard range',
  );
  result = replaceOnce(
    result,
    '    return SocialCalc.format_number_for_display(cell.datavalue, valuetype, valueformat);',
    `    SocialCalc.FormatNumber.plain_text = true;
    try {
      return SocialCalc.format_number_for_display(cell.datavalue, valuetype, valueformat);
    } finally {
      SocialCalc.FormatNumber.plain_text = false;
    }`,
    'plain text number export',
  );
  // RFC 4180: a field containing CR must be quoted. Upstream quotes on LF but
  // not CR, so a CR-bearing cell would leave the CSV export as a bare CR that
  // the Worker's parseCSV reads as a record terminator — one row per CR.
  result = replaceOnce(
    result,
    '          if (/[, \\n"]/.test(str)) {',
    '          if (/[, \\r\\n"]/.test(str)) {',
    'CSV export quoting',
  );
  result = replaceOnce(
    result,
    "        parameterValues[index] = [\n          String(sheet.GetAssuredCell(parameters[index].value).datavalue).replace(/ /g, '%20'),",
    "        var parameterCell = sheet.cells[scf.PlainCoord(parameters[index].value)];\n        parameterValues[index] = [\n          String(parameterCell ? parameterCell.datavalue : '').replace(/ /g, '%20'),",
    'e-mail cell argument',
  );
  // LEFT, MID and RIGHT slice by UTF-16 unit and can leave a lone surrogate, on
  // which encodeURI throws; a throw during a draw keeps the editor busy for good.
  // A lone unit is encoded as U+FFFD. No /u flag: engines disagree on what it pairs.
  result = replaceOnce(
    result,
    '  SC.format_text_for_display = function (',
    String.raw`  SC.EncodeCellUri = function (text) {
    try {
      return encodeURI(text);
    } catch {
      return encodeURI(
        text.replace(/[\ud800-\udbff][\udc00-\udfff]|[\ud800-\udfff]/g, function (units) {
          return units.length == 2 ? units : '\ufffd';
        }),
      );
    }
  };
  SC.format_text_for_display = function (`,
    'cell URI encoder',
  );
  result = replaceEvery(
    result,
    /= encodeURI\((displayvalue|parts\.url)\);/g,
    '= SocialCalc.EncodeCellUri($1);',
    5,
    'cell URI encoding',
  );
  // A cell's `ti…`/`ni…` value type is stored or inherited content, so it can
  // name a function or Object.prototype key with no template string to fill.
  result = replaceInSection(
    result,
    'SC.FormatValueForDisplay = function',
    'SC.format_text_for_display = function',
    '      if (formula_details) {',
    "      if (formula_details && typeof formula_details[5] == 'string') {",
    'widget template lookup',
  );
  result = replaceInSection(
    result,
    'SC.FormatValueForDisplay = function',
    'SC.format_text_for_display = function',
    "      return displayvalue;\n    }\n    if (valuetype == 't')",
    "      return SocialCalc.special_chars(String(displayvalue));\n    }\n    if (valuetype == 't')",
    'error display',
  );
  result = replaceInSection(
    result,
    'SC.FormatValueForDisplay = function',
    'SC.format_text_for_display = function',
    WIDGET_TEMPLATE_FILL,
    WIDGET_TEMPLATE_FILL_ONCE,
    'widget template',
  );
  result = replaceOnce(
    result,
    '      var formula_details = SocialCalc.Formula.FunctionList[formula_name];',
    `      var formula_details =\n        formula_name.length <= ${MAX_TYPE_KEY_TEXT} && SocialCalc.Formula.FunctionList[formula_name];`,
    'widget name',
  );
  result = replaceInSection(
    result,
    'TableEditorSC.EditorGetStatuslineString = function',
    'TableEditorSC.EditorMouseInfo = {',
    "      sstr += ' &nbsp; ' + scc.s_statusline_circref + circ + '</span>';",
    "      sstr += ' &nbsp; ' + scc.s_statusline_circref + SocialCalc.special_chars(circ) + '</span>';",
    'status display',
  );
  result = replaceInSection(
    result,
    'TableEditorSC.EditorGetStatuslineString = function',
    'TableEditorSC.EditorMouseInfo = {',
    "    sstr = (editor.ecell || {}).coord + ' &nbsp; ' + progress;",
    "    sstr = SocialCalc.special_chars(String((editor.ecell || {}).coord)) + ' &nbsp; ' + progress;",
    'status cursor display',
  );
  result = replaceOnce(
    result,
    '  SC.Lookup = function (value, list) {',
    `  SC.SafeFormatStyle = function (style) {
    var declarations = style.split(';').filter(Boolean);
    if (declarations.length === 0 || declarations.length > 4) return '';
    var safe = [];
    for (var i = 0; i < declarations.length; i++) {
      var match = /^([a-z-]+)\\s*:\\s*(\\S[^;]*)$/.exec(declarations[i].trim());
      if (!match) return '';
      var property = match[1].toLowerCase();
      var value = match[2].toLowerCase();
      var color = /^(?:#[0-9a-f]{3,8}|black|white|red|green|blue|yellow|gray|grey|silver|maroon|purple|fuchsia|lime|olive|navy|teal|aqua|transparent|rgb\\(\\s*[0-9]{1,3}\\s*,\\s*[0-9]{1,3}\\s*,\\s*[0-9]{1,3}\\s*\\))$/.test(value);
      if (!(
        ((property === 'color' || property === 'background-color') && color) ||
        (property === 'font-weight' && /^(?:normal|bold|[1-9]00)$/.test(value)) ||
        (property === 'font-style' && /^(?:normal|italic|oblique)$/.test(value)) ||
        (property === 'text-decoration' && /^(?:none|underline|line-through)$/.test(value)) ||
        (property === 'text-align' && /^(?:left|right|center|justify)$/.test(value))
      )) return '';
      safe.push(property + ':' + value);
    }
    return safe.join(';');
  };
  SC.Lookup = function (value, list) {`,
    'format style policy',
  );
  result = replaceOnce(
    result,
    '  SC.CoordInPane = function (',
    `  SC.SafeCellStyle = function (style) {
    var declarations = style.split(';');
    var safe = '';
    for (var i = 0; i < declarations.length; i++) {
      if (/^\\s*(?:padding|vertical-align|font-(?:style|weight|size|family)|color|background-color|text-align|border-(?:top|right|bottom|left))\\s*:[^{}\\\\]*$/i.test(declarations[i])) {
        safe += declarations[i] + ';';
      }
    }
    return safe;
  };
  SC.CoordInPane = function (`,
    'cell style policy',
  );
  result = replaceInSection(
    result,
    'SC.RenderCell = function',
    'SC.SafeCellStyle = function',
    '    if (cell.comment) {\n      result.title = cell.comment;',
    '    stylestr = SocialCalc.SafeCellStyle(stylestr);\n    if (cell.comment) {\n      result.title = cell.comment;',
    'cell style',
  );
  result = replaceInSection(
    result,
    'FormatNumberMut.formatNumberWithFormat = function',
    'FormatNumberMut.formatTextWithFormat = function',
    '        result += operandstr;',
    "        result += scfn.plain_text || operandstr === '&nbsp;' ? operandstr : SocialCalc.special_chars(operandstr);",
    'number format literal',
  );
  result = replaceInSection(
    result,
    'FormatNumberMut.formatNumberWithFormat = function',
    'FormatNumberMut.formatTextWithFormat = function',
    "        result += (operandstr === '$' ? currency_char : operandstr) || operandstr;",
    "        operandstr = String((operandstr === '$' ? currency_char : operandstr) || operandstr);\n        result += scfn.plain_text ? operandstr : SocialCalc.special_chars(operandstr);",
    'currency format',
  );
  for (const [start, end] of [
    ['FormatNumberMut.formatNumberWithFormat = function', 'FormatNumberMut.formatTextWithFormat = function'],
    ['FormatNumberMut.formatTextWithFormat = function', 'FormatNumberMut.parse_format_string = function'],
  ]) {
    result = replaceInSection(
      result,
      start,
      end,
      "      result = '<span style=\"' + textstyle + ';\">' + result + '</span>';",
      "      var safeStyle = SocialCalc.SafeFormatStyle(textstyle);\n      if (safeStyle) result = '<span style=\"' + safeStyle + ';\">' + result + '</span>';",
      'format style',
    );
  }
  result = replaceInSection(
    result,
    'FormatNumberMut.formatTextWithFormat = function',
    'FormatNumberMut.parse_format_string = function',
    '      return value;',
    '      return scfn.plain_text ? value : SocialCalc.special_chars(value);',
    'text format fallback',
  );
  result = replaceInSection(
    result,
    'FormatNumberMut.formatTextWithFormat = function',
    'FormatNumberMut.parse_format_string = function',
    '          result += value;',
    '          result += scfn.plain_text ? value : SocialCalc.special_chars(value);',
    'text format value',
  );
  result = replaceInSection(
    result,
    'FormatNumberMut.formatTextWithFormat = function',
    'FormatNumberMut.parse_format_string = function',
    "          result += operandstr.replace(/ /g, '&nbsp;');",
    "          result += operandstr === '&nbsp;' ? '&nbsp;' : (scfn.plain_text ? operandstr : SocialCalc.special_chars(operandstr)).replace(/ /g, '&nbsp;');",
    'text format literal',
  );
  // Let the headless HTML export limit see each placeholder a text-custom format fills in.
  result = replaceOnce(
    result,
    '        displayvalue = customTemplate.replace(/@(r|s|u)/g, function (a, c) {\n',
    '        displayvalue = customTemplate.replace(/@(r|s|u)/g, function (a, c) {\n          if (SocialCalc.ChargeDisplayText) SocialCalc.ChargeDisplayText(textval[c]);\n',
    'custom text placeholder',
  );
  // Stop hidden-column scans at ZZ (702) and prevent negative-column pane loops.
  result = replaceEvery(
    result,
    HIDDEN_COLUMN_SCAN,
    "while ($3 < 702 && $1[$2($3)] == 'yes') {",
    9,
    'hidden column scan',
  );
  result = replaceInSection(
    result,
    "      case 'pane':",
    "      case 'startcmdextension':",
    "while (col < 702 && editor.context.sheetobj.colattribs.hide[SocialCalc.rcColname(col)] == 'yes') {",
    "while (col > 0 && col < 702 && editor.context.sheetobj.colattribs.hide[SocialCalc.rcColname(col)] == 'yes') {",
    'pane hidden column lower bound',
  );
  // Column names stop at ZZ: crToCoord() answers ZZ for anything above 702 and
  // A for anything below 1. A sheet or pane that runs further therefore renders
  // that one cell again for each surplus column, so cap every width at 702.
  for (const [target, width] of [
    ['attribs.lastcol', 'parts[j++] - 0'],
    ['attribs.lastcol', 'cr1.col + numcols - 1'],
    ['attribs.lastcol', 'destcr.col + numcols - 1'],
  ]) {
    result = replaceOnce(
      result,
      ` ${target} = ${width};`,
      ` ${target} = Math.min(702, ${width});`,
      'last column',
    );
  }
  // A pane position that does not lie after the first row or column removes the
  // split, and on a sheet without one it must not create it: otherwise the frozen
  // pane would end before it starts. The position also stays on the grid.
  for (const [axis, maximum, limit] of [
    ['row', 1048576, MAX_FROZEN_ROWS],
    ['col', 702, MAX_FROZEN_COLUMNS],
  ]) {
    result = replaceOnce(
      result,
      `${axis} = parseInt(cmd.NextToken(), 10);`,
      `${axis} = Math.max(0, Math.min(parseInt(cmd.NextToken(), 10), ${maximum})) || 0;`,
      `${axis} pane position`,
    );
    result = replaceOnce(
      result,
      `      context.${axis}panes[plen - 1].first = context.sheetobj.attribs.usermax${axis};\n`,
      `      context.${axis}panes[plen - 1].first = context.sheetobj.attribs.usermax${axis};\n    context.${axis}panes[plen - 1].first = Math.min(context.${axis}panes[plen - 1].first, ${maximum});\n`,
      `${axis} pane scroll`,
    );
    result = replaceOnce(
      result,
      `          if (\n            (!${axis} || ${axis} <= editor.context.${axis}panes[0].first) &&\n            editor.context.${axis}panes.length > 1\n          ) {`,
      `          ${axis} = Math.min(${axis}, editor.context.${axis}panes[0].first + ${limit}, ${maximum});\n          if (!${axis} || ${axis} <= editor.context.${axis}panes[0].first) {`,
      `${axis} pane command`,
    );
  }
  // Every render builds all rows and columns of all panes, so the fit bounds the
  // edges it computes: no cursor position, run of hidden rows or columns,
  // usermaxrow/usermaxcol or PANEL reset may take them off the grid or past the limits.
  for (const [original, replacement] of [
    [
      '    for (colnum = context.colpanes[colpane].first; colnum <= 1e4; colnum++) {',
      `    context.colpanes[colpane].first = Math.min(Math.max(Math.floor(context.colpanes[colpane].first) || 1, 1), 702);
    for (colnum = context.colpanes[colpane].first; colnum < 702; colnum++) {`,
    ],
    [
      '.last = context.sheetobj.attribs.usermaxcol || colnum;',
      '.last = Math.min(context.sheetobj.attribs.usermaxcol || colnum, 702);',
    ],
    [
      '    var firstRow = context.rowpanes[0].first;',
      `    var frozen = context.rowpanes.length > 1 && context.rowpanes[0];
    var scrolling = context.rowpanes[context.rowpanes.length - 1];
    scrolling.first = Math.min(Math.max(Math.floor(scrolling.first) || 1, 1), 1048576);
    var firstRow = context.rowpanes[0].first;`,
    ],
    [
      '    context.rowpanes[0].first = firstRow;',
      `    context.rowpanes[0].first = firstRow;
    if (frozen) {
      frozen.last = Math.min(frozen.last, firstRow + ${MAX_FROZEN_ROWS - 1});
      frozen.first = Math.min(firstRow, frozen.last);
      scrolling.first = Math.max(scrolling.first, firstRow, frozen.last + 1);
    }`,
    ],
    [
      `    context.rowpanes[rowpane].last =
      context.sheetobj.attribs.usermaxrow ||
      context.rowpanes[rowpane].first + Math.floor(needed / context.pixelsPerRow) + 1;`,
      // A rendered row holds the columns of each pane plus one cell per pane (the
      // row header, then the divider); the table also has a sizing row, a header
      // row and a divider row besides the frozen ones.
      `    var rowcells = 0;
    for (colpane = 0; colpane < context.colpanes.length; colpane++) {
      rowcells += Math.max(context.colpanes[colpane].last - context.colpanes[colpane].first + 1, 0) + 1;
    }
    var rowbudget = Math.floor(${MAX_RENDERED_CELLS} / rowcells) - 3 - (frozen ? frozen.last - frozen.first + 1 : 0);
    scrolling.last = Math.min(
      Math.floor(context.sheetobj.attribs.usermaxrow) ||
        scrolling.first + Math.floor(needed / context.pixelsPerRow) + 1,
      scrolling.first + Math.min(rowbudget, ${MAX_SCROLLING_ROWS}) - 1,
    );`,
    ],
  ]) {
    result = replaceInSection(
      result,
      'TableEditorSC.FitToEditTable = function',
      'TableEditorSC.CalculateEditorPositions = function',
      original,
      replacement,
      'pane bounds',
    );
  }
  // A column's right edge is looked up as the left edge of the next one, both to
  // decide whether the cursor needs a scroll and to place the fill handle. No
  // column is drawn after ZZ, so its edge is recorded explicitly.
  result = replaceOnce(
    result,
    '    for (i = 0; i < editor.colpositions.length; i++) {',
    `    if (editor.colpositions.length == 703) {
      editor.colpositions.push(editor.colpositions[702] + editor.colwidth[702]);
    }
    for (i = 0; i < editor.colpositions.length; i++) {`,
    'last column edge',
  );
  // The fit moves the scrolling pane below hidden leading rows; PANEL/SPLASH can
  // unhide them, so they send that pane back to the top as well and let the fit place it.
  result = replaceOnce(
    result,
    '            spreadsheet.editor.context.rowpanes[0].first = 1;',
    `            spreadsheet.editor.context.rowpanes[0].first = 1;
            if (spreadsheet.editor.context.rowpanes[1]) spreadsheet.editor.context.rowpanes[1].first = 1;`,
    'panel scroll position',
  );
  // In the form view a scheduled render is skipped when it looks like a value
  // update. A scroll that moves the end of a pane capped below usermaxrow has
  // new rows to draw, so it asks for a full render.
  for (const [original, replacement] of [
    [
      '      context.rowpanes[vplen - 1].first += vamount;',
      '      var bottomrownum = context.rowpanes[vplen - 1].last;\n      context.rowpanes[vplen - 1].first += vamount;',
    ],
    [
      '      editor.ScheduleRender();',
      `      editor.ScheduleRender(
        context.sheetobj.attribs.usermaxrow > 0 && context.rowpanes[vplen - 1].last != bottomrownum,
      );`,
    ],
  ]) {
    result = replaceInSection(
      result,
      'TableEditorSC.ScrollRelativeBoth = function',
      'TableEditorSC.PageRelative = function',
      original,
      replacement,
      'multi-row scroll',
    );
  }
  // The one-row scrolls patch the table in place, so they must add or drop exactly
  // the rows by which the fitted end of the pane moved (none, one, or more), and
  // scrolling up stops at the last row of the grid as it does at usermaxrow.
  for (const [original, replacement] of [
    [
      `    if (
      context.sheetobj.attribs.usermaxrow &&
      context.sheetobj.attribs.usermaxrow - context.rowpanes[rowpane].first < 1
    ) {`,
      `    if (Math.min(context.sheetobj.attribs.usermaxrow || 1048576, 1048576) - context.rowpanes[rowpane].first < 1) {`,
    ],
    [
      '    context.rowpanes[rowpane].first++;',
      '    bottomrownum = context.rowpanes[rowpane].last;\n    context.rowpanes[rowpane].first++;',
    ],
    [
      `    if (
      !context.sheetobj.attribs.usermaxrow ||
      context.rowpanes[rowpane].last != context.sheetobj.attribs.usermaxrow
    ) {
      newbottomrow = context.RenderRow(context.rowpanes[rowpane].last, rowpane);`,
      `    for (
      rownum = Math.max(bottomrownum + 1, context.rowpanes[rowpane].first);
      rownum <= context.rowpanes[rowpane].last;
      rownum++
    ) {
      newbottomrow = context.RenderRow(rownum, rowpane);`,
    ],
    [
      `    if (!context.sheetobj.attribs.usermaxrow) {
      tbodyobj.removeChild(
        tbodyobj.childNodes[
          toprow + (context.rowpanes[rowpane].last - context.rowpanes[rowpane].first)
        ],
      );
    }
    context.rowpanes[rowpane].first--;
    context.rowpanes[rowpane].last--;
    editor.FitToEditTable();
`,
      `    bottomrownum = context.rowpanes[rowpane].last;
    context.rowpanes[rowpane].first--;
    context.rowpanes[rowpane].last--;
    editor.FitToEditTable();
    for (rownum = bottomrownum; rownum > context.rowpanes[rowpane].last; rownum--) {
      tbodyobj.removeChild(tbodyobj.lastChild);
    }
`,
    ],
  ]) {
    result = replaceInSection(
      result,
      'TableEditorSC.ScrollTableUpOneRow = function',
      'TableEditorSC.ScrollTableLeftOneCol = function',
      original,
      replacement,
      'one-row scroll',
    );
  }
  result = replaceOnce(
    result,
    '  TableEditorSC.LoadEditorSettings = function (editor, str, flags) {',
    `  TableEditorSC.SavedEditorSpan = function (first, last, maximum) {
    if (!/^[1-9][0-9]{0,6}$/.test(first || '') || !/^[1-9][0-9]{0,6}$/.test(last || '')) {
      return 0;
    }
    first = first - 0;
    last = last - 0;
    if (first < 1 || first > last || last > maximum) return 0;
    return last - first + 1;
  };
  TableEditorSC.IsSavedEditorPane = function (parts, maximum) {
    return (
      parts.length === 4 &&
      (parts[1] === '0' || parts[1] === '1') &&
      TableEditorSC.SavedEditorSpan(parts[2], parts[3], maximum) >= 1
    );
  };
  TableEditorSC.IsSavedEditorCoord = function (coord, top, bottom, left, right) {
    if (!/^[A-Za-z]+[1-9][0-9]*$/.test(coord || '')) return false;
    var cr = TableEditorSC.coordToCr(coord);
    return cr.row >= top && cr.row <= bottom && cr.col >= left && cr.col <= right;
  };
  TableEditorSC.IsSavedEditorRange = function (parts) {
    if (parts.length !== 6 || !TableEditorSC.IsSavedEditorCoord.apply(null, parts.slice(1))) return false;
    var cells =
      TableEditorSC.SavedEditorSpan(parts[2], parts[3], 1048576) *
      TableEditorSC.SavedEditorSpan(parts[4], parts[5], 702);
    return cells >= 1 && cells <= 200000;
  };
  TableEditorSC.LoadEditorSettings = function (editor, str, flags) {`,
    'saved editor settings policy',
  );
  for (const [setting, maximum, limit] of [
    ['rowpane', 1048576, MAX_FROZEN_ROWS],
    ['colpane', 702, MAX_FROZEN_COLUMNS],
  ]) {
    result = replaceInSection(
      result,
      'TableEditorSC.LoadEditorSettings = function',
      'TableEditorSC.EditorRenderSheet = function',
      `        case '${setting}':\n          context.${setting}s[parts[1] - 0] = {\n            first: parts[2] - 0,\n            last: parts[3] - 0,\n          };`,
      `        case '${setting}':\n          if (!TableEditorSC.IsSavedEditorPane(parts, ${maximum})) break;\n          context.${setting}s[parts[1] - 0] = {\n            first: parts[2] - 0,\n            last: Math.min(parts[3] - 0, parts[2] - 0 + ${limit - 1}),\n          };`,
      `saved ${setting}`,
    );
  }
  result = replaceInSection(
    result,
    'TableEditorSC.LoadEditorSettings = function',
    'TableEditorSC.EditorRenderSheet = function',
    "        case 'range':\n          range.hasrange = true;",
    "        case 'range':\n          if (range.hasrange || !TableEditorSC.IsSavedEditorRange(parts)) break;\n          range.hasrange = true;",
    'saved range',
  );
  // Copy, cut, paste and Delete take the range, or else the cursor. An untrusted
  // save sets neither, and no scroll position (undrawn cells would lie between
  // the cursor and a click): the view opens on the first cell shown and keeps
  // only the saved split. A split whose frozen part is all hidden is dropped,
  // as FitToEditTable would start such a row pane past its end. The reset is in
  // `finally` because a settings callback may throw on a line of the save.
  result = replaceOnce(
    result,
    '  TableEditorSC.LoadEditorSettings = function (editor, str, flags) {',
    `  TableEditorSC.ResetEditorView = function (editor) {
    var context = editor.context;
    var sheetobj = context.sheetobj;
    var row = 1;
    var col = 1;
    while (sheetobj.rowattribs.hide[row] == 'yes') row++;
    while (col < 702 && sheetobj.colattribs.hide[TableEditorSC.rcColname(col)] == 'yes') col++;
    [
      [context.rowpanes, row, ${MAX_FROZEN_ROWS}],
      [context.colpanes, col, ${MAX_FROZEN_COLUMNS}],
    ].forEach(function ([panes, shown, limit]) {
      var last = panes[0].last;
      if (panes[1] && last >= shown && last <= limit) {
        panes[1] = { first: last + 1, last: last + 1 };
      } else {
        last = 1;
        panes.length = 1;
      }
      panes[0] = { first: 1, last };
    });
    editor.ecell = { coord: TableEditorSC.crToCoord(col, row), row, col };
    editor.range = { hasrange: false };
    context.highlights = { [editor.ecell.coord]: 'cursor' };
  };
  TableEditorSC.LoadEditorSettings = function (editor, str, flags) {
    try {
      TableEditorSC.ParseEditorSettings(editor, str, flags);
    } finally {
      if (SocialCalc.Callbacks.untrustedContent) TableEditorSC.ResetEditorView(editor);
    }
  };
  TableEditorSC.ParseEditorSettings = function (editor, str, flags) {`,
    'untrusted editor settings',
  );
  // No form widget is drawn for untrusted content, so clicking a widget-typed cell there is a plain click.
  result = replaceOnce(
    result,
    "if (clickedCell && clickedCell.valuetype.charAt(1) == 'i') {",
    "if (!SocialCalc.Callbacks.untrustedContent && clickedCell && clickedCell.valuetype.charAt(1) == 'i') {",
    'widget click',
  );
  // A save holds one line per registered setting, and a loader may be expensive (`sort` resolves a
  // name and refills three column choosers): as with the range, repeats of a setting are skipped.
  result = replaceInSection(
    result,
    'TableEditorSC.LoadEditorSettings = function',
    'TableEditorSC.EditorRenderSheet = function',
    '    var highlights, range;\n',
    '    var highlights, range;\n    var loaded = new Set();\n',
    'saved settings loaded',
  );
  result = replaceInSection(
    result,
    'TableEditorSC.LoadEditorSettings = function',
    'TableEditorSC.EditorRenderSheet = function',
    '          if (editor.SettingsCallbacks[setting]) {\n',
    '          if (editor.SettingsCallbacks[setting] && !loaded.has(setting)) {\n            loaded.add(setting);\n',
    'saved setting once',
  );
  // A row loop cannot count past 2^53, so no move may take the cursor, the selection or the
  // scrolling pane below the last row. The clamp sits in the editor method because the
  // client swaps in its own SocialCalc.MoveECell behind it.
  for (const [original, replacement, label] of [
    [
      '    return TableEditorSC.MoveECell(this, newcell);',
      '    var cr = TableEditorSC.coordToCr(newcell);\n    if (cr.row > 1048576) newcell = TableEditorSC.crToCoord(cr.col, 1048576);\n    return TableEditorSC.MoveECell(this, newcell);',
      'cursor row',
    ],
    [
      '      ecell = TableEditorSC.coordToCr(ecoord);\n',
      '      ecell = TableEditorSC.coordToCr(ecoord);\n      ecell.row = Math.min(ecell.row, 1048576);\n',
      'selection row',
    ],
    [
      '    plen = context.rowpanes.length;\n',
      '    plen = context.rowpanes.length;\n    if (context.rowpanes[plen - 1].first > 1048576) context.rowpanes[plen - 1].first = 1048576;\n',
      'scrolling pane row',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, label);
  }
  // A selection may reach any corner of the grid. Its highlights are therefore worked out
  // for the panes on screen only, and RenderCell marks the cells that scroll in later.
  result = replaceOnce(
    result,
    '  TableEditorSC.RangeExtend = function (editor, ecoord) {',
    `  TableEditorSC.ShownBetween = function (panes, first, last) {
    var shown = [];
    panes.forEach(function (pane) {
      for (var n = Math.max(first, pane.first); n <= Math.min(last, pane.last); n++) shown.push(n);
    });
    return shown;
  };
  TableEditorSC.RangeExtend = function (editor, ecoord) {`,
    'shown selection',
  );
  for (const [range, condition, expected] of [
    ['range', '', 1],
    ['range2', 'range2.hasrange && ', 2],
  ]) {
    result = replaceEvery(
      result,
      `\n    for (row = ${range}.top; ${condition}row <= ${range}.bottom; row++) {\n      for (col = ${range}.left; col <= ${range}.right; col++) {`,
      `\n    for (row of ${range}.hasrange ? TableEditorSC.ShownBetween(editor.context.rowpanes, ${range}.top, ${range}.bottom) : []) {\n      for (col of TableEditorSC.ShownBetween(editor.context.colpanes, ${range}.left, ${range}.right)) {`,
      expected,
      `${range} highlights`,
    );
  }
  for (const [original, replacement, label] of [
    [
      "        case 'unrange':\n          delete highlights[coord];",
      "        case 'unrange':\n        case 'unrange2':\n          delete highlights[coord];",
      'unshown highlights',
    ],
    [
      '    this.range2 = { hasrange: false };\n',
      '    this.range2 = { hasrange: false };\n    context.editor = this;\n',
      'selection owner',
    ],
    [
      '    t = context.highlights[coord];\n',
      `    t = context.highlights[coord];
    if (!t && context.editor) {
      t = ['range', 'range2'].find(function (name) {
        var range = context.editor[name];
        return range.hasrange && rownum >= range.top && rownum <= range.bottom && colnum >= range.left && colnum <= range.right;
      });
      if (t) context.highlights[coord] = t;
    }
`,
      'rendered highlights',
    ],
    ['    range.hasrange = false;\n', '', 'range removal'],
    [
      '    if (!range.hasrange && !range2.hasrange) return;\n',
      '    if (!range.hasrange && !range2.hasrange) return;\n    range.hasrange = false;\n',
      'early range removal',
    ],
    ['    range2.hasrange = false;\n', '', 'range2 removal'],
    [
      '    if (!range2.hasrange) return;\n',
      '    if (!range2.hasrange) return;\n    range2.hasrange = false;\n',
      'early range2 removal',
    ],
    [
      `      for (r = editor.range.top; r <= editor.range.bottom; r++) {
        for (c = editor.range.left; c <= editor.range.right; c++) {`,
      `      var range = editor.range;
      var wide = (range.bottom - range.top + 1) * (range.right - range.left + 1) > ${MAX_EDIT_CELLS};
      for (coord in wide ? editor.context.sheetobj.cells : {}) {
        cell = editor.context.sheetobj.cells[coord];
        r = TableEditorSC.coordToCr(coord);
        if (r.row < range.top || r.row > range.bottom || r.col < range.left || r.col > range.right) continue;
        if (cell.valuetype && cell.valuetype.charAt(0) == 'n') sum += cell.datavalue - 0;
      }
      for (r = editor.range.top; !wide && r <= editor.range.bottom; r++) {
        for (c = editor.range.left; c <= editor.range.right; c++) {`,
      'selection sum',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, label);
  }
  // A tab runs its own user's edits (saveundo) ahead of the server's verdict, and commands
  // and renders step through their range and through lastrow x lastcol one cell at a time.
  // A tab never shrinks those two, so the sheet is measured before a stretch is refused.
  for (const [original, replacement, label] of [
    [
      `    var ParseRange = function () {
      var prange = SocialCalc.ParseRange(what);
      cr1 = prange.cr1;
      cr2 = prange.cr2;
`,
      `    var LimitEdit = function (lastcol, lastrow, cells) {
      var stretched = function () {
        return Math.max(lastcol, attribs.lastcol) * Math.max(lastrow, attribs.lastrow);
      };
      if (!saveundo) return;
      if ((lastcol > attribs.lastcol || lastrow > attribs.lastrow) && stretched() > ${MAX_EDIT_CELLS}) {
        sheet.CanonicalizeSheet(true);
        attribs.lastcol = sheet.xlt.maxcol;
        attribs.lastrow = sheet.xlt.maxrow;
        delete sheet.xlt;
        cells = Math.max(cells, stretched());
      }
      if (cells > ${MAX_EDIT_CELLS}) {
        if (changes.TOS()) changes.TOS().command.pop();
        throw new Error('Command exceeds sheet limits');
      }
    };
    var ParseRange = function () {
      var prange = SocialCalc.ParseRange(what);
      cr1 = prange.cr1;
      cr2 = prange.cr2;
      LimitEdit(cr2.col, cr2.row, (cr2.col - cr1.col + 1) * (cr2.row - cr1.row + 1));
`,
      'edit range',
    ],
    [
      "          for (row = cr1.row; row <= cr2.row; row++) {\n            if (attrib == 'height') {",
      "          LimitEdit(1, cr2.row, cr2.row - cr1.row + 1);\n          for (row = cr1.row; row <= cr2.row; row++) {\n            if (attrib == 'height') {",
      'row range',
    ],
    [
      '        if (cr1.col + numcols - 1 > attribs.lastcol) attribs.lastcol = Math.min(702, cr1.col + numcols - 1);',
      '        LimitEdit(cr1.col + numcols - 1, cr1.row + numrows - 1, numcols * numrows);\n        if (cr1.col + numcols - 1 > attribs.lastcol) attribs.lastcol = Math.min(702, cr1.col + numcols - 1);',
      'paste range',
    ],
    [
      '        movingcells = {};',
      '        LimitEdit(destcr.col + numcols - 1, destcr.row + numrows - 1, numcols * numrows);\n        movingcells = {};',
      'move range',
    ],
    [
      '  SC.CellToString = function (sheet, cell) {',
      `  SC.CopyRange = function (sheet, range) {
    var prange = SocialCalc.ParseRange(range);
    var cr1 = prange.cr1;
    var cr2 = prange.cr2;
    if ((cr2.col - cr1.col + 1) * (cr2.row - cr1.row + 1) <= ${MAX_EDIT_CELLS}) return range;
    sheet.CanonicalizeSheet(true);
    cr2.col = Math.max(cr1.col, Math.min(cr2.col, sheet.xlt.maxcol));
    cr2.row = Math.max(cr1.row, Math.min(cr2.row, sheet.xlt.maxrow));
    delete sheet.xlt;
    if ((cr2.col - cr1.col + 1) * (cr2.row - cr1.row + 1) > ${MAX_COPY_CELLS}) throw new Error('Command exceeds sheet limits');
    return cr1.coord + ':' + SocialCalc.crToCoord(cr2.col, cr2.row);
  };
  SC.CellToString = function (sheet, cell) {`,
      'copy range policy',
    ],
    [
      "      case 'copy':\n        what = cmd.NextToken();",
      "      case 'copy':\n        what = SocialCalc.CopyRange(sheet, cmd.NextToken());",
      'copy range',
    ],
    [
      '          cliptext = TableEditorSC.ConvertSaveToOtherFormat(',
      `          try {
            sel = TableEditorSC.CopyRange(editor.context.sheetobj, sel);
          } catch (e) {
            alert(e.message);
            return false;
          }
          cliptext = TableEditorSC.ConvertSaveToOtherFormat(`,
      'copy key range',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, label);
  }
  // Write all line breaks in save fields as \\n and match MIME part boundaries only at LF line starts.
  result = replaceInSection(
    result,
    'SC.encodeForSave = function',
    'SC.SafeUrlForRender = function',
    "    if (s.indexOf('\\n') != -1) s = s.replace(/\\n/g, '\\\\n');",
    "    if (/[\\n\\r\\u2028\\u2029]/.test(s)) s = s.replace(/\\r\\n?|[\\n\\u2028\\u2029]/g, '\\\\n');",
    'save line break escaping',
  );
  // A save writes CR, U+2028 and U+2029 as an LF, so fold them to LF when a saved
  // record or a command brings text in: the sheet in an open tab then equals the
  // one a room reloads from its next save. Escaped text may hold CRLF as a raw CR
  // followed by \\n, which is one break. `cssc` is written unescaped and so loses
  // the LF; a name is upper-cased before escaping so its escapes stay readable.
  for (const [original, replacement, label] of [
    [
      '  SC.ParseSheetSave = function (',
      String.raw`  SC.NormalizeLineBreaks = function (s, escaped) {
    return s.split(escaped ? /\r(?:\\n)?|[\u2028\u2029]/ : /[\r\u2028\u2029]/).join('\n');
  };
  SC.ParseSheetSave = function (`,
      'line break policy',
    ],
    [
      "      line = lines[i];\n      parts = SocialCalc.SplitSaveFields(line);\n      switch (parts[0]) {\n        case 'cell':",
      "      line = lines[i];\n      if (/^(?:cell|name|cellformat|valueformat):/.test(line))\n        line = SocialCalc.NormalizeLineBreaks(line, true);\n      parts = SocialCalc.SplitSaveFields(line);\n      switch (parts[0]) {\n        case 'cell':",
      'saved record line breaks',
    ],
    [
      '          cell.cssc = parts[j++];',
      "          cell.cssc = parts[j++];\n          if (cell.cssc) cell.cssc = cell.cssc.replace(/\\n/g, '');",
      'saved cell class',
    ],
    [
      "        undostart = 'set ' + what + ' ' + attrib;",
      "        if (/^(?:value|text|formula|constant|all|csss|comment|\\w*format)$/.test(attrib))\n          rest = SocialCalc.NormalizeLineBreaks(rest, /^(?:text|all|comment)$/.test(attrib));\n        undostart = 'set ' + what + ' ' + attrib;",
      'set line breaks',
    ],
    [
      '        name = cmd.NextToken();\n        rest = cmd.RestOfString();',
      '        name = cmd.NextToken();\n        rest = SocialCalc.NormalizeLineBreaks(cmd.RestOfString());',
      'name line breaks',
    ],
    [
      'SocialCalc.encodeForSave(name).toUpperCase()',
      'SocialCalc.encodeForSave(name.toUpperCase())',
      'saved name',
    ],
    // A command stops at LF, yet formulas, names and formats travel in it without
    // escaping. Commands made from stored text therefore write each LF as U+2028,
    // which `set` and `name` fold back to LF when they run.
    [
      '.undo.push(cmd);',
      String.raw`.undo.push(cmd.replace(/\n/g, '\u2028'));`,
      'undo line breaks',
    ],
    [
      String.raw`    if (fch == '=' && value.indexOf('\n') == -1) {
      type = 'formula';
      value = value.substring(1);`,
      String.raw`    if (fch == '=' && (value.indexOf('\n') == -1 || /^=.*\n/.test(oldvalue))) {
      type = 'formula';
      value = value.substring(1).replace(/\n/g, '\u2028');`,
      'edited formula line breaks',
    ],
    [
      'EditorScheduleSheetCommands(sheetCommand, true, false);',
      String.raw`EditorScheduleSheetCommands(sheetCommand.replace(/\n/g, '\u2028'), true, false);`,
      'widget command line breaks',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, label);
  }
  result = replaceEvery(
    result,
    'sheetCommandList += sheetCommand.trim();',
    String.raw`sheetCommandList += sheetCommand.trim().replace(/\n/g, '\u2028');`,
    2,
    'copy command line breaks',
  );
  // Each match of a global replace leaves a few linked string nodes behind, and a save holds
  // them all until it is joined. Flatten runs of nearby escapes; long stretches stay shared.
  result = replaceOnce(
    result,
    '  SC.decodeFromSave = function (',
    `  SC.ReplaceSaveEscapes = function (s, regex, replacement) {
    var result = '';
    var pieces = [];
    var last = 0;
    var match, piece;
    while ((match = regex.exec(s))) {
      piece = s.substring(last, match.index);
      if (piece.length > ${MAX_COPIED_SAVE_TEXT} || pieces.length > ${MAX_PENDING_SAVE_PIECES}) {
        result += pieces.join('') + piece;
        pieces.length = 0;
      } else {
        pieces.push(piece);
      }
      pieces.push(replacement);
      last = regex.lastIndex;
    }
    return result + pieces.join('') + s.substring(last);
  };
  SC.decodeFromSave = function (`,
    'save escape replacement',
  );
  for (const [start, end, text, args] of [
    ['decodeFromSave', 'decodeFromAjax', 's', String.raw`/\\c/g, ':'`],
    ['decodeFromSave', 'decodeFromAjax', 'r', String.raw`/\\n/g, '\n'`],
    ['decodeFromSave', 'decodeFromAjax', 'r', String.raw`/\\b/g, '\\'`],
    ['encodeForSave', 'SafeUrlForRender', 's', String.raw`/\\/g, '\\b'`],
    ['encodeForSave', 'SafeUrlForRender', 's', String.raw`/:/g, '\\c'`],
    ['encodeForSave', 'SafeUrlForRender', 's', String.raw`/\r\n?|[\n\u2028\u2029]/g, '\\n'`],
  ]) {
    result = replaceInSection(
      result,
      `SC.${start} = function`,
      `SC.${end} = function`,
      `${text}.replace(${args})`,
      `SocialCalc.ReplaceSaveEscapes(${text}, ${args})`,
      'save escape',
    );
  }
  result = replaceOnce(
    result,
    '  SC.SafeUrlForRender = function (',
    `  SC.ExecAtSaveLineStart = function (regex, str) {
    var match;
    do {
      match = regex.exec(str);
    } while (match && match.index > 0 && str.charAt(match.index - 1) != '\\n');
    return match;
  };
  SC.SafeUrlForRender = function (`,
    'save line start',
  );
  result = replaceEvery(
    result,
    'searchinfo = boundaryregex.exec(str);',
    'searchinfo = SocialCalc.ExecAtSaveLineStart(boundaryregex, str);',
    6,
    'save part boundary',
  );
  // A `sendemail` command is built from cell text. Percent-encode line breaks in it the
  // way spaces already are, so nothing after a break can run as a separate command (ANT-2026-G85KALMA).
  result = replaceOnce(
    result,
    "sheet.ScheduleSheetCommands('sendemail ' + emailContents, false);",
    "sheet.ScheduleSheetCommands(\n        'sendemail ' + emailContents.replace(/[\\n\\r\\u2028\\u2029]/g, encodeURIComponent),\n        false,\n      );",
    'email line break escaping',
  );
  if (result.includes('WorkbookRoot.DecodeWorkbookSave = function')) {
    result = replaceInSection(
      result,
      'WorkbookRoot.DecodeWorkbookSave = function',
      'WorkbookRoot.LoadWorkbookSave = function',
      '    const boundary = mpmatch[1];',
      "    const boundary = mpmatch[1].replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');",
      'workbook boundary',
    );
    for (const [variable, count] of [['boundaryregex', 3], ['lastregex', 1]]) {
      result = replaceEvery(
        result,
        `${variable}.exec(str)`,
        `SocialCalc.ExecAtSaveLineStart(${variable}, str)`,
        count,
        'workbook part boundary',
      );
    }
  }
  // Both parts of the upstream pivot fix are required: full saves and range copies.
  const pivotAnchor = '(cell.pivotrows && cell.datatype == null)';
  if (result.includes('SC.Pivot.RefreshPivot = function') &&
      (!result.includes(`cell.datatype == 't' || ${pivotAnchor}`) ||
       !result.includes(`cell.spillowner || cell.pivotowner || ${pivotAnchor}`))) {
    throw new Error('SocialCalc pivot anchor serialization changed');
  }
  // Bound FormatNumber.format_definitions cache size.
  result = replaceOnce(
    result,
    'FormatNumberMut.format_definitions = {};',
    'FormatNumberMut.format_definitions = {};\n  FormatNumberMut.format_definitions_size = 0;',
    'number format cache',
  );
  result = replaceOnce(
    result,
    '    if (format_defs[format_string]) return;\n',
    `    if (format_defs[format_string]) return;
    scfn.format_definitions_size += format_string.length + ${PARSED_FORMAT_OVERHEAD};
    if (scfn.format_definitions_size > ${MAX_PARSED_FORMAT_TEXT}) {
      for (var cached in format_defs) delete format_defs[cached];
      scfn.format_definitions_size = format_string.length + ${PARSED_FORMAT_OVERHEAD};
    }
`,
    'number format cache limit',
  );
  // A format too big for the cache is parsed afresh for each cell, and even a
  // cached one is scanned per cell: skip overlong formats, trim per-character cost.
  for (const [lookup, fallback] of [
    ['    currency_char = currency_char || scc.FormatNumber_defaultCurrency;\n', 'General'],
    ["    var textcolor = '';\n    var textstyle = '';\n", '@'],
  ]) {
    result = replaceOnce(
      result,
      lookup,
      `${lookup}    if (format_string.length > ${MAX_FORMAT_LENGTH}) format_string = '${fallback}';\n`,
      'number format length',
    );
  }
  for (const [original, replacement] of [
    ['        ampmstr += ch;\n', '        if (ampmstr.length >= 5) continue;\n        ampmstr += ch;\n'],
    [
      "'general'.charAt(ingeneral) == ch.toLowerCase()",
      "ch == 'general'.charAt(ingeneral) || ch == 'GENERAL'.charAt(ingeneral)",
    ],
    ["ch.toLowerCase() == 'g'", "ch == 'g' || ch == 'G'"],
    ["ch.toLowerCase() == 'a'", "ch == 'a' || ch == 'A'"],
    [
      '    var parts;\n',
      "    var parts;\n    var keyword = /^[a-z]+$/i.test(bracketstr) ? bracketstr.toUpperCase() : '';\n",
    ],
    ['/^\\$(.+?)(-.+?){0,1}$/', '/^\\$(.+?)(-.+?){0,1}$/s'],
    ['/^([<>=]+)(.+)$/', '/^([<>=]+)(.+)$/s'],
  ]) {
    result = replaceInSection(
      result,
      'FormatNumberMut.parse_format_string = function',
      'FormatNumberMut.convert_date_gregorian_to_julian = function',
      original,
      replacement,
      'number format parsing',
    );
  }
  result = replaceEvery(result, '[bracketstr.toUpperCase()]', '[keyword]', 4, 'number format keyword');
  // Leave untokenizable formulas untouched in coordinate rewriters.
  // 3.3 delegates the three rewriters to a Bend kernel. Stop on an error
  // token before conversion to the kernel list, not in the printer.
  const kernelRewrite = result.includes('const FormulaRefKernel = (function () {');
  const parse = kernelRewrite
    ? '    const parseinfo = SocialCalc.Formula.ParseFormulaIntoTokens(formula);\n'
    : '    const parseinfo = scf.ParseFormulaIntoTokens(formula);\n';
  for (const name of ['OffsetFormulaCoords', 'AdjustFormulaCoords', 'ReplaceFormulaCoords']) {
    result = replaceInSection(
      result,
      `FormulaRefRoot.${name} = function`,
      kernelRewrite ? ' = toKernelList(' : '    return updatedformula;',
      parse,
      parse + (kernelRewrite ? '    const tokentype = SocialCalc.Formula.TokenType;\n' : '') +
        '    if (parseinfo.some((token) => token.type === tokentype.error)) return formula;\n',
      'formula coordinate rewrite',
    );
  }
  // Copy-paste formula injection protection (ANT-2026-IA245T1H):
  //   1. Tab copy (`ConvertSaveToOtherFormat` tab branch): strip NUL bytes,
  //      prefix non-numeric formula triggers (and leading apostrophes before a
  //      trigger for exact round-trip) with an apostrophe, and quote any field
  //      containing tab, CR, LF, or a leading double-quote.
  //   2. Tab paste (`ConvertOtherFormatToSave` tab branch): strip one leading
  //      escape apostrophe and store as literal text (never a live formula).
  //   3. Clipboard tab CSV (`SpreadsheetControlClipboardFormat`): neutralize
  //      CSV formula triggers, NUL bytes, and A1 `sep=` directives.
  result = replaceOnce(
    result,
    `        } else if (effectiveOutputFormat == 'tab') {
          if (str.indexOf('\\n') != -1) {
            if (str.indexOf('"') != -1) {
              str = str.replace(/"/g, '""');
            }
            str = '"' + str + '"';
          }
          if (col > clipextents.cr1.col) {
            str = '\t' + str;
          }
        }`,
    `        } else if (effectiveOutputFormat == 'tab') {
          str = str.replace(/\\0[\\s\\S]{0,4095}/g, function (slice) {
            return slice.split('\\0').join('');
          });
          var tabLead = str.replace(/^'+/, '').replace(/^[\\s\\uFEFF\\u0000-\\u001F]+/, '');
          if (
            /^[=+\\-@]/.test(tabLead) &&
            !/^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(tabLead.trim())
          ) {
            str = "'" + str;
          }
          if (/[\\t\\r\\n]/.test(str) || str.charAt(0) == '"') {
            if (str.indexOf('"') != -1) {
              str = str.replace(/"/g, '""');
            }
            str = '"' + str + '"';
          }
          if (col > clipextents.cr1.col) {
            str = '\t' + str;
          }
        }`,
    'tab clipboard quoting and formula neutralization',
  );
  result = replaceInSection(
    result,
    'SC.ConvertOtherFormatToSave = function',
    'SC.SetConvertedCell = function',
    `    var AddCell = function () {
      col++;
      if (col > maxc) maxc = col;
      cr = SocialCalc.crToCoord(col, row);
      SocialCalc.SetConvertedCell(sheet, cr, value, decimalChar);
      value = '';
    };`,
    `    var AddCell = function () {
      col++;
      if (col > maxc) maxc = col;
      cr = SocialCalc.crToCoord(col, row);
      if (effectiveFormat == 'tab' && typeof value == 'string' && value.charAt(0) == "'") {
        var unescaped = value.substring(1);
        var lead = unescaped.replace(/^'+/, '').replace(/^[\\s\\uFEFF\\u0000-\\u001F]+/, '');
        if (
          /^[=+\\-@]/.test(lead) &&
          !/^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?$/.test(lead.trim())
        ) {
          var literalCell = sheet.GetAssuredCell(cr);
          literalCell.datatype = 't';
          literalCell.valuetype = SocialCalc.Constants.textdatadefaulttype;
          literalCell.datavalue = unescaped;
          value = '';
          return;
        }
      }
      SocialCalc.SetConvertedCell(sheet, cr, value, decimalChar);
      value = '';
    };`,
    'tab clipboard literal-text unescape',
  );
  result = replaceOnce(
    result,
    `  SpreadsheetControlSC.SpreadsheetControlClipboardFormat = function (which) {
    var s = SocialCalc.GetSpreadsheetControlObject();
    var clipele = document.getElementById(s.idPrefix + 'clipboardtext');
    clipele.value = SocialCalc.ConvertSaveToOtherFormat(
      SpreadsheetControlSC.Clipboard.clipboard,
      which,
    );
  };`,
    `  SpreadsheetControlSC.NeutralizeClipboardCsv = function (csv) {
    var nulSlice = /\\0[\\s\\S]{0,4095}/g;
    var numRe = /^[+-]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?$/;
    var leadRe = /^[\\s\\uFEFF]*[=+\\-@]/;
    var innerRe = /([;|\\t\\r\\n])([\\uFEFF]*[=+\\-@][^;|\\t\\r\\n]*)/g;
    var bomRe = /^\\uFEFF+/;
    var sepRe = /^[\\s\\uFEFF]*sep=/i;
    var rows = [];
    var row = [];
    var field = '';
    var inQuote = false;
    for (var i = 0; i < csv.length; i++) {
      var ch = csv.charAt(i);
      if (inQuote) {
        if (ch == '"') {
          if (i + 1 < csv.length && csv.charAt(i + 1) == '"') {
            field += '"';
            i++;
          } else {
            inQuote = false;
          }
        } else {
          field += ch;
        }
      } else if (ch == '"' && field == '') {
        inQuote = true;
      } else if (ch == ',') {
        row.push(field);
        field = '';
      } else if (ch == '\\r' || ch == '\\n') {
        if (ch == '\\r' && i + 1 < csv.length && csv.charAt(i + 1) == '\\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field != '' || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    var defang = function (val, isA1) {
      var text = val.replace(nulSlice, function (sl) { return sl.split('\\0').join(''); });
      var safe = text.replace(innerRe, function (m, sp, rest) {
        var vis = rest.replace(bomRe, '');
        return numRe.test(vis) ? m : sp + "'" + rest;
      });
      var trimmed = safe.replace(bomRe, '');
      if ((leadRe.test(safe) && !numRe.test(trimmed)) || (isA1 && sepRe.test(safe))) {
        safe = "'" + safe;
      }
      if (/[,"\\r\\n]/.test(safe)) {
        safe = '"' + safe.replace(/"/g, '""') + '"';
      }
      return safe;
    };
    return rows.map(function (r, ri) {
      return r.map(function (c, ci) { return defang(c, ri === 0 && ci === 0); }).join(',');
    }).join('\\n') + (csv.endsWith('\\n') ? '\\n' : '');
  };
  SpreadsheetControlSC.SpreadsheetControlClipboardFormat = function (which) {
    var s = SocialCalc.GetSpreadsheetControlObject();
    var clipele = document.getElementById(s.idPrefix + 'clipboardtext');
    var out = SocialCalc.ConvertSaveToOtherFormat(
      SpreadsheetControlSC.Clipboard.clipboard,
      which,
    );
    if (which == 'csv' || which == 'csv-excel') {
      out = SpreadsheetControlSC.NeutralizeClipboardCsv(out);
    }
    clipele.value = out;
  };`,
    'clipboard csv neutralization',
  );
  // Every room in the isolate draws from the same Math.random() sequence, and that
  // sequence can be reconstructed from its outputs: take RAND's 53 bits from the CSPRNG.
  result = replaceOnce(
    result,
    '        result.value = Math.random();',
    `        var random = crypto.getRandomValues(new Uint32Array(2));
        result.value = (random[0] * 0x200000 + (random[1] >>> 11)) / 0x20000000000000;`,
    'RAND source',
  );
  if (result.includes("Math.floor(Math.random() * 1e6).toString(36)")) {
    result = replaceOnce(
      result,
      "Math.floor(Math.random() * 1e6).toString(36)",
      "(crypto.getRandomValues(new Uint32Array(1))[0] % 1e6).toString(36)",
      'chart id random source',
    );
  }
  // Drop unbounded coordToCol / coordToRow lookup cache.
  result = replaceOnce(
    result,
    `  FormulaRefRoot.coordToCol = {};
  FormulaRefRoot.coordToRow = {};
  FormulaRefRoot.coordToCr = function (cr) {
    const cachedRow = FormulaRefRoot.coordToRow[cr];
    if (cachedRow) {
      return {
        row: cachedRow,
        col: FormulaRefRoot.coordToCol[cr],
      };
    }
`,
    '  FormulaRefRoot.coordToCr = function (cr) {\n',
    'coordinate cache lookup',
  );
  result = replaceOnce(
    result,
    '    FormulaRefRoot.coordToCol[cr] = c;\n    FormulaRefRoot.coordToRow[cr] = r;\n',
    '',
    'coordinate cache store',
  );
  // Group text keys by value before folding; coerce other types once per row.
  result = replaceOnce(
    result,
    '        sorttypes = [];\n',
    '        sorttypes = [];\n        var sortkeys = [];\n',
    'sort key list',
  );
  result = replaceOnce(
    result,
    "            if (valtype == 't') val = val.toLowerCase();",
    `            if (SocialCalc.ChargeBatchSort) SocialCalc.ChargeBatchSort(val);
            if (valtype == 't') sortkeys.push(slast * 4 + i);
            else val = valtype == 'n' ? val - 0 : String(val);`,
    'sort key',
  );
  // Sort keys may name a column outside the sorted range. Read such a cell
  // without adding a blank one to the sheet, and report each key the range walk
  // did not serialize to the headless batch limits before any work on its text.
  result = replaceOnce(
    result,
    '            cr = cols[i] + row;\n            cell = sheet.GetAssuredCell(cr);\n            val = cell.datavalue;\n',
    `            cr = cols[i] + row;
            if (!/^[A-Za-z]+[1-9][0-9]*$/.test(cr)) throw new Error('Invalid cell coordinate');
            cell = sheet.cells[cr] || new SocialCalc.Cell(cr);
            val = cell.datavalue;
            if (SocialCalc.ChargeSortKey && !(cr in sortcells)) SocialCalc.ChargeSortKey(sheet, val);
`,
    'sort key cell',
  );
  result = replaceOnce(
    result,
    '        sortfunction = function (a, b) {\n',
    `        sortkeys.sort(function (a, b) {
          a = sortvalues[a >> 2][a & 3];
          b = sortvalues[b >> 2][b & 3];
          return a === b ? 0 : a < b ? -1 : 1;
        });
        var sorttext, sortkey;
        for (i = 0; i < sortkeys.length; i++) {
          val = sortvalues[sortkeys[i] >> 2][sortkeys[i] & 3];
          if (val !== sorttext) {
            sorttext = val;
            sortkey = val.toLowerCase();
          }
          sortvalues[sortkeys[i] >> 2][sortkeys[i] & 3] = sortkey;
        }
        sortfunction = function (a, b) {
`,
    'sort key fold',
  );
  // Linear special-value tokenization and TRIM whitespace stripping.
  result = replaceOnce(
    result,
    "          str.charAt(str.length - 1) == '!' ||\n          (scf.SpecialConstants && scf.SpecialConstants[str.toUpperCase()])",
    "          line.charAt(i - 1) == '!' ||\n          (str.length <= 7 && scf.SpecialConstants && scf.SpecialConstants[str.toUpperCase()])",
    'special value scan',
  );
  result = replaceOnce(
    result,
    "        result = result.replace(/^ */, '');\n        result = result.replace(/ *$/, '');\n        result = result.replace(/ +/g, ' ');",
    "        result = result.replace(/ +/g, ' ');\n        result = result.replace(/^ /, '');\n        result = result.replace(/ $/, '');",
    'linear TRIM',
  );
  // Hook RecalcCheckCell's range walk into headless formula limits.
  result = replaceInSection(
    result,
    'SC.RecalcCheckCell = function',
    'SC.Parse = function',
    '            coordvals.inrangestart = false;\n',
    `            coordvals.inrangestart = false;
            if (SocialCalc.RecalcRangeAllowed && !SocialCalc.RecalcRangeAllowed(coordvals, parseinfo)) {
              coordvals.inrange = false;
              continue;
            }
`,
    'recalc range walk',
  );
  // Linear DetermineValueType classification + HTML probe.
  for (const [original, replacement] of [
    [
      String.raw`tvalue = value.replace(/^\s+/, '');
    tvalue = tvalue.replace(/\s+$/, '');`,
      'tvalue = value.trim();',
    ],
    [
      String.raw`tvalue.match(/^[-+]?\d*(?:\.)?\d*(?:[eE][-+]?\d+)?$/)`,
      String.raw`tvalue.match(/^[-+]?\d*(?:\.\d*)?(?:[eE][-+]?\d+)?$/)`,
    ],
    [
      String.raw`tvalue.match(/^[-+]?\d*(?:\.)?\d*\s*%$/)`,
      String.raw`tvalue.match(/^[-+]?\d*(?:\.\d*)?\s*%$/)`,
    ],
    [
      String.raw`tvalue.match(/^[-+]?\$\s*\d*(?:\.)?\d*\s*$/)`,
      String.raw`tvalue.match(/^[-+]?\$\s*\d*(?:\.\d*)?$/)`,
    ],
    [
      String.raw`tvalue.match(/^[-+]?(\d*,\d*)+(?:\.)?\d*$/)`,
      String.raw`tvalue.match(/^[-+]?\d*(?:,\d*)+(?:\.\d*)?$/)`,
    ],
    [
      String.raw`tvalue.match(/^[-+]?(\d*,\d*)+(?:\.)?\d*\s*%$/)`,
      String.raw`tvalue.match(/^[-+]?\d*(?:,\d*)+(?:\.\d*)?\s*%$/)`,
    ],
    [
      String.raw`tvalue.match(/^[-+]?\$\s*(\d*,\d*)+(?:\.)?\d*$/)`,
      String.raw`tvalue.match(/^[-+]?\$\s*\d*(?:,\d*)+(?:\.\d*)?$/)`,
    ],
    [
      String.raw`tvalue.match(/<([A-Z][A-Z0-9]*)\b[^>]*>[\s\S]*?<\/\1>/i)`,
      'SocialCalc.ContainsHtmlElement(tvalue)',
    ],
  ]) {
    result = replaceInSection(
      result,
      'SC.DetermineValueType = function',
      'SC.InputConstants = {',
      original,
      replacement,
      'value type pattern',
    );
  }
  result = replaceOnce(
    result,
    '  SC.DetermineValueType = function (rawvalue) {',
    String.raw`  SC.ContainsHtmlElement = function (text) {
    var closeTag = /<\/([A-Z][A-Z0-9]*)>/gi;
    var openTag = /<([A-Z][A-Z0-9]*)\b/gi;
    var lastClose = Object.create(null);
    var tagEnd = -1;
    var match;
    while ((match = closeTag.exec(text))) {
      lastClose[match[1].toLowerCase()] = match.index;
    }
    while ((match = openTag.exec(text))) {
      if (tagEnd < openTag.lastIndex) {
        tagEnd = text.indexOf('>', openTag.lastIndex);
        if (tagEnd < 0) break;
      }
      if (lastClose[match[1].toLowerCase()] > tagEnd) return true;
    }
    return false;
  };
  SC.DetermineValueType = function (rawvalue) {`,
    'html value type',
  );
  // Reuse parsed clipboard and its copied-from range across pastes in one batch.
  // Copying or loading an equal text again yields a new string that matches the
  // key only by a full scan, so a hit rekeys to it and later tests are by identity.
  result = replaceOnce(
    result,
    '        clipsheet = new SocialCalc.Sheet();\n        clipsheet.ParseSheetSave(SocialCalc.Clipboard.clipboard);\n        cliprange = SocialCalc.ParseRange(clipsheet.copiedfrom);',
    `        if (SocialCalc.Clipboard.parsedText !== SocialCalc.Clipboard.clipboard) {
          SocialCalc.Clipboard.parsedText = SocialCalc.Clipboard.clipboard;
          SocialCalc.Clipboard.parsedSheet = null;
          clipsheet = new SocialCalc.Sheet();
          clipsheet.ParseSheetSave(SocialCalc.Clipboard.clipboard);
          clipsheet.copiedrange = SocialCalc.ParseRange(clipsheet.copiedfrom);
          SocialCalc.Clipboard.parsedSheet = clipsheet;
        } else {
          SocialCalc.Clipboard.parsedText = SocialCalc.Clipboard.clipboard;
        }
        clipsheet = SocialCalc.Clipboard.parsedSheet;
        if (!clipsheet) break;
        cliprange = clipsheet.copiedrange;`,
    'clipboard parsing',
  );
  // Later lines of a batch still run once one has thrown, and the worker's
  // command preflight charges a paste by the last copy or cut. Empty the
  // clipboard first so a failed one cannot hand that paste an older, larger one.
  result = replaceEvery(
    result,
    /^( +SocialCalc\.Clipboard\.clipboard = )SocialCalc\.CreateSheetSave\(sheet, what, undefined, true\);$/gm,
    "$1'';\n$&",
    2,
    'failed copy',
  );
  // The browser keeps the sheet it loaded; a room is rebuilt from a save that
  // is cut to its content, so the two differ in `lastcol`/`lastrow` and in the
  // blank cells they still have. Row and column inserts and deletes therefore
  // rely only on what a save keeps: anything that can refuse them is saved,
  // and they move everything a save covers and nothing beyond it.
  result = replaceOnce(
    result,
    '  SC.CanonicalizeSheet = function (sheetobj, full) {',
    String.raw`  SC.CellHasContent = function (cell) {
    return (
      (cell.valuetype && cell.valuetype != 'b') ||
      cell.datatype == 'f' ||
      cell.readonly ||
      /\S/.test(cell.comment || '')
    );
  };
  SC.CoverSavedArea = function (sheetobj) {
    var attribs = sheetobj.attribs;
    sheetobj.CanonicalizeSheet(true);
    attribs.lastcol = Math.max(attribs.lastcol, sheetobj.xlt.maxcol);
    attribs.lastrow = Math.max(attribs.lastrow, sheetobj.xlt.maxrow);
    delete sheetobj.xlt;
  };
  SC.CanonicalizeSheet = function (sheetobj, full) {`,
    'cell content',
  );
  result = replaceOnce(
    result,
    "      if (cell.valuetype && cell.valuetype != 'b') filled = true;",
    '      if (SocialCalc.CellHasContent(cell)) filled = true;',
    'saved cell content',
  );
  result = replaceEvery(
    result,
    '        lastcol = attribs.lastcol;\n',
    '        SocialCalc.CoverSavedArea(sheet);\n        lastcol = Math.min(702, attribs.lastcol);\n',
    2,
    'shifted area',
  );
  result = replaceOnce(
    result,
    '          if (attribs.lastcol >= 702) {',
    String.raw`          if (
            Math.max(cr1.col, cr2.col) >= 702 ||
            Object.keys(sheet.cells).some(function (coord) {
              return /^ZZ\d/.test(coord) && SocialCalc.CellHasContent(sheet.cells[coord]);
            })
          ) {`,
    'inserted column room',
  );
  // With ZZ empty an insert can push it off the sheet; a range ending there still ends at ZZ.
  if (!kernelRewrite) result = replaceInSection(
    result,
    'FormulaRefRoot.AdjustFormulaCoords = function',
    '    return updatedformula;',
    '            cr.col += coloffset;\n',
    "            cr.col += coloffset;\n            if (cr.col > 702 && i > 0 && parseinfo[i - 1].text === ':') cr.col = 702;\n",
    'range end at the last column',
  );
  // After an insert the merge scan must run on the new size, or it misses the cells just moved.
  const insertSection = ["      case 'insertcol':\n", "      case 'deletecol':\n"];
  const insertedSize =
    '        attribs.lastcol = Math.min(702, attribs.lastcol + coloffset);\n        attribs.lastrow += rowoffset;\n';
  result = replaceInSection(result, ...insertSection, insertedSize, '', 'inserted size');
  result = replaceInSection(
    result,
    ...insertSection,
    '        var tempRenderContext =',
    `${insertedSize}        var tempRenderContext =`,
    'inserted size before merges',
  );
  // A delete takes nothing from outside the shifted area: such a cell stays where it is
  // and would otherwise be reachable under two coordinates.
  result = replaceOnce(
    result,
    '            cell = sheet.cells[crbase];\n            if (!cell) {',
    '            cell = row > lastrow || col > lastcol ? null : sheet.cells[crbase];\n            if (!cell) {',
    'deleted area edge',
  );
  // Merge span budget on CalculateCellSkipData and RenderCell. Each call leaves
  // the cells it expanded in `skipwork`, so a command batch can add its calls up.
  result = replaceInSection(
    result,
    'SC.CalculateCellSkipData = function',
    'SC.CalculateColWidthData = function',
    '    context.cellskip = {};\n',
    '    context.cellskip = {};\n    context.coordToCR = {};\n    context.skipwork = 0;\n    var spancells;\n    var skipbudget = 400000;\n',
    'merge skip budget',
  );
  result = replaceInSection(
    result,
    'SC.CalculateCellSkipData = function',
    'SC.CalculateColWidthData = function',
    '        if (colspan > 1 || rowspan > 1) {\n',
    '        if (colspan > 1 || rowspan > 1) {\n          spancells = Math.ceil(Math.max(colspan, 1)) * Math.ceil(Math.max(rowspan, 1));\n          if (!(spancells <= skipbudget)) continue;\n          skipbudget -= spancells;\n          context.skipwork += spancells;\n',
    'merge skip data',
  );
  result = replaceInSection(
    result,
    'SC.CalculateCellSkipData = function',
    'SC.CalculateColWidthData = function',
    `    for (row = 1; row <= sheetobj.attribs.lastrow; row++) {
      for (col = 1; col <= sheetobj.attribs.lastcol; col++) {`,
    `    var spanned = {};
    for (coord in sheetobj.cells) {
      cell = sheetobj.cells[coord];
      if (!(cell.colspan > 1 || cell.rowspan > 1)) continue;
      cell = SocialCalc.coordToCr(coord);
      if (!cell.col || cell.col > sheetobj.attribs.lastcol || cell.row > sheetobj.attribs.lastrow) continue;
      (spanned[cell.row] = spanned[cell.row] || []).push(cell.col);
    }
    for (row of Object.keys(spanned).map(Number)) {
      for (col of spanned[row].sort(function (a, b) { return a - b; })) {`,
    'merge anchors',
  );
  // coordToCR may be older than the stored span, and columns beyond ZZ draw ZZ again,
  // so RenderCell counts a span over budgeted (cellskip) cells within its pane only.
  for (const [axis, next] of [
    ['col', 'colnum + num, rownum'],
    ['row', 'colnum, rownum + num'],
  ]) {
    result = replaceInSection(
      result,
      'SC.RenderCell = function',
      'SC.CoordInPane = function',
      `    if (cell.${axis}span > 1) {\n      span = 1;\n      for (num = 1; num < cell.${axis}span; num++) {\n`,
      `    if (cell.${axis}span > 1 && context.coordToCR[coord]) {\n      span = 1;\n      for (num = 1; num < cell.${axis}span; num++) {\n        if (${axis}num + num > context.${axis}panes[${axis}pane].last) break;\n        if (!context.cellskip[SocialCalc.crToCoord(${next})]) break;\n`,
      `merged cell ${axis}span`,
    );
    result = replaceOnce(
      result,
      `          cell.${axis}span = parts[j++] - 0;\n`,
      `          cell.${axis}span = parts[j++] - 0;\n          SocialCalc.DropInvalidSpans(cell);\n`,
      `saved cell ${axis}span`,
    );
  }
  // Arrow keys step over whatever span a cell stores: keep only spans the skip budget can draw.
  result = replaceOnce(
    result,
    '  SC.CellFromStringParts = function (sheet, cell, parts, j) {',
    `  SC.DropInvalidSpans = function (cell) {
    var cols = cell.colspan || 1;
    var rows = cell.rowspan || 1;
    if (cols >= 1 && rows >= 1 && cols % 1 === 0 && rows % 1 === 0 && cols * rows <= 400000) return;
    delete cell.colspan;
    delete cell.rowspan;
  };
  SC.CellFromStringParts = function (sheet, cell, parts, j) {`,
    'merge span policy',
  );
  // An unmerge is undone by putting the cell back: a `merge` would step through the span and grow the sheet to it.
  result = replaceOnce(
    result,
    `        if (saveundo)
          changes.AddUndo(
            'merge ' +
              cr1.coord +
              ':' +
              SocialCalc.crToCoord(
                cr1.col + (cell.colspan || 1) - 1,
                cr1.row + (cell.rowspan || 1) - 1,
              ),
          );`,
    `        if (saveundo) {
          changes.AddUndo('redisplay\\nchangedrendervalues');
          changes.AddUndo('set ' + cr1.coord + ' all', sheet.CellToString(cell));
        }`,
    'unmerge undo',
  );
  // HTML-escape UI sinks: resize indicators, custom color input, Ctrl+S editor.
  for (const [axis, size] of [
    ['Col', 'editor.context.colwidth[mouseinfo.mouseresizecolnum]'],
    ['Row', 'editor.context.rowheight[mouseinfo.mouseresizerownum]'],
  ]) {
    result = replaceInSection(
      result,
      `TableEditorSC.ProcessEditor${axis}sizeMouseDown = function`,
      `TableEditorSC.ProcessEditor${axis}sizeMouseMove = function`,
      `        ${size} +\n`,
      `        SocialCalc.special_chars(String(${size})) +\n`,
      'resize indicator',
    );
  }
  result = replaceInSection(
    result,
    'SocialCalc.Popup.Types.ColorChooser.MakeCustom = function',
    'SocialCalc.Popup.Types.ColorChooser.ItemClicked = function',
    "      spcdata.value +\n      '\"><br><br>' +",
    "      SocialCalc.special_chars(spcdata.value) +\n      '\"><br><br>' +",
    'custom color value',
  );
  result = replaceInSection(
    result,
    'SpreadsheetControlSC.CtrlSEditor = function',
    'SpreadsheetControlSC.CtrlSEditorDone = function',
    '    editbox.innerHTML =\n      whichpart +',
    '    editbox.innerHTML =\n      SocialCalc.special_chars(whichpart) +',
    'part editor title',
  );
  result = replaceInSection(
    result,
    'SpreadsheetControlSC.CtrlSEditor = function',
    'SpreadsheetControlSC.CtrlSEditorDone = function',
    `'</textarea><br><br><input type=button ' +
      "onclick=\\"SocialCalc.CtrlSEditorDone ('socialcalc-editbox', '" +
      whichpart +
      '\\');" value="OK">';`,
    `'</textarea><br><br><input type=button value="OK">';
    editbox.lastChild.onclick = function () {
      SocialCalc.CtrlSEditorDone('socialcalc-editbox', whichpart);
    };`,
    'part editor button',
  );
  // ExecuteCommand treats its whole argument as a template (%C, %N = newline, ...).
  // Text taken from the sheet is spliced in with `%` spelled %P, the last expansion.
  result = replaceOnce(
    result,
    '  SpreadsheetControlSC.SpreadsheetControlExecuteCommand = function',
    `  SpreadsheetControlSC.EscapeCommandText = function (text) {
    return String(text).replace(/%/g, '%P');
  };
  SpreadsheetControlSC.SpreadsheetControlExecuteCommand = function`,
    'command text escape',
  );
  for (const [original, replacement] of [
    [
      "        spreadsheet.ExecuteCommand('set %C color ' +",
      "        color = SocialCalc.EscapeCommandText(color);\n        bgcolor = SocialCalc.EscapeCommandText(bgcolor);\n        spreadsheet.ExecuteCommand('set %C color ' +",
    ],
    [
      "        SocialCalc.encodeForSave(document.getElementById(s.idPrefix + 'commenttext').value),",
      "        SocialCalc.EscapeCommandText(\n          SocialCalc.encodeForSave(document.getElementById(s.idPrefix + 'commenttext').value),\n        ),",
    ],
    [
      "      s.ExecuteCommand(\n        'name define ' +",
      "      s.ExecuteCommand(SocialCalc.EscapeCommandText(\n        'name define ' +",
    ],
    [
      "          document.getElementById(s.idPrefix + 'namesdesc').value,\n      );",
      "          document.getElementById(s.idPrefix + 'namesdesc').value,\n      ));",
    ],
    [
      "s.ExecuteCommand('name delete ' + name);",
      "s.ExecuteCommand(SocialCalc.EscapeCommandText('name delete ' + name));",
    ],
  ]) {
    result = replaceOnce(result, original, replacement, 'command text');
  }
  // A saved sort range goes through decodeFromSave and may carry a real newline,
  // which no escape removes: only a plain cell:cell range is allowed to sort.
  result = replaceOnce(
    result,
    "        if (sortrange == 'A1:A1') return;\n",
    "        if (sortrange == 'A1:A1') return;\n        if (!/^\\$?[A-Za-z]+\\$?[1-9][0-9]*:\\$?[A-Za-z]+\\$?[1-9][0-9]*$/.test(sortrange)) return;\n",
    'sort range',
  );
  // Replace RegExp sinks in TestCriteria, SELECT, and save boundary decoding.
  result = replaceInSection(
    result,
    'FormulaMut.TestCriteria = function',
    'const FormulaParseMut = SocialCalc.Formula;',
    `          cond =
            SocialCalc.Formula.CompileRegex(String(basevalue.value), '', value.length)?.test(
              value,
            ) ?? false;`,
    '          cond = SocialCalc.Formula.WildcardMatch(value, criteria.toLowerCase());',
    'criteria wildcard match',
  );
  // The matcher above works from the criteria text, so the RegExp source that
  // upstream assembles per tested cell has no reader left. Take it out; the
  // value-type check after it only wants a placeholder that classifies as text.
  result = replaceInSection(
    result,
    'FormulaMut.TestCriteria = function',
    'const FormulaParseMut = SocialCalc.Formula;',
    '          basestring = SocialCalc.Formula.WildcardPatternToRegex(criteria);',
    "          basestring = '*';",
    'criteria wildcard source',
  );
  result = replaceOnce(
    result,
    '  FormulaMut.TestCriteria = function (value, type, criteria) {',
    `  FormulaMut.WildcardMatch = function (text, pattern) {
    var reached, next, swap, i, p, code, escaped, wild;
    var end = 0;
    var tokens = new Int32Array(pattern.length);
    var reach = function (positions, position) {
      while (positions[position] === 0) {
        positions[position] = 1;
        if (position == end || tokens[position] >= 0) return;
        position++;
      }
    };
    if (pattern == '*') return /^.+$/.test(text);
    for (i = 0; i < pattern.length; i++) {
      // Work on char codes (126 is ~, 42 is *, 63 is ?) so no per-character strings are made.
      code = pattern.charCodeAt(i);
      escaped = code == 126 ? pattern.charCodeAt(i + 1) : 0;
      if (escaped == 42 || escaped == 63) {
        tokens[end++] = escaped;
        i++;
      } else {
        tokens[end++] = code == 42 ? -1 : code == 63 ? -2 : code;
      }
    }
    reached = new Uint8Array(end + 1);
    next = new Uint8Array(end + 1);
    reach(reached, 0);
    for (i = 0; i < text.length; i++) {
      code = text.charCodeAt(i);
      wild = code != 10 && code != 13 && code != 8232 && code != 8233;
      next.fill(0);
      for (p = 0; p < end; p++) {
        if (reached[p] === 0) continue;
        if (tokens[p] == -1) {
          if (wild) reach(next, p);
        } else if (tokens[p] == -2 ? wild : tokens[p] == code) {
          reach(next, p + 1);
        }
      }
      swap = reached;
      reached = next;
      next = swap;
    }
    return reached[end] === 1;
  };
  FormulaMut.TestCriteria = function (value, type, criteria) {`,
    'criteria wildcard matcher',
  );
  for (const [start, end] of [
    ['SpreadsheetControlSC.SpreadsheetControlDecodeSpreadsheetSave = function', 'SpreadsheetControlSC.SettingsControls = {'],
    ['SocialCalc.SpreadsheetViewerDecodeSpreadsheetSave = function', '// Closing half of a UMD IIFE.'],
  ]) {
    // Imported room saves may be raw sheets. Return offsets into the original
    // string (not a normalized copy) so both viewers and the headless host
    // parse precisely the same records. Do not reinterpret a MIME envelope.
    result = replaceInSection(
      result, start, end,
      '    if (pos1 < 0) return parts;',
      String.raw`    if (pos1 < 0) {
      var bare = /^(\uFEFF?(?:socialcalc:)?)version:1\.[0-5](?:\r?\n|$)/.exec(str);
      if (bare) parts.sheet = { start: bare[1].length, end: str.length };
      return parts;
    }`,
      'bare room save',
    );
    result = replaceInSection(
      result,
      start,
      end,
      '    boundary = searchinfo[1];',
      `    if (searchinfo[1].length > ${MAX_SAVE_BOUNDARY_CHARS}) return parts;\n` +
        "    boundary = searchinfo[1].replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&');",
      'save boundary',
    );
  }
  // Match the value against each option on its own: a native search of the joined
  // markup takes markup length times value length when the value almost fits everywhere.
  result = replaceOnce(
    result,
    `          parameters.html[2] = options.replace(
            '<option>' + operand_value[1],
            () => '<option selected>' + operand_value[1],
          );`,
    `          var selectedOption = -1;
          for (var option = 0, optionStart = 0; option < optionSource.length; option++) {
            if (optionSource[option].startsWith(operand_value[1])) {
              selectedOption = optionStart;
              break;
            }
            optionStart += optionSource[option].length + '<option></option>'.length;
          }
          parameters.html[2] =
            selectedOption < 0
              ? options
              : options.slice(0, selectedOption) +
                '<option selected>' +
                options.slice(selectedOption + '<option>'.length);`,
    'select option match',
  );
  // PANEL takes both its show list and its panels from the room, so index the
  // list by panel number once rather than searching it again for each panel.
  // (An array, not a Set: number hashes are unseeded, so a list could collide.)
  result = replaceOnce(
    result,
    `          var showrows = [],
            showcols = [];`,
    `          var shownPanels = [];
          showindices.forEach(function (v) {
            var panel = Number(v);
            if (Number.isInteger(panel) && panel >= 0 && panel < operand_value.length) {
              shownPanels[panel] = true;
            }
          });
          var showrows = [],
            showcols = [];`,
    'panel show list',
  );
  result = replaceOnce(
    result,
    `            var showPanelFound = showindices.some(function (v) {
              return v == wanted;
            });`,
    '            var showPanelFound = shownPanels[wanted];',
    'panel show list lookup',
  );
  // Let the formula limits charge the page layout that each PANEL call redoes.
  result = replaceOnce(
    result,
    '          var forceRender = false;\n          var lastShowDimension = 0;\n',
    `          if (SocialCalc.RecalcPanelLayout) {
            SocialCalc.RecalcPanelLayout(sheet, spreadsheet.editor.context.sheetobj);
          }
          var forceRender = false;
          var lastShowDimension = 0;
`,
    'panel layout',
  );
  // Handle missing/malformed default fonts and layouts, plus sparse style tables.
  const precomputeSection = [
    'SC.PrecomputeSheetFontsAndLayouts = function',
    'SC.CalculateCellSkipData = function',
  ];
  result = replaceInSection(
    result,
    ...precomputeSection,
    '      defaultfont = sheetobj.fonts[attribs.defaultfont];',
    "      defaultfont = sheetobj.fonts[attribs.defaultfont] || '';",
    'default font lookup',
  );
  result = replaceInSection(
    result,
    ...precomputeSection,
    `      context.defaultfontstyle = parts[1];
      context.defaultfontsize = parts[2];
      context.defaultfontfamily = parts[3];`,
    `      if (parts && defaultfont.length <= ${MAX_FONT_TEXT}) {
        context.defaultfontstyle = parts[1];
        context.defaultfontsize = parts[2];
        context.defaultfontfamily = parts[3];
      }`,
    'default font parts',
  );
  result = replaceInSection(
    result,
    ...precomputeSection,
    '    for (num = 1; num < sheetobj.fonts.length; num++) {\n      s = sheetobj.fonts[num];',
    `    dparts = context.defaultfontstyle.split(' ');\n    for (num in sheetobj.fonts) {\n      if (!Object.prototype.hasOwnProperty.call(sheetobj.fonts, num) || !(num >= 1)) continue;\n      s = sheetobj.fonts[num];\n      if (!s || s.length > ${MAX_FONT_TEXT}) continue;`,
    'sparse fonts loop',
  );
  // The default font is room text, so a `*` field receives the matching field
  // of the default as it stands; it is never read as a replacement pattern
  // (`$1`, `` $` ``, `$'`) and is not copied into each entry.
  result = replaceInSection(
    result,
    ...precomputeSection,
    String.raw`      s = s.replace(/^\*/, context.defaultfontstyle);
      s = s.replace(/(.+)\*(.+)/, '$1' + context.defaultfontsize + '$2');
      s = s.replace(/\*$/, context.defaultfontfamily);
      parts = s.match(/^(\S+?) (\S+?) (\S+?) (\S.*)$/);
      if (!parts) continue;
      context.fonts[num] = {
        style: parts[1],
        weight: parts[2],
        size: parts[3],
        family: parts[4],
      };`,
    String.raw`      parts = s.match(/^(?:\*|(\S+?) (\S+?)) (\S+?) (\S.*)$/);
      if (!parts) continue;
      context.fonts[num] = {
        style: parts[1] || dparts[0],
        weight: parts[2] || dparts[1],
        size: parts[3] == '*' ? context.defaultfontsize : parts[3],
        family: parts[4] == '*' ? context.defaultfontfamily : parts[4],
      };`,
    'font defaults',
  );
  result = replaceInSection(
    result,
    ...precomputeSection,
    '      sparts = sheetobj.layouts[attribs.defaultlayout].match(layoutre);\n    } else {',
    "      sparts = (sheetobj.layouts[attribs.defaultlayout] || '').match(layoutre);\n    }\n    if (!sparts) {",
    'default layout parts',
  );
  result = replaceInSection(
    result,
    ...precomputeSection,
    '    for (num = 1; num < sheetobj.layouts.length; num++) {\n      s = sheetobj.layouts[num];',
    "    for (num in sheetobj.layouts) {\n      if (!Object.prototype.hasOwnProperty.call(sheetobj.layouts, num) || !(num >= 1)) continue;\n      s = sheetobj.layouts[num];\n      if (!s) continue;",
    'sparse layouts loop',
  );
  for (const [start, end, layout, font] of [
    ['SC.EncodeCellAttributes = function', 'SC.EncodeSheetAttributes = function', 'cell.layout', 'cell.font'],
    ['SC.EncodeSheetAttributes = function', 'SC.DecodeCellAttributes = function', 'attribs.defaultlayout', 'attribs.defaultfont'],
  ]) {
    for (const [style, firstPart, unset] of [
      [`sheet.layouts[${layout}]`, "SetAttribStar('padtop', parts[1]);", "['', '*', '*', '*', '*', '*']"],
      [`sheet.fonts[${font}]`, "SetAttribStar('fontfamily', parts[3]);", "['', '*', '*', '*']"],
    ]) {
      result = replaceInSection(
        result,
        start,
        end,
        `      parts = ${style}.match(`,
        `      parts = (${style} || '').match(`,
        'settings style lookup',
      );
      result = replaceInSection(
        result,
        start,
        end,
        `      ${firstPart}`,
        `      if (!parts) parts = ${unset};\n      ${firstPart}`,
        'settings style parts',
      );
    }
  }
  // Stored border styles and colors are arbitrary text of any length: anchor their
  // patterns so a failed match is not retried at each offset, and default the parts.
  result = replaceOnce(
    result,
    String.raw`parts = sheet.borderstyles[cell[bb]].match(/(\S+)\s+(\S+)\s+(\S.+)/);`,
    String.raw`parts = (sheet.borderstyles[cell[bb]] || '').match(/^\s*(\S+)\s+(\S+)\s+(\S.+)/) || [];`,
    'settings border parts',
  );
  result = replaceOnce(
    result,
    String.raw`parts = value.val.match(/(\S+)\s+(\S+)\s+(\S.+)/);`,
    String.raw`parts = value.val.match(/^\s*(\S+)\s+(\S+)\s+(\S.+)/) || ['', '', '', ''];`,
    'border control parts',
  );
  result = replaceEvery(
    result,
    String.raw`.match(/(-?\d+)\D+(-?\d+)\D+(-?\d+)`,
    String.raw`.match(/^\D*?(-?\d+)\D+(-?\d+)\D+(-?\d+)`,
    2,
    'color chooser channels',
  );
  // Contain per-cell recalculation exceptions and harden upstream evaluator edge cases.
  result = replaceInSection(
    result,
    'SC.RecalcTimerRoutine = function',
    'SC.RecalcCheckCell = function',
    '        SocialCalc.RecalcCheckCell(sheet, coord);',
    `        try {
          SocialCalc.RecalcCheckCell(sheet, coord);
        } catch (e) {
          delete sheet.checknamecirc;
        }`,
    'recalc check cell error',
  );
  result = replaceInSection(
    result,
    'SC.RecalcTimerRoutine = function',
    'SC.RecalcCheckCell = function',
    '      eresult = scf.evaluate_parsed_formula(cell.parseinfo, sheet, false);',
    `      try {
        eresult = scf.evaluate_parsed_formula(cell.parseinfo, sheet, false);
      } catch (e) {
        delete sheet.checknamecirc;
        eresult = { value: 0, type: 'e#VALUE!', error: 'Formula failed' };
      }`,
    'recalc eval error',
  );
  // When the cell holds text, compare the new result as text too: a loose `!=`
  // against a number would scan the whole text, outside every formula budget.
  result = replaceInSection(
    result,
    'SC.RecalcTimerRoutine = function',
    'SC.RecalcCheckCell = function',
    '      if (cell.datavalue != eresult.value || cell.valuetype != eresult.type) {',
    `      if (
        cell.datavalue != (typeof cell.datavalue == 'string' ? String(eresult.value) : eresult.value) ||
        cell.valuetype != eresult.type
      ) {`,
    'recalc value comparison',
  );
  result = replaceInSection(
    result,
    'FormulaMut.EvaluatePolish = function',
    'FormulaMut.StoreIoEventFormula = function',
    '            value1.value = value1.value.toLowerCase();\n            value2.value = value2.value.toLowerCase();',
    '            value1.value = String(value1.value).toLowerCase();\n            value2.value = String(value2.value).toLowerCase();',
    'eval text comparison',
  );
  result = replaceInSection(
    result,
    'FormulaParseMut.LookupResultType = function',
    "return 'e#VALUE!';",
    '    var table1 = typelookup[type1];',
    `    var table1 =\n      type1.length <= ${MAX_TYPE_KEY_TEXT} && Object.prototype.hasOwnProperty.call(typelookup, type1)\n        ? typelookup[type1]\n        : undefined;`,
    'lookup result type',
  );
  // `&` used to hand its result the link, HTML, wiki or widget type of an operand,
  // and an operand may be a cell of another room whose type anyone there can set.
  // Report a fixed plain-text type in its place: one that chains through further
  // joins and keeps clear of the number format just as the original type did.
  result = replaceOnce(
    result,
    '  FormulaMut.evaluate_parsed_formula = function',
    `  FormulaMut.JoinedTextType = function (type1, type2) {
    var rendered = ['th', 'tw', 'tl', 'tr'];
    var plain = ['tph', 'tpw', 'tpl', 'tpr'];
    var type = SocialCalc.Formula.LookupResultType(
      rendered[plain.indexOf(type1)] || type1,
      rendered[plain.indexOf(type2)] || type2,
      SocialCalc.Formula.TypeLookupTable.concat,
    );
    if (type == 't' || type.charAt(0) != 't') return type;
    return plain[rendered.indexOf(type)] || 'tp';
  };
  FormulaMut.evaluate_parsed_formula = function`,
    'joined text type',
  );
  result = replaceOnce(
    result,
    '          resulttype = lookup_result_type(value1.type, value2.type, typelookup.concat);\n          PushOperand(resulttype, value1.value + value2.value);',
    '          resulttype = scf.JoinedTextType(value1.type, value2.type);\n          PushOperand(resulttype, String(value1.value) + value2.value);',
    'joined text',
  );
  // Range pairs already evaluate the scalar operator. Array operands use
  // a separate cell evaluator in 3.4; use the same type and coercion there.
  result = replaceOnce(
    result,
    '      const ct = F.LookupResultType(s1.type, s2.type, F.TypeLookupTable.concat);',
    '      const ct = F.JoinedTextType(s1.type, s2.type);',
    'joined array text type',
  );
  result = replaceOnce(
    result,
    '            value: s1.value + s2.value,',
    '            value: String(s1.value) + s2.value,',
    'joined array text',
  );
  result = replaceOnce(
    result,
    "      if (!valuesubtype) valueformat = 'text-plain';",
    "      if (/^p[hwlr]$/.test(valuesubtype)) nontextvalueformat = null;\n      if (!valuesubtype) valueformat = 'text-plain';",
    'joined text display',
  );
  result = replaceInSection(
    result,
    'FormulaMut.LookupFunctions = function',
    'FormulaMut.IndexFunction = function',
    '      offsetvalue = Math.floor(offsetvalue.value);\n',
    `      offsetvalue = Math.floor(offsetvalue.value);
      if (!isFinite(offsetvalue)) {
        PushOperand(offsetvalue > 0 ? 'e#REF!' : 'e#VALUE!', 0);
        return;
      }
`,
    'lookup finite offset',
  );
  if (kernelRewrite) {
    const guards = { replaceOnce, replaceInSection, replaceEvery };
    result = patchText(result, guards);
    result = patchRecords(result, guards);
    result = patchArrays(result, guards);
    // RecalcCheckCell already clears stale errors before dependency ordering.
    // A successful evaluation must not erase a cycle found during that pass.
    result = replaceInSection(
      result,
      'SC.RecalcTimerRoutine = function',
      'SC.RecalcCheckCell = function',
      '      if (eresult.error) cell.errors = eresult.error;\n      else delete cell.errors;',
      '      if (eresult.error) cell.errors = eresult.error;',
      'dependency ordering errors',
    );
    result = replaceInSection(
      result,
      'SC.CondFmtValueCounts = function',
      'SC.CondFmtCompare = function',
      '      var parsed = SocialCalc.ParseRange(range);',
      `      var parsed = SocialCalc.RecordRange(range);
      if (!parsed) return new Map();
      var area = (parsed.cr2.row - parsed.cr1.row + 1) * (parsed.cr2.col - parsed.cr1.col + 1);
      if (area > 200000) return new Map();
      if (SocialCalc.ChargeFormatCells) SocialCalc.ChargeFormatCells(area);`,
      'conditional format counts',
    );
  }
  // A range on a sheet that is not available, or beyond the grid, decodes to
  // null. Such a formula is #REF!, which SUMPRODUCT and the lookups answer already.
  const pushRefError = "      PushOperand('e#REF!', 0);\n      return;\n    }\n";
  const breakRefError = (indent) =>
    `${indent}  resulttype = 'e#REF!';\n${indent}  break;\n${indent}}\n`;
  const firstOperandList =
    ' = SocialCalc.Formula.getStandardizedList(sheet, {\n            value: operand_value[1],\n            type: operand_type[1],\n          });\n';
  for (const [statement, check] of [
    [
      '    criteriainfo = scf.DecodeRangeParts(sheet, criteriarange.value);\n',
      `    if (!dbinfo || !criteriainfo) {\n${pushRefError}`,
    ],
    [
      '    indexinfo = scf.DecodeRangeParts(sheet, range.value, range.type);\n',
      `    if (!indexinfo) {\n${pushRefError}`,
    ],
    [
      '        let rangeinfo = SocialCalc.Formula.DecodeRangeParts(sheet, triggerTimeCellId);\n',
      '        if (!rangeinfo) return false;\n',
    ],
    [
      '        var rangeinfo = SocialCalc.Formula.DecodeRangeParts(sheet, triggerCellId);\n',
      '        if (!rangeinfo) return false;\n',
    ],
    [
      '        sourcerangeinfo = scf.DecodeRangeParts(sheet, parameterData.value);\n      }\n',
      '      if (!sourcerangeinfo) return null;\n',
    ],
    [
      '    var parameterdata = SocialCalc.Formula.getStandardizedValues(sheet, listParameter);\n',
      '    if (!parameterdata) return listValues;\n',
    ],
    [
      `          var css${firstOperandList}`,
      `          if (!css.length) {\n${breakRefError('          ')}`,
    ],
    [
      '        var optionSource = SocialCalc.Formula.getStandardizedList(sheet, parameters[1]);\n',
      `        if (!optionSource.length) {\n${breakRefError('        ')}`,
    ],
    [
      `          showindices${firstOperandList}`,
      `          if (!showindices.length) {\n${breakRefError('          ')}`,
    ],
    [
      '              type: operand_type[parameterIndex],\n            });\n',
      "            if (!panelCoordData) {\n              scf.PushOperand(operand, 'e#REF!', 0);\n              return;\n            }\n",
    ],
  ]) {
    result = replaceOnce(result, statement, statement + check, 'unavailable range');
  }
  result = replaceOnce(
    result,
    '        scf.StoreIoEventFormula(fname, coord, foperand, sheet, fobj[6]);\n',
    `        if (scf.StoreIoEventFormula(fname, coord, foperand, sheet, fobj[6]) === false) {
          scf.PushOperand(operand, 'e#REF!', 0);
          return errortext;
        }
`,
    'unavailable event range',
  );
  // A scoped result will be consumed by the evaluator again. Keep its
  // start|end| reference rather than exporting the public start:end spelling.
  // A private marker distinguishes this from named formulas and bare spills.
  result = replaceOnce(
    result,
    '  FormulaMut.EvaluateFormulaTokens = function',
    "  const scopeRange = Symbol('scope range');\n  FormulaMut.EvaluateFormulaTokens = function",
    'internal range marker',
  );
  result = replaceOnce(
    result,
    '      return scf.EvaluatePolish(resolved, revpolish, sheet, allowrangereturn);',
    '      return scf.EvaluatePolish(resolved, revpolish, sheet, allowrangereturn ? scopeRange : false);',
    'internal range return',
  );

  // The text of a defined name may hold a line break; a range result carrying
  // one has no two corners to read and refers to nothing.
  result = replaceOnce(
    result,
    "        smatch = vmatch[1].indexOf('!');\n",
    `        if (!vmatch) return { value: 0, type: 'e#REF!', error: '#REF!' };
        if (allowrangereturn === scopeRange && !errortext) return { value, type: valuetype, error: errortext };
        smatch = vmatch[1].indexOf('!');
`,
    'range result corners',
  );
  // Names have no cell of their own, so all of them keep their IO parameters
  // under one key: a name evaluated as an argument of SELECT can overwrite or
  // delete the entry SELECT filed a moment earlier.
  result = replaceOnce(
    result,
    '    var argdef = argList[fname];\n',
    '    var argdef = argList[fname];\n    var ownParameters = sheet.ioParameterList[coord];\n',
    'IO own parameters',
  );
  result = replaceOnce(
    result,
    "      case 'SELECT':\n        var parameters = sheet.ioParameterList[coord];",
    "      case 'SELECT':\n        var parameters = (sheet.ioParameterList[coord] = ownParameters);",
    'select parameters',
  );
  // A cell's undo entry names its styles by their numbers in this sheet's
  // tables, yet the room and the other tabs run it too, and each numbers its
  // tables after the save it loaded. So an Undo opens with one `set style
  // <table> <number> <text>` line per style, the text written as a save writes
  // it, and `set <cell> all` looks its numbers up in those lines. A style that
  // no longer fits the frame is left out and the cell keeps the style it has.
  // Engines without this patch pass over `set style`.
  result = replaceOnce(
    result,
    '  SC.SheetUndo = function (sheet) {',
    `  SC.DefineStyles = function (sheet, cmdstr) {
    var cmd = new SocialCalc.Parse(cmdstr);
    var size = JSON.stringify(cmdstr).length;
    var room = size > ${MAX_UNDO_FRAME} ? Infinity : ${MAX_UNDO_FRAME - UNDO_FRAME_ENVELOPE} - size;
    var seen = {};
    var result = '';
    var cell, name, atype, key, line;
    for (; !cmd.EOF(); cmd.NextLine()) {
      if (cmd.NextToken() != 'set' || !cmd.NextToken() || cmd.NextToken() != 'all') continue;
      cell = {};
      try {
        sheet.CellFromStringParts(cell, cmd.RestOfString().split(':'), 1);
      } catch (e) {
        continue;
      }
      for (name in SocialCalc.CellPropertiesTable) {
        atype = SocialCalc.CellPropertiesTable[name];
        key = atype + ' ' + cell[name];
        if (!cell[name] || seen[key]) continue;
        seen[key] = true;
        result = result || 'set style\\n';
        line = sheet.GetStyleString(atype, cell[name]);
        if (typeof line != 'string') continue;
        if (/format$/.test(atype)) line = SocialCalc.encodeForSave(line);
        line = 'set style ' + key + ' ' + line + '\\n';
        size = JSON.stringify(line).length;
        if (size > room) continue;
        room -= size;
        result += line;
      }
    }
    return result;
  };
  SC.SheetUndo = function (sheet) {`,
    'undo style definitions',
  );
  result = replaceOnce(
    result,
    '    sheet.changes.Undo();\n    sheet.ScheduleSheetCommands(cmdstr, false);',
    '    sheet.changes.Undo();\n    sheet.ScheduleSheetCommands(SocialCalc.DefineStyles(sheet, cmdstr) + cmdstr, false);',
    'undo batch',
  );
  result = replaceOnce(
    result,
    '        } else if (/^[a-z]{1,2}(:[a-z]{1,2})?$/i.test(what)) {\n',
    `        } else if (what == 'style') {
          cmd.styles = cmd.styles || {};
          pos = rest.indexOf(' ');
          if (pos > 0 && sheet[attrib + 'hash']) {
            val = rest.substring(pos + 1);
            if (/format$/.test(attrib)) val = SocialCalc.decodeFromSave(val);
            cmd.styles[attrib + ' ' + rest.substring(0, pos)] = sheet.GetStyleNum(
              attrib,
              val,
              attrib != 'layout',
            );
          }
        } else if (/^[a-z]{1,2}(:[a-z]{1,2})?$/i.test(what)) {
`,
    'set style',
  );
  result = replaceOnce(
    result,
    '                  sheet.cells[cr] = Object.assign(new SocialCalc.Cell(cr), basecell, { coord: cr });',
    `                  cell = Object.assign(new SocialCalc.Cell(cr), basecell, { coord: cr });
                  for (name in SocialCalc.CellPropertiesTable) {
                    attribtable = SocialCalc.CellPropertiesTable[name];
                    if (cmd.styles && cell[name]) {
                      num = cmd.styles[attribtable + ' ' + cell[name]];
                      cell[name] = num === undefined ? sheet.cells[cr][name] : num;
                    }
                    SocialCalc.DropUnknownStyle(sheet, cell, name, attribtable);
                  }
                  sheet.cells[cr] = cell;`,
    'set all styles',
  );
  // Looking a style up by its text has to give that style back, whatever the
  // save did: it may repeat a text, give one number two texts, hold an empty
  // entry (though never an empty layout, which a save cannot write) or use the
  // name of an Object.prototype member.
  result = replaceEvery(result, /(sheet\.\w+hash) = \{\};/g, '$1 = Object.create(null);', 6, 'style hash');
  result = replaceOnce(
    result,
    '  SC.Sheet.prototype.GetStyleNum = function (atype, style) {\n    return SocialCalc.GetStyleNum(this, atype, style);',
    '  SC.Sheet.prototype.GetStyleNum = function (atype, style, keepempty) {\n    return SocialCalc.GetStyleNum(this, atype, style, keepempty);',
    'style lookup method',
  );
  result = replaceOnce(
    result,
    `  SC.GetStyleNum = function (sheet, atype, style) {
    var num;
    if (style.length == 0) return 0;
    num = sheet[atype + 'hash'][style];
    if (!num) {
`,
    `  SC.DropUnknownStyle = function (sheet, owner, name, atype) {
    if (owner[name] !== undefined && typeof sheet[atype + 's'][owner[name]] != 'string') {
      owner[name] = 0;
    }
  };
  SC.GetStyleNum = function (sheet, atype, style, keepempty) {
    var num;
    if (style.length == 0 && !keepempty) return 0;
    num = sheet[atype + 'hash'][style];
    if (sheet[atype + 's'][num] !== style) {
`,
    'style lookup',
  );
  result = replaceOnce(
    result,
    `      ahash = sheetobj[a + 'hash'];
      for (i = 1; i < newa.length; i++) {
        newxlat[ahash[newa[i]]] = i;
      }
`,
    `      ahash = Object.create(null);
      for (i = 1; i < newa.length; i++) {
        ahash[newa[i]] = i;
      }
      for (v in used) {
        newxlat[v] = ahash[sheetobj[a + 's'][v]];
      }
`,
    'saved style numbers',
  );
  // Left in place, a number without an entry in the save would come to mean
  // whichever style the sheet adds next.
  result = replaceOnce(
    result,
    '    SocialCalc.ParseSheetSave(savedsheet, this);\n',
    `    var coord, name, i;
    try {
      SocialCalc.ParseSheetSave(savedsheet, this);
    } finally {
      for (coord in this.cells) {
        for (name in SC.CellPropertiesTable) {
          SC.DropUnknownStyle(this, this.cells[coord], name, SC.CellPropertiesTable[name]);
        }
      }
      for (i = 0; i < SC.sheetfieldsxlat.length; i++) {
        SC.DropUnknownStyle(this, this.attribs, SC.sheetfieldsxlat[i], SC.sheetfieldsxlatxlt[i]);
      }
    }
`,
    'saved style references',
  );
  // The two hosts share this exact engine adapter. A per-sheet comparison
  // index owns no keys after reset and never interns styles as object names.
  result = replaceOnce(result, '  SC.Sheet = function () {', `  SC.TextIndex = function () {
    var root = null;
    function height(n) { return n ? n.height : 0; }
    function update(n) {
      n.height = 1 + Math.max(height(n.left), height(n.right));
      return n;
    }
    function rotate(n, side, other) {
      var child = n[side];
      n[side] = child[other];
      child[other] = update(n);
      return update(child);
    }
    function put(n, key, value) {
      if (!n) return {key:key, value:value, height:1, left:null, right:null};
      if (key === n.key) { n.value = value; return n; }
      var side = key < n.key ? 'left' : 'right';
      var other = side === 'left' ? 'right' : 'left';
      var child = n[side] = put(n[side], key, value);
      if (height(child) - height(n[other]) < 2) return update(n);
      if (height(child[other]) > height(child[side])) n[side] = rotate(child, other, side);
      return rotate(n, side, other);
    }
    this.set = function (key, value) { root = put(root, String(key), value); };
    this.get = function (key) {
      key = String(key);
      for (var n = root; n; n = key < n.key ? n.left : n.right) {
        if (key === n.key) return n.value;
      }
    };
    this.has = function (key) { return this.get(key) !== undefined; };
    this.clear = function () { root = null; };
  };
  SC.ReindexStyles = function (sheet) {
    ['layout','font','color','borderstyle','cellformat','valueformat'].forEach(function(kind) {
      var index = sheet[kind+'hash'];
      index.clear();
      sheet[kind+'s'].forEach(function (value, num) {
        if (num && typeof value === 'string') index.set(value, num);
      });
    });
  };
  SC.Sheet = function () {`, 'sheet-local text index');
  result = replaceEvery(result, /(sheet\.\w+hash) = Object\.create\(null\);/g, '$1 = new SocialCalc.TextIndex();', 6, 'style indexes');
  // Build from the final slots, not intermediate redefinitions in the save.
  result = replaceEvery(result, /          sheetobj\.\w+hash\[.*?\] = parts\[1\] - 0;\n/g, '', 6, 'deferred style index');
  result = replaceOnce(result, '    SocialCalc.SanitizeSpills(sheetobj);', '    SocialCalc.ReindexStyles(sheetobj);\n    SocialCalc.SanitizeSpills(sheetobj);', 'index final styles');
  result = replaceOnce(result, "    num = sheet[atype + 'hash'][style];", "    num = sheet[atype + 'hash'].get(style);", 'get style slot');
  result = replaceOnce(result, "      sheet[atype + 'hash'][style] = num;", "      sheet[atype + 'hash'].set(style, num);", 'set style slot');
  result = replaceOnce(result, '      ahash = Object.create(null);', '      ahash = new SocialCalc.TextIndex();', 'local save index');
  result = replaceOnce(result, '        ahash[newa[i]] = i;', '        ahash.set(newa[i], i);', 'index saved styles');
  result = replaceOnce(result, "        newxlat[v] = ahash[sheetobj[a + 's'][v]];", "        newxlat[v] = ahash.get(sheetobj[a + 's'][v]);", 'saved style index');
  result = replaceOnce(result, '      var counts = new Map();', '      var counts = new SocialCalc.TextIndex();', 'conditional format index');
  result = replaceOnce(result, '      var first = new Map(),\n        counts = new Map(),', '      var first = new SocialCalc.TextIndex(),\n        counts = new SocialCalc.TextIndex(),', 'unique value indexes');
  result = replaceInSection(result, 'SC.RecalcCheckCell = function', 'SC.Parse = function',
    '          } else if (!sheetref) {\n',
    `          } else if (!sheetref) {
            if (SocialCalc.RecalcDirectAllowed && !SocialCalc.RecalcDirectAllowed(ttext, parseinfo)) continue;
`, 'direct dependency charge');
  result = replaceOnce(result, '      newsheet.ParseSheetSave(str);',
    `      newsheet.ParseSheetSave(str);
      if (SocialCalc.MeterSiblingCells) newsheet.cells = SocialCalc.MeterSiblingCells(newsheet.cells);`,
    'meter parsed sibling reads');
  return result;
}
