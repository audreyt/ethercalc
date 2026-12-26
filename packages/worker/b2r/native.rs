//! Native consumer: compile against libethercalc_core.rlib, without a JS host.
use ethercalc_core as sheet;

#[test]
fn workbook_names() {
    let mut index = 0;
    for prefix in std::iter::once(0).chain(b'A'..=b'Z') {
        for last in b'A'..=b'Z' {
            assert_eq!(
                sheet::letters(index),
                u16::from_be_bytes([prefix, last]) as u64
            );
            let high = sheet::column(0, prefix.into());
            assert_eq!(sheet::column(high, last.into()), index + 1);
            index += 1;
        }
    }
    assert_eq!(index, 702);
}

#[test]
fn edit_and_paste() {
    assert_eq!(sheet::rectangle(1_048_576, 702, 1, 1), 736_100_352);
    assert_eq!(sheet::tiled(4, 2, 1, 9), 9);
    assert_eq!(sheet::tiled(1, 9, 4, 2), 9);
    assert!(sheet::fits(210_000, 210_000, 200_000));
    assert!(!sheet::fits(210_000, 210_001, 200_000));
}

#[test]
fn storage_coverage() {
    for total in 0..=2048 {
        let mut start = 0;
        let mut calls = 0;
        while start < total {
            let end = sheet::batch_end(start, total, 128);
            assert!(end > start && end <= total && end - start <= 128);
            start = end;
            calls += 1;
        }
        assert_eq!(calls, total.div_ceil(128));
    }
}

#[test]
fn import_bounds() {
    assert_eq!(sheet::delimiter(1, 34, 34), 2);
    assert_eq!(sheet::delimiter(0, 13, 10), 5);
    assert_eq!(sheet::delimiter(1, 13, 10), 0);
    assert!(sheet::final_row(2, 1, 10));
    assert!(!sheet::final_row(2, 0, 10));
    assert!(sheet::grid_fits(100_000, 2, 1_048_576, 702, 200_000));
    assert!(!sheet::grid_fits(100_001, 2, 1_048_576, 702, 200_000));
}
