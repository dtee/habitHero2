/**
 * Lichess adapter — uses the public games and activity APIs (no token needed).
 *
 * Chess time: finished non-correspondence games created today in the household
 * timezone, 1 credit per minute (leftover seconds carry to the next sync).
 * Puzzles: solved puzzles from the current UTC-day bucket of the public user
 * activity feed, 1 credit per solved puzzle.
 *
 * Each account has its own daily watermarks per work type.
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

export interface LichessActivityEntry {
  interval?: { start?: number; end?: number };
  puzzles?: { score?: { win?: number; loss?: number; draw?: number } };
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
const SECONDS_PER_MINUTE = 60;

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
 * Convert accumulated daily seconds into minutes since the account's watermark.
 * The baseline advances only by whole awarded minutes so leftover seconds are
 * kept for the next check.
 */
export function computeLichessMinutes(
  totalSeconds: number,
  watermark: WatermarkState | null,
  today: string,
  now: Date
): {
  minutes: number;
  baselineSeconds: number;
  nextWatermark: WatermarkState | null;
} {
  const baselineSeconds =
    watermark && normalizeDateOnly(watermark.syncedDay) === today ? watermark.lastCounter : 0;
  const deltaSeconds = Math.max(0, totalSeconds - baselineSeconds);
  const minutes = Math.floor(deltaSeconds / SECONDS_PER_MINUTE);
  if (minutes <= 0) {
    return { minutes: 0, baselineSeconds, nextWatermark: null };
  }
  return {
    minutes,
    baselineSeconds,
    nextWatermark: {
      lastSyncedAt: now,
      lastCounter: baselineSeconds + minutes * SECONDS_PER_MINUTE,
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

/** Pick the activity bucket whose UTC-day interval contains `now`. */
export function selectCurrentActivityBucket(
  activity: LichessActivityEntry[],
  now: Date
): LichessActivityEntry | null {
  const t = now.getTime();
  return (
    activity.find((row) => {
      const start = row.interval?.start;
      const end = row.interval?.end;
      return typeof start === 'number' && typeof end === 'number' && t >= start && t < end;
    }) ?? null
  );
}

/** Solved and failed puzzle counts for one activity bucket. */
export function countLichessPuzzles(bucket: LichessActivityEntry | null): {
  solved: number;
  failed: number;
} {
  const score = bucket?.puzzles?.score;
  const solved = typeof score?.win === 'number' ? score.win : 0;
  const failed = typeof score?.loss === 'number' ? score.loss : 0;
  return { solved, failed };
}

/**
 * Delta of solved puzzles since the account's watermark. The baseline resets
 * when the UTC activity bucket changes day. One solved puzzle = one unit.
 */
export function computeLichessPuzzleDelta(
  solvedToday: number,
  watermark: WatermarkState | null,
  bucketDay: string,
  now: Date
): {
  puzzles: number;
  baselineSolved: number;
  nextWatermark: WatermarkState | null;
} {
  const baselineSolved =
    watermark && normalizeDateOnly(watermark.syncedDay) === bucketDay ? watermark.lastCounter : 0;
  const puzzles = Math.max(0, solvedToday - baselineSolved);
  if (puzzles <= 0) {
    return { puzzles: 0, baselineSolved, nextWatermark: null };
  }
  return {
    puzzles,
    baselineSolved,
    nextWatermark: {
      lastSyncedAt: now,
      lastCounter: baselineSolved + puzzles,
      syncedDay: bucketDay,
    },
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

async function fetchLichessActivity(username: string): Promise<LichessActivityEntry[]> {
  const url = `https://lichess.org/api/user/${encodeURIComponent(username)}/activity`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    if (res.status === 429) {
      throw new Error('Lichess activity API rate limit reached — try again later');
    }
    throw new Error(`Lichess activity API returned HTTP ${res.status}`);
  }
  const data = await res.json();
  return Array.isArray(data) ? (data as LichessActivityEntry[]) : [];
}

export const lichessAdapter: ProviderAdapter = {
  provider: 'lichess',
  label: 'Lichess',
  identifierHint: 'Lichess username',
  requiresSecret: false,
  supportsWorkType: (automationKey) =>
    automationKey === 'lichess' || automationKey === 'lichess_puzzles',
  async checkAccount(context: AccountCheckContext): Promise<AccountCheckResult> {
    const gameWorkTypes = context.workTypes.filter((w) => w.automation_key === 'lichess');
    const puzzleWorkTypes = context.workTypes.filter((w) => w.automation_key === 'lichess_puzzles');
    if (!gameWorkTypes.length && !puzzleWorkTypes.length) return { items: [] };

    const now = new Date();
    const today = localDateString(now, context.timezone);
    const items: AccountCheckResult['items'] = [];
    const accountAttributes: Record<string, string | number> = {};

    if (gameWorkTypes.length) {
      // Fetch a 48h window and filter locally by household date.
      const games = await fetchGames(context.account.identifier, now.getTime() - 48 * 60 * 60 * 1000);
      const { seconds, gameCount } = sumLichessSeconds(games, today, context.timezone);
      const gameAttributes = summarizeLichess(seconds, gameCount);
      Object.assign(accountAttributes, gameAttributes);

      for (const workType of gameWorkTypes) {
        const watermark = context.watermarks.get(workType.id) ?? null;
        const result = computeLichessMinutes(seconds, watermark, today, now);
        if (!result.nextWatermark) continue;
        items.push({
          workTypeId: workType.id,
          units: result.minutes,
          evidence: {
            username: context.account.identifier,
            gamesPlayedToday: gameCount,
            secondsPlayedToday: Math.round(seconds),
            deltaSeconds: Math.max(0, Math.round(seconds - result.baselineSeconds)),
            minutes: result.minutes,
          },
          nextWatermark: result.nextWatermark,
          attributes: {
            ...gameAttributes,
            'minutes earned': result.minutes,
          },
        });
      }
    }

    if (puzzleWorkTypes.length) {
      const activity = await fetchLichessActivity(context.account.identifier);
      const bucket = selectCurrentActivityBucket(activity, now);
      const { solved, failed } = countLichessPuzzles(bucket);
      const bucketDay =
        typeof bucket?.interval?.start === 'number'
          ? new Date(bucket.interval.start).toISOString().slice(0, 10)
          : today;
      const puzzleAttributes = {
        'puzzles solved today': solved,
        'puzzles failed today': failed,
      };
      Object.assign(accountAttributes, puzzleAttributes);

      for (const workType of puzzleWorkTypes) {
        const watermark = context.watermarks.get(workType.id) ?? null;
        const result = computeLichessPuzzleDelta(solved, watermark, bucketDay, now);
        if (!result.nextWatermark) continue;
        items.push({
          workTypeId: workType.id,
          units: result.puzzles,
          evidence: {
            username: context.account.identifier,
            activityBucketDay: bucketDay,
            puzzlesSolvedToday: solved,
            puzzlesFailedToday: failed,
            puzzlesAwarded: result.puzzles,
          },
          nextWatermark: result.nextWatermark,
          attributes: {
            ...puzzleAttributes,
            'puzzles earned': result.puzzles,
          },
        });
      }
    }

    return { items, attributes: accountAttributes };
  },
};
