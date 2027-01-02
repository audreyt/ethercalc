import Base
import ./kernel.bend as K

law date1904_absent_and_false_agree:
  {K.date1904_action(K.D1904Absent{}) == K.date1904_action(K.D1904False{}) : K.Date1904Action}

law date1904_false_drops:
  {K.date1904_action(K.D1904False{}) == K.D1904Drop{} : K.Date1904Action}

law date1904_true_preserved_canonical:
  {K.date1904_action(K.D1904True{}) == K.D1904SetTrue{} : K.Date1904Action}

law date1904_other_kept_raw:
  {K.date1904_action(K.D1904Other{}) == K.D1904KeepRaw{} : K.Date1904Action}

law sheet_link_resolves_when_found:
  {K.sheet_link_action(True{}, True{}, True{}) == K.SlaResolveTarget{} : K.SheetLinkAction}

law sheet_link_marks_unresolved_when_missing:
  {K.sheet_link_action(True{}, True{}, False{}) == K.SlaMarkUnresolved{} : K.SheetLinkAction}

law sheet_link_keeps_raw_without_rels:
  for +has_rid: Bool
  for +found: Bool
  {K.sheet_link_action(has_rid, False{}, found) == K.SlaKeepRaw{} : K.SheetLinkAction}

law sheet_link_keeps_raw_without_rid:
  for +has_rels: Bool
  for +found: Bool
  {K.sheet_link_action(False{}, has_rels, found) == K.SlaKeepRaw{} : K.SheetLinkAction}

law shared_and_direct_strings_unify:
  {K.cell_type_action(K.CtkSharedString{}) == K.cell_type_action(K.CtkDirectString{}) : K.CellTypeAction}

law shared_string_becomes_typed_string:
  {K.cell_type_action(K.CtkSharedString{}) == K.CtaString{} : K.CellTypeAction}

law numeric_and_absent_unify:
  {K.cell_type_action(K.CtkAbsent{}) == K.CtaNumeric{} : K.CellTypeAction}

law explicit_numeric_becomes_numeric:
  {K.cell_type_action(K.CtkNumeric{}) == K.CtaNumeric{} : K.CellTypeAction}

law other_cell_type_kept:
  {K.cell_type_action(K.CtkOther{}) == K.CtaKeep{} : K.CellTypeAction}

law string_cells_preserve_spaces:
  {K.preserve_cell_spaces(K.CtaString{}) == True{} : Bool}

law numeric_cells_do_not_preserve_spaces:
  {K.preserve_cell_spaces(K.CtaNumeric{}) == False{} : Bool}

law shared_strings_table_skipped_once_resolved:
  for +in_e: Bool
  for +in_a: Bool
  {K.entry_compare_decision(K.EkResolvedSharedStrings{}, in_e, in_a) == K.EcdSkip{} : K.EntryCompareDecision}

law optional_present_both_sides_must_compare:
  {K.entry_compare_decision(K.EkOptionalOneSided{}, True{}, True{}) == K.EcdCompare{} : K.EntryCompareDecision}

law optional_expected_only_skipped:
  {K.entry_compare_decision(K.EkOptionalOneSided{}, True{}, False{}) == K.EcdSkip{} : K.EntryCompareDecision}

law optional_actual_only_skipped:
  {K.entry_compare_decision(K.EkOptionalOneSided{}, False{}, True{}) == K.EcdSkip{} : K.EntryCompareDecision}

law required_both_sides_compare:
  {K.entry_compare_decision(K.EkRequired{}, True{}, True{}) == K.EcdCompare{} : K.EntryCompareDecision}

law required_expected_only_is_missing_diff:
  {K.entry_compare_decision(K.EkRequired{}, True{}, False{}) == K.EcdMissingDiff{} : K.EntryCompareDecision}

law required_actual_only_is_missing_diff:
  {K.entry_compare_decision(K.EkRequired{}, False{}, True{}) == K.EcdMissingDiff{} : K.EntryCompareDecision}

law incomplete_expected_requires_table:
  {K.shared_table_kind(False{}, True{}) == K.EkRequired{} : K.EntryKind}

law incomplete_actual_requires_table:
  {K.shared_table_kind(True{}, False{}) == K.EkRequired{} : K.EntryKind}

law both_complete_allow_resolution:
  {K.shared_table_kind(True{}, True{}) == K.EkResolvedSharedStrings{} : K.EntryKind}

law rich_content_requires_structure:
  {K.keep_structure(False{}) == True{} : Bool}

law plain_runs_need_only_text:
  {K.keep_structure(True{}) == False{} : Bool}

law unused_content_compared_in_same_layout:
  {K.compare_unused(True{}, False{}) == True{} : Bool}

law rich_unused_always_compared:
  for +same_layout: Bool
  {K.compare_unused(same_layout, True{}) == True{} : Bool}

law direct_conversion_allows_stale_plain_entry:
  {K.compare_unused(False{}, False{}) == False{} : Bool}
