import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vite-plus/test';

/**
 * `static/index-bootstrap.js` is the classic script that picks the room
 * before `player.js` runs. The server authorizes `GET /:room` (and the
 * passkey badge probes access) for the room in the PATH; a fragment never
 * reaches the server, so it must not be able to select a different room.
 */
const source = readFileSync(new URL('../../../static/index-bootstrap.js', import.meta.url), 'utf8');

interface BootWindow {
  window?: BootWindow;
  location: unknown;
  replaced: string[];
  document: { title: string };
  EtherCalc?: { _room: string };
  SocialCalc?: { _room: string };
  addEventListener(): void;
}

function boot(href: string): BootWindow {
  const url = new URL(href);
  const replaced: string[] = [];
  const { pathname, search, hash } = url;
  const win: BootWindow = {
    location: { href: url.href, pathname, search, hash, replace: (to: string) => replaced.push(to) },
    replaced,
    document: { title: '' },
    addEventListener: () => {},
  };
  win.window = win;
  runInNewContext(source, win);
  return win;
}

describe('index-bootstrap room selection', () => {
  it('takes the room from the path', () => {
    const win = boot('https://calc.example/room1?auth=room1');
    expect(win.EtherCalc?._room).toBe('room1');
    expect(win.SocialCalc).toBe(win.EtherCalc);
    expect(win.document.title).toBe('room1 – EtherCalc');
    expect(boot('https://calc.example/base/room1').EtherCalc?._room).toBe('room1');
  });

  it('never lets a fragment override the room in the path', () => {
    expect(boot('https://calc.example/private#private/').EtherCalc?._room).toBe('private');
    expect(boot('https://calc.example/private#private/').replaced).toEqual([]);
    expect(boot('https://calc.example/private?auth=private#other').EtherCalc?._room).toBe('private');
    // An empty fragment is not part of the name either.
    expect(boot('https://calc.example/private#').EtherCalc?._room).toBe('private');
  });

  it.each([
    ['/#legacy', './legacy'],
    ['/?auth=1#__legacy?x=1', './legacy?auth=1'],
    ['/#caf%C3%A9', './caf%C3%A9'],
    ['/#a$b*c', './a%24b%2ac'],
    // The server serves these addresses for `book`, not for a room so named.
    ['/#=book', './=book'],
    ['/_x#_=book', './=book'],
    ['/#book.html', './book.html'],
    // Always a single segment: no other route, and no fragment left over.
    ['/#book/edit/', './book%2fedit%2f'],
    ['/#x\\..\\book', './x%5c..%5cbook'],
    ['/##=book', './%23=book'],
  ])('loads the address of the room a legacy %s link names', (link, address) => {
    const win = boot(`https://calc.example${link}`);
    expect(win.EtherCalc).toBeUndefined();
    expect(win.replaced).toEqual([address]);
  });

  it('sends a page with neither to the start page', () => {
    expect(boot('https://calc.example/').location).toBe('./_start');
    expect(boot('https://calc.example/_new').location).toBe('./_start');
  });
});
