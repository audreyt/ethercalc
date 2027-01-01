/**
 * Allow template-copy navigation for a same-origin or user-initiated
 * browser request. A missing Fetch Metadata header is a non-browser
 * client (curl, the oracle harness) and stays allowed; a present
 * cross-site or same-site value is rejected.
 *
 * `same-origin` only names the requesting document, and our own sheets
 * render cell content written by anyone: an `<img>` in a cell is a
 * same-origin request too. `Sec-Fetch-Mode` is what tells such a
 * subresource load (`no-cors`, `cors`) from a navigation, so a present
 * mode must be `navigate`.
 *
 * Those two headers alone still admit two requests any page can fire
 * without a click. A speculative prefetch is sent as `none` / `navigate`;
 * what gives it away is `Sec-Purpose` (`Purpose` in older browsers), so
 * its mere presence is a refusal. A WebSocket handshake is a GET that may
 * come without Fetch Metadata; unlike curl or a GET navigation it carries
 * `Origin`, and `Origin` still arrives through a proxy that strips
 * `Upgrade`.
 */
export function allowsCloneNavigation(
  fetchSite: string | undefined | null,
  fetchMode: string | undefined | null,
  purpose?: string | null,
  origin?: string | null,
): boolean {
  if (purpose != null) return false;
  if (fetchSite == null) return origin == null;
  if (fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return fetchMode == null || fetchMode === 'navigate';
}

/**
 * First path segments that never reach `/:template/form`: each has a route
 * of its own registered earlier, and that route answers `/<segment>/form`.
 */
export const NON_TEMPLATE_PREFIXES: ReadonlySet<string> = new Set([
  '_',
  '_exists',
  '_from',
  '_ws',
  'etc',
  'images',
  'multi',
  'socket.io',
  'static',
  'var',
]);

/**
 * Whether the router hands a GET of `pathname` to the `/:template/form`
 * copy. Policy gates classify a request before any route is chosen, so they
 * must not mistake `/_ws/form`, `/_/form` or `/_exists/form` (the socket,
 * save and existence probe of a room called `form`) for a template copy.
 */
export function isTemplateFormPath(pathname: string): boolean {
  const template = /^\/([^/]+)\/form$/.exec(pathname)?.[1];
  return template !== undefined && !NON_TEMPLATE_PREFIXES.has(template);
}
