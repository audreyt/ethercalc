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

function $choose_step(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $row_step(_valid_0, _known_0, _shown_0, _cap_0) {
  if (!_valid_0) {
    return {$: "RsSkip"};
  } else {
    if (_known_0) {
      return {$: "RsReplace"};
    } else {
      return $choose_step((_shown_0 < _cap_0), {$: "RsAppend"}, {$: "RsSkip"});
    }
  }
}

function $tab_of(_selected_0) {
  if (_selected_0.$ === "Nil") {
    return 0;
  } else {
    const _t_0 = _selected_0["head"];
    if (_t_0) {
      return 0;
    } else {
      const _rest_1 = _selected_0["tail"];
      return nat_chk($$tab_of(_rest_1) + 1);
    }
  }
}

function $listed($0) {
  for (;;) {
    {
      const _selected_0 = $0;
      if (_selected_0.$ === "Nil") {
        return false;
      } else {
        const _t_0 = _selected_0["head"];
        if (_t_0) {
          return true;
        } else {
          const _rest_1 = _selected_0["tail"];
          $0 = _rest_1;
          continue;
        }
      }
    }
  }
}

function $size(_selected_0) {
  if (_selected_0.$ === "Nil") {
    return 0;
  } else {
    const _rest_0 = _selected_0["tail"];
    return nat_chk($$size(_rest_0) + 1);
  }
}

function $choose_nat(_cond_0, _yes_0, _no_0) {
  if (_cond_0) {
    return _yes_0;
  } else {
    return _no_0;
  }
}

function $selected_tab(_selected_0, _old_0) {
  const _x_0 = $$size(_selected_0);
  const _x_1 = (_x_0 < 1 ? 0 : _x_0 - 1);
  return $choose_nat($$listed(_selected_0), $$tab_of(_selected_0), (_old_0 < _x_1 ? _old_0 : _x_1));
}

function $is_selected($0, $1) {
  for (;;) {
    {
      const _at_0 = $0;
      const _selected_0 = $1;
      if (_at_0 == 0) {
        if (_selected_0.$ === "Nil") {
          return false;
        } else {
          const _hit_0 = _selected_0["head"];
          return _hit_0;
        }
      } else {
        const _p_0 = (_at_0 - 1);
        if (_selected_0.$ === "Nil") {
          return false;
        } else {
          const _rest_1 = _selected_0["tail"];
          $0 = _p_0;
          $1 = _rest_1;
          continue;
        }
      }
    }
  }
}

function $shown_after(_step_0, _shown_0) {
  if (_step_0.$ === "RsSkip") {
    return _shown_0;
  } else if (_step_0.$ === "RsReplace") {
    return _shown_0;
  } else {
    return nat_chk(_shown_0 + 1);
  }
}

function $tabs($0, $1, $2) {
  for (;;) {
    {
      const _rows_0 = $0;
      const _shown_0 = $1;
      const _cap_0 = $2;
      if (_rows_0.$ === "Nil") {
        return _shown_0;
      } else {
        const _t_0 = _rows_0["head"];
        const _valid_0 = _t_0["valid"];
        const _known_0 = _t_0["known"];
        const _rest_0 = _rows_0["tail"];
        $0 = _rest_0;
        $1 = $$shown_after($$row_step(_valid_0, _known_0, _shown_0, _cap_0), _shown_0);
        $2 = _cap_0;
        continue;
      }
    }
  }
}

function $flags(_length_0, _bits_0) {
  if (_length_0 == 0) {
    return {$: "Nil"};
  } else {
    const _p_0 = (_length_0 - 1);
    return {$: "Con", "head": $$Nat_is_eq($$Nat_mod(_bits_0, 2), 1), "tail": $$flags(_p_0, $$Nat_div(_bits_0, 2))};
  }
}

function $enc_step(_step_0) {
  if (_step_0.$ === "RsSkip") {
    return 0;
  } else if (_step_0.$ === "RsReplace") {
    return 1;
  } else {
    return 2;
  }
}

function $probe_row_step(_valid_0, _known_0, _shown_0, _cap_0) {
  return $enc_step($$row_step(_valid_0, _known_0, _shown_0, _cap_0));
}

function $probe_selected_tab(_length_0, _bits_0, _old_0) {
  return $selected_tab($$flags(_length_0, _bits_0), _old_0);
}

function $Nat_is_eq(_a_0, _b_0) {
  return $Cmp_is_eq(cmp_new(_a_0, _b_0));
}

function $Nat_mod(_a_0, _b_0) {
  return $Nat_mod_go(nat_divmod(_a_0, _b_0));
}

function $Nat_div(_a_0, _b_0) {
  return $Nat_div_go(nat_divmod(_a_0, _b_0));
}

function $Cmp_is_eq(_c_0) {
  if (_c_0.$ === "EQ") {
    return true;
  } else {
    return false;
  }
}

function $Nat_mod_go(_p_0) {
  const _r_0 = _p_0["snd"];
  return _r_0;
}

function $Nat_div_go(_p_0) {
  const _q_0 = _p_0["fst"];
  return _q_0;
}

const $$tab_of = $tab_of;
const $$size = $size;
const $$listed = $listed;
const $$row_step = $row_step;
const $$shown_after = $shown_after;
const $$Nat_mod = $Nat_mod;
const $$Nat_is_eq = $Nat_is_eq;
const $$Nat_div = $Nat_div;
const $$flags = $flags;export default {
  "choose_step": run_lib((a0,a1,a2) => run_loop($choose_step(a0,a1,a2)), 3),
  "row_step": run_lib((a0,a1,a2,a3) => run_loop($row_step(a0,a1,nat_in(a2),nat_in(a3))), 4),
  "tab_of": run_lib((a0) => run_loop($tab_of(a0)), 1),
  "listed": run_lib((a0) => run_loop($listed(a0)), 1),
  "size": run_lib((a0) => run_loop($size(a0)), 1),
  "choose_nat": run_lib((a0,a1,a2) => run_loop($choose_nat(a0,nat_in(a1),nat_in(a2))), 3),
  "selected_tab": run_lib((a0,a1) => run_loop($selected_tab(a0,nat_in(a1))), 2),
  "is_selected": run_lib((a0,a1) => run_loop($is_selected(nat_in(a0),a1)), 2),
  "shown_after": run_lib((a0,a1) => run_loop($shown_after(a0,nat_in(a1))), 2),
  "tabs": run_lib((a0,a1,a2) => run_loop($tabs(a0,nat_in(a1),nat_in(a2))), 3),
  "flags": run_lib((a0,a1) => run_loop($flags(nat_in(a0),nat_in(a1))), 2),
  "enc_step": run_lib((a0) => run_loop($enc_step(a0)), 1),
  "probe_row_step": run_lib((a0,a1,a2,a3) => run_loop($probe_row_step(a0,a1,nat_in(a2),nat_in(a3))), 4),
  "probe_selected_tab": run_lib((a0,a1,a2) => run_loop($probe_selected_tab(nat_in(a0),nat_in(a1),nat_in(a2))), 3),
};
