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

function $choose_ord(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $choose_len(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $choose_verdict(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $is_ascii_space(_c_0) {
  return $choose_bool($$Nat_is_eq(_c_0, 32), true, $$choose_bool($$Nat_is_eq(_c_0, 9), true, $$choose_bool($$Nat_is_eq(_c_0, 10), true, $$choose_bool($$Nat_is_eq(_c_0, 13), true, $$choose_bool($$Nat_is_eq(_c_0, 11), true, $$Nat_is_eq(_c_0, 12))))));
}

function $is_ascii_digit(_c_0) {
  return $choose_bool($$Nat_is_le(48, _c_0), $$Nat_is_le(_c_0, 57), false);
}

function $max_safe_digit(_pos_0) {
  return $choose_nat($$Nat_is_eq(_pos_0, 0), 9, $$choose_nat($$Nat_is_eq(_pos_0, 1), 0, $$choose_nat($$Nat_is_eq(_pos_0, 2), 0, $$choose_nat($$Nat_is_eq(_pos_0, 3), 7, $$choose_nat($$Nat_is_eq(_pos_0, 4), 1, $$choose_nat($$Nat_is_eq(_pos_0, 5), 9, $$choose_nat($$Nat_is_eq(_pos_0, 6), 9, $$choose_nat($$Nat_is_eq(_pos_0, 7), 2, $$choose_nat($$Nat_is_eq(_pos_0, 8), 5, $$choose_nat($$Nat_is_eq(_pos_0, 9), 4, $$choose_nat($$Nat_is_eq(_pos_0, 10), 7, $$choose_nat($$Nat_is_eq(_pos_0, 11), 4, $$choose_nat($$Nat_is_eq(_pos_0, 12), 0, $$choose_nat($$Nat_is_eq(_pos_0, 13), 9, $$choose_nat($$Nat_is_eq(_pos_0, 14), 9, $$choose_nat($$Nat_is_eq(_pos_0, 15), 1, 0))))))))))))))));
}

function $classify_sig_len(_sig_len_0) {
  return $choose_len((_sig_len_0 < 16), {$: "SlShort"}, $$choose_len($$Nat_is_eq(_sig_len_0, 16), {$: "SlSixteen"}, {$: "SlTooLong"}));
}

function $step_ord(_prev_0, _digit_0, _limit_0) {
  if (_prev_0.$ === "DoLess") {
    return {$: "DoLess"};
  } else if (_prev_0.$ === "DoGreater") {
    return {$: "DoGreater"};
  } else {
    return $choose_ord((_digit_0 < _limit_0), {$: "DoLess"}, $$choose_ord($$Nat_is_eq(_digit_0, _limit_0), {$: "DoEqual"}, {$: "DoGreater"}));
  }
}

function $step_safe_digit(_prev_0, _pos_0, _digit_0) {
  return $step_ord(_prev_0, _digit_0, $$max_safe_digit(_pos_0));
}

function $within_safe_int(_len_class_0, _ord_0) {
  if (_len_class_0.$ === "SlShort") {
    return true;
  } else if (_len_class_0.$ === "SlTooLong") {
    return false;
  } else {
    if (_ord_0.$ === "DoLess") {
      return true;
    } else if (_ord_0.$ === "DoEqual") {
      return true;
    } else {
      return false;
    }
  }
}

function $decide_int_flag(_present_0, _bad_char_0, _has_digits_0, _len_class_0, _ord_0) {
  if (!_present_0) {
    return {$: "IfvMissing"};
  } else {
    if (_bad_char_0) {
      return {$: "IfvBadFormat"};
    } else {
      if (!_has_digits_0) {
        return {$: "IfvEmpty"};
      } else {
        return $choose_verdict($$within_safe_int(_len_class_0, _ord_0), {$: "IfvAccept"}, {$: "IfvUnsafeInt"});
      }
    }
  }
}

function $enc_verdict(_v_0) {
  if (_v_0.$ === "IfvAccept") {
    return 0;
  } else if (_v_0.$ === "IfvMissing") {
    return 1;
  } else if (_v_0.$ === "IfvEmpty") {
    return 2;
  } else if (_v_0.$ === "IfvBadFormat") {
    return 3;
  } else {
    return 4;
  }
}

function $enc_ord(_c_0) {
  if (_c_0.$ === "DoLess") {
    return 0;
  } else if (_c_0.$ === "DoEqual") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_len(_l_0) {
  if (_l_0.$ === "SlShort") {
    return 0;
  } else if (_l_0.$ === "SlSixteen") {
    return 1;
  } else {
    return 2;
  }
}

function $decode_ord(_ord_code_0) {
  return $choose_ord($$Nat_is_eq(_ord_code_0, 0), {$: "DoLess"}, $$choose_ord($$Nat_is_eq(_ord_code_0, 1), {$: "DoEqual"}, {$: "DoGreater"}));
}

function $probe_decide(_present_0, _bad_char_0, _has_digits_0, _sig_len_0, _ord_code_0) {
  return $enc_verdict($$decide_int_flag(_present_0, _bad_char_0, _has_digits_0, $$classify_sig_len(_sig_len_0), $$decode_ord(_ord_code_0)));
}

function $probe_step_safe(_ord_code_0, _pos_0, _digit_0) {
  return $enc_ord($$step_safe_digit($$decode_ord(_ord_code_0), _pos_0, _digit_0));
}

function $probe_sig_len(_sig_len_0) {
  return $enc_len($$classify_sig_len(_sig_len_0));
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
const $$choose_bool = $choose_bool;
const $$Nat_is_le = $Nat_is_le;
const $$choose_nat = $choose_nat;
const $$choose_len = $choose_len;
const $$choose_ord = $choose_ord;
const $$max_safe_digit = $max_safe_digit;
const $$within_safe_int = $within_safe_int;
const $$classify_sig_len = $classify_sig_len;
const $$decode_ord = $decode_ord;
const $$decide_int_flag = $decide_int_flag;
const $$step_safe_digit = $step_safe_digit;export default {
  "choose_bool": run_lib((a0,a1,a2) => run_loop($choose_bool(a0,a1,a2)), 3),
  "choose_nat": run_lib((a0,a1,a2) => run_loop($choose_nat(a0,nat_in(a1),nat_in(a2))), 3),
  "choose_ord": run_lib((a0,a1,a2) => run_loop($choose_ord(a0,a1,a2)), 3),
  "choose_len": run_lib((a0,a1,a2) => run_loop($choose_len(a0,a1,a2)), 3),
  "choose_verdict": run_lib((a0,a1,a2) => run_loop($choose_verdict(a0,a1,a2)), 3),
  "is_ascii_space": run_lib((a0) => run_loop($is_ascii_space(nat_in(a0))), 1),
  "is_ascii_digit": run_lib((a0) => run_loop($is_ascii_digit(nat_in(a0))), 1),
  "max_safe_digit": run_lib((a0) => run_loop($max_safe_digit(nat_in(a0))), 1),
  "classify_sig_len": run_lib((a0) => run_loop($classify_sig_len(nat_in(a0))), 1),
  "step_ord": run_lib((a0,a1,a2) => run_loop($step_ord(a0,nat_in(a1),nat_in(a2))), 3),
  "step_safe_digit": run_lib((a0,a1,a2) => run_loop($step_safe_digit(a0,nat_in(a1),nat_in(a2))), 3),
  "within_safe_int": run_lib((a0,a1) => run_loop($within_safe_int(a0,a1)), 2),
  "decide_int_flag": run_lib((a0,a1,a2,a3,a4) => run_loop($decide_int_flag(a0,a1,a2,a3,a4)), 5),
  "enc_verdict": run_lib((a0) => run_loop($enc_verdict(a0)), 1),
  "enc_ord": run_lib((a0) => run_loop($enc_ord(a0)), 1),
  "enc_len": run_lib((a0) => run_loop($enc_len(a0)), 1),
  "decode_ord": run_lib((a0) => run_loop($decode_ord(nat_in(a0))), 1),
  "probe_decide": run_lib((a0,a1,a2,a3,a4) => run_loop($probe_decide(a0,a1,a2,nat_in(a3),nat_in(a4))), 5),
  "probe_step_safe": run_lib((a0,a1,a2) => run_loop($probe_step_safe(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
  "probe_sig_len": run_lib((a0) => run_loop($probe_sig_len(nat_in(a0))), 1),
};
