/**
 * Forever-unblock markers — a cross-instance signal carried inside AdGuard
 * user rules as `!` comment lines.
 *
 * Dev and prod Habit Hero instances can share one AdGuard Home. When prod
 * creates a forever bypass ("do not block again") it pushes the unblocked
 * rules, but the other instance's scheduler would otherwise recompute its own
 * (still "blocked") state and re-push the catch-all block rule, re-blocking the
 * device. A marker line in AdGuard itself tells every instance "this client is
 * intentionally unblocked forever — do not auto-reblock."
 *
 * Marker lifecycle:
 *   - Written when a forever bypass is created (assertForeverMarkers).
 *   - Honored on every rule push: a marked client that is not force-blocked is
 *     pushed without its catch-all block rule (applyForeverMarkers).
 *   - Removed when force-blackout is applied: force-blackout is the UI-driven
 *     kill-switch and wins over the marker (the marked client keeps its block
 *     rule and the marker line is dropped).
 *
 * The timestamp answers "when was this unblocked forever" and is written once
 * (the first assert wins), so the marker stays stable across syncs and does not
 * perturb the rule change-detection fingerprint.
 */
import { blockRuleForClient } from './ruleBuilder.js';

const MARKER_PREFIX = '! hh:forever-unblock ';

/** Build the AdGuard comment line that marks a client as forever-unblocked. */
export function formatForeverMarker(clientName: string, timestamp: Date): string {
  return `${MARKER_PREFIX}${clientName} ${timestamp.toISOString()}`;
}

/** True for any line Habit Hero would write as a forever-unblock marker. */
export function isForeverMarkerLine(line: string): boolean {
  return line.startsWith(MARKER_PREFIX);
}

/**
 * Parse every forever-unblock marker out of a rule set.
 * Returns client name -> marker line. A malformed line is ignored.
 */
export function parseForeverMarkers(rules: string[]): Map<string, string> {
  const markers = new Map<string, string>();
  for (const line of rules) {
    const trimmed = line.trim();
    if (!trimmed.startsWith(MARKER_PREFIX)) continue;
    const rest = trimmed.slice(MARKER_PREFIX.length).trim();
    const parts = rest.split(/\s+/);
    if (parts.length < 2) continue;
    const clientName = parts[0];
    // Keep the first marker seen for a client (stable timestamp).
    if (!markers.has(clientName)) markers.set(clientName, trimmed);
  }
  return markers;
}

export interface ForeverMarkerContext {
  /** Managed client names this instance knows about (`hh-...`). */
  knownClients: Set<string>;
  /** Clients that are force-blocked right now; the marker must not hold them. */
  forceBlockedClients: Set<string>;
}

/**
 * Merge forever-unblock markers from the live AdGuard rule set into a desired
 * rule set. Returns a NEW array; neither input is mutated.
 *
 *  - A marked client that is not force-blocked: its catch-all block rule is
 *    removed and the marker line is kept, so automated syncs leave it unblocked.
 *  - A marked client that IS force-blocked (or unknown): the marker is dropped
 *    and the block rule stays (force-blackout wins).
 *  - Markers are de-duplicated per client and sorted so the result is stable
 *    for the change-detection fingerprint.
 */
export function applyForeverMarkers(
  desiredRules: string[],
  liveRules: string[],
  ctx: ForeverMarkerContext
): string[] {
  const markers = parseForeverMarkers(liveRules);
  const result: string[] = [];
  const seen = new Set<string>();

  for (const rule of desiredRules) {
    const trimmed = rule.trim();
    if (trimmed.startsWith('||*$client=')) {
      // Catch-all block rule: extract the client name.
      const clientName = trimmed.slice('||*$client='.length);
      if (markers.has(clientName) && !ctx.forceBlockedClients.has(clientName)) {
        // Marked and not force-blocked: skip the block rule, keep it unlocked.
        continue;
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        result.push(trimmed);
      }
    } else {
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        result.push(trimmed);
      }
    }
  }

  // Append the markers we are honoring.
  const honored: string[] = [];
  for (const [clientName, markerLine] of markers) {
    if (ctx.forceBlockedClients.has(clientName)) continue; // force-block wins
    if (!ctx.knownClients.has(clientName)) continue; // stale marker: drop
    if (!seen.has(markerLine)) {
      seen.add(markerLine);
      honored.push(markerLine);
    }
  }
  honored.sort();
  return [...result, ...honored];
}

/**
 * Remove forever-unblock markers from a rule set (force-blackout path).
 * Returns a NEW array; the input is not mutated.
 */
export function stripForeverMarkers(rules: string[]): string[] {
  return rules.filter((rule) => !isForeverMarkerLine(rule.trim()));
}

/**
 * Build the marker lines to assert for a set of client names at a timestamp.
 * Existing markers (from the live rule set) are preserved, not duplicated.
 */
export function buildMarkerLines(
  clientNames: string[],
  timestamp: Date,
  liveRules: string[] = []
): string[] {
  const existing = parseForeverMarkers(liveRules);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const clientName of clientNames) {
    const markerLine = existing.get(clientName) ?? formatForeverMarker(clientName, timestamp);
    if (!seen.has(markerLine)) {
      seen.add(markerLine);
      lines.push(markerLine);
    }
  }
  return lines.sort();
}
