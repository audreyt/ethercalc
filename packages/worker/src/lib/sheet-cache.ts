/**
 * Keeps the parsed sheets of all RoomDOs within what one isolate can hold.
 *
 * Every limit on commands, cells and formula text applies to a single room,
 * and a sheet that respects them all may still occupy more than 100 MB after
 * a recalc. Under standalone workerd all RoomDOs live in the same heap, and
 * a handful of such rooms awake at once would fill it. Sheets are not
 * measured here, because their cells do not show what they keep alive (a
 * short value can be a slice of a very long string). A room is able to load
 * its sheet from storage again, so the garbage collector may have it.
 */

/** The most recently used hold; its sheet alone is safe from collection. */
let pinned: WeakRef<SheetHold<object>> | undefined;

/**
 * Holds one parsed sheet. It is kept alive until some other hold is used.
 * After that the collector may take it as soon as the isolate does anything
 * else, so a caller must not carry the sheet in a local variable over an
 * `await` during which other rooms can run.
 */
export class SheetHold<T extends object> {
  readonly #self = new WeakRef<SheetHold<object>>(this);
  #sheet: WeakRef<T> | null = null;
  #pin: T | null = null;

  get(): T | null {
    const sheet = this.#pin ?? this.#sheet?.deref() ?? null;
    const last = pinned?.deref();
    if (last) last.#pin = null;
    pinned = this.#self;
    this.#pin = sheet;
    return sheet;
  }

  set(sheet: T | null): void {
    this.#sheet = sheet && new WeakRef(sheet);
    this.#pin = null;
    if (sheet) this.get();
  }
}
