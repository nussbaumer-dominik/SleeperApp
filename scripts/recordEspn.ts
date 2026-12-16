import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { espn } from '../src/api/espn.ts';
import type { EspnScoreboard } from '../src/api/espn.ts';

/**
 * Schreibt die ESPN-Antworten eines Spiels live mit: dieselben zwei Abrufe wie `realFeed`, unverändert bis auf
 * das Scoreboard, das nur das aufgezeichnete Spiel enthält. `at` = Eingangszeit in ms.
 *
 *   npm run record:espn             # nächstes (oder laufendes) Spiel
 *   npm run record:espn -- <id>     # bestimmtes Spiel der aktuellen ESPN-Woche
 *   gunzip -c ~/sleeper-recordings/<datei>.jsonl.gz | jq -c '[.at, .kind]'
 */
export type EspnFrame = { at: number } & ({ kind: 'scoreboard' | 'summary'; body: unknown } | { kind: 'error'; message: string });

type Board = EspnScoreboard & { season: { year: number; type: 2 | 3 } };

const POLL_MS = 5_000;
const LEAD_MS = 20 * 60_000;
/** Nach Abpfiff weiter aufzeichnen: ESPN korrigiert dann noch Plays und Stats. */
const TAIL_MS = 10 * 60_000;
const MAX_GAME_MS = 6 * 60 * 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function pickEvent(board: EspnScoreboard, eventId?: string) {
  const event = eventId
    ? board.events.find((e) => e.id === eventId)
    : board.events
        .filter((e) => e.date && e.status.type.state !== 'post')
        .sort((a, b) => Date.parse(a.date!) - Date.parse(b.date!))[0];
  if (!event?.date) throw new Error(eventId ? `Spiel ${eventId} ist nicht in der aktuellen ESPN-Woche.` : 'Kein offenes Spiel in der aktuellen ESPN-Woche.');
  return event;
}

export async function recordGame(board: Board, eventId: string, write: (frame: EspnFrame) => void): Promise<void> {
  const kickoff = Date.parse(pickEvent(board, eventId).date!);
  // Woche festhalten: ESPNs Standard-Scoreboard springt irgendwann auf die nächste.
  const params = { week: board.week.number, year: String(board.season.year), seasontype: board.season.type };

  // Kurze Schritte statt eines langen Timers, damit ein Ruhezustand des Macs den Start nicht verschiebt.
  while (Date.now() < kickoff - LEAD_MS) await sleep(Math.min(30_000, kickoff - LEAD_MS - Date.now()));

  const last = new Map<string, string>();
  const poll = async (kind: 'scoreboard' | 'summary', load: () => Promise<unknown>) => {
    let frame: EspnFrame;
    try {
      const body = await load();
      const json = JSON.stringify(body);
      if (last.get(kind) === json) return;
      last.set(kind, json);
      frame = { at: Date.now(), kind, body };
    } catch (e) {
      frame = { at: Date.now(), kind: 'error', message: `${kind}: ${e instanceof Error ? e.message : String(e)}` };
    }
    write(frame);
  };

  let finalSince: number | null = null;
  while (Date.now() < kickoff + MAX_GAME_MS) {
    const startedAt = Date.now();
    let finished = false;
    await Promise.all([
      poll('scoreboard', async () => {
        const current = await espn.getScoreboard(params);
        const event = pickEvent(current, eventId);
        finished = event.status.type.state === 'post';
        return { ...current, events: [event] };
      }),
      poll('summary', () => espn.getSummary(eventId)),
    ]);
    if (finished) finalSince ??= Date.now();
    if (finalSince !== null && Date.now() - finalSince >= TAIL_MS) return;
    await sleep(Math.max(0, startedAt + POLL_MS - Date.now()));
  }
}

async function main() {
  const board = (await espn.getScoreboard()) as Board;
  const event = pickEvent(board, process.argv[2]);
  const teams = event.competitions[0].competitors.map((c) => c.team.abbreviation).join('-');
  const dir = join(homedir(), 'sleeper-recordings');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `espn-${event.id}-${teams}-${Date.now()}.jsonl.gz`);
  console.log(`${teams}, Anstoß ${new Date(event.date!).toLocaleString('de-DE')}, Aufzeichnung ab 20 min vorher\n→ ${file}`);

  await recordGame(board, event.id, (frame) => {
    // Jede Zeile ist ein eigener gzip-Block: ein Absturz kostet höchstens die letzte.
    appendFileSync(file, gzipSync(`${JSON.stringify(frame)}\n`));
    const time = new Date(frame.at).toLocaleTimeString('de-DE');
    if (frame.kind === 'error') console.error(time, frame.message);
    else if (frame.kind === 'scoreboard') {
      const { status, competitions } = (frame.body as EspnScoreboard).events[0];
      console.log(time, status.type.shortDetail, competitions[0].competitors.map((c) => `${c.team.abbreviation} ${c.score}`).join(' '));
    }
  });
  console.log('Fertig.');
}

if (import.meta.main) await main();
