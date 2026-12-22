/**
 * Lichess adapter — uses the public games API (no token needed).
 *
 * Credits the existing chess work type (1 credit per 5-minute block) from
 * finished games created today in the household timezone. Each account has
 * its own daily watermark; leftover seconds carry to the next check.
 */
import { clamp, localDateString, normalizeDateOnly } from './util.js';
import type {
  AccountCheckContext,
  AccountCheckResult,
  ProviderAdapter,
  WatermarkState,
} from './types.js';

export interface LichessGame {
  createdAt?: number;
  lastMoveAt?: number;
  status?: string;
  speed?: string;
  variant?: { key?: string };
}

const FINISHED_STATUSES = new Set([
  'mate',
  'resign',
  'stalemate',
  'timeout',
  'draw',
  'outoftime',
  'cheat',
]);
const MAX_GAME_SECONDS = 30 * 60;
const BLOCK_SECONDS = 5 * 60;

/** Total playable seconds for finished games created today (household tz). */
export function sumLichessSeconds(
  games: LichessGame[],
  today: string,
  timezone: string
): { seconds: number; gameCount: number } {
  let seconds = 0;
  let gameCount = 0;
  for (const game of games) {
    if (typeof game.createdAt !== 'number' || typeof game.lastMoveAt !== 'number') continue;
    if (!game.status || !FINISHED_STATUSES.has(game.status)) continue;
    if (game.speed === 'correspondence') continue;
    if (localDateString(new Date(game.createdAt), timezone) !== today) continue;

    const duration = clamp((game.lastMoveAt - game.createdAt) / 1000, 0, MAX_GAME_SECONDS);
    if (duration <= 0) continue;
    seconds += duration;
    gameCount += 1;
  }
  return { seconds, gameCount };
}

/**
 * Convert accumulated daily seconds into 5-minute blocks since the account's
 * watermark. The baseline advances only by whole awarded blocks so leftover
 * seconds are kept for the next check.
 */
export function computeLichessBlocks(
  totalSeconds: number,
  watermark: WatermarkState | null,
  today: string,
  now: Date
): {
  blocks: number;
  baselineSeconds: number;
  nextWatermark: WatermarkState | null;
} {
  const baselineSeconds =
    watermark && normalizeDateOnly(watermark.syncedDay) === today ? watermark.lastCounter : 0;
  const deltaSeconds = Math.max(0, totalSeconds - baselineSeconds);
  const blocks = Math.floor(deltaSeconds / BLOCK_SECONDS);
  if (blocks <= 0) {
    return { blocks: 0, baselineSeconds, nextWatermark: null };
  }
  return {
    blocks,
    baselineSeconds,
    nextWatermark: {
      lastSyncedAt: now,
      lastCounter: baselineSeconds + blocks * BLOCK_SECONDS,
      syncedDay: today,
    },
  };
}

/** Display attributes for the account's games today. */
export function summarizeLichess(
  seconds: number,
  gameCount: number
): Record<string, string | number> {
  return {
    'games today': gameCount,
    'minutes today': Math.round(seconds / 60),
  };
}

async function fetchGames(username: string, sinceMs: number): Promise<LichessGame[]> {
  const params = new URLSearchParams({
    since: String(sinceMs),
    max: '300',
    pgnInJson: 'false',
    clocks: 'false',
    evals: 'false',
    opening: 'false',
    moves: 'false',
  });
  const url = `https://lichess.org/api/games/user/${encodeURIComponent(username)}?${params.toString()}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/x-ndjson' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    if (res.status === 429) throw new Error('Lichess API rate limit reached — try again later');
    throw new Error(`Lichess API returned HTTP ${res.status}`);
  }
  const text = await res.text();
  const games: LichessGame[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      games.push(JSON.parse(line) as LichessGame);
    } catch {
      // Ignore a malformed line; keep the rest of the stream.
    }
  }
  return games;
}

export const lichessAdapter: ProviderAdapter = {
  provider: 'lichess',
  label: 'Lichess',
  identifierHint: 'Lichess username',
  requiresSecret: false,
  supportsWorkType: (automationKey) => automationKey === 'lichess',
  async checkAccount(context: AccountCheckContext): Promise<AccountCheckResult> {
    const workTypes = context.workTypes.filter((w) => w.automation_key === 'lichess');
    if (!workTypes.length) return { items: [] };

    const now = new Date();
    const today = localDateString(now, context.timezone);
    // Fetch a 48h window and filter locally by household date.
    const games = await fetchGames(context.account.identifier, now.getTime() - 48 * 60 * 60 * 1000);
    const { seconds, gameCount } = sumLichessSeconds(games, today, context.timezone);

    const items: AccountCheckResult['items'] = [];
    const accountAttributes = summarizeLichess(seconds, gameCount);
    for (const workType of workTypes) {
      const watermark = context.watermarks.get(workType.id) ?? null;
      const result = computeLichessBlocks(seconds, watermark, today, now);
      if (!result.nextWatermark) continue;
      items.push({
        workTypeId: workType.id,
        units: result.blocks,
        evidence: {
          username: context.account.identifier,
          gamesPlayedToday: gameCount,
          secondsPlayedToday: Math.round(seconds),
          deltaSeconds: Math.max(0, Math.round(seconds - result.baselineSeconds)),
          blocks: result.blocks,
        },
        nextWatermark: result.nextWatermark,
        attributes: {
          ...accountAttributes,
          'blocks earned': result.blocks,
        },
      });
    }
    return { items, attributes: accountAttributes };
  },
};
