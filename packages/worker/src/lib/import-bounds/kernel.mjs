function word_to_u32(w) {
  let x = 0;
  for (let i = 0; w.$ === "WCon"; i++) {
    x |= Number(w.head) << i;
    w = w.tail;
  }
  return x >>> 0;
}

function u32_to_word(x) {
  let w = {$: "WNil"};
  for (let i = 31; i >= 0; i--) {
    w = {$: "WCon", head: ((x >>> i) & 1) === 1, tail: w};
  }
  return w;
}

function cmp_new(a, b) {
  return {$: a < b ? "LT" : a === b ? "EQ" : "GT"};
}

function tup_new(a, b) {
  return {$: "Tuple", fst: a, snd: b};
}

function nat_divmod(a, b) {
  return tup_new(b && Math.trunc(a / b), b ? a % b : a);
}

function nat_chk(n) {
  if (n > 281474976710655) {
    throw "bend: a Nat past the largest immediate 2^48-1";
  }
  return n;
}

function nat_in(n) {
  if (!Number.isInteger(n) || n < 0 || n > 2 ** 53) {
    throw "bend: expected a Nat host number: an integer from 0 to 2^53";
  }
  return n;
}

function f32_show(x) {
  let s = "nan";
  for (let p = 1; x === x && p <= 9 && f32_round(s) !== x; p += 1) {
    s = String(Number(x.toExponential(p - 1)));
  }
  return (Object.is(x, -0) ? "-0" : s).replace("Infinity", "inf");
}

function f32_bits(x) {
  return new Uint32Array(new Float32Array([x]).buffer)[0];
}

function f32_from_bits(u) {
  return new Float32Array(new Uint32Array([u]).buffer)[0];
}

