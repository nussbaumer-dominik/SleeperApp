import { afterEach, expect, it, vi } from 'vitest';
import { pickEvent, recordGame } from './recordEspn';
import type { EspnFrame } from './recordEspn';

const KICKOFF = Date.parse('2026-12-18T01:15Z');
const MIN = 60_000;

const event = (id: string, date: string, state: string, clock = '') => ({
  id,
  date,
  status: { displayClock: clock, type: { state } },
  competitions: [{ competitors: [] }],
});
const board = (...events: ReturnType<typeof event>[]) => ({ season: { year: 2026, type: 2 }, week: { number: 15 }, events }) as never;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('picks the earliest game that is not over', () => {
  const games = board(event('3', '2026-12-20T18:00Z', 'pre'), event('1', '2026-12-17T01:15Z', 'post'), event('2', '2026-12-18T01:15Z', 'pre'));
  expect(pickEvent(games).id).toBe('2');
  expect(pickEvent(games, '3').id).toBe('3');
  expect(() => pickEvent(games, '9')).toThrow();
});

it('records one game from 20 min before kickoff to 10 min after the end, skips repeats and survives an outage', async () => {
  vi.useFakeTimers({ now: KICKOFF - 33 * 60 * MIN });
  vi.stubGlobal('fetch', async (url: string) => {
    const minute = Math.floor((Date.now() - KICKOFF) / MIN);
    if (minute === 60) throw new Error('offline');
    if (url.includes('/summary')) return Response.json({ plays: Math.max(0, Math.min(minute, 180)) });
    expect(url).toContain('week=15&year=2026&seasontype=2');
    const state = minute < 0 ? 'pre' : minute < 180 ? 'in' : 'post';
    return Response.json(board(event('1', '2026-12-18T01:15Z', state, state === 'in' ? String(minute) : ''), event('2', '2026-12-20T18:00Z', 'pre')));
  });

  const frames: EspnFrame[] = [];
  let endedAt = 0;
  const done = recordGame(board(event('1', '2026-12-18T01:15Z', 'pre')), '1', (f) => frames.push(f)).then(() => (endedAt = Date.now()));
  await vi.advanceTimersByTimeAsync(40 * 60 * MIN);
  await done;

  expect(frames[0].at).toBe(KICKOFF - 20 * MIN);
  expect(endedAt).toBe(KICKOFF + 190 * MIN);
  const boards = frames.flatMap((f) => (f.kind === 'scoreboard' ? [f.body as { events: { id: string }[] }] : []));
  // 1x vor Anstoß, 180 Spielminuten ohne die ausgefallene, 1x Endstand.
  expect(boards).toHaveLength(181);
  expect(boards.every((b) => b.events.length === 1 && b.events[0].id === '1')).toBe(true);
  expect(frames.filter((f) => f.kind === 'error')).toHaveLength(24);
  expect(frames.findLast((f) => f.kind === 'summary')).toMatchObject({ body: { plays: 180 } });
});
