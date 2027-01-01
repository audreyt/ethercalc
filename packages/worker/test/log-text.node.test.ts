import { describe, expect, it } from 'vite-plus/test';

import { loggableError, logText, withLoggableErrors } from '../src/lib/log-text.ts';

describe('logText', () => {
  it('escapes everything but printable ASCII', () => {
    expect(logText(' ~"\\\t\r\n\x1b[2J\x1f\x7f\x85\u2028\u2029\u202e\u{1f600}')).toBe(
      String.raw` ~"\\u0009\u000d\n\u001b[2J\u001f\u007f\u0085\u2028\u2029\u202e\ud83d\ude00`,
    );
  });

  it('keeps 1024 characters of either end of a text longer than 2048', () => {
    const [head, tail] = ['h'.repeat(1024), 't'.repeat(1024)];
    expect(logText(head + tail)).toBe(head + tail);
    expect(logText(`${head}x${tail}`)).toBe(`${head}...${tail}`);
  });
});

describe('loggableError', () => {
  it('returns an Error whose text is fit for the log as it is', () => {
    const error = new TypeError('plain "text"');
    expect(loggableError(error)).toBe(error);
  });

  it('quotes the stack of an Error whose text is not', () => {
    const forged = Object.assign(new Error('a\n    at /dev/ptmx:1', { cause: 'b\n' }), {
      stack: 'Error: a\n    at /dev/ptmx:1\n    at real.js:1:1',
    });
    const error = loggableError(forged);
    expect(error.message).toBe(String.raw`Error: a\n    at /dev/ptmx:1\n    at real.js:1:1`);
    expect(error.cause).toBeUndefined();
    expect(loggableError(new Error('x'.repeat(5000))).message).toMatch(/^Error: x{1017}\.\.\./);
  });

  it('wraps a value that is not an Error', () => {
    expect(loggableError('a\u2028b')).toEqual(new Error(String.raw`a\u2028b`));
    expect(loggableError(undefined)).toEqual(new Error('undefined'));
  });
});

describe('withLoggableErrors', () => {
  it('passes a result through and a failure through loggableError', async () => {
    await expect(withLoggableErrors(async () => 7)).resolves.toBe(7);
    await expect(withLoggableErrors(() => Promise.reject('a\rb'))).rejects.toEqual(
      new Error(String.raw`a\u000db`),
    );
  });
});
