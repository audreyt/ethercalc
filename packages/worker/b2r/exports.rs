// The stock b2r wire is general (including lists). For hot cell loops use
// scalar calls into the same generated Rust, without allocating a Vec per call.
// Validated coordinates and byte lengths fit u32. Use f64 for the exact
// integer result, not Wasm's signed i32. Predicates return 0 or 1.
mod kernel;

macro_rules! export {
    ($name:ident($($arg:ident),+)) => {
        #[no_mangle]
        pub extern "C" fn $name($($arg: u32),+) -> f64 {
            kernel::$name($(u64::from($arg)),+) as u64 as f64
        }
    };
}

export!(column(prefix, letter));
export!(letters(index));
export!(span(a, b));
export!(rectangle(r1, c1, r2, c2));
export!(tiled(a, b, c, d));
export!(paste_end(start, extent));
export!(paste_charge(rows, cols, remaining));
export!(charge(spent, work, cap));
export!(high_water(previous, size));
export!(batch_end(start, total, limit));
export!(delimiter(quoted, code, next));
export!(consumed(event));
export!(quoted_after(quoted, event));
export!(columns_after(columns, event));
export!(field_after(size, event));
export!(final_row(size, quoted, last));
export!(repeated(spent, rows, cols));
export!(room_wipe_mode(access_kind, has_acl, has_parent));
export!(wipe_deletes_key(wipe_mode, key_kind));
export!(image_request_action(is_image_dest, asset_ok, is_image_mime));
export!(private_copy_sanitize_mode(source_is_private, target_is_private));

// Each count is positive. Custom JS limits may be fractional or unbounded.
// In particular, rows * columns need not fit a 32-bit word.
fn ceiling(limit: f64) -> u64 {
    if limit.is_nan() {
        u64::MAX
    } else {
        limit as u64
    }
}

#[no_mangle]
pub extern "C" fn grid_fits(rows: u32, cols: u32, height: f64, width: f64, area: f64) -> u32 {
    u32::from(kernel::grid_fits(
        rows.into(),
        cols.into(),
        ceiling(height),
        ceiling(width),
        ceiling(area),
    ))
}

// Workbook totals are sums that may exceed u32. Saturating both sides keeps
// their order for every cap the host admits (a safe integer); NaN is refused.
#[no_mangle]
pub extern "C" fn workbook_refusal(
    cells: f64,
    merged: f64,
    text: f64,
    grid: f64,
    cell_cap: f64,
    text_cap: f64,
    grid_cap: f64,
) -> u32 {
    kernel::workbook_refusal(
        ceiling(cells),
        ceiling(merged),
        ceiling(text),
        ceiling(grid),
        ceiling(cell_cap),
        ceiling(text_cap),
        ceiling(grid_cap),
    ) as u32
}

// Counts may already be products, larger than u32. Never round them down
// before comparing: beyond 2^53 the host's f64 ordering is authoritative.
#[no_mangle]
pub extern "C" fn fits(previous: f64, proposed: f64, cap: f64) -> u32 {
    if previous > 9_007_199_254_740_991.0 || proposed > 9_007_199_254_740_991.0 {
        return u32::from(proposed <= previous.max(cap));
    }
    u32::from(kernel::fits(previous as u64, proposed as u64, cap as u64))
}
