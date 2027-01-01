//! Native sheet decisions. Only this checked interface is public; the generated
//! kernel assumes valid bytes and arithmetic that fits in `u64`.
//! Coordinates may be zero- or one-based, consistently within each selection.
//! Sheet-specific size limits remain the caller's policy.

mod kernel;

/// Append an uppercase ASCII letter to a one-based workbook column, starting
/// with prefix zero. Returns `None` for any other byte or a result above `u64`.
/// Unlike [`letters`], this also accepts prefixes for names longer than ZZ.
pub fn column(prefix: u64, letter: u8) -> Option<u64> {
    if !letter.is_ascii_uppercase() {
        return None;
    }
    let letter = u64::from(letter);
    let digit = kernel::column(0, letter);
    if prefix > (u64::MAX - digit) / 26 {
        return None;
    }
    Some(kernel::column(prefix, letter))
}

/// Pack A..ZZ as big-endian ASCII (zero high byte for A..Z).
/// Returns `None` outside the zero-based SocialCalc range 0..=701.
pub fn letters(index: u64) -> Option<u16> {
    if index >= 702 {
        return None;
    }
    u16::try_from(kernel::letters(index)).ok()
}

/// Inclusive length in either direction. Even the full `u32` axis fits in `u64`.
#[must_use]
pub fn span(a: u32, b: u32) -> u64 {
    kernel::span(a.into(), b.into())
}

/// Inclusive area between two (row, column) corners, or `None` if both
/// dimensions span all 2^32 coordinates and the area cannot fit in `u64`.
pub fn rectangle((r1, c1): (u32, u32), (r2, c2): (u32, u32)) -> Option<u64> {
    span(r1, r2).checked_mul(span(c1, c2))?;
    Some(kernel::rectangle(
        r1.into(),
        c1.into(),
        r2.into(),
        c2.into(),
    ))
}

/// Larger inclusive length of the destination and clipboard endpoint pairs.
#[must_use]
pub fn tiled((a, b): (u32, u32), (c, d): (u32, u32)) -> u64 {
    kernel::tiled(a.into(), b.into(), c.into(), d.into())
}

/// Last coordinate of a paste from its first corner. Returns `None` for an
/// empty extent or if the exclusive end does not fit in `u64`.
pub fn paste_end(start: u32, extent: u64) -> Option<u64> {
    if extent == 0 {
        return None;
    }
    // The kernel adds before subtracting the inclusive endpoint.
    u64::from(start).checked_add(extent)?;
    Some(kernel::paste_end(start.into(), extent))
}

/// Whole cost of a (rows, columns) paste, or `None` if it is empty or exceeds
/// the remaining budget. A product above `u64` exceeds every budget.
pub fn paste_charge((rows, cols): (u64, u64), remaining: u64) -> Option<u64> {
    rows.checked_mul(cols)?;
    match kernel::paste_charge(rows, cols, remaining) {
        0 => None,
        work => Some(work),
    }
}

/// Running total after charging `work`, or `None` once it exceeds the cap.
/// `u64::MAX` is reserved for a refusal, so no total can reach it.
pub fn charge(spent: u64, work: u64, cap: u64) -> Option<u64> {
    spent.checked_add(work)?;
    // The kernel marks a refusal as one past the cap.
    let cap = cap.min(u64::MAX - 1);
    Some(kernel::charge(spent, work, cap)).filter(|&total| total <= cap)
}

/// Largest size seen so far. A sheet that shrinks is still charged at it.
#[must_use]
pub fn high_water(previous: u64, size: u64) -> u64 {
    kernel::high_water(previous, size)
}

/// Allow a proposed size up to the cap or the previous size, whichever is larger.
#[must_use]
pub fn fits(previous: u64, proposed: u64, cap: u64) -> bool {
    kernel::fits(previous, proposed, cap)
}

/// Exclusive storage batch end. Returns `None` for a zero limit or a start
/// beyond total. At total, returns total; otherwise always makes progress.
pub fn batch_end(start: u64, total: u64, limit: u64) -> Option<u64> {
    if limit == 0 {
        return None;
    }
    // The kernel adds before taking the minimum, even for a partial batch.
    let remaining = total.checked_sub(start)?;
    Some(kernel::batch_end(start, total, limit.min(remaining)))
}

