import Base
import ./kernel.bend as K
import ./LAWS.bend as L

def L.dquote_never_rewrites_bang(next_same, next_bang): {==}
def L.dquote_never_rewrites_squote(next_same, next_bang): {==}
def L.dquote_escaped_skips_pair(next_bang): {==}
def L.dquote_escaped_stays_in_string(reset_nl): {==}
def L.dquote_close_returns_to_code(reset_nl): {==}
def L.code_dquote_enters_string(next_same, reset_nl): {==}
def L.code_squote_enters_sheet_name(next_same, reset_nl): {==}
def L.code_bang_rewrites_bare(next_same, next_bang): {==}
def L.squote_escaped_skips_pair(next_bang): {==}
def L.squote_escaped_stays_in_sheet_name(reset_nl): {==}
def L.squote_close_before_bang_rewrites_quoted(): {==}
def L.squote_close_without_bang_no_rewrite(): {==}
def L.squote_inner_bang_no_rewrite(next_same, next_bang): {==}
def L.newline_resets_string_when_enabled(next_same): {==}
def L.newline_preserves_string_when_disabled(next_same): {==}
def L.save_colon_returns_to_code(state, next_same):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.save_newline_returns_to_code(state, next_same):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.formula_colon_changes_nothing(state, next_same):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.formula_newline_changes_nothing(state, next_same):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.save_fields_end_at_colon(): {==}
def L.save_fields_end_at_lf(): {==}
def L.save_fields_end_at_cr(): {==}
def L.save_fields_keep_dquote(): {==}
def L.save_fields_keep_squote(): {==}
def L.save_fields_keep_bang(): {==}
def L.dquote_is_read(): {==}
def L.squote_is_read(): {==}
def L.bang_is_read(): {==}
def L.codes_past_colon_are_ordinary(past): {==}
def L.ordinary_changes_nothing(state, next_same, reset_nl):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.ordinary_never_acts(state, next_same, next_bang):
  match state:
    case K.FsCode{}: {==}
    case K.FsDoubleQuote{}: {==}
    case K.FsSingleQuote{}: {==}
def L.no_bang_no_rewrite(state, ch, next_same):
  match state:
    case K.FsCode{}:
      match ch:
        case K.FcDQuote{}: {==}
        case K.FcSQuote{}: {==}
        case K.FcBang{}: {==}
        case K.FcNewline{}: {==}
        case K.FcOther{}: {==}
        case K.FcColon{}: {==}
    case K.FsDoubleQuote{}:
      match ch:
        case K.FcDQuote{}:
          match next_same:
            case True{}: {==}
            case False{}: {==}
        case K.FcSQuote{}: {==}
        case K.FcBang{}: {==}
        case K.FcNewline{}: {==}
        case K.FcOther{}: {==}
        case K.FcColon{}: {==}
    case K.FsSingleQuote{}:
      match ch:
        case K.FcDQuote{}: {==}
        case K.FcSQuote{}:
          match next_same:
            case True{}: {==}
            case False{}: {==}
        case K.FcBang{}: {==}
        case K.FcNewline{}: {==}
        case K.FcOther{}: {==}
        case K.FcColon{}: {==}
def L.tsv_comma_is_not_separator(): {==}
def L.tsv_tab_is_separator(): {==}
def L.csv_comma_is_separator(): {==}
def L.csv_tab_is_not_separator(): {==}
def L.field_sep_is_the_only_separator(fmt, code):
  match fmt:
    case K.TdfCsv{}: {==}
    case K.TdfTsv{}: {==}
def L.quote_opens_an_empty_field(fmt):
  match fmt:
    case K.TdfCsv{}: {==}
    case K.TdfTsv{}: {==}
def L.csv_quote_opens_anywhere(field_empty): {==}
def L.tsv_quote_inside_a_field_is_text(): {==}
def L.csv_quotes_comma(): {==}
def L.csv_quotes_dquote(): {==}
def L.csv_quotes_lf(): {==}
def L.csv_quotes_cr(): {==}
def L.csv_codes_past_comma_need_no_quote(past): {==}
def L.csv_plain_letter_no_quote(): {==}
def L.empty_eof_emits_no_row(): {==}
def L.quoted_empty_eof_emits_row(): {==}
def L.nonempty_field_eof_emits_row(row_non_empty, exited): {==}
def L.surrogate_hi_byte_lower_bound(): {==}
def L.surrogate_hi_byte_start(): {==}
def L.surrogate_hi_byte_end(): {==}
def L.surrogate_hi_byte_upper_bound(): {==}

