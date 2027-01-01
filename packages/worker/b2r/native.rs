//! Native consumer: compile against libethercalc_core.rlib, without a JS host.
use ethercalc_core as sheet;

#[test]
fn workbook_names() {
    let mut index = 0;
    for prefix in std::iter::once(0).chain(b'A'..=b'Z') {
        let high = match prefix {
            0 => 0,
            letter => sheet::column(0, letter).unwrap(),
        };
        for last in b'A'..=b'Z' {
            assert_eq!(
                sheet::letters(index),
                Some(u16::from_be_bytes([prefix, last]))
            );
            assert_eq!(sheet::column(high, last), Some(index + 1));
            index += 1;
        }
    }
    assert_eq!(index, 702);
}

#[test]
fn invalid_column_bytes_and_packed_indices() {
    for byte in [0, b'@', b'[', b'a', u8::MAX] {
        assert_eq!(sheet::column(0, byte), None);
    }
    assert_eq!(sheet::letters(702), None);
    assert_eq!(sheet::letters(u64::MAX), None);
}

#[test]
fn workbook_prefix_can_exceed_zz_but_must_fit() {
    assert_eq!(sheet::column(27, b'A'), Some(703)); // AAA
    assert_eq!(sheet::column(702, b'A'), Some(18_253)); // ZZA
    let prefix = u64::MAX / 26;
    assert_eq!(sheet::column(prefix, b'O'), Some(u64::MAX));
    assert_eq!(sheet::column(prefix, b'P'), None);
    assert_eq!(sheet::column(u64::MAX, b'A'), None);
}

#[test]
fn inclusive_ranges_and_paste() {
    assert_eq!(sheet::span(0, 0), 1);
    assert_eq!(sheet::span(u32::MAX, 0), 1 << 32);
    assert_eq!(
        sheet::rectangle((1_048_576, 702), (1, 1)),
        Some(736_100_352)
    );
    assert_eq!(sheet::tiled((4, 2), (1, 9)), 9);
    assert_eq!(sheet::tiled((1, 9), (4, 2)), 9);
    assert_eq!(sheet::tiled((0, u32::MAX), (0, 0)), 1 << 32);
}

#[test]
fn paste_end_and_all_or_nothing_charge() {
    assert_eq!(sheet::paste_end(199_999, 2), Some(200_000));
    assert_eq!(sheet::paste_end(0, 1), Some(0));
    assert_eq!(sheet::paste_end(1, 0), None);
    assert_eq!(sheet::paste_end(1, u64::MAX - 1), Some(u64::MAX - 1));
    assert_eq!(sheet::paste_end(1, u64::MAX), None);
    assert_eq!(sheet::paste_charge((400, 500), 200_000), Some(200_000));
    assert_eq!(sheet::paste_charge((400, 500), 199_999), None);
    assert_eq!(sheet::paste_charge((1, 1), 0), None);
    assert_eq!(sheet::paste_charge((0, 5), 5), None);
    assert_eq!(sheet::paste_charge((u64::MAX, 1), u64::MAX), Some(u64::MAX));
    assert_eq!(sheet::paste_charge((u64::MAX, 2), u64::MAX), None);
}

#[test]
fn charges_accumulate_until_refused() {
    let max = u64::MAX;
    assert_eq!(sheet::charge(0, 0, 0), Some(0));
    assert_eq!(sheet::charge(150_000, 50_000, 200_000), Some(200_000));
    assert_eq!(sheet::charge(150_000, 50_001, 200_000), None);
    assert_eq!(sheet::charge(200_001, 0, 200_000), None);
    assert_eq!(sheet::charge(max - 2, 1, max), Some(max - 1));
    assert_eq!(sheet::charge(max - 1, 1, max), None);
    assert_eq!(sheet::charge(max, 1, max), None);
    assert_eq!(sheet::high_water(10, 3), 10);
    assert_eq!(sheet::high_water(3, max), max);
}

#[test]
fn rectangle_checks_the_inclusive_product() {
    let end = (u32::MAX, u32::MAX);
    assert_eq!(sheet::rectangle((0, 1), end), Some(0xffff_ffff_0000_0000));
    assert_eq!(sheet::rectangle(end, (0, 0)), None);
}

#[test]
fn legacy_growth() {
    assert!(sheet::fits(210_000, 210_000, 200_000));
    assert!(!sheet::fits(210_000, 210_001, 200_000));
    assert!(sheet::fits(0, u64::MAX, u64::MAX));
    assert!(!sheet::fits(u64::MAX - 1, u64::MAX, 0));
}

#[test]
fn storage_coverage() {
    for total in 0..=2048 {
        let mut start = 0;
        let mut calls = 0;
        while start < total {
            let end = sheet::batch_end(start, total, 128).unwrap();
            assert!(end > start && end <= total && end - start <= 128);
            start = end;
            calls += 1;
        }
        assert_eq!(calls, total.div_ceil(128));
    }
}

#[test]
fn batch_end_clips_before_overflow_and_rejects_invalid_batches() {
    let max = u64::MAX;
    assert_eq!(sheet::batch_end(0, 0, 1), Some(0));
    assert_eq!(sheet::batch_end(max, max, max), Some(max));
    assert_eq!(sheet::batch_end(max - 1, max, 2), Some(max));
    assert_eq!(sheet::batch_end(1, 9, max), Some(9));
    assert_eq!(sheet::batch_end(1, 2, 0), None);
    assert_eq!(sheet::batch_end(0, 0, 0), None);
    assert_eq!(sheet::batch_end(2, 1, 1), None);
}

