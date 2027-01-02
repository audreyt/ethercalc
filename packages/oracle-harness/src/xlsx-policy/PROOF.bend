import Base
import ./kernel.bend as K
import ./LAWS.bend as L

def L.date1904_absent_and_false_agree(): {==}
def L.date1904_false_drops(): {==}
def L.date1904_true_preserved_canonical(): {==}
def L.date1904_other_kept_raw(): {==}
def L.sheet_link_resolves_when_found(): {==}
def L.sheet_link_marks_unresolved_when_missing(): {==}
def L.sheet_link_keeps_raw_without_rels(has_rid, found):
  match has_rid:
    case False{}: {==}
    case True{}: {==}
def L.sheet_link_keeps_raw_without_rid(has_rels, found): {==}
def L.shared_and_direct_strings_unify(): {==}
def L.shared_string_becomes_typed_string(): {==}
def L.numeric_and_absent_unify(): {==}
def L.explicit_numeric_becomes_numeric(): {==}
def L.other_cell_type_kept(): {==}
def L.string_cells_preserve_spaces(): {==}
def L.numeric_cells_do_not_preserve_spaces(): {==}
def L.shared_strings_table_skipped_once_resolved(in_e, in_a): {==}
def L.optional_present_both_sides_must_compare(): {==}
def L.optional_expected_only_skipped(): {==}
def L.optional_actual_only_skipped(): {==}
def L.required_both_sides_compare(): {==}
def L.required_expected_only_is_missing_diff(): {==}
def L.required_actual_only_is_missing_diff(): {==}
def L.incomplete_expected_requires_table(): {==}
def L.incomplete_actual_requires_table(): {==}
def L.both_complete_allow_resolution(): {==}
def L.rich_content_requires_structure(): {==}
def L.plain_runs_need_only_text(): {==}
def L.unused_content_compared_in_same_layout(): {==}
def L.rich_unused_always_compared(same_layout): {==}
def L.direct_conversion_allows_stale_plain_entry(): {==}
