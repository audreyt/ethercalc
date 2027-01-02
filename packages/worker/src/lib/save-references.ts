// not Bend: SocialCalc 3.3.3 save and JSON codecs; save-fields selects expressions.
import { loadSocialCalc } from "@ethercalc/socialcalc-headless";
import fields from "./save-fields/kernel.mjs";

type Rewrite = (expression: string, serialize: (text: string) => string) => string;

// DecodeRule accepts JSON objects. Locate top-level string values without
// serializing the object again: even whitespace and message escapes matter.
function validation(text: string, rewrite: Rewrite, encode: (text: string) => string): string {
  let rule;
  try {
    rule = JSON.parse(text);
  } catch {
    return text;
  }
  if (typeof rule?.kind !== "string") return text;
  let depth = 0;
  let key = "";
  return text.replace(/"(?:\\.|[^"\\])*"|[{}[\]]/g, (token: string, offset: number) => {
    if (token.length === 1) {
      depth += "[{".includes(token) ? 1 : -1;
      return token;
    }
    if (depth !== 1) return token;
    if (/^\s*:/.test(text.slice(offset + token.length))) {
      key = JSON.parse(token);
      return token;
    }
    const value: string = JSON.parse(token);
    const tag = key === "formula" ? 4 : key === "bound1" || key === "bound2" ? 5 : 0;
    const enabled =
      tag === 4
        ? rule.kind === "custom"
        : rule.kind !== "custom" && rule.kind !== "list" && value.startsWith("=");
    if (!fields.rewrite(tag, enabled)) return token;
    const next = rewrite(value, (s) => encode(JSON.stringify(s)));
    return next === value ? token : JSON.stringify(next);
  });
}

// CellFromStringParts consumes a key and one value except these four.
const widths = new Map([
  ["vt", 2],
  ["vtf", 3],
  ["vtc", 3],
  ["b", 4],
]);
export function rewriteSave(body: string, rewrite: Rewrite): string {
  const sc = loadSocialCalc();
  const encode = (text: string) => sc.encodeForSave(text) as string;
  const lines = body.split("\n");
  // Keep reverse growth checks across records and across fields of one cell.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!/^(cell|name|condfmt):/.test(line)) continue;
    const end = line.endsWith("\r") ? "\r" : "";
    const parts = line.slice(0, line.length - end.length).split(":");
    const slots: Array<[number, boolean]> = [];
    if (parts[0] === "cell") {
      for (let j = 2; parts[j]; ) {
        const key = parts[j]!;
        j += widths.get(key) ?? 1;
        if (key === "validation" || fields.rewrite(key === "vtf" ? 1 : 0, false))
          slots.push([j, key === "validation"]);
        j++;
      }
    } else if (parts[0] === "name") {
      if (fields.rewrite(2, parts[3]?.startsWith("=") === true)) slots.push([3, false]);
    } else if (fields.rewrite(3, parts[3] === "formula")) slots.push([7, false]);
    for (const [at, isRule] of slots.reverse()) {
      const raw = parts[at];
      if (!raw) continue;
      const value = sc.decodeFromSave(raw) as string;
      const next = isRule ? validation(value, rewrite, encode) : rewrite(value, encode);
      if (next !== value) parts[at] = encode(next);
    }
    lines[i] = parts.join(":") + end;
  }
  return lines.join("\n");
}
