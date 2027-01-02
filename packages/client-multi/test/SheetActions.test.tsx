// not Bend: exercise the real React controls and visible tabs in the existing DOM test suite.
import { expect, it, vi } from 'vite-plus/test';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { App } from '../src/App.tsx';
import { HackFoldr } from '../src/Foldr.ts';
import { DEFAULT_TOC_POLL_MS } from '../src/useTocPoll.ts';

function openWorkbook(fetchImpl: typeof fetch) {
  const foldr = new HackFoldr('http://localhost', { fetchImpl });
  foldr.id = 'room';
  foldr.rows = [
    { link: '/room.1', title: 'A', row: 2 },
    { link: '/room.2', title: 'B', row: 3 },
  ];
  const alert = vi.fn();
  const confirm = vi.fn().mockReturnValue(false);
  render(
    <App
      foldr={foldr}
      basePath="http://localhost"
      suffix=""
      index="room"
      isReadOnly={false}
      fetch={fetchImpl}
      alert={alert}
      confirm={confirm}
    />,
  );
  return { alert, confirm, foldr };
}

it('keeps the current sheet selected and tells the user when Add fails', async () => {
  const { alert } = openWorkbook(async () => new Response('Unavailable', { status: 503 }));

  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  });

  expect(screen.getByRole('tab', { name: 'A' }).getAttribute('aria-selected')).toBe('true');
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert).toHaveBeenCalledWith(
    'Could not confirm the new sheet. Check the tabs before trying again.',
  );
});

it('shows a peer tab discovered before an import even if the upload is refused', async () => {
  vi.useFakeTimers();
  try {
    const { alert } = openWorkbook(async (_url, init) => init?.method === 'POST'
      ? new Response('Sheet exceeds limits', { status: 413 })
      : Response.json([
          ['#url', '#title'],
          ['/room.1', 'A'],
          ['/room.2', 'B'],
          ['/room.3', 'Peer'],
        ]));

    await act(async () => {
      fireEvent.change(screen.getByTestId('import-file-input'), {
        target: { files: [new File(['a'], 'upload.csv')] },
      });
    });

    expect(alert).toHaveBeenCalledWith('Import failed (413): Sheet exceeds limits');
    expect(screen.getByRole('tab', { name: 'Peer' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'A' }).getAttribute('aria-selected')).toBe('true');
  } finally {
    vi.useRealTimers();
  }
});

it('retires stale controls if the last tabs disappear before Delete is handled', async () => {
  const { foldr, confirm } = openWorkbook(async () => Response.json([['#url', '#title']]));
  const button = screen.getByRole('button', { name: 'Delete' });

  await act(async () => {
    // A peer refresh has changed the model, but React still shows the old controls.
    await foldr.refreshToc();
    fireEvent.click(button);
  });

  expect(confirm).not.toHaveBeenCalled();
  expect(screen.queryAllByRole('tab')).toHaveLength(0);
  expect(button).toBeDisabled();
});

for (const peerRows of [
  [['/room.2', 'B'], ['/room.3', 'C']],
  [['/room.1', 'A']],
]) {
  it('refreshes rather than confirming a stale deletion with ' + peerRows.length + ' tabs left', async () => {
    const { foldr, confirm } = openWorkbook(async () => Response.json([['#url', '#title'], ...peerRows]));
    const button = screen.getByRole('button', { name: 'Delete' });

    await act(async () => {
      await foldr.refreshToc();
      fireEvent.click(button);
    });

    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(peerRows.map(row => row[1]));
    expect(button.hasAttribute('disabled')).toBe(peerRows.length === 1);
  });
}

it('stays on the selected sheet while a peer moves, removes and adds tabs', async () => {
  vi.useFakeTimers();
  try {
    let peerRows = [['/room.1', 'A'], ['/room.2', 'B']];
    const { foldr } = openWorkbook(async () => Response.json([['#url', '#title'], ...peerRows]));
    const selected = () => foldr.rows[
      screen.getAllByRole('tab').findIndex(tab => tab.getAttribute('aria-selected') === 'true')
    ]?.link;
    await act(async () => {
      // Radix selects a tab on the press, before the click.
      fireEvent.mouseDown(screen.getByRole('tab', { name: 'B' }), { button: 0 });
    });
    expect(selected()).toBe('/room.2');

    for (const [rows, expected] of [
      [[['/room.2', 'B'], ['/room.1', 'A']], '/room.2'],
      [[['/room.3', 'B'], ['/room.1', 'A'], ['/room.2', 'B']], '/room.2'],
      [[['/room.2', 'B']], '/room.2'],
      [[['/room.4', 'D'], ['/room.5', 'E']], '/room.4'],
    ] as const) {
      peerRows = rows.map(row => [...row]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(DEFAULT_TOC_POLL_MS);
      });
      expect(foldr.links()).toEqual(rows.map(row => row[0]));
      expect(selected()).toBe(expected);
    }
  } finally {
    vi.useRealTimers();
  }
});
