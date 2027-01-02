// not Bend: bridge the upstream JS handlers to EtherCalc's literal FIND and SUBSTITUTE.
// Text functions new in SocialCalc 3.3: TEXT, wildcard XMATCH/XLOOKUP and REGEX*.
//
// REGEXMATCH, REGEXEXTRACT and REGEXREPLACE accept LITERAL patterns only. A
// pattern is room data, and one backtracking pattern can stall the Worker
// isolate and every visitor's tab; JavaScript cannot interrupt a running RegExp.
// - Supported: non-empty plain text, case-sensitive, with metacharacters escaped
//   by a backslash (`\.`, `\$`, `\\`, ...).
// - Everything else is #VALUE!: anchors, classes, groups, quantifiers,
//   alternation, `\d`-style escapes, empty patterns, and `\1`..`\9` in the
//   replacement (a literal has no groups).
// Searches go through the FIND and SUBSTITUTE handlers, which formula-limits.ts
// replaces with linear-time, budgeted ones.

const REGEX_COMPILE = String.raw`  FormulaMut.CompileRegex = function (pattern, flags, textLength = 0) {
    if (pattern.length > 256 || /\\[1-9k]/.test(pattern)) return null;
    const syntax = pattern.replace(/\\[\s\S]/g, '_');
    if (/\(\?|\)[*+]|[|{}]/.test(syntax)) return null;
    let paths = (textLength + 1) * (pattern.length + 1);
    for (const ch of syntax) {
      if (ch === '*' || ch === '+') paths *= textLength + 1;
      if (ch === '?') paths *= 2;
    }
    if (paths > 4e6) return null;
    try {
      return new RegExp(pattern, flags);
    } catch {
      return null;
    }
  };
`;
const REGEX_LITERAL = String.raw`  FormulaMut.RegexLiteral = function (pattern) {
    var escaped = /\\([\\^$.*+?()[\]{}|\/-])/g;
    if (/[\\^$.*+?()[\]{}|]/.test(pattern.replace(escaped, ''))) return null;
    return pattern.replace(escaped, '$1');
  };
  FormulaMut.ContainsLiteral = function (sheet, text, literal) {
    var found = [];
    SocialCalc.Formula.FunctionList['FIND'][0](
      'FIND',
      found,
      [
        { type: 't', value: text },
        { type: 't', value: literal },
      ],
      sheet,
    );
    return found[0].type == 'n';
  };
`;

const REGEX_REPLACEMENT = String.raw`    var out = '';
    for (var i = 0; i < repl.length; i++) {
      var ch = repl.charAt(i);
      if (ch == '$') {
        out += '$$';
        continue;
      }
      if (ch == '\\') {
        var next = repl.charAt(i + 1);
        if (next == '\\') {
          out += '\\';
          i++;
          continue;
        }
        if (next >= '1' && next <= '9') {
          out += '$' + next;
          i++;
          continue;
        }
        out += '\\';
        continue;
      }
      out += ch;
    }
    return out;
`;
const LITERAL_REPLACEMENT = String.raw`    if (/\\[1-9]/.test(repl.replace(/\\\\/g, ''))) return null;
    return repl.replace(/\\\\/g, '\\');
`;

const REGEX_EXTRACT = `    var m = re.exec(textOp.value);
    if (!m) {
      operand.push({
        type: 'e#N/A',
        value: 0,
      });
      return;
    }
    var groups = m.length - 1;
    if (groups <= 1) {
      var text = groups == 1 ? m[1] || '' : m[0];
      scf.PushOperand(operand, 't', text);
      return;
    }
    var cells = [];
    for (var g = 1; g <= groups; g++)
      cells.push({
        type: 't',
        value: m[g] || '',
      });
    operand.push({
      type: 'array',
      value: {
        rows: 1,
        cols: groups,
        cells: [cells],
      },
    });
`;
const LITERAL_EXTRACT = `    if (!scf.ContainsLiteral(sheet, textOp.value, literal)) {
      operand.push({
        type: 'e#N/A',
        value: 0,
      });
      return;
    }
    scf.PushOperand(operand, 't', literal);
`;

