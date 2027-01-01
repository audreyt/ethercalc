/**
 * A part count no string can reach. It is also the largest V8 small integer,
 * so `split(regexp)` stays on its fast path.
 */
export const SPLIT_PART_LIMIT = 2 ** 30 - 1;

/**
 * Once `text` has served as a property key, V8 caches what
 * `text.split(separator)` returns and interns the parts in its single string
 * table per isolate. Decimal strings hash to their own value there, so they
 * can be picked to collide. SheetJS (relationship targets) and SocialCalc
 * (cell text) both split strings of that kind. V8 does not cache a call that
 * names a limit, so every call gets one; the parts come out the same.
 */
export function disableSplitCache(proto: Pick<String, 'split'> = String.prototype): void {
  const split = proto.split as (this: unknown, separator: unknown, limit: unknown) => string[];
  proto.split = function (this: unknown, separator: unknown, limit: unknown = SPLIT_PART_LIMIT) {
    return split.call(this, separator, limit);
  };
}
