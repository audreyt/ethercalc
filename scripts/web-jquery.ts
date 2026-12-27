/**
 * jQuery 1.11's Sizzle clears a cached document on iframe teardown.
 * Chrome blocks `unload` in the workbook iframe. Use `pagehide` for that
 * hook alone; leave application beforeunload warnings and the vendor file
 * untouched. Revisit this shim when updating the vendored selector engine.
 */
export function webJQuery(source: string): string {
  const hook = 'g.addEventListener("unload",function(){k()},!1)';
  const at = source.indexOf(hook);
  if (at < 0 || at !== source.lastIndexOf(hook)) {
    throw new Error('Expected one jQuery 1.11 iframe document cleanup hook');
  }
  return source.replace(hook, 'g.addEventListener("pagehide",function(){k()},!1)');
}
