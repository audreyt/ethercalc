// Run the very same artifact in the standalone parity and Node test suites.
import { readFileSync } from 'node:fs';

const sheet = new WebAssembly.Module(readFileSync(new URL('./sheet.wasm', import.meta.url)));
export const core = new WebAssembly.Instance(sheet).exports;