// Preserve the upstream product ceiling for actual replacements. Test for
// a miss only on the over-limit path, after validating both literal arguments.
const OVER_PRODUCT = '(textOp.value.length + 1) * (replOp.value.length + 1) > 1e6';
const REPLACE_LIMIT = `    if (${OVER_PRODUCT}) {
      operand.push({
        type: 'e#VALUE!',
        value: 0,
      });
      return;
    }
`;
const REGEX_REPLACE = `    var jsReplacement = scf.TranslateRegexReplacement(replOp.value);
    var result = textOp.value.replace(re, jsReplacement);
    scf.PushOperand(operand, 't', result);
`;
const LITERAL_REPLACE = `    var replacement = scf.TranslateRegexReplacement(replOp.value);
    if (replacement === null) {
      operand.push({
        type: 'e#VALUE!',
        value: 0,
      });
      return;
    }
    if (${OVER_PRODUCT} && scf.ContainsLiteral(sheet, textOp.value, literal)) {
      scf.PushOperand(operand, 'e#VALUE!', 0);
      return;
    }
    scf.FunctionList['SUBSTITUTE'][0](
      'SUBSTITUTE',
      operand,
      [
        { type: 't', value: replacement },
        { type: 't', value: literal },
        { type: 't', value: textOp.value },
      ],
      sheet,
    );
`;

/** Applies to 3.4 sources already patched with `FormulaMut.WildcardMatch` and escaped formats. */
export function patchText(source, { replaceOnce, replaceInSection, replaceEvery }) {
  // Formats return display HTML whose text is escaped, so every `<` left opens
  // a style span. Drop those first, then decode each entity exactly once.
  let result = replaceOnce(
    source,
    "    return html.replace(/&nbsp;/g, ' ').replace(/<[^>]*>/g, '');\n",
    `    var entities = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"' };
    return html.replace(/<[^>]*>/g, '').replace(/&(nbsp|amp|lt|gt|quot);/g, function (_, name) {
      return entities[name];
    });
`,
    'TEXT plain text',
  );

  // WildcardMatch keeps the 3.3 rules: the whole cell must match, `~*` and `~?`
  // are literal, any other `~` is itself, and a lone `*` skips empty text.
  const scan = ['FormulaMut.ScanLookupVector = function', 'FormulaMut.XMatchFunction = function'];
  result = replaceInSection(
    result,
    ...scan,
    '      const patternText = scf.WildcardPatternToRegex(lookupvalue.value);\n',
    '',
    'lookup wildcard pattern',
  );
  result = replaceInSection(
    result,
    ...scan,
    "if (scf.CompileRegex(patternText, '', text.length)?.test(text)) return idx;",
    'if (scf.WildcardMatch(text, lookupvalue.value)) return idx;',
    'lookup wildcard match',
  );

  for (const [original, replacement, label] of [
    [REGEX_COMPILE, REGEX_LITERAL, 'regex compiler'],
    [REGEX_REPLACEMENT, LITERAL_REPLACEMENT, 'regex replacement text'],
    ['re.test(textOp.value) ? 1 : 0', 'scf.ContainsLiteral(sheet, textOp.value, literal) ? 1 : 0', 'REGEXMATCH'],
    [REGEX_EXTRACT, LITERAL_EXTRACT, 'REGEXEXTRACT'],
    [REPLACE_LIMIT, '', 'move replacement ceiling after literal validation'],
    [REGEX_REPLACE, LITERAL_REPLACE, 'REGEXREPLACE'],
    [
      "'Returns true if any part of text matches regular_expression. '",
      "'Returns true if text contains regular_expression, which must be literal text with special characters escaped by \\\\; other patterns return #VALUE!. '",
      'REGEXMATCH help',
    ],
    [
      "'Returns the first matching substring of text against regular_expression, or the first capturing group if the pattern has exactly one; #N/A if no match. '",
      "'Returns regular_expression if text contains it, otherwise #N/A. It must be literal text with special characters escaped by \\\\; other patterns return #VALUE!. '",
      'REGEXEXTRACT help',
    ],
    [
      "'Replaces every match of regular_expression in text with replacement; replacement may use \\\\1..\\\\9 to refer to captured groups. '",
      "'Replaces every occurrence of regular_expression in text with replacement. It must be literal text with special characters escaped by \\\\; other patterns, and \\\\1..\\\\9 in replacement, return #VALUE!. '",
      'REGEXREPLACE help',
    ],
  ]) {
    result = replaceOnce(result, original, replacement, label);
  }
  // An empty literal is refused here too.
  return replaceEvery(
    result,
    /var re = scf\.CompileRegex\(patOp\.value, 'g?', textOp\.value\.length\);\n {4}if \(!re\) \{/g,
    'var literal = scf.RegexLiteral(patOp.value);\n    if (!literal) {',
    3,
    'regex pattern',
  );
}