function f32_read(s) {
  const re = /^[\t\n\v\f\r ]*[+-]?((\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?|inf(inity)?|nan)$/i;
  return re.test(s) ? {$: "Some", value: f32_round(
    s.replace(/inf\w*/i, "Infinity"))} : {$: "None"};
}

const f32_round = function f32_round(s) {
  const d = Number(s);
  const a = Math.abs(d);
  const f = Math.fround(a);
  const g = 2 * a - Math.min(f, 2 ** 128);
  if (g === f || Math.fround(g) !== g || g === Infinity) {
    return Math.sign(d) * f;
  }
  let k = 0;
  while (a * 2 ** k % 1 !== 0) {
    k += 1;
  }
  const [, i, r, e] = /(\d*)\.?(\d*)(?:e([+-]?\d+))?$/i.exec(s);
  const n = Number(e ?? 0) - r.length;
  const x = BigInt(i + r) * 2n ** BigInt(k) * 10n ** BigInt(Math.max(n, 0));
  const y = BigInt(a * 2 ** k) * 10n ** BigInt(Math.max(-n, 0));
  return Math.sign(d) * (x === y || x > y !== g > f ? f : g);
};

const char_new = function char_new(c) {
  return c < 55296 ? String.fromCharCode(c) : c >= 57344 && c <= 1114111 ? String.fromCodePoint(c) : String.fromCharCode(56320, c >>> 22, c >>> 11 & 2047, c & 2047);
};

function char_len(s, at = 0) {
  const c = s.codePointAt(at);
  return c === 0xDC00 ? 4 : c > 0xFFFF ? 2 : 1;
}

function char_code(s) {
  return s.length < 4 ? s.codePointAt(0)
    : (s.charCodeAt(1) << 22 | s.charCodeAt(2) << 11 | s.charCodeAt(3)) >>> 0;
}

function string_contains(s, p) {
  // A match starts at a Char, not inside a packed U32 code.
  for (let at = 0; at <= s.length; at += char_len(s, at)) {
    if (s.startsWith(p, at)) {
      return true;
    }
  }
  return false;
}

function str_out(s) {
  return s.replace(/\uDC00[^]{3}/gu, "\uFFFD");
}

function str_in(s) {
  return s.replace(/\p{Cs}/gu, "\uFFFD");
}

// Array
// =====

function array_new(d, v, lgs) {
  if (d > 31 - lgs) {
    throw "bend: an array past the deepest block class 31 (depth + log2 words per cell)";
  }
  return Array(2 ** d).fill(v);
}

function array_node(a, b) {
  if (a.length !== b.length) {
    throw "bend: runtime fail-stop";
  }
  return a.concat(b);
}

function array_swap(a, i, v) {
  const old = a[i &= a.length - 1];
  a[i] = v;
  return tup_new(a, old);
}

// Run
// ===

function run_tail(f, x) {
  return {$: "$JMP", f: f.j?.f === f ? f.j : f, x};
}

function run_clo(j) {
  const f = (x) => run_loop(j(x));
  f.j = j;
  j.f = f;
  return f;
}

function run_loop(r) {
  while (r !== null && typeof r === "object" && r.$ === "$JMP") {
    r = r.f(r.x);
  }
  return r;
}

function run_lib(f, n) {
  return (...a) => a.length < n ? run_lib((...b) => f(...a, ...b), n - a.length)
    : run_loop(f(...a));
}

// Effect
// ======

const $0eff = Object.create(null);
const io_file_append = new Set();

function io_eff(k, run) {
  if (arguments.length > 2) {
    throw new Error("bend: " + k + " takes no need: an effect that waits parks itself");
  }
  if (k in $0eff) {
    throw new Error("bend: two effects register " + k);
  }
  $0eff[k] = run;
}
// Program
// =======

function $choose_bool(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $choose_nat(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $choose_state(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $choose_fchar(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $formula_char(_code_0) {
  return $choose_fchar($$Nat_is_eq(_code_0, 34), {$: "FcDQuote"}, $$choose_fchar($$Nat_is_eq(_code_0, 39), {$: "FcSQuote"}, $$choose_fchar($$Nat_is_eq(_code_0, 33), {$: "FcBang"}, $$choose_fchar($$Nat_is_eq(_code_0, 58), {$: "FcColon"}, $$choose_fchar($$Nat_is_eq(_code_0, 10), {$: "FcNewline"}, $$choose_fchar($$Nat_is_eq(_code_0, 13), {$: "FcNewline"}, {$: "FcOther"}))))));
}

function $formula_next_state(_state_0, _ch_0, _next_same_0, _reset_nl_0) {
  if (_state_0.$ === "FsCode") {
    if (_ch_0.$ === "FcDQuote") {
      return {$: "FsDoubleQuote"};
    } else if (_ch_0.$ === "FcSQuote") {
      return {$: "FsSingleQuote"};
    } else if (_ch_0.$ === "FcBang") {
      return {$: "FsCode"};
    } else if (_ch_0.$ === "FcNewline") {
      return {$: "FsCode"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FsCode"};
    } else {
      return {$: "FsCode"};
    }
  } else if (_state_0.$ === "FsDoubleQuote") {
    if (_ch_0.$ === "FcDQuote") {
      if (_next_same_0) {
        return {$: "FsDoubleQuote"};
      } else {
        return {$: "FsCode"};
      }
    } else if (_ch_0.$ === "FcNewline") {
      if (_reset_nl_0) {
        return {$: "FsCode"};
      } else {
        return {$: "FsDoubleQuote"};
      }
    } else if (_ch_0.$ === "FcSQuote") {
      return {$: "FsDoubleQuote"};
    } else if (_ch_0.$ === "FcBang") {
      return {$: "FsDoubleQuote"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FsDoubleQuote"};
    } else {
      if (_reset_nl_0) {
        return {$: "FsCode"};
      } else {
        return {$: "FsDoubleQuote"};
      }
    }
  } else {
    if (_ch_0.$ === "FcSQuote") {
      if (_next_same_0) {
        return {$: "FsSingleQuote"};
      } else {
        return {$: "FsCode"};
      }
    } else if (_ch_0.$ === "FcNewline") {
      if (_reset_nl_0) {
        return {$: "FsCode"};
      } else {
        return {$: "FsSingleQuote"};
      }
    } else if (_ch_0.$ === "FcDQuote") {
      return {$: "FsSingleQuote"};
    } else if (_ch_0.$ === "FcBang") {
      return {$: "FsSingleQuote"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FsSingleQuote"};
    } else {
      if (_reset_nl_0) {
        return {$: "FsCode"};
      } else {
        return {$: "FsSingleQuote"};
      }
    }
  }
}

function $formula_action(_state_0, _ch_0, _next_same_0, _next_bang_0) {
  if (_state_0.$ === "FsCode") {
    if (_ch_0.$ === "FcBang") {
      return {$: "FaRewriteBare"};
    } else if (_ch_0.$ === "FcDQuote") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcSQuote") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcNewline") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FaNone"};
    } else {
      return {$: "FaNone"};
    }
  } else if (_state_0.$ === "FsDoubleQuote") {
    if (_ch_0.$ === "FcDQuote") {
      if (_next_same_0) {
        return {$: "FaSkipEscaped"};
      } else {
        return {$: "FaNone"};
      }
    } else if (_ch_0.$ === "FcSQuote") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcBang") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcNewline") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FaNone"};
    } else {
      return {$: "FaNone"};
    }
  } else {
    if (_ch_0.$ === "FcSQuote") {
      if (_next_same_0) {
        return {$: "FaSkipEscaped"};
      } else {
        if (_next_bang_0) {
          return {$: "FaRewriteQuoted"};
        } else {
          return {$: "FaNone"};
        }
      }
    } else if (_ch_0.$ === "FcDQuote") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcBang") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcNewline") {
      return {$: "FaNone"};
    } else if (_ch_0.$ === "FcOther") {
      return {$: "FaNone"};
    } else {
      return {$: "FaNone"};
    }
  }
}

function $ends_save_field(_ch_0) {
  if (_ch_0.$ === "FcDQuote") {
    return false;
  } else if (_ch_0.$ === "FcSQuote") {
    return false;
  } else if (_ch_0.$ === "FcBang") {
    return false;
  } else if (_ch_0.$ === "FcNewline") {
    return true;
  } else if (_ch_0.$ === "FcOther") {
    return false;
  } else {
    return true;
  }
}

function $is_bang(_ch_0) {
  if (_ch_0.$ === "FcDQuote") {
    return false;
  } else if (_ch_0.$ === "FcSQuote") {
    return false;
  } else if (_ch_0.$ === "FcBang") {
    return true;
  } else if (_ch_0.$ === "FcNewline") {
    return false;
  } else if (_ch_0.$ === "FcOther") {
    return false;
  } else {
    return false;
  }
}

function $is_rewrite(_action_0) {
  if (_action_0.$ === "FaNone") {
    return false;
  } else if (_action_0.$ === "FaSkipEscaped") {
    return false;
  } else if (_action_0.$ === "FaRewriteBare") {
    return true;
  } else {
    return true;
  }
}

function $is_field_sep(_fmt_0, _code_0) {
  if (_fmt_0.$ === "TdfCsv") {
    return $Nat_is_eq(_code_0, 44);
  } else {
    return $Nat_is_eq(_code_0, 9);
  }
}

function $field_sep(_fmt_0) {
  if (_fmt_0.$ === "TdfCsv") {
    return 44;
  } else {
    return 9;
  }
}

function $quote_opens(_fmt_0, _field_empty_0) {
  if (_fmt_0.$ === "TdfCsv") {
    return true;
  } else {
    return _field_empty_0;
  }
}

function $csv_needs_quote(_code_0) {
  return $choose_bool($$Nat_is_eq(_code_0, 44), true, $$choose_bool($$Nat_is_eq(_code_0, 34), true, $$choose_bool($$Nat_is_eq(_code_0, 10), true, $$Nat_is_eq(_code_0, 13))));
}

function $should_emit_trailing_row(_field_non_empty_0, _row_non_empty_0, _just_exited_quote_0) {
  if (_field_non_empty_0) {
    return true;
  } else {
    if (_row_non_empty_0) {
      return true;
    } else {
      return _just_exited_quote_0;
    }
  }
}

function $is_high_surrogate_hi_byte(_hi_byte_0) {
  return $choose_bool($$Nat_is_le(216, _hi_byte_0), $$Nat_is_le(_hi_byte_0, 219), false);
}

function $safe_utf16_prefix_len(_len_0, _budget_0, _last_hi_byte_0) {
  return $choose_nat($$Nat_is_le(_len_0, _budget_0), _len_0, $$choose_nat($$Nat_is_eq(_budget_0, 0), 0, $$choose_nat($$is_high_surrogate_hi_byte(_last_hi_byte_0), (_budget_0 < 1 ? 0 : _budget_0 - 1), _budget_0)));
}

function $enc_state(_s_0) {
  if (_s_0.$ === "FsCode") {
    return 0;
  } else if (_s_0.$ === "FsDoubleQuote") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_action(_a_0) {
  if (_a_0.$ === "FaNone") {
    return 0;
  } else if (_a_0.$ === "FaSkipEscaped") {
    return 1;
  } else if (_a_0.$ === "FaRewriteBare") {
    return 2;
  } else {
    return 3;
  }
}

function $decode_state(_code_0) {
  return $choose_state($$Nat_is_eq(_code_0, 0), {$: "FsCode"}, $$choose_state($$Nat_is_eq(_code_0, 1), {$: "FsDoubleQuote"}, {$: "FsSingleQuote"}));
}

function $enc_fchar(_ch_0) {
  if (_ch_0.$ === "FcDQuote") {
    return 0;
  } else if (_ch_0.$ === "FcSQuote") {
    return 1;
  } else if (_ch_0.$ === "FcBang") {
    return 2;
  } else if (_ch_0.$ === "FcNewline") {
    return 3;
  } else if (_ch_0.$ === "FcOther") {
    return 4;
  } else {
    return 5;
  }
}

function $decode_fchar(_code_0) {
  return $choose_fchar($$Nat_is_eq(_code_0, 0), {$: "FcDQuote"}, $$choose_fchar($$Nat_is_eq(_code_0, 1), {$: "FcSQuote"}, $$choose_fchar($$Nat_is_eq(_code_0, 2), {$: "FcBang"}, $$choose_fchar($$Nat_is_eq(_code_0, 3), {$: "FcNewline"}, $$choose_fchar($$Nat_is_eq(_code_0, 5), {$: "FcColon"}, {$: "FcOther"})))));
}

function $probe_char(_code_0) {
  return $enc_fchar($$formula_char(_code_0));
}

function $probe_ends_save_field(_code_0) {
  return $ends_save_field($$formula_char(_code_0));
}

function $probe_next_state(_st_0, _ch_0, _next_same_0, _reset_nl_0) {
  return $enc_state($$formula_next_state($$decode_state(_st_0), $$decode_fchar(_ch_0), _next_same_0, _reset_nl_0));
}

function $probe_action(_st_0, _ch_0, _next_same_0, _next_bang_0) {
  return $enc_action($$formula_action($$decode_state(_st_0), $$decode_fchar(_ch_0), _next_same_0, _next_bang_0));
}

function $probe_is_field_sep(_is_tsv_0, _code_0) {
  if (_is_tsv_0) {
    return $is_field_sep({$: "TdfTsv"}, _code_0);
  } else {
    return $is_field_sep({$: "TdfCsv"}, _code_0);
  }
}

function $probe_field_sep(_is_tsv_0) {
  if (_is_tsv_0) {
    return $field_sep({$: "TdfTsv"});
  } else {
    return $field_sep({$: "TdfCsv"});
  }
}

function $probe_quote_opens(_is_tsv_0, _field_empty_0) {
  if (_is_tsv_0) {
    return $quote_opens({$: "TdfTsv"}, _field_empty_0);
  } else {
    return $quote_opens({$: "TdfCsv"}, _field_empty_0);
  }
}

function $Nat_is_eq(_a_0, _b_0) {
  return $Cmp_is_eq(cmp_new(_a_0, _b_0));
}

function $Nat_is_le(_a_0, _b_0) {
  return $Cmp_is_le(cmp_new(_a_0, _b_0));
}

function $Cmp_is_eq(_c_0) {
  if (_c_0.$ === "EQ") {
    return true;
  } else {
    return false;
  }
}

function $Cmp_is_le(_c_0) {
  if (_c_0.$ === "GT") {
    return false;
  } else {
    return true;
  }
}

const $$Nat_is_eq = $Nat_is_eq;
const $$choose_fchar = $choose_fchar;
const $$choose_bool = $choose_bool;
const $$Nat_is_le = $Nat_is_le;
const $$is_high_surrogate_hi_byte = $is_high_surrogate_hi_byte;
const $$choose_nat = $choose_nat;
const $$choose_state = $choose_state;
const $$formula_char = $formula_char;
const $$decode_state = $decode_state;
const $$decode_fchar = $decode_fchar;
const $$formula_next_state = $formula_next_state;
const $$formula_action = $formula_action;export default {
  "choose_bool": run_lib((a0,a1,a2) => run_loop($choose_bool(a0,a1,a2)), 3),
  "choose_nat": run_lib((a0,a1,a2) => run_loop($choose_nat(a0,nat_in(a1),nat_in(a2))), 3),
  "choose_state": run_lib((a0,a1,a2) => run_loop($choose_state(a0,a1,a2)), 3),
  "choose_fchar": run_lib((a0,a1,a2) => run_loop($choose_fchar(a0,a1,a2)), 3),
  "formula_char": run_lib((a0) => run_loop($formula_char(nat_in(a0))), 1),
  "formula_next_state": run_lib((a0,a1,a2,a3) => run_loop($formula_next_state(a0,a1,a2,a3)), 4),
  "formula_action": run_lib((a0,a1,a2,a3) => run_loop($formula_action(a0,a1,a2,a3)), 4),
  "ends_save_field": run_lib((a0) => run_loop($ends_save_field(a0)), 1),
  "is_bang": run_lib((a0) => run_loop($is_bang(a0)), 1),
  "is_rewrite": run_lib((a0) => run_loop($is_rewrite(a0)), 1),
  "is_field_sep": run_lib((a0,a1) => run_loop($is_field_sep(a0,nat_in(a1))), 2),
  "field_sep": run_lib((a0) => run_loop($field_sep(a0)), 1),
  "quote_opens": run_lib((a0,a1) => run_loop($quote_opens(a0,a1)), 2),
  "csv_needs_quote": run_lib((a0) => run_loop($csv_needs_quote(nat_in(a0))), 1),
  "should_emit_trailing_row": run_lib((a0,a1,a2) => run_loop($should_emit_trailing_row(a0,a1,a2)), 3),
  "is_high_surrogate_hi_byte": run_lib((a0) => run_loop($is_high_surrogate_hi_byte(nat_in(a0))), 1),
  "safe_utf16_prefix_len": run_lib((a0,a1,a2) => run_loop($safe_utf16_prefix_len(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
  "enc_state": run_lib((a0) => run_loop($enc_state(a0)), 1),
  "enc_action": run_lib((a0) => run_loop($enc_action(a0)), 1),
  "decode_state": run_lib((a0) => run_loop($decode_state(nat_in(a0))), 1),
  "enc_fchar": run_lib((a0) => run_loop($enc_fchar(a0)), 1),
  "decode_fchar": run_lib((a0) => run_loop($decode_fchar(nat_in(a0))), 1),
  "probe_char": run_lib((a0) => run_loop($probe_char(nat_in(a0))), 1),
  "probe_ends_save_field": run_lib((a0) => run_loop($probe_ends_save_field(nat_in(a0))), 1),
  "probe_next_state": run_lib((a0,a1,a2,a3) => run_loop($probe_next_state(nat_in(a0),nat_in(a1),a2,a3)), 4),
  "probe_action": run_lib((a0,a1,a2,a3) => run_loop($probe_action(nat_in(a0),nat_in(a1),a2,a3)), 4),
  "probe_is_field_sep": run_lib((a0,a1) => run_loop($probe_is_field_sep(a0,nat_in(a1))), 2),
  "probe_field_sep": run_lib((a0) => run_loop($probe_field_sep(a0)), 1),
  "probe_quote_opens": run_lib((a0,a1) => run_loop($probe_quote_opens(a0,a1)), 2),
};