#[test]
fn import_events_only_for_special_bytes() {
    for (quoted, byte, next, event) in [
        (true, b'\r', b'\n', 0),
        (false, b'"', b'"', 1),
        (true, b'"', b'"', 2),
        (false, b',', 0, 3),
        (false, b'\t', 0, 3),
        (false, b'\n', 0, 4),
        (false, b'\r', 0, 4),
        (false, b'\r', b'\n', 5),
    ] {
        assert_eq!(sheet::delimiter(quoted, byte, next), Some(event));
    }
    for byte in [0, b';', b'A', u8::MAX] {
        assert_eq!(sheet::delimiter(false, byte, 0), None);
        assert_eq!(sheet::delimiter(true, byte, 0), None);
    }
}

#[test]
fn import_events_move_the_scanner() {
    for (event, bytes, toggles, columns, field) in [
        (0, 1, false, 7, 10), // quoted content
        (1, 1, true, 7, 10),  // opening or closing quote
        (2, 2, false, 7, 10), // escaped quote
        (3, 1, false, 8, 0),  // field
        (4, 1, false, 1, 0),  // LF or bare CR
        (5, 2, false, 1, 0),  // CRLF
    ] {
        assert_eq!(sheet::consumed(event), Some(bytes));
        assert_eq!(sheet::quoted_after(false, event), Some(toggles));
        assert_eq!(sheet::quoted_after(true, event), Some(!toggles));
        assert_eq!(sheet::columns_after(7, event), Some(columns));
        assert_eq!(sheet::field_after(9, event), Some(field));
    }
    for event in [6, u64::MAX] {
        assert_eq!(sheet::consumed(event), None);
        assert_eq!(sheet::quoted_after(true, event), None);
        assert_eq!(sheet::columns_after(1, event), None);
        assert_eq!(sheet::field_after(0, event), None);
    }
    let max = u64::MAX;
    assert_eq!(sheet::columns_after(max - 1, 3), Some(max));
    assert_eq!(sheet::columns_after(max, 3), None);
    assert_eq!(sheet::field_after(max - 1, 0), Some(max));
    assert_eq!(sheet::field_after(max, 0), None);
}

#[test]
fn final_row_counts_quoted_newlines_but_not_empty_input() {
    assert!(sheet::final_row(2, true, b'\n'));
    assert!(!sheet::final_row(2, false, b'\n'));
    assert!(!sheet::final_row(0, true, 0));
    assert!(sheet::final_row(u64::MAX, false, b'x'));
}

#[test]
fn import_bounds() {
    let caps = (1_048_576, 702);
    assert!(sheet::grid_fits((100_000, 2), caps, 200_000));
    assert!(!sheet::grid_fits((100_001, 2), caps, 200_000));
    assert!(!sheet::grid_fits((1_048_577, 1), caps, u64::MAX));
    assert!(!sheet::grid_fits((1, 703), caps, u64::MAX));
    let largest = (u32::MAX, u32::MAX);
    let limits = (u64::MAX, u64::MAX);
    assert!(sheet::grid_fits(largest, limits, 0xffff_fffe_0000_0001));
    assert!(!sheet::grid_fits(largest, limits, 0xffff_fffe_0000_0000));
}

#[test]
fn repeated_rows_are_never_free_and_must_fit() {
    assert_eq!(sheet::repeated(0, 100_000, 2), Some(200_000));
    assert_eq!(sheet::repeated(5, 3, 0), Some(8));
    let run = 0xffff_fffe_0000_0001;
    assert_eq!(sheet::repeated(0, u32::MAX, u32::MAX), Some(run));
    assert_eq!(
        sheet::repeated(u64::MAX - run, u32::MAX, u32::MAX),
        Some(u64::MAX)
    );
    assert_eq!(sheet::repeated(u64::MAX - run + 1, u32::MAX, u32::MAX), None);
}

#[test]
fn workbook_budgets_name_the_first_excess() {
    let caps = (200_000, 1_000, 2_000_000);
    for (totals, refusal) in [
        ((200_000, 200_000, 1_000, 2_000_000), 0),
        ((200_001, 200_001, 1_001, 2_000_001), 1),
        ((200_000, 200_001, 1_001, 2_000_001), 2),
        ((200_000, 200_000, 1_001, 2_000_001), 3),
        ((200_000, 200_000, 1_000, 2_000_001), 4),
        ((0, u64::MAX, 0, 0), 2),
    ] {
        assert_eq!(sheet::workbook_refusal(totals, caps), refusal);
    }
}

#[test]
fn protected_room_wipe_decisions() {
    assert_eq!(sheet::room_wipe_mode(0, false, false), 0);
    assert_eq!(sheet::room_wipe_mode(1, false, false), 0);
    assert_eq!(sheet::room_wipe_mode(2, false, false), 1);
    assert_eq!(sheet::room_wipe_mode(3, false, false), 1);
    assert_eq!(sheet::room_wipe_mode(0, true, false), 1);
    assert_eq!(sheet::room_wipe_mode(0, false, true), 1);
    assert!(sheet::wipe_deletes_key(0, 0));
    assert!(sheet::wipe_deletes_key(0, 1));
    assert!(sheet::wipe_deletes_key(1, 0));
    assert!(!sheet::wipe_deletes_key(1, 1));
    assert!(!sheet::wipe_deletes_key(1, 2));
}

#[test]
fn image_gate_and_private_copy_decisions() {
    assert_eq!(sheet::image_request_action(false, false, false), 0);
    assert_eq!(sheet::image_request_action(true, true, true), 1);
    assert_eq!(sheet::image_request_action(true, false, true), 2);
    assert_eq!(sheet::image_request_action(true, true, false), 2);
    assert!(sheet::private_copy_sanitize_mode(false, true));
    assert!(!sheet::private_copy_sanitize_mode(true, true));
    assert!(!sheet::private_copy_sanitize_mode(false, false));
}