/// Classify a preselected CSV/TSV special byte (pass tab only in TSV mode).
/// Use zero for missing lookahead. Other input bytes return `None`.
/// Events: 0 content, 1 toggle quote, 2 escaped quote, 3 field, 4 row, 5 CRLF.
pub fn delimiter(quoted: bool, code: u8, next: u8) -> Option<u64> {
    match code {
        b'"' | b',' | b'\t' | b'\r' | b'\n' => {
            Some(kernel::delimiter(quoted.into(), code.into(), next.into()))
        }
        _ => None,
    }
}

/// Bytes taken by a [`delimiter`] event: two for an escaped quote or CRLF,
/// otherwise one. This and the transitions below return `None` for other tags.
pub fn consumed(event: u64) -> Option<u64> {
    (event <= 5).then(|| kernel::consumed(event))
}

/// Whether the scanner is inside quotes after an event.
pub fn quoted_after(quoted: bool, event: u64) -> Option<bool> {
    (event <= 5).then(|| kernel::quoted_after(quoted.into(), event) == 1)
}

/// Columns in the current record after an event; a new record starts with one.
/// Also returns `None` when the count has no successor in `u64`.
pub fn columns_after(columns: u64, event: u64) -> Option<u64> {
    (event <= 5 && columns < u64::MAX).then(|| kernel::columns_after(columns, event))
}

/// Bytes charged to the current field after an event; a new field starts at zero.
/// Also returns `None` when the size has no successor in `u64`.
pub fn field_after(size: u64, event: u64) -> Option<u64> {
    (event <= 5 && size < u64::MAX).then(|| kernel::field_after(size, event))
}

/// Whether nonempty input still needs a final record. A quoted newline is data.
/// The last byte is ignored for empty input.
#[must_use]
pub fn final_row(size: u64, quoted: bool, last: u8) -> bool {
    kernel::final_row(size, quoted.into(), last.into())
}

/// Check (rows, columns) against the corresponding caps and materialized
/// area budget. Two `u32` counts always have an exact `u64` product.
#[must_use]
pub fn grid_fits((rows, cols): (u32, u32), (row_cap, col_cap): (u64, u64), area_cap: u64) -> bool {
    kernel::grid_fits(rows.into(), cols.into(), row_cap, col_cap, area_cap)
}

/// Positions charged so far plus one repeated row run. A blank row still costs
/// one position per repetition. Returns `None` for a total above `u64`.
pub fn repeated(spent: u64, rows: u32, cols: u32) -> Option<u64> {
    let run = u64::from(rows) * u64::from(cols.max(1));
    spent.checked_add(run)?;
    Some(kernel::repeated(spent, rows.into(), cols.into()))
}

/// Check the (cells, merged cells, text, grid positions) totals of a workbook
/// against its (cell, text, grid) caps. Cells and merged cells share one cap.
/// Refusals, first excess wins: 0 accepted, 1 cells, 2 merged cells, 3 text, 4 grid.
#[must_use]
pub fn workbook_refusal(
    (cells, merged, text, grid): (u64, u64, u64, u64),
    (cell_cap, text_cap, grid_cap): (u64, u64, u64),
) -> u64 {
    kernel::workbook_refusal(cells, merged, text, grid, cell_cap, text_cap, grid_cap)
}

/// Whether wiping a room must preserve its protected tombstone instead of
/// calling `deleteAll()`. Access kinds: 0 absent, 1 public, 2 private, 3+ other.
#[must_use]
pub fn room_wipe_mode(access_kind: u64, has_acl: bool, has_parent: bool) -> u64 {
    kernel::room_wipe_mode(access_kind, has_acl.into(), has_parent.into())
}

/// Whether a key of `key_kind` (0 data, 1 tombstone metadata, 2 `meta:updated_at`)
/// should be deleted during a wipe with `wipe_mode`.
#[must_use]
pub fn wipe_deletes_key(wipe_mode: u64, key_kind: u64) -> bool {
    kernel::wipe_deletes_key(wipe_mode, key_kind) == 1
}

/// Image-destination gate action: 0 pass-through, 1 serve static image, 2 deny 403.
#[must_use]
pub fn image_request_action(is_image_dest: bool, asset_ok: bool, is_image_mime: bool) -> u64 {
    kernel::image_request_action(u64::from(is_image_dest), u64::from(asset_ok), u64::from(is_image_mime))
}

/// Whether copying a template must flatten untrusted formulas (public -> private).
#[must_use]
pub fn private_copy_sanitize_mode(source_is_private: bool, target_is_private: bool) -> bool {
    kernel::private_copy_sanitize_mode(u64::from(source_is_private), u64::from(target_is_private)) == 1
}
