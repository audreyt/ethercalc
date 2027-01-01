// not Bend: SocialCalc raw cell adapter and DO transaction metadata.
import { parseSettimetrigger } from "./cron.ts";
import { parseSendemail } from "./email.ts";

export const APPROVALS = "meta:approved-mail-v1";
export interface Approval {
  cell: string;
  text: string;
  times: readonly number[];
}
type Cell = { datatype?: string; datavalue?: unknown; readonly?: boolean };
const literal = (value: unknown): string | undefined => {
  const cell = value as Cell | undefined;
  return cell?.datatype === "t" && typeof cell.datavalue === "string" ? cell.datavalue : undefined;
};

// Only an operator batch consisting solely of literal writes and schedules
// may grant delivery. A locked target or previously matching text is not
// evidence of a successful write. Verification runs again after execution.
export function proposedMail(body: string, cells: Record<string, unknown>): Approval[] {
  const texts = new Map<string, string>();
  const times = new Map<string, readonly number[]>();
  for (const line of body.split("\n")) {
    const trigger = parseSettimetrigger(line);
    if (trigger) {
      times.set(trigger.cell, trigger.times);
      continue;
    }
    const match = /^set ([A-Z]{1,2}[1-9]\d*) text t (sendemail .+)$/.exec(line);
    if (!match || !parseSendemail(match[2]!)) return [];
    const coord = match[1]!;
    if ((cells[coord] as Cell | undefined)?.readonly || texts.has(coord)) return [];
    texts.set(coord, match[2]!);
  }
  const result: Approval[] = [];
  for (const [cell, minutes] of times) {
    const text = texts.get(cell);
    if (text && minutes.length) result.push({ cell, text, times: minutes });
  }
  return result;
}

export function mailEntries(
  prior: Approval[] | undefined,
  proposed: Approval[],
  body: string,
  cells: Record<string, unknown>,
): Record<string, unknown> {
  if (!prior && !proposed.length) return {};
  const retained = new Map<string, Approval>();
  for (const item of prior ?? []) retained.set(item.cell, item);
  for (const line of body.split("\n")) {
    const trigger = parseSettimetrigger(line);
    if (trigger) retained.delete(trigger.cell);
  }
  for (const item of proposed) retained.set(item.cell, item);
  const next = Array.from(retained.values()).filter(
    (item) => literal(cells[item.cell]) === item.text,
  );
  // Leave room under the storage value limit, including encoding overhead.
  if (new TextEncoder().encode(JSON.stringify(next)).length > 96 * 1024)
    throw new RangeError("Scheduled mail metadata limit");
  return { [APPROVALS]: next };
}
