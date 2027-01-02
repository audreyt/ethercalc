// not Bend: TypeScript declaration for the module emitted by Bend.
export type FormulaState = {
  $: 'FsCode' | 'FsDoubleQuote' | 'FsSingleQuote';
};
export type FormulaChar = {
  $: 'FcDQuote' | 'FcSQuote' | 'FcBang' | 'FcNewline' | 'FcOther' | 'FcColon';
};
export type FormulaAction = {
  $: 'FaNone' | 'FaSkipEscaped' | 'FaRewriteBare' | 'FaRewriteQuoted';
};
export type TextDelimFormat = { $: 'TdfCsv' | 'TdfTsv' };

declare const importBoundsKernel: {
  formula_char(code: number): FormulaChar;
  formula_next_state(
    state: FormulaState,
    ch: FormulaChar,
    next_same: boolean,
    reset_nl: boolean,
  ): FormulaState;
  formula_action(
    state: FormulaState,
    ch: FormulaChar,
    next_same: boolean,
    next_bang: boolean,
  ): FormulaAction;
  ends_save_field(ch: FormulaChar): boolean;
  is_rewrite(action: FormulaAction): boolean;
  is_field_sep(fmt: TextDelimFormat, code: number): boolean;
  field_sep(fmt: TextDelimFormat): number;
  quote_opens(fmt: TextDelimFormat, field_empty: boolean): boolean;
  csv_needs_quote(code: number): boolean;
  should_emit_trailing_row(
    field_non_empty: boolean,
    row_non_empty: boolean,
    just_exited_quote: boolean,
  ): boolean;
  is_high_surrogate_hi_byte(hi_byte: number): boolean;
  safe_utf16_prefix_len(len: number, budget: number, last_hi_byte: number): number;
};

export default importBoundsKernel;
