import assert from 'node:assert/strict';

// These obligations may gain company, but none may disappear. Keep them
// independent of the template, so deleting a law there is a failure here.
export const requiredLaws = [
  'span_same',
  'span_sym',
  'span_ge_1',
  'span_exact',
  'rectangle_single_cell',
  'rectangle_sym',
  'rectangle_ge_1',
  'rectangle_exact',
  'tiled_covers_first',
  'tiled_covers_second',
  'tiled_sym',
  'column_ge_base',
  'letters_lo_ascii',
  'letters_hi_ascii_socialcalc',
  'letters_roundtrip_1letter',
  'letters_roundtrip_2letter',
  'fits_at_limit',
  'fits_unchanged',
  'fits_excess_rejected',
  'fits_exact_threshold',
  'fits_all_excess_rejected',
  'batch_bounded',
  'batch_bounded_by_limit',
  'batch_progress',
  'quoted_line_is_data',
  'open_quote_has_final_row',
  'grid_never_above_area_budget',
  'grid_never_above_row_cap',
  'grid_never_above_col_cap',
  'grid_accepts_within_caps',
  'paste_end_covers_extent',
  'paste_charge_bounded',
  'paste_charge_exact_within_budget',
  'paste_charge_excess_refused',
  'charge_exact_within_budget',
  'charge_split',
  'charge_refusal_is_final',
  'high_water_never_refunds',
  'repeated_split_same_cost',
  'repeated_blank_rows_not_free',
  'workbook_accepts_exactly',
  'workbook_merge_excess_named',
  'text_end_consumes_one',
  'text_only_quotes_change_state',
  'text_quoted_keeps_columns',
  'text_quoted_charges_one',
  'text_columns_table_exact',
  'text_field_table_exact',
];

// The first refuted law is the target given to b2r. We require the others too.
export const mutations = [
  {
    name: 'undersized paste',
    find: 'Nat.max(span(',
    replace: 'Nat.min(span(',
    refutes: ['tiled_covers_first', 'tiled_covers_second'],
  },
  {
    name: 'undercounted rectangle',
    find: 'Nat.mul(span(r1, r2), span(c1, c2))',
    replace: 'Nat.sub(Nat.add(span(r1, r2), span(c1, c2)), 1n)',
    refutes: ['rectangle_exact'],
  },
];

export function mutate(kernel, { name, find, replace }) {
  const parts = kernel.split(find);
  assert.equal(parts.length, 2, `${name}: edit must match exactly once`);
  return parts.join(replace);
}
