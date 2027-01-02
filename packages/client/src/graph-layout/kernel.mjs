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

function $choose_slot(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $slot_mode(_total_0, _count_0) {
  if (_total_0 == 0) {
    return {$: "SmEmpty"};
  } else {
    if (_count_0 == 0) {
      return {$: "SmEmpty"};
    } else {
      return $choose_slot($$Nat_is_le(nat_chk(_count_0 * 5), _total_0), {$: "SmLegacy"}, {$: "SmProportional"});
    }
  }
}

function $legacy_bar_step(_total_0, _count_0) {
  if (_count_0 == 0) {
    return 0;
  } else {
    const _x_0 = $$Nat_div(_total_0, _count_0);
    return (_x_0 < 4 ? 0 : _x_0 - 4);
  }
}

function $axis_regime(_has_neg_0, _has_pos_0) {
  if (!_has_neg_0) {
    if (!_has_pos_0) {
      return {$: "ArZero"};
    } else {
      return {$: "ArPositiveOnly"};
    }
  } else {
    if (!_has_pos_0) {
      return {$: "ArNegativeOnly"};
    } else {
      return {$: "ArMixed"};
    }
  }
}

function $bar_placement(_regime_0, _sign_0) {
  if (_regime_0.$ === "ArZero") {
    return {$: "BpAtZero"};
  } else if (_regime_0.$ === "ArPositiveOnly") {
    if (_sign_0.$ === "VsPos") {
      return {$: "BpRightOfZero"};
    } else if (_sign_0.$ === "VsZero") {
      return {$: "BpAtZero"};
    } else {
      return {$: "BpAtZero"};
    }
  } else if (_regime_0.$ === "ArNegativeOnly") {
    if (_sign_0.$ === "VsNeg") {
      return {$: "BpLeftOfZero"};
    } else if (_sign_0.$ === "VsZero") {
      return {$: "BpAtZero"};
    } else {
      return {$: "BpAtZero"};
    }
  } else {
    if (_sign_0.$ === "VsNeg") {
      return {$: "BpLeftOfZero"};
    } else if (_sign_0.$ === "VsZero") {
      return {$: "BpAtZero"};
    } else {
      return {$: "BpRightOfZero"};
    }
  }
}

function $show_zero_axis(_regime_0) {
  if (_regime_0.$ === "ArZero") {
    return false;
  } else if (_regime_0.$ === "ArPositiveOnly") {
    return false;
  } else if (_regime_0.$ === "ArNegativeOnly") {
    return true;
  } else {
    return true;
  }
}

function $plot_scale(_has_neg_0, _too_high_0) {
  if (_has_neg_0) {
    return {$: "PsFitted"};
  } else {
    if (_too_high_0) {
      return {$: "PsFitted"};
    } else {
      return {$: "PsPixels"};
    }
  }
}

function $pie_slice(_sign_0) {
  if (_sign_0.$ === "VsNeg") {
    return true;
  } else if (_sign_0.$ === "VsZero") {
    return false;
  } else {
    return true;
  }
}

function $enc_slot(_s_0) {
  if (_s_0.$ === "SmEmpty") {
    return 0;
  } else if (_s_0.$ === "SmLegacy") {
    return 1;
  } else {
    return 2;
  }
}

function $enc_regime(_r_0) {
  if (_r_0.$ === "ArZero") {
    return 0;
  } else if (_r_0.$ === "ArPositiveOnly") {
    return 1;
  } else if (_r_0.$ === "ArNegativeOnly") {
    return 2;
  } else {
    return 3;
  }
}

function $enc_place(_p_0) {
  if (_p_0.$ === "BpAtZero") {
    return 0;
  } else if (_p_0.$ === "BpRightOfZero") {
    return 1;
  } else {
    return 2;
  }
}

function $choose_sign(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $decode_sign(_code_0) {
  return $choose_sign($$Nat_is_eq(_code_0, 0), {$: "VsNeg"}, $$choose_sign($$Nat_is_eq(_code_0, 1), {$: "VsZero"}, {$: "VsPos"}));
}

function $probe_slot_mode(_total_0, _count_0) {
  return $enc_slot($$slot_mode(_total_0, _count_0));
}

function $probe_axis_regime(_has_neg_0, _has_pos_0) {
  return $enc_regime($$axis_regime(_has_neg_0, _has_pos_0));
}

function $probe_bar_placement(_has_neg_0, _has_pos_0, _sign_code_0) {
  return $enc_place($$bar_placement($$axis_regime(_has_neg_0, _has_pos_0), $$decode_sign(_sign_code_0)));
}

function $probe_show_zero_axis(_has_neg_0, _has_pos_0) {
  return $show_zero_axis($$axis_regime(_has_neg_0, _has_pos_0));
}

function $enc_scale(_s_0) {
  if (_s_0.$ === "PsPixels") {
    return 0;
  } else {
    return 1;
  }
}

function $probe_plot_scale(_has_neg_0, _too_high_0) {
  return $enc_scale($$plot_scale(_has_neg_0, _too_high_0));
}

function $probe_pie_slice(_sign_code_0) {
  return $pie_slice($$decode_sign(_sign_code_0));
}

function $Nat_is_le(_a_0, _b_0) {
  return $Cmp_is_le(cmp_new(_a_0, _b_0));
}

function $Nat_div(_a_0, _b_0) {
  return $Nat_div_go(nat_divmod(_a_0, _b_0));
}

function $Nat_is_eq(_a_0, _b_0) {
  return $Cmp_is_eq(cmp_new(_a_0, _b_0));
}

function $Cmp_is_le(_c_0) {
  if (_c_0.$ === "GT") {
    return false;
  } else {
    return true;
  }
}

function $Nat_div_go(_p_0) {
  const _q_0 = _p_0["fst"];
  return _q_0;
}

function $Cmp_is_eq(_c_0) {
  if (_c_0.$ === "EQ") {
    return true;
  } else {
    return false;
  }
}

const $$Nat_is_le = $Nat_is_le;
const $$Nat_div = $Nat_div;
const $$Nat_is_eq = $Nat_is_eq;
const $$choose_sign = $choose_sign;
const $$slot_mode = $slot_mode;
const $$axis_regime = $axis_regime;
const $$decode_sign = $decode_sign;
const $$bar_placement = $bar_placement;
const $$plot_scale = $plot_scale;export default {
  "choose_slot": run_lib((a0,a1,a2) => run_loop($choose_slot(a0,a1,a2)), 3),
  "slot_mode": run_lib((a0,a1) => run_loop($slot_mode(nat_in(a0),nat_in(a1))), 2),
  "legacy_bar_step": run_lib((a0,a1) => run_loop($legacy_bar_step(nat_in(a0),nat_in(a1))), 2),
  "axis_regime": run_lib((a0,a1) => run_loop($axis_regime(a0,a1)), 2),
  "bar_placement": run_lib((a0,a1) => run_loop($bar_placement(a0,a1)), 2),
  "show_zero_axis": run_lib((a0) => run_loop($show_zero_axis(a0)), 1),
  "plot_scale": run_lib((a0,a1) => run_loop($plot_scale(a0,a1)), 2),
  "pie_slice": run_lib((a0) => run_loop($pie_slice(a0)), 1),
  "enc_slot": run_lib((a0) => run_loop($enc_slot(a0)), 1),
  "enc_regime": run_lib((a0) => run_loop($enc_regime(a0)), 1),
  "enc_place": run_lib((a0) => run_loop($enc_place(a0)), 1),
  "choose_sign": run_lib((a0,a1,a2) => run_loop($choose_sign(a0,a1,a2)), 3),
  "decode_sign": run_lib((a0) => run_loop($decode_sign(nat_in(a0))), 1),
  "probe_slot_mode": run_lib((a0,a1) => run_loop($probe_slot_mode(nat_in(a0),nat_in(a1))), 2),
  "probe_axis_regime": run_lib((a0,a1) => run_loop($probe_axis_regime(a0,a1)), 2),
  "probe_bar_placement": run_lib((a0,a1,a2) => run_loop($probe_bar_placement(a0,a1,nat_in(a2))), 3),
  "probe_show_zero_axis": run_lib((a0,a1) => run_loop($probe_show_zero_axis(a0,a1)), 2),
  "enc_scale": run_lib((a0) => run_loop($enc_scale(a0)), 1),
  "probe_plot_scale": run_lib((a0,a1) => run_loop($probe_plot_scale(a0,a1)), 2),
  "probe_pie_slice": run_lib((a0) => run_loop($probe_pie_slice(nat_in(a0))), 1),
};
