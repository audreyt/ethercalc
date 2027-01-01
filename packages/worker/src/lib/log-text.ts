/**
 * Making text that a client had a hand in safe to write to the log.
 *
 * Room names are picked by clients, and SheetJS and SocialCalc repeat the
 * input they refuse in their errors, however long it is. A line break in
 * that text starts a log line of the client's own, and `wrangler dev` (the
 * CLI) reads a line shaped like `  at <path>:<n>` as a stack frame and then
 * opens `<path>` with a blocking read. Such text is therefore written as a
 * single line of printable ASCII of bounded length.
 */

const MAX_LOGGED_CHARS = 2_048;

/** The head and the tail of `text` (the frames of a stack come last), escaped. */
export function logText(text: string): string {
  const half = MAX_LOGGED_CHARS / 2;
  const excerpt =
    text.length > MAX_LOGGED_CHARS ? `${text.slice(0, half)}...${text.slice(-half)}` : text;
  return excerpt.replace(/[^\x20-\x7e]/g, (ch) =>
    ch === '\n' ? '\\n' : `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

/**
 * An `Error` whose text is already short and printable is handed back as the
 * same object, with its class and its stack. Anything else becomes a new
 * `Error` that quotes it.
 */
export function loggableError(thrown: unknown): Error {
  const text = String(thrown);
  if (!(thrown instanceof Error)) return new Error(logText(text));
  return logText(text) === text ? thrown : new Error(logText(String(thrown.stack)));
}

/**
 * Do `work` on behalf of the runtime. What a handler or a
 * `blockConcurrencyWhile` callback throws is logged by the runtime verbatim,
 * so it is passed through `loggableError` on its way out.
 */
export async function withLoggableErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (thrown) {
    throw loggableError(thrown);
  }
}
