import Base

type Date1904Kind is Data:
  D1904Absent{}
  D1904False{}
  D1904True{}
  D1904Other{}

type Date1904Action is Data:
  D1904Drop{}
  D1904SetTrue{}
  D1904KeepRaw{}

type SheetLinkAction is Data:
  SlaKeepRaw{}
  SlaResolveTarget{}
  SlaMarkUnresolved{}

type CellTypeKind is Data:
  CtkAbsent{}
  CtkNumeric{}
  CtkSharedString{}
  CtkDirectString{}
  CtkOther{}

type CellTypeAction is Data:
  CtaNumeric{}
  CtaString{}
  CtaKeep{}

type EntryKind is Data:
  EkRequired{}
  EkOptionalOneSided{}
  EkResolvedSharedStrings{}

type EntryCompareDecision is Data:
  EcdCompare{}
  EcdSkip{}
  EcdMissingDiff{}

def date1904_action(k: Date1904Kind) -> Date1904Action:
  match k:
    case D1904Absent{}: D1904Drop{}
    case D1904False{}: D1904Drop{}
    case D1904True{}: D1904SetTrue{}
    case D1904Other{}: D1904KeepRaw{}

def sheet_link_action(has_rid: Bool, has_rels: Bool, target_found: Bool) -> SheetLinkAction:
  match has_rid:
    case False{}: SlaKeepRaw{}
    case True{}:
      match has_rels:
        case False{}: SlaKeepRaw{}
        case True{}:
          match target_found:
            case True{}: SlaResolveTarget{}
            case False{}: SlaMarkUnresolved{}

def cell_type_action(k: CellTypeKind) -> CellTypeAction:
  match k:
    case CtkAbsent{}: CtaNumeric{}
    case CtkNumeric{}: CtaNumeric{}
    case CtkSharedString{}: CtaString{}
    case CtkDirectString{}: CtaString{}
    case CtkOther{}: CtaKeep{}

def preserve_cell_spaces(act: CellTypeAction) -> Bool:
  match act:
    case CtaString{}: True{}
    case CtaNumeric{}: False{}
    case CtaKeep{}: False{}

def entry_compare_decision(kind: EntryKind, in_e: Bool, in_a: Bool) -> EntryCompareDecision:
  match kind:
    case EkResolvedSharedStrings{}: EcdSkip{}
    case EkOptionalOneSided{}:
      match in_e:
        case False{}: EcdSkip{}
        case True{}:
          match in_a:
            case True{}: EcdCompare{}
            case False{}: EcdSkip{}
    case EkRequired{}:
      match in_e:
        case False{}:
          match in_a:
            case False{}: EcdSkip{}
            case True{}: EcdMissingDiff{}
        case True{}:
          match in_a:
            case True{}: EcdCompare{}
            case False{}: EcdMissingDiff{}

def choose_d1904(c: Bool, y: Date1904Kind, n: Date1904Kind) -> Date1904Kind:
  match c:
    case True{}: y
    case False{}: n

def choose_ctk(c: Bool, y: CellTypeKind, n: CellTypeKind) -> CellTypeKind:
  match c:
    case True{}: y
    case False{}: n

def choose_ek(c: Bool, y: EntryKind, n: EntryKind) -> EntryKind:
  match c:
    case True{}: y
    case False{}: n

def enc_d1904_act(a: Date1904Action) -> Nat:
  match a:
    case D1904Drop{}: 0n
    case D1904SetTrue{}: 1n
    case D1904KeepRaw{}: 2n

def enc_sla(a: SheetLinkAction) -> Nat:
  match a:
    case SlaKeepRaw{}: 0n
    case SlaResolveTarget{}: 1n
    case SlaMarkUnresolved{}: 2n

def enc_cta(a: CellTypeAction) -> Nat:
  match a:
    case CtaNumeric{}: 0n
    case CtaString{}: 1n
    case CtaKeep{}: 2n

def enc_ecd(d: EntryCompareDecision) -> Nat:
  match d:
    case EcdCompare{}: 0n
    case EcdSkip{}: 1n
    case EcdMissingDiff{}: 2n

def probe_date1904(+code: Nat) -> Nat:
  enc_d1904_act(date1904_action(
    choose_d1904(Nat.is_eq(code, 0n), D1904Absent{},
      choose_d1904(Nat.is_eq(code, 1n), D1904False{},
        choose_d1904(Nat.is_eq(code, 2n), D1904True{}, D1904Other{})))))

def probe_sheet_link(has_rid: Bool, has_rels: Bool, found: Bool) -> Nat:
  enc_sla(sheet_link_action(has_rid, has_rels, found))

def probe_cell_type(+code: Nat) -> Nat:
  enc_cta(cell_type_action(
    choose_ctk(Nat.is_eq(code, 0n), CtkAbsent{},
      choose_ctk(Nat.is_eq(code, 1n), CtkNumeric{},
        choose_ctk(Nat.is_eq(code, 2n), CtkSharedString{},
          choose_ctk(Nat.is_eq(code, 3n), CtkDirectString{}, CtkOther{}))))))

def probe_preserve_spaces(+code: Nat) -> Bool:
  preserve_cell_spaces(cell_type_action(
    choose_ctk(Nat.is_eq(code, 0n), CtkAbsent{},
      choose_ctk(Nat.is_eq(code, 1n), CtkNumeric{},
        choose_ctk(Nat.is_eq(code, 2n), CtkSharedString{},
          choose_ctk(Nat.is_eq(code, 3n), CtkDirectString{}, CtkOther{}))))))

def probe_entry_compare(+kind_code: Nat, in_e: Bool, in_a: Bool) -> Nat:
  enc_ecd(entry_compare_decision(
    choose_ek(Nat.is_eq(kind_code, 0n), EkRequired{},
      choose_ek(Nat.is_eq(kind_code, 1n), EkOptionalOneSided{}, EkResolvedSharedStrings{})),
    in_e, in_a))

def shared_table_kind(expected_complete: Bool, actual_complete: Bool) -> EntryKind:
  match expected_complete:
    case False{}: EkRequired{}
    case True{}:
      match actual_complete:
        case False{}: EkRequired{}
        case True{}: EkResolvedSharedStrings{}

def probe_shared_table(expected_complete: Bool, actual_complete: Bool) -> Nat:
  enc_ecd(entry_compare_decision(shared_table_kind(expected_complete, actual_complete), True{}, True{}))

def keep_structure(text_only: Bool) -> Bool:
  match text_only:
    case False{}: True{}
    case True{}: False{}

# Switching to direct cells can leave stale plain entries in the exporter table.
def compare_unused(same_layout: Bool, structured: Bool) -> Bool:
  match structured:
    case True{}: True{}
    case False{}: same_layout
