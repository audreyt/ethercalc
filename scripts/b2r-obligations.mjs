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
  'tiled_exact',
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
  'paste_cost_exact',
  'paste_row_over_column_square',
  'paste_reversed_from_first_corner',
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
  'wipe_private_preserves_tombstone',
  'wipe_nonpublic_preserves_tombstone',
  'wipe_parented_preserves_tombstone',
  'wipe_acl_preserves_tombstone',
  'wipe_public_unparented_allows_delete_all',
  'wipe_protected_never_deletes_tombstone',
  'wipe_protected_deletes_data',
  'image_nonimage_passthrough',
  'image_valid_asset_served',
  'image_missing_asset_denied',
  'image_nonimage_mime_denied',
  'public_to_private_copy_sanitizes',
  'private_to_private_copy_keeps',
  'to_public_copy_keeps',
];

// The first refuted law is the target given to b2r. We require the others too,
// and every law not listed must still be proved.
export const mutations = [
  {
    name: 'undersized paste',
    find: 'Nat.max(span(',
    replace: 'Nat.min(span(',
    refutes: [
      'tiled_covers_first', 'tiled_covers_second', 'tiled_exact',
      'paste_cost_exact', 'paste_row_over_column_square', 'paste_reversed_from_first_corner',
    ],
  },
  {
    name: 'undercounted rectangle',
    find: 'Nat.mul(span(r1, r2), span(c1, c2))',
    replace: 'Nat.sub(Nat.add(span(r1, r2), span(c1, c2)), 1n)',
    refutes: ['rectangle_exact'],
  },
  {
    // Still covers both ranges, so only the exact laws can notice.
    name: 'overcharged paste',
    find: 'Nat.max(span(a, b), span(c, d))',
    replace: 'Nat.add(1n, Nat.max(span(a, b), span(c, d)))',
    refutes: [
      'tiled_exact',
      'paste_cost_exact', 'paste_row_over_column_square', 'paste_reversed_from_first_corner',
    ],
  },
  {
    // Charges whatever is left for a paste it should refuse. Keep the call to
    // choose: b2r:prove requires the emitted proofs to stay the same.
    name: 'undercharged excess paste',
    find: 'def admit(+work: Nat, remaining: Nat) -> Nat:\n  choose(Nat.is_le(work, remaining), work, 0n)',
    replace: 'def admit(+work: Nat, +remaining: Nat) -> Nat:\n  choose(Nat.is_le(work, remaining), work, remaining)',
    refutes: ['paste_charge_excess_refused'],
  },
  {
    name: 'refused paste at the exact budget',
    find: 'Nat.is_le(work, remaining)',
    replace: 'Nat.is_lt(work, remaining)',
    refutes: ['paste_charge_exact_within_budget', 'paste_cost_exact', 'paste_row_over_column_square'],
  },
  {
    name: 'free blank ODS rows',
    find: 'Nat.mul(rows, Nat.max(1n, cols))',
    replace: 'Nat.mul(rows, cols)',
    refutes: ['repeated_blank_rows_not_free'],
  },
  {
    name: 'deleteAll on private room',
    find: 'Nat.is_le(accessKind, 1n)',
    replace: 'Nat.is_le(accessKind, 2n)',
    refutes: ['wipe_private_preserves_tombstone', 'wipe_nonpublic_preserves_tombstone'],
  },
  {
    name: 'deleteAll on parented child',
    find: 'Bool.and(Nat.is_eq(hasAcl, 0n), Nat.is_eq(hasParent, 0n))',
    replace: 'Nat.is_eq(hasAcl, 0n)',
    refutes: ['wipe_parented_preserves_tombstone'],
  },
  {
    name: 'protected wipe deletes tombstone key',
    find: 'choose(Nat.is_eq(keyKind, 0n), 1n, 0n)',
    replace: 'choose(Nat.is_le(keyKind, 1n), 1n, 0n)',
    refutes: ['wipe_protected_never_deletes_tombstone'],
  },
  {
    name: 'refused deleteAll on public room',
    find: 'Bool.and(Nat.is_le(accessKind, 1n),\n      Bool.and(Nat.is_eq(hasAcl, 0n), Nat.is_eq(hasParent, 0n)))',
    replace: 'Bool.and(Nat.is_lt(accessKind, 1n),\n      Bool.and(Nat.is_eq(hasAcl, 0n), Nat.is_eq(hasParent, 0n)))',
    refutes: ['wipe_public_unparented_allows_delete_all'],
  },
  {
    name: 'allow missing image asset through',
    find: 'choose(Bool.and(Nat.is_ge(assetOk, 1n), Nat.is_ge(isImageMime, 1n)), 1n, 2n))',
    replace: 'choose(Bool.and(Nat.is_ge(assetOk, 1n), Nat.is_ge(isImageMime, 1n)), 1n, 0n))',
    refutes: ['image_missing_asset_denied', 'image_nonimage_mime_denied'],
  },
  {
    name: 'serve non-image asset on image fetch',
    find: 'Bool.and(Nat.is_ge(assetOk, 1n), Nat.is_ge(isImageMime, 1n))',
    replace: 'Nat.is_ge(assetOk, 1n)',
    refutes: ['image_nonimage_mime_denied'],
  },
  {
    name: 'skip sanitizing public-to-private copy',
    find: 'choose(Bool.and(Nat.is_eq(sourceIsPrivate, 0n), Nat.is_ge(targetIsPrivate, 1n)), 1n, 0n)',
    replace: 'choose(Bool.and(Nat.is_eq(sourceIsPrivate, 1n), Nat.is_ge(targetIsPrivate, 1n)), 1n, 0n)',
    refutes: ['public_to_private_copy_sanitizes', 'private_to_private_copy_keeps'],
  },
];

export function mutate(kernel, { name, find, replace }) {
  const parts = kernel.split(find);
  assert.equal(parts.length, 2, `${name}: edit must match exactly once`);
  return parts.join(replace);
}
