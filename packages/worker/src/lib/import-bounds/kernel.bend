import Base

type FormulaState is Data:
  FsCode{}
  FsDoubleQuote{}
  FsSingleQuote{}

type FormulaChar is Data:
  FcDQuote{}
  FcSQuote{}
  FcBang{}
  FcNewline{}
  FcOther{}
  FcColon{}

type FormulaAction is Data:
  FaNone{}
  FaSkipEscaped{}
  FaRewriteBare{}
  FaRewriteQuoted{}

type TextDelimFormat is Data:
  TdfCsv{}
  TdfTsv{}

def choose_bool(cond: Bool, yes: Bool, no: Bool) -> Bool:
  match cond:
    case True{}: yes
    case False{}: no

def choose_nat(cond: Bool, yes: Nat, no: Nat) -> Nat:
  match cond:
    case True{}: yes
    case False{}: no

def choose_state(cond: Bool, yes: FormulaState, no: FormulaState) -> FormulaState:
  match cond:
    case True{}: yes
    case False{}: no

def choose_fchar(cond: Bool, yes: FormulaChar, no: FormulaChar) -> FormulaChar:
  match cond:
    case True{}: yes
    case False{}: no

# The characters that steer the reader. Callers may skip every other one.
def formula_char(+code: Nat) -> FormulaChar:
  choose_fchar(Nat.is_eq(code, 34n), FcDQuote{},
    choose_fchar(Nat.is_eq(code, 39n), FcSQuote{},
      choose_fchar(Nat.is_eq(code, 33n), FcBang{},
        choose_fchar(Nat.is_eq(code, 58n), FcColon{},
          choose_fchar(Nat.is_eq(code, 10n), FcNewline{},
            choose_fchar(Nat.is_eq(code, 13n), FcNewline{}, FcOther{}))))))

# reset_nl: the text is a save, whose fields end at a colon or a newline (a
# value spells them \c and \n). In a formula both are ordinary characters.
def formula_next_state(state: FormulaState, ch: FormulaChar, next_same: Bool, reset_nl: Bool) -> FormulaState:
  match state:
    case FsCode{}:
      match ch:
        case FcDQuote{}: FsDoubleQuote{}
        case FcSQuote{}: FsSingleQuote{}
        case FcBang{}: FsCode{}
        case FcNewline{}: FsCode{}
        case FcOther{}: FsCode{}
        case FcColon{}: FsCode{}
    case FsDoubleQuote{}:
      match ch:
        case FcDQuote{}:
          match next_same:
            case True{}: FsDoubleQuote{}
            case False{}: FsCode{}
        case FcNewline{}:
          match reset_nl:
            case True{}: FsCode{}
            case False{}: FsDoubleQuote{}
        case FcSQuote{}: FsDoubleQuote{}
        case FcBang{}: FsDoubleQuote{}
        case FcOther{}: FsDoubleQuote{}
        case FcColon{}:
          match reset_nl:
            case True{}: FsCode{}
            case False{}: FsDoubleQuote{}
    case FsSingleQuote{}:
      match ch:
        case FcSQuote{}:
          match next_same:
            case True{}: FsSingleQuote{}
            case False{}: FsCode{}
        case FcNewline{}:
          match reset_nl:
            case True{}: FsCode{}
            case False{}: FsSingleQuote{}
        case FcDQuote{}: FsSingleQuote{}
        case FcBang{}: FsSingleQuote{}
        case FcOther{}: FsSingleQuote{}
        case FcColon{}:
          match reset_nl:
            case True{}: FsCode{}
            case False{}: FsSingleQuote{}

def formula_action(state: FormulaState, ch: FormulaChar, next_same: Bool, next_bang: Bool) -> FormulaAction:
  match state:
    case FsCode{}:
      match ch:
        case FcBang{}: FaRewriteBare{}
        case FcDQuote{}: FaNone{}
        case FcSQuote{}: FaNone{}
        case FcNewline{}: FaNone{}
        case FcOther{}: FaNone{}
        case FcColon{}: FaNone{}
    case FsDoubleQuote{}:
      match ch:
        case FcDQuote{}:
          match next_same:
            case True{}: FaSkipEscaped{}
            case False{}: FaNone{}
        case FcSQuote{}: FaNone{}
        case FcBang{}: FaNone{}
        case FcNewline{}: FaNone{}
        case FcOther{}: FaNone{}
        case FcColon{}: FaNone{}
    case FsSingleQuote{}:
      match ch:
        case FcSQuote{}:
          match next_same:
            case True{}: FaSkipEscaped{}
            case False{}:
              match next_bang:
                case True{}: FaRewriteQuoted{}
                case False{}: FaNone{}
        case FcDQuote{}: FaNone{}
        case FcBang{}: FaNone{}
        case FcNewline{}: FaNone{}
        case FcOther{}: FaNone{}
        case FcColon{}: FaNone{}

# Where a save can be cut into fields that are read independently.
def ends_save_field(ch: FormulaChar) -> Bool:
  match ch:
    case FcDQuote{}: False{}
    case FcSQuote{}: False{}
    case FcBang{}: False{}
    case FcNewline{}: True{}
    case FcOther{}: False{}
    case FcColon{}: True{}

