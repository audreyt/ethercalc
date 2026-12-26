// The stock b2r wire is general (including lists). For hot cell loops use
// scalar calls into the same generated Rust, without allocating a Vec per call.
// All arguments have already been bounded to unsigned 32-bit values by the
// host. Use f64 for the exact integer result, not Wasm's signed i32.
mod kernel;

macro_rules! export {
    ($name:ident($($arg:ident),+)) => {
        #[no_mangle]
        pub extern "C" fn $name($($arg: u32),+) -> f64 {
            kernel::$name($(u64::from($arg)),+) as f64
        }
    };
}

export!(column(prefix, letter));
export!(letters(index));
export!(span(a, b));
export!(rectangle(r1, c1, r2, c2));
export!(tiled(a, b, c, d));
