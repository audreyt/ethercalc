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

function $date1904_action(_k_0) {
  if (_k_0.$ === "D1904Absent") {
    return {$: "D1904Drop"};
  } else if (_k_0.$ === "D1904False") {
    return {$: "D1904Drop"};
  } else if (_k_0.$ === "D1904True") {
    return {$: "D1904SetTrue"};
  } else {
    return {$: "D1904KeepRaw"};
  }
}

function $sheet_link_action(_has_rid_0, _has_rels_0, _target_found_0) {
  if (!_has_rid_0) {
    return {$: "SlaKeepRaw"};
  } else {
    if (!_has_rels_0) {
      return {$: "SlaKeepRaw"};
    } else {
      if (_target_found_0) {
        return {$: "SlaResolveTarget"};
      } else {
        return {$: "SlaMarkUnresolved"};
      }
    }
  }
}

function $cell_type_action(_k_0) {
  if (_k_0.$ === "CtkAbsent") {
    return {$: "CtaNumeric"};
  } else if (_k_0.$ === "CtkNumeric") {
    return {$: "CtaNumeric"};
  } else if (_k_0.$ === "CtkSharedString") {
    return {$: "CtaString"};
  } else if (_k_0.$ === "CtkDirectString") {
    return {$: "CtaString"};
  } else {
    return {$: "CtaKeep"};
  }
}

function $preserve_cell_spaces(_act_0) {
  if (_act_0.$ === "CtaString") {
    return true;
  } else if (_act_0.$ === "CtaNumeric") {
    return false;
  } else {
    return false;
  }
}

function $entry_compare_decision(_kind_0, _in_e_0, _in_a_0) {
  if (_kind_0.$ === "EkResolvedSharedStrings") {
    return {$: "EcdSkip"};
  } else if (_kind_0.$ === "EkOptionalOneSided") {
    if (!_in_e_0) {
      return {$: "EcdSkip"};
    } else {
      if (_in_a_0) {
        return {$: "EcdCompare"};
      } else {
        return {$: "EcdSkip"};
      }
    }
  } else {
    if (!_in_e_0) {
      if (!_in_a_0) {
        return {$: "EcdSkip"};
      } else {
        return {$: "EcdMissingDiff"};
      }
    } else {
      if (_in_a_0) {
        return {$: "EcdCompare"};
      } else {
        return {$: "EcdMissingDiff"};
      }
    }
  }
}

function $choose_d1904(_c_0, _y_0, _n_0) {
  if (_c_0) {
    return _y_0;
  } else {
    return _n_0;
  }
}

function $choose_ctk(_c_0, _y_0, _n_0) {
  if (_c_0) {
    return _y_0;
  } else {
    return _n_0;
  }
}

function $choose_ek(_c_0, _y_0, _n_0) {
  if (_c_0) {
    return _y_0;
  } else {
    return _n_0;
  }
}

