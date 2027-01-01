// not Bend: string-level SocialCalc save line parser/rewriter; the trust-boundary decision (whether to sanitize) lives in packages/worker/b2r/kernel.bend (privateCopySanitizeMode).
/**
 * Flatten untrusted formulas, constant expressions, defined names, and
 * conditional formats in a SocialCalc save before copying a public template
 * into a private room (ANT-2026-YTCUADOW).
 *
 * Operates purely on the serialized save format without recalculating, so
 * every stored cell value (`valuetype` + `datavalue`) is preserved verbatim
 * while removing every attacker-supplied formula/constant expression that
 * could turn private edits into a recalculation timing oracle.
 */

/**
 * Exact field arities matching `SocialCalc.CellFromStringParts` in
 * `packages/socialcalc-headless/src/socialcalc.bundled.ts`.
 */
const CELL_FIELD_VALUES: ReadonlyMap<string, number> = new Map([
  ['vt', 2],
  ['vtf', 3],
  ['vtc', 3],
  ['b', 4],
]);

/**
 * Sanitize a single SocialCalc save line (without its terminating `\n`).
 * Returns `null` when the line should be dropped (`name:` / `condfmt:`),
 * or the rewritten line (preserving any trailing `\r`).
 */
export function flattenUntrustedTemplateLine(line: string): string | null {
  const hasCr = line.endsWith('\r');
  const body = hasCr ? line.slice(0, -1) : line;
  if (body.startsWith('name:') || body.startsWith('condfmt:')) {
    return null;
  }
  if (!body.startsWith('cell:')) {
    return line;
  }
  const parts = body.split(':');
  const kept: string[] = parts.slice(0, 2);
  for (let at = 2; at < parts.length; ) {
    const key = parts[at]!;
    if (key === '') {
      kept.push(...parts.slice(at));
      break;
    }
    const arity = CELL_FIELD_VALUES.get(key) ?? 1;
    const next = at + 1 + arity;
    if (key === 'vtf' || key === 'vtc') {
      kept.push('vt', parts[at + 1] ?? '', parts[at + 2] ?? '');
    } else if (key !== 'validation') {
      kept.push(...parts.slice(at, next));
    }
    at = next;
  }
  return hasCr ? `${kept.join(':')}\r` : kept.join(':');
}

/**
 * Flatten an entire SocialCalc save string line-by-line without recalculating.
 */
export function flattenUntrustedTemplateSave(save: string): string {
  if (save.length === 0) return save;
  const lines = save.split('\n');
  const out: string[] = [];
  for (const line of lines) {
    const rewritten = flattenUntrustedTemplateLine(line);
    if (rewritten !== null) out.push(rewritten);
  }
  return out.join('\n');
}
