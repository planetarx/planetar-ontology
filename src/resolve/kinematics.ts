/*
 * kinematics.ts — dark-vessel re-identification (P5).
 *
 * The flagship CH13 demo, as a registered match rule rather than bespoke code
 * (ARCH-planetar-ontology.md §7). A vessel goes AIS-dark; later a SAR/EO
 * detection with no MMSI appears. This dead-reckons every known vessel's track
 * forward from its last-known kinematic state and scores proximity to the
 * detection. A match is recorded as a PROPOSED re-acquisition link across the
 * AIS gap; it never moves the vessel.
 *
 * Two rules, both added 2026-12-01 after the match was found to pin
 * broadcasting vessels in place:
 *   - only a vessel whose reports have stopped is a candidate (minGapMinutes):
 *     a detection beside a vessel that reported a moment ago is that vessel
 *     being seen, not a dark vessel being found;
 *   - the match is a guess (score 0.5..0.9, below the 0.95 merge band), so it
 *     is stored as a link for a person or a later rule to accept, and the
 *     vessel's own fields are left alone. Writing the guess into lat/lon with
 *     the score as its confidence outranked AIS (default confidence 0.5) and
 *     froze the vessel's position against every later report.
 */

import { uuid7, uuidToString } from "../codec/zmesg.ts";
import type { Store } from "../store/store.ts";

const NS_PER_HOUR = 3_600_000_000_000;

export interface DetectionInput {
  obsId: string;
  lat: number;
  lon: number;
  tsNs: bigint;
  sensor: string;
}

export interface ReacquisitionMatch {
  vesselId: string;
  score: number;
  predictedDistanceNm: number;
  gapMinutes: number;
}

/** Dead-reckon a position forward along a constant course (knots, degrees). */
export function projectPosition(
  lat: number,
  lon: number,
  cogDeg: number,
  sogKnots: number,
  elapsedHours: number,
): { lat: number; lon: number } {
  const distNm = sogKnots * elapsedHours;
  const brg = (cogDeg * Math.PI) / 180;
  const dLat = (distNm * Math.cos(brg)) / 60;
  const dLon = (distNm * Math.sin(brg)) / (60 * Math.cos((lat * Math.PI) / 180));
  return { lat: lat + dLat, lon: lon + dLon };
}

/** Distance in nautical miles (equirectangular — accurate enough at POC scale). */
export function distanceNm(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const meanLat = (((lat1 + lat2) / 2) * Math.PI) / 180;
  const x = (lon2 - lon1) * Math.cos(meanLat);
  const y = lat2 - lat1;
  return Math.sqrt(x * x + y * y) * 60;
}

export interface MatcherOptions {
  /** Search radius round each projected position. */
  radiusNm?: number;
  /** A vessel is a candidate only once it has been silent this long. */
  minGapMinutes?: number;
}

/*
 * 30 minutes, from the AIS recordings of 2026-10-30 to 2026-12-02 (496,487
 * positions, 1,594 vessels): for a vessel under way, 97.9% of gaps between
 * consecutive reports were shorter. It is a floor, not a definition of dark:
 * Class B and moored vessels are routinely silent for longer on this feed.
 */
export const DEFAULT_MIN_GAP_MINUTES = 30;

export class DarkVesselMatcher {
  #store: Store;
  #radiusNm: number;
  #minGapHours: number;

  constructor(store: Store, opts: MatcherOptions = {}) {
    this.#store = store;
    this.#radiusNm = opts.radiusNm ?? 1.5;
    this.#minGapHours = (opts.minGapMinutes ?? DEFAULT_MIN_GAP_MINUTES) / 60;
  }

  /** Score a no-identifier detection against every known vessel's projected track. */
  match(d: DetectionInput): ReacquisitionMatch | null {
    let best: ReacquisitionMatch | null = null;
    for (const v of this.#store.listEntities("planetar:Vessel", 1000, 0)) {
      const lat = num(v.body.lat);
      const lon = num(v.body.lon);
      if (lat === null || lon === null) continue;

      const elapsedHours = Number(d.tsNs - v.updatedNs) / NS_PER_HOUR;
      if (elapsedHours < 0) continue; // detection precedes the last fix
      if (elapsedHours < this.#minGapHours) continue; // still reporting: not dark

      const pred = projectPosition(lat, lon, num(v.body.cog) ?? 0, num(v.body.sog) ?? 0, elapsedHours);
      const dist = distanceNm(pred.lat, pred.lon, d.lat, d.lon);
      if (dist > this.#radiusNm) continue;

      const score = 0.5 + 0.4 * (1 - dist / this.#radiusNm); // 0.5 .. 0.9
      if (!best || score > best.score) {
        best = {
          vesselId: v.id,
          score,
          predictedDistanceNm: dist,
          gapMinutes: elapsedHours * 60,
        };
      }
    }
    return best;
  }
}

/**
 * Record a proposed re-acquisition: a `reacquisition` link from the vessel to
 * the detection, carrying the evidence (score, predicted distance, gap) and
 * the detection's own fix, so the proposal still reads after the observation
 * row is pruned. The vessel entity is not modified.
 */
export function proposeReacquisition(
  store: Store,
  match: ReacquisitionMatch,
  d: DetectionInput,
): string {
  const linkId = uuidToString(uuid7());
  store.insertLink({
    id: linkId,
    type: "reacquisition",
    fromId: match.vesselId,
    toId: d.obsId,
    body: {
      status: "proposed",
      sensor: d.sensor,
      score: round(match.score),
      predicted_distance_nm: round(match.predictedDistanceNm),
      gap_minutes: round(match.gapMinutes),
      lat: d.lat,
      lon: d.lon,
      detected_ns: d.tsNs.toString(),
    },
    createdNs: d.tsNs,
  });
  return linkId;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