function $enc_d1904_act(_a_0) {
  if (_a_0.$ === "D1904Drop") {
    return 0;
  } else if (_a_0.$ === "D1904SetTrue") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_sla(_a_0) {
  if (_a_0.$ === "SlaKeepRaw") {
    return 0;
  } else if (_a_0.$ === "SlaResolveTarget") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_cta(_a_0) {
  if (_a_0.$ === "CtaNumeric") {
    return 0;
  } else if (_a_0.$ === "CtaString") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_ecd(_d_0) {
  if (_d_0.$ === "EcdCompare") {
    return 0;
  } else if (_d_0.$ === "EcdSkip") {
    return 1;
  } else {
    return 2;
  }
}

function $probe_date1904(_code_0) {
  return $enc_d1904_act($$date1904_action($$choose_d1904($$Nat_is_eq(_code_0, 0), {$: "D1904Absent"}, $$choose_d1904($$Nat_is_eq(_code_0, 1), {$: "D1904False"}, $$choose_d1904($$Nat_is_eq(_code_0, 2), {$: "D1904True"}, {$: "D1904Other"})))));
}

function $probe_sheet_link(_has_rid_0, _has_rels_0, _found_0) {
  return $enc_sla($$sheet_link_action(_has_rid_0, _has_rels_0, _found_0));
}

function $probe_cell_type(_code_0) {
  return $enc_cta($$cell_type_action($$choose_ctk($$Nat_is_eq(_code_0, 0), {$: "CtkAbsent"}, $$choose_ctk($$Nat_is_eq(_code_0, 1), {$: "CtkNumeric"}, $$choose_ctk($$Nat_is_eq(_code_0, 2), {$: "CtkSharedString"}, $$choose_ctk($$Nat_is_eq(_code_0, 3), {$: "CtkDirectString"}, {$: "CtkOther"}))))));
}

function $probe_preserve_spaces(_code_0) {
  return $preserve_cell_spaces($$cell_type_action($$choose_ctk($$Nat_is_eq(_code_0, 0), {$: "CtkAbsent"}, $$choose_ctk($$Nat_is_eq(_code_0, 1), {$: "CtkNumeric"}, $$choose_ctk($$Nat_is_eq(_code_0, 2), {$: "CtkSharedString"}, $$choose_ctk($$Nat_is_eq(_code_0, 3), {$: "CtkDirectString"}, {$: "CtkOther"}))))));
}

function $probe_entry_compare(_kind_code_0, _in_e_0, _in_a_0) {
  return $enc_ecd($$entry_compare_decision($$choose_ek($$Nat_is_eq(_kind_code_0, 0), {$: "EkRequired"}, $$choose_ek($$Nat_is_eq(_kind_code_0, 1), {$: "EkOptionalOneSided"}, {$: "EkResolvedSharedStrings"})), _in_e_0, _in_a_0));
}

function $shared_table_kind(_expected_complete_0, _actual_complete_0) {
  if (!_expected_complete_0) {
    return {$: "EkRequired"};
  } else {
    if (!_actual_complete_0) {
      return {$: "EkRequired"};
    } else {
      return {$: "EkResolvedSharedStrings"};
    }
  }
}

function $probe_shared_table(_expected_complete_0, _actual_complete_0) {
  return $enc_ecd($$entry_compare_decision($$shared_table_kind(_expected_complete_0, _actual_complete_0), true, true));
}

function $keep_structure(_text_only_0) {
  if (!_text_only_0) {
    return true;
  } else {
    return false;
  }
}

function $compare_unused(_same_layout_0, _structured_0) {
  if (_structured_0) {
    return true;
  } else {
    return _same_layout_0;
  }
}

function $Nat_is_eq(_a_0, _b_0) {
  return $Cmp_is_eq(cmp_new(_a_0, _b_0));
}

function $Cmp_is_eq(_c_0) {
  if (_c_0.$ === "EQ") {
    return true;
  } else {
    return false;
  }
}

const $$Nat_is_eq = $Nat_is_eq;
const $$choose_d1904 = $choose_d1904;
const $$date1904_action = $date1904_action;
const $$sheet_link_action = $sheet_link_action;
const $$choose_ctk = $choose_ctk;
const $$cell_type_action = $cell_type_action;
const $$choose_ek = $choose_ek;
const $$entry_compare_decision = $entry_compare_decision;
const $$shared_table_kind = $shared_table_kind;export default {
  "date1904_action": run_lib((a0) => run_loop($date1904_action(a0)), 1),
  "sheet_link_action": run_lib((a0,a1,a2) => run_loop($sheet_link_action(a0,a1,a2)), 3),
  "cell_type_action": run_lib((a0) => run_loop($cell_type_action(a0)), 1),
  "preserve_cell_spaces": run_lib((a0) => run_loop($preserve_cell_spaces(a0)), 1),
  "entry_compare_decision": run_lib((a0,a1,a2) => run_loop($entry_compare_decision(a0,a1,a2)), 3),
  "choose_d1904": run_lib((a0,a1,a2) => run_loop($choose_d1904(a0,a1,a2)), 3),
  "choose_ctk": run_lib((a0,a1,a2) => run_loop($choose_ctk(a0,a1,a2)), 3),
  "choose_ek": run_lib((a0,a1,a2) => run_loop($choose_ek(a0,a1,a2)), 3),
  "enc_d1904_act": run_lib((a0) => run_loop($enc_d1904_act(a0)), 1),
  "enc_sla": run_lib((a0) => run_loop($enc_sla(a0)), 1),
  "enc_cta": run_lib((a0) => run_loop($enc_cta(a0)), 1),
  "enc_ecd": run_lib((a0) => run_loop($enc_ecd(a0)), 1),
  "probe_date1904": run_lib((a0) => run_loop($probe_date1904(nat_in(a0))), 1),
  "probe_sheet_link": run_lib((a0,a1,a2) => run_loop($probe_sheet_link(a0,a1,a2)), 3),
  "probe_cell_type": run_lib((a0) => run_loop($probe_cell_type(nat_in(a0))), 1),
  "probe_preserve_spaces": run_lib((a0) => run_loop($probe_preserve_spaces(nat_in(a0))), 1),
  "probe_entry_compare": run_lib((a0,a1,a2) => run_loop($probe_entry_compare(nat_in(a0),a1,a2)), 3),
  "shared_table_kind": run_lib((a0,a1) => run_loop($shared_table_kind(a0,a1)), 2),
  "probe_shared_table": run_lib((a0,a1) => run_loop($probe_shared_table(a0,a1)), 2),
  "keep_structure": run_lib((a0) => run_loop($keep_structure(a0)), 1),
  "compare_unused": run_lib((a0,a1) => run_loop($compare_unused(a0,a1)), 2),
};
