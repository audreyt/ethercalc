#!/usr/bin/env bash
# CI only. Install rustc plus the two standard libraries into a fresh prefix.
# The digests are the xz_hash entries of the 2026-03-05 Rust 1.94.0 manifest.
# Check the archives *before* executing the installers. No system-wide changes.
set -euo pipefail

prefix=${1:?usage: bash scripts/install-sheet-rust.sh /absolute/new/directory}
[[ "$prefix" = /* ]] || { echo 'expected an absolute prefix' >&2; exit 1; }
mkdir -m 700 "$prefix"
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

install_component() {
  local name="$1-1.94.0-$2" digest=$3
  (
    cd "$scratch"
    curl --proto '=https' --proto-redir '=https' --fail --location --silent --show-error \
      --retry 3 --max-time 300 -o "$name.tar.xz" "https://static.rust-lang.org/dist/2026-03-05/$name.tar.xz"
    printf '%s  %s\n' "$digest" "$name.tar.xz" | shasum -a 256 --check
    tar -xf "$name.tar.xz"
    "$name/install.sh" --prefix="$prefix" --disable-ldconfig
  )
}

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    install_component rustc x86_64-unknown-linux-gnu 31a0d3ac9383dfdeb4fce86eeed5ade3230131c635264c0eab7252dbf235f28e
    install_component rust-std x86_64-unknown-linux-gnu dd33653107c36e040082050d9e547e64dac5b456ba74069430d838c00c189a05
    ;;
  Darwin-arm64)
    install_component rustc aarch64-apple-darwin 6ba00a4f486af11826335cd7fe405592d959f50afb9489176fc1463cbe75dbf2
    install_component rust-std aarch64-apple-darwin d3293668128b0a7838ef2544ae341eadd4437460ca22098af723349885a10ba2
    ;;
  *) echo 'Unsupported sheet kernel builder' >&2; exit 1 ;;
esac
install_component rust-std wasm32-unknown-unknown bc65af3c0bfa2e5b20e299358710a26ce33a3674c762a2a010bc383c5b7fc202
"$prefix/bin/rustc" -Vv