def is_bang(ch: FormulaChar) -> Bool:
  match ch:
    case FcDQuote{}: False{}
    case FcSQuote{}: False{}
    case FcBang{}: True{}
    case FcNewline{}: False{}
    case FcOther{}: False{}
    case FcColon{}: False{}

def is_rewrite(action: FormulaAction) -> Bool:
  match action:
    case FaNone{}: False{}
    case FaSkipEscaped{}: False{}
    case FaRewriteBare{}: True{}
    case FaRewriteQuoted{}: True{}

def is_field_sep(fmt: TextDelimFormat, +code: Nat) -> Bool:
  match fmt:
    case TdfCsv{}: Nat.is_eq(code, 44n)
    case TdfTsv{}: Nat.is_eq(code, 9n)

# The same rule as one character, for callers that search text for it.
def field_sep(fmt: TextDelimFormat) -> Nat:
  match fmt:
    case TdfCsv{}: 44n
    case TdfTsv{}: 9n

# CSV text goes to SocialCalc's reader, where any quote outside a quoted run
# starts one. In TSV a quote inside a field is text, as in `12" monitor`.
def quote_opens(fmt: TextDelimFormat, field_empty: Bool) -> Bool:
  match fmt:
    case TdfCsv{}: True{}
    case TdfTsv{}: field_empty

def csv_needs_quote(+code: Nat) -> Bool:
  choose_bool(Nat.is_eq(code, 44n), True{},
    choose_bool(Nat.is_eq(code, 34n), True{},
      choose_bool(Nat.is_eq(code, 10n), True{},
        Nat.is_eq(code, 13n))))

def should_emit_trailing_row(field_non_empty: Bool, row_non_empty: Bool, just_exited_quote: Bool) -> Bool:
  match field_non_empty:
    case True{}: True{}
    case False{}:
      match row_non_empty:
        case True{}: True{}
        case False{}: just_exited_quote

def is_high_surrogate_hi_byte(+hi_byte: Nat) -> Bool:
  choose_bool(Nat.is_le(216n, hi_byte), Nat.is_le(hi_byte, 219n), False{})

def safe_utf16_prefix_len(+len: Nat, +budget: Nat, +last_hi_byte: Nat) -> Nat:
  choose_nat(Nat.is_le(len, budget), len,
    choose_nat(Nat.is_eq(budget, 0n), 0n,
      choose_nat(is_high_surrogate_hi_byte(last_hi_byte), Nat.sub(budget, 1n), budget)))

def enc_state(s: FormulaState) -> Nat:
  match s:
    case FsCode{}: 0n
    case FsDoubleQuote{}: 1n
    case FsSingleQuote{}: 2n

def enc_action(a: FormulaAction) -> Nat:
  match a:
    case FaNone{}: 0n
    case FaSkipEscaped{}: 1n
    case FaRewriteBare{}: 2n
    case FaRewriteQuoted{}: 3n

def decode_state(+code: Nat) -> FormulaState:
  choose_state(Nat.is_eq(code, 0n), FsCode{},
    choose_state(Nat.is_eq(code, 1n), FsDoubleQuote{}, FsSingleQuote{}))

def enc_fchar(ch: FormulaChar) -> Nat:
  match ch:
    case FcDQuote{}: 0n
    case FcSQuote{}: 1n
    case FcBang{}: 2n
    case FcNewline{}: 3n
    case FcOther{}: 4n
    case FcColon{}: 5n

def decode_fchar(+code: Nat) -> FormulaChar:
  choose_fchar(Nat.is_eq(code, 0n), FcDQuote{},
    choose_fchar(Nat.is_eq(code, 1n), FcSQuote{},
      choose_fchar(Nat.is_eq(code, 2n), FcBang{},
        choose_fchar(Nat.is_eq(code, 3n), FcNewline{},
          choose_fchar(Nat.is_eq(code, 5n), FcColon{}, FcOther{})))))

def probe_char(+code: Nat) -> Nat:
  enc_fchar(formula_char(code))

def probe_ends_save_field(+code: Nat) -> Bool:
  ends_save_field(formula_char(code))

def probe_next_state(st: Nat, ch: Nat, next_same: Bool, reset_nl: Bool) -> Nat:
  enc_state(formula_next_state(decode_state(st), decode_fchar(ch), next_same, reset_nl))

def probe_action(st: Nat, ch: Nat, next_same: Bool, next_bang: Bool) -> Nat:
  enc_action(formula_action(decode_state(st), decode_fchar(ch), next_same, next_bang))

def probe_is_field_sep(is_tsv: Bool, code: Nat) -> Bool:
  match is_tsv:
    case True{}: is_field_sep(TdfTsv{}, code)
    case False{}: is_field_sep(TdfCsv{}, code)

def probe_field_sep(is_tsv: Bool) -> Nat:
  match is_tsv:
    case True{}: field_sep(TdfTsv{})
    case False{}: field_sep(TdfCsv{})

def probe_quote_opens(is_tsv: Bool, field_empty: Bool) -> Bool:
  match is_tsv:
    case True{}: quote_opens(TdfTsv{}, field_empty)
    case False{}: quote_opens(TdfCsv{}, field_empty)
