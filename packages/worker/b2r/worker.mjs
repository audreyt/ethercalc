// Workers receive a precompiled module, not bytes. No fetch or runtime compilation.
import sheet from './sheet.wasm';

export const core = new WebAssembly.Instance(sheet).exports;
