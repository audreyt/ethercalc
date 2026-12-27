#!/usr/bin/env bash
# Run in its own ubuntu-24.04 step. Only bend and b2r enter subsequent
# steps' PATH; the project's Bun and Rust 1.94.0 stay independent.
set -euo pipefail
umask 077

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    host=x86_64-unknown-linux-gnu
    bun=linux-x64
    lean=linux
    bun_sha=93ca5a2abe45f3bcac6dd55baff8bb06c4ac824b70f89650b54e5c8b80dbef18
    lean_sha=caaa98356098c85dc0fcbbd28e1ec66f39eb6551829972b752ff20e1286b646b
    cargo_sha=cfdcb2028e4510dafc89269d917b8c5e3ae4d2610b4f090ea62b0232a8d9aea6
    rustc_sha=e103cd8488a6460db6df4b4ff091ecab7bd202e396205c49cf30312fda0786a2
    std_sha=d4a2894d7a6b8728c504edbbb3d55e5fa04cb3f2a9984940cf0185d61104166d
    ;;
  Darwin-arm64)
    host=aarch64-apple-darwin
    bun=darwin-aarch64
    lean=darwin_aarch64
    bun_sha=be5f17d636d699b2eaa2c1a8ac802c87f0815ccb5fe26cbe63d2395354ae5d0d
    lean_sha=69f263fa6e21bbc2466bbfb1affcd92479ee2714c883a07de548e099a5922932
    cargo_sha=fb7295c093b9cb26743a4bf8552cf8709196708f254a4e8108a9ffdb0a34f7a8
    rustc_sha=79cd9dbf1f8b4bc4d643282872505d3f619ab840dc2f552346ab7792daaf77e1
    std_sha=a756efaca1b00da00ffe16f8efe3e56b55cc4fc812903fa5cd0eb713d759f498
    ;;
  *) echo 'Expected Linux x86_64 or macOS arm64' >&2; exit 1 ;;
esac

root=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ethercalc-b2r.XXXXXXXX")
cd -P "$root"
root=$PWD
trap 'rm -rf "$root"' EXIT
export HOME="$root/home" TMPDIR="$root/tmp" XDG_CACHE_HOME="$root/cache"
mkdir bin home tmp build build/lean build/rust

fetch() {
  curl -qfsSL --proto '=https' --retry 3 --max-time 900 -o build/archive "$1"
  printf '%s  build/archive\n' "$2" | shasum -a 256 -c -
}

fetch "https://registry.npmjs.org/@oven/bun-$bun/-/bun-$bun-1.4.4.tgz" "$bun_sha"
tar -xzf build/archive --strip-components=2 package/bin/bun
fetch https://registry.npmjs.org/bend2rattle/-/bend2rattle-0.3.0.tgz \
  127762d10fe177daca2fd55923d970118d7daee897954bbafd8e503a7a7f7356
tar -xzf build/archive

# b2r keys its compiler cache by lock file digest. Its normal setup omits
# bendtt.lean, needed by the standalone CLI's --verdict.
bend_rev=4196f030447ad669a56a6fefa061203d8d0c1d5b
compiler="cache/bend2rattle/$(shasum -a 256 package/bend-compiler.lock.json | cut -d' ' -f1)"
mkdir -p "$compiler"
fetch "https://codeload.github.com/bendlang/bend/tar.gz/$bend_rev" \
  ff664e1b5dea902d0be173e9fa3ce7dd25c7816b68847851d4235156bb543022
tar -xzf build/archive -C "$compiler" --strip-components=1 \
  "bend-$bend_rev"/{bend2,guide,LICENSE}
ln -s "$compiler/bend2" bend2

fetch "https://releases.lean-lang.org/lean4/v4.34.0/lean-4.34.0-$lean.tar.zst" "$lean_sha"
zstd -dc build/archive | tar -xf - -C build/lean --strip-components=1
build/lean/bin/lean -c build/bendtt.c bend2/bendtt.lean
build/lean/bin/leanc -O3 -DNDEBUG build/bendtt.c -o bendtt

# antt.lock.json pins this Rattle commit and nightly. Unpack just the
# components, without invoking install.sh or changing rustup's default.
rust_component() {
  local archive="$1-nightly-$host"
  fetch "https://static.rust-lang.org/dist/2026-08-15/$archive.tar.xz" "$2"
  tar -xJf build/archive -C build/rust --strip-components=2 "$archive/${3:-$1}"
}
rust_component cargo "$cargo_sha"
rust_component rustc "$rustc_sha"
rust_component rust-std "$std_sha" "rust-std-$host"
fetch https://codeload.github.com/anthropics/rattle/tar.gz/3237c1496bb7566637d2bacf51c67d8c984d4e56 \
  4e5d430bc3da0ac290af65d97899923e08cb2941e95258d198666c8b752446f0
tar -xzf build/archive --strip-components=1
(
  cd antt
  env -i HOME="$HOME" TMPDIR="$TMPDIR" CARGO_HOME="$root/build/cargo" \
    PATH="$root/build/rust/bin:$PATH" cargo build --release --locked -p antt \
    --target-dir "$root/build/target"
)
mkdir -p antt/target/release
mv build/target/release/antt antt/target/release/
rm -rf build

cat > bin/bend <<'SH'
#!/bin/sh
set -eu
root=$(cd -P "$(dirname "$0")/.." && pwd)
export HOME="$root/home" XDG_CACHE_HOME="$root/cache" BEND_NO_TELEMETRY=1
export BENDTT="$root/bendtt" RATTLE_ROOT="$root"
unset ANTT ANTT_HOME RATTLE BEND_LIB
case "${0##*/}" in
  bend) cli=bend2/main.ts ;;
  b2r) cli=package/src/cli.ts ;;
esac
exec "$root/bun" --no-env-file --no-install "$root/$cli" "$@"
SH
chmod 700 bin/bend
ln -s bend bin/b2r

[[ $(bin/bend version) == 'bend 2.0.41' && $(bin/b2r --version) == '0.3.0' ]]
printf 'import Base\n\ndef identity(value: Nat) -> Nat:\n  value\n' > tmp/smoke.bend
bin/bend tmp/smoke.bend --verdict
bin/b2r --structural --kernel tmp/smoke.bend --out tmp/out
bin/b2r prove tmp/out --kernel tmp/smoke.bend --no-cache
printf '%s\n' "$root/bin" >> "${GITHUB_PATH:-/dev/stdout}"
trap - EXIT
