import { expect, it } from 'vite-plus/test';
import {
  anonymousWhenFramed,
  frameAwareFetch,
  isFramedByAnotherOrigin,
  type FrameWindow,
} from '../src/framing.ts';

const location = { origin: 'https://sheet.example' };

it('keeps the original URL for top-level and same-origin windows', () => {
  const top = {
    location,
    get parent(): FrameWindow {
      return this;
    },
  };
  expect(isFramedByAnotherOrigin({ location })).toBe(false);
  expect(anonymousWhenFramed('/book#tab', { location, parent: top })).toBe('/book#tab');
});

it('uses anonymous mode for a nested external embed', () => {
  const outer = { location: { origin: 'https://docs.example' } };
  const frame = { location, parent: { location, parent: outer } };
  expect(anonymousWhenFramed('/book#tab', frame)).toBe('/book?anonymous=1');
});

it('passes request options through when the browser hides the parent location', () => {
  const parent: FrameWindow = {
    get location(): never {
      throw new Error('unavailable');
    },
  };
  const request = frameAwareFetch({
    location,
    parent,
    fetch(url: string, init: { method: string }) {
      return { url, init };
    },
  });
  const init = { method: 'GET' };
  expect(request('/book?tab=2', init)).toEqual({ url: '/book?tab=2&anonymous=1', init });
});
