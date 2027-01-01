/**
 * Stops a page embedded by a foreign origin from using the visitor's session.
 *
 * Framing is refused by the Worker only when the document request itself
 * arrives with the session cookie; without it the page is embeddable, which
 * public embeds rely on. The pages are static shells, though, and a same-site
 * host (a sibling subdomain) can get one loaded cookie-less while every
 * request the page sends later carries the cookie again. The ancestors are
 * visible to the page alone, so the page tags its own requests and the Worker
 * disregards the session on them. A query tag instead of
 * `credentials: 'omit'` because a WebSocket cannot omit credentials, and
 * because cookies of Sandstorm or of a fronting proxy still have to travel.
 */
export const ANONYMOUS_QUERY_PARAM = 'anonymous';

/** The slice of `Window` this needs. There is no `parent` outside a browser. */
export interface FrameWindow {
  readonly parent?: FrameWindow;
  readonly location: { readonly origin: string };
}

/**
 * Whether some ancestor of `win` is a document of another origin. Origins are
 * compared through `location`, so an `about:blank` or `srcdoc` ancestor counts
 * as foreign even where it inherited ours.
 */
export function isFramedByAnotherOrigin(win: FrameWindow): boolean {
  try {
    for (let w = win; w.parent && w.parent !== w; w = w.parent) {
      if (w.parent.location.origin !== win.location.origin) return true;
    }
    return false;
  } catch {
    // A cross-origin Location refuses to be read; that is the usual signal.
    return true;
  }
}

/** `url` as `win` has to request it from our own origin. */
export function anonymousWhenFramed(url: string, win: FrameWindow): string {
  if (!isFramedByAnotherOrigin(win)) return url;
  // Room names come from the framer; a marker placed after a `#` never leaves
  // the browser, so the fragment goes first.
  const target = url.replace(/#.*/s, '');
  return `${target}${target.includes('?') ? '&' : '?'}${ANONYMOUS_QUERY_PARAM}=1`;
}

/** A `fetch` bound to `win` that sends each URL through `anonymousWhenFramed`. */
export function frameAwareFetch<Init extends unknown[], Result>(
  win: FrameWindow & { fetch(url: string, ...init: Init): Result },
): (url: string, ...init: Init) => Result {
  return (url, ...init) => win.fetch(anonymousWhenFramed(url, win), ...init);
}