def sub_none(a: Nat) -> {Nat.sub(a, 0n) == a : Nat}:
  match a:
    case 0n: {==}
    case 1n+p: {==}

def le_refl(a: Nat) -> {Nat.is_le(a, a) == True{} : Bool}:
  match a:
    case 0n: {==}
    case 1n+p: le_refl(p)

def le_step(a: Nat) -> {Nat.is_le(a, 1n+a) == True{} : Bool}:
  match a:
    case 0n: {==}
    case 1n+p: le_step(p)

# What is kept once the text is too long for a budget of 1n+b.
def kept(high: Bool, +b: Nat) -> Nat:
  K.choose_nat(high, Nat.sub(1n+b, 1n), 1n+b)

def kept_fits(high: Bool, +b: Nat) -> {Nat.is_le(kept(high, b), 1n+b) == True{} : Bool}:
  match high:
    case True{}:
      %Equal.sym(Nat, Nat.sub(b, 0n), b, sub_none(b)) : {Nat.is_le(_, 1n+b) == True{} : Bool}
      le_step(b)
    case False{}: le_refl(b)

def kept_enough(high: Bool, +b: Nat) -> {Nat.is_le(Nat.sub(1n+b, 1n), kept(high, b)) == True{} : Bool}:
  match high:
    case True{}: le_refl(Nat.sub(b, 0n))
    case False{}:
      %Equal.sym(Nat, Nat.sub(b, 0n), b, sub_none(b)) : {Nat.is_le(_, 1n+b) == True{} : Bool}
      le_step(b)

def long(+budget: Nat, +hi: Nat) -> Nat:
  K.choose_nat(Nat.is_eq(budget, 0n), 0n,
    K.choose_nat(K.is_high_surrogate_hi_byte(hi), Nat.sub(budget, 1n), budget))

def long_fits(+budget: Nat, +hi: Nat) -> {Nat.is_le(long(budget, hi), budget) == True{} : Bool}:
  match budget:
    case 0n: {==}
    case 1n+b: kept_fits(K.is_high_surrogate_hi_byte(hi), b)

def fits(short: Bool, +len: Nat, +budget: Nat, +hi: Nat, h: {Nat.is_le(len, budget) == short : Bool}) -> {Nat.is_le(K.choose_nat(short, len, long(budget, hi)), budget) == True{} : Bool}:
  match short:
    case True{}: h
    case False{}: long_fits(budget, hi)

def L.cut_fits_the_budget(len, budget, last_hi_byte):
  fits(Nat.is_le(len, budget), len, budget, last_hi_byte, {==})

def L.short_text_is_kept_whole(len, budget, last_hi_byte, h):
  %Equal.sym(Bool, Nat.is_le(len, budget), True{}, h) : {K.choose_nat(_, len, long(budget, last_hi_byte)) == len : Nat}
  {==}

def long_enough(+budget: Nat, +hi: Nat) -> {Nat.is_le(Nat.sub(budget, 1n), long(budget, hi)) == True{} : Bool}:
  match budget:
    case 0n: {==}
    case 1n+b: kept_enough(K.is_high_surrogate_hi_byte(hi), b)

def L.cut_loses_half_a_pair_at_most(len, budget, last_hi_byte, h):
  %Equal.sym(Bool, Nat.is_le(len, budget), False{}, h) : {Nat.is_le(Nat.sub(budget, 1n), K.choose_nat(_, len, long(budget, last_hi_byte))) == True{} : Bool}
  long_enough(budget, last_hi_byte)

def L.truncate_32_to_31_backs_off_on_surrogate(): {==}
def L.truncate_31_fits_without_change(): {==}
def L.truncate_32_bmp_keeps_31(): {==}
def L.truncate_dedupe_budget_27_backs_off_on_surrogate(): {==}
