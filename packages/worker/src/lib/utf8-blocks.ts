// not Bend: Web Streams supply Uint8Array and TextDecoder owns UTF-8 state.
/** Call only after admission. Retain at most one decoded string per 16 KiB
 * rather than one per stream fragment. Empty reads allocate no list entries.
 * Copy into owned storage: a tiny view need not pin the producer's buffer. */
export class Utf8Blocks {
  readonly #buffer = new Uint8Array(16384);
  readonly #parts: string[] = [];
  readonly #decoder = new TextDecoder();
  #used = 0;

  push(bytes: Uint8Array): void {
    for (let offset = 0; offset < bytes.length;) {
      const count = Math.min(this.#buffer.length - this.#used, bytes.length - offset);
      this.#buffer.set(bytes.subarray(offset, offset + count), this.#used);
      offset += count;
      this.#used += count;
      if (this.#used === this.#buffer.length) {
        this.#parts.push(this.#decoder.decode(this.#buffer, { stream: true }));
        this.#used = 0;
      }
    }
  }

  finish(): string {
    this.#parts.push(this.#decoder.decode(this.#buffer.subarray(0, this.#used)));
    this.#used = 0;
    const result = this.#parts.join('');
    this.#parts.length = 0;
    return result;
  }
}
