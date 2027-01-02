import Base
import ./kernel.bend as K

law dquote_never_rewrites_bang:
  for +next_same: Bool
  for +next_bang: Bool
  {K.formula_action(K.FsDoubleQuote{}, K.FcBang{}, next_same, next_bang) == K.FaNone{} : K.FormulaAction}

law dquote_never_rewrites_squote:
  for +next_same: Bool
  for +next_bang: Bool
  {K.formula_action(K.FsDoubleQuote{}, K.FcSQuote{}, next_same, next_bang) == K.FaNone{} : K.FormulaAction}

law dquote_escaped_skips_pair:
  for +next_bang: Bool
  {K.formula_action(K.FsDoubleQuote{}, K.FcDQuote{}, True{}, next_bang) == K.FaSkipEscaped{} : K.FormulaAction}

law dquote_escaped_stays_in_string:
  for +reset_nl: Bool
  {K.formula_next_state(K.FsDoubleQuote{}, K.FcDQuote{}, True{}, reset_nl) == K.FsDoubleQuote{} : K.FormulaState}

law dquote_close_returns_to_code:
  for +reset_nl: Bool
  {K.formula_next_state(K.FsDoubleQuote{}, K.FcDQuote{}, False{}, reset_nl) == K.FsCode{} : K.FormulaState}

law code_dquote_enters_string:
  for +next_same: Bool
  for +reset_nl: Bool
  {K.formula_next_state(K.FsCode{}, K.FcDQuote{}, next_same, reset_nl) == K.FsDoubleQuote{} : K.FormulaState}

law code_squote_enters_sheet_name:
  for +next_same: Bool
  for +reset_nl: Bool
  {K.formula_next_state(K.FsCode{}, K.FcSQuote{}, next_same, reset_nl) == K.FsSingleQuote{} : K.FormulaState}

law code_bang_rewrites_bare:
  for +next_same: Bool
  for +next_bang: Bool
  {K.formula_action(K.FsCode{}, K.FcBang{}, next_same, next_bang) == K.FaRewriteBare{} : K.FormulaAction}

law squote_escaped_skips_pair:
  for +next_bang: Bool
  {K.formula_action(K.FsSingleQuote{}, K.FcSQuote{}, True{}, next_bang) == K.FaSkipEscaped{} : K.FormulaAction}

law squote_escaped_stays_in_sheet_name:
  for +reset_nl: Bool
  {K.formula_next_state(K.FsSingleQuote{}, K.FcSQuote{}, True{}, reset_nl) == K.FsSingleQuote{} : K.FormulaState}

law squote_close_before_bang_rewrites_quoted:
  {K.formula_action(K.FsSingleQuote{}, K.FcSQuote{}, False{}, True{}) == K.FaRewriteQuoted{} : K.FormulaAction}

law squote_close_without_bang_no_rewrite:
  {K.formula_action(K.FsSingleQuote{}, K.FcSQuote{}, False{}, False{}) == K.FaNone{} : K.FormulaAction}

law squote_inner_bang_no_rewrite:
  for +next_same: Bool
  for +next_bang: Bool
  {K.formula_action(K.FsSingleQuote{}, K.FcBang{}, next_same, next_bang) == K.FaNone{} : K.FormulaAction}

law newline_resets_string_when_enabled:
  for +next_same: Bool
  {K.formula_next_state(K.FsDoubleQuote{}, K.FcNewline{}, next_same, True{}) == K.FsCode{} : K.FormulaState}

law newline_preserves_string_when_disabled:
  for +next_same: Bool
  {K.formula_next_state(K.FsDoubleQuote{}, K.FcNewline{}, next_same, False{}) == K.FsDoubleQuote{} : K.FormulaState}

# A save separates its fields with colons and newlines, and values cannot hold
# either one, so quotes in one field say nothing about the next.
law save_colon_returns_to_code:
  for +state: K.FormulaState
  for +next_same: Bool
  {K.formula_next_state(state, K.FcColon{}, next_same, True{}) == K.FsCode{} : K.FormulaState}

law save_newline_returns_to_code:
  for +state: K.FormulaState
  for +next_same: Bool
  {K.formula_next_state(state, K.FcNewline{}, next_same, True{}) == K.FsCode{} : K.FormulaState}

# In a formula both can sit inside a string or a sheet name.
law formula_colon_changes_nothing:
  for +state: K.FormulaState
  for +next_same: Bool
  {K.formula_next_state(state, K.FcColon{}, next_same, False{}) == state : K.FormulaState}

law formula_newline_changes_nothing:
  for +state: K.FormulaState
  for +next_same: Bool
  {K.formula_next_state(state, K.FcNewline{}, next_same, False{}) == state : K.FormulaState}

law save_fields_end_at_colon:
  {K.ends_save_field(K.formula_char(58n)) == True{} : Bool}

law save_fields_end_at_lf:
  {K.ends_save_field(K.formula_char(10n)) == True{} : Bool}

law save_fields_end_at_cr:
  {K.ends_save_field(K.formula_char(13n)) == True{} : Bool}

law save_fields_keep_dquote:
  {K.ends_save_field(K.formula_char(34n)) == False{} : Bool}

law save_fields_keep_squote:
  {K.ends_save_field(K.formula_char(39n)) == False{} : Bool}

law save_fields_keep_bang:
  {K.ends_save_field(K.formula_char(33n)) == False{} : Bool}

law dquote_is_read:
  {K.formula_char(34n) == K.FcDQuote{} : K.FormulaChar}

law squote_is_read:
  {K.formula_char(39n) == K.FcSQuote{} : K.FormulaChar}

law bang_is_read:
  {K.formula_char(33n) == K.FcBang{} : K.FormulaChar}

# These three let the caller skip ahead: nothing past the colon is special,
# an ordinary character does nothing, and a rewrite always needs a `!`.
law codes_past_colon_are_ordinary:
  for +past: Nat
  {K.formula_char(Nat.add(59n, past)) == K.FcOther{} : K.FormulaChar}

law ordinary_changes_nothing:
  for +state: K.FormulaState
  for +next_same: Bool
  for +reset_nl: Bool
  {K.formula_next_state(state, K.FcOther{}, next_same, reset_nl) == state : K.FormulaState}

law ordinary_never_acts:
  for +state: K.FormulaState
  for +next_same: Bool
  for +next_bang: Bool
  {K.formula_action(state, K.FcOther{}, next_same, next_bang) == K.FaNone{} : K.FormulaAction}

law no_bang_no_rewrite:
  for +state: K.FormulaState
  for +ch: K.FormulaChar
  for +next_same: Bool
  {Bool.and(K.is_rewrite(K.formula_action(state, ch, next_same, False{})), Bool.not(K.is_bang(ch))) == False{} : Bool}

law tsv_comma_is_not_separator:
  {K.is_field_sep(K.TdfTsv{}, 44n) == False{} : Bool}

law tsv_tab_is_separator:
  {K.is_field_sep(K.TdfTsv{}, 9n) == True{} : Bool}

law csv_comma_is_separator:
  {K.is_field_sep(K.TdfCsv{}, 44n) == True{} : Bool}

law csv_tab_is_not_separator:
  {K.is_field_sep(K.TdfCsv{}, 9n) == False{} : Bool}

# Searching for field_sep finds every separator and nothing else.
law field_sep_is_the_only_separator:
  for +fmt: K.TextDelimFormat
  for +code: Nat
  {K.is_field_sep(fmt, code) == Nat.is_eq(code, K.field_sep(fmt)) : Bool}

law quote_opens_an_empty_field:
  for +fmt: K.TextDelimFormat
  {K.quote_opens(fmt, True{}) == True{} : Bool}

law csv_quote_opens_anywhere:
  for +field_empty: Bool
  {K.quote_opens(K.TdfCsv{}, field_empty) == True{} : Bool}

law tsv_quote_inside_a_field_is_text:
  {K.quote_opens(K.TdfTsv{}, False{}) == False{} : Bool}

law csv_quotes_comma:
  {K.csv_needs_quote(44n) == True{} : Bool}

law csv_quotes_dquote:
  {K.csv_needs_quote(34n) == True{} : Bool}

law csv_quotes_lf:
  {K.csv_needs_quote(10n) == True{} : Bool}

law csv_quotes_cr:
  {K.csv_needs_quote(13n) == True{} : Bool}

# So the caller has to ask about 45 codes only.
law csv_codes_past_comma_need_no_quote:
  for +past: Nat
  {K.csv_needs_quote(Nat.add(45n, past)) == False{} : Bool}

law csv_plain_letter_no_quote:
  {K.csv_needs_quote(65n) == False{} : Bool}

law empty_eof_emits_no_row:
  {K.should_emit_trailing_row(False{}, False{}, False{}) == False{} : Bool}

law quoted_empty_eof_emits_row:
  {K.should_emit_trailing_row(False{}, False{}, True{}) == True{} : Bool}

law nonempty_field_eof_emits_row:
  for +row_non_empty: Bool
  for +exited: Bool
  {K.should_emit_trailing_row(True{}, row_non_empty, exited) == True{} : Bool}

law surrogate_hi_byte_lower_bound:
  {K.is_high_surrogate_hi_byte(215n) == False{} : Bool}

law surrogate_hi_byte_start:
  {K.is_high_surrogate_hi_byte(216n) == True{} : Bool}

law surrogate_hi_byte_end:
  {K.is_high_surrogate_hi_byte(219n) == True{} : Bool}

law surrogate_hi_byte_upper_bound:
  {K.is_high_surrogate_hi_byte(220n) == False{} : Bool}

# A cut fits, never touches text that fits already, and gives up one unit at
# most: half of a pair that would not fit whole.
law cut_fits_the_budget:
  for +len: Nat
  for +budget: Nat
  for +last_hi_byte: Nat
  {Nat.is_le(K.safe_utf16_prefix_len(len, budget, last_hi_byte), budget) == True{} : Bool}

law short_text_is_kept_whole:
  for +len: Nat
  for +budget: Nat
  for +last_hi_byte: Nat
  for h: {Nat.is_le(len, budget) == True{} : Bool}
  {K.safe_utf16_prefix_len(len, budget, last_hi_byte) == len : Nat}

law cut_loses_half_a_pair_at_most:
  for +len: Nat
  for +budget: Nat
  for +last_hi_byte: Nat
  for h: {Nat.is_le(len, budget) == False{} : Bool}
  {Nat.is_le(Nat.sub(budget, 1n), K.safe_utf16_prefix_len(len, budget, last_hi_byte)) == True{} : Bool}

law truncate_32_to_31_backs_off_on_surrogate:
  {K.safe_utf16_prefix_len(32n, 31n, 216n) == 30n : Nat}

law truncate_31_fits_without_change:
  {K.safe_utf16_prefix_len(31n, 31n, 216n) == 31n : Nat}

law truncate_32_bmp_keeps_31:
  {K.safe_utf16_prefix_len(32n, 31n, 136n) == 31n : Nat}

law truncate_dedupe_budget_27_backs_off_on_surrogate:
  {K.safe_utf16_prefix_len(29n, 27n, 216n) == 26n : Nat}
