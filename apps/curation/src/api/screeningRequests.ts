/**
 * Screening requests: "describe the studies you want, an agent finds them".
 *
 * The "New screening ticket" dialog turns its criteria into a ticket
 * payload (`kind: "screening_request"`), creates the SCREENING ticket on
 * Gemma with it, and asks the agents' service to start the search at once.
 * The search, the screening agent and the cost cap all live on the agents
 * side (`gemma_curation_agents/agents/screening_request/`, run by
 * `scripts/screening_request_runner.py`); the UI only describes the request
 * and shows the cost estimate the same code will enforce.
 *
 * Routes (agents' service, proxied as `/screening-requests`):
 *  - `GET  /screening-requests/options`  topics (read live from Gemma's own
 *    geo-scrape matchers), limits, cost cap.
 *  - `POST /screening-requests/estimate` the cost of a request before it is
 *    created; 400 with the reason when the criteria are not valid.
 *  - `POST /screening-requests/{ticket}/kick` start the search now instead of
 *    on the ticket runner's next cron pass.
 */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api, ApiError } from "./client";

export const SCREENING_REQUEST_KIND = "screening_request";
export const SCREENING_REQUEST_SCHEMA_VERSION = 2;

export type Organism = "human" | "mouse" | "rat";
export type DataType = "bulk_rnaseq" | "single_cell";

export const ORGANISM_LABELS: Record<Organism, string> = {
  human: "Human",
  mouse: "Mouse",
  rat: "Rat",
};
export const DATA_TYPE_LABELS: Record<DataType, string> = {
  bulk_rnaseq: "Bulk RNA-seq",
  single_cell: "Single-cell / nucleus",
};

export interface OrganismPart {
  label: string;
  /** UBERON URI from Gemma's term search, or null when it found none
   *  (then the label is sent ungrounded; never a URI from memory). */
  uri: string | null;
}

export interface ScreeningCriteria {
  topics: string[];
  organism_part: OrganismPart | null;
  organisms: Organism[];
  data_types: DataType[];
  released_from: string;
  released_to: string;
  min_samples: number;
  max_samples: number | null;
  n_wanted: number;
  skip_existing: boolean;
}

export interface ScreeningRequestPayload {
  kind: typeof SCREENING_REQUEST_KIND;
  criteria: ScreeningCriteria;
  comment: string;
  requested_by: string;
  accessions: string[];
}

export interface ScreeningOptions {
  topics: string[];
  topics_error: string | null;
  organisms: Organism[];
  data_types: DataType[];
  default_min_samples: number;
  max_studies: number;
  max_window_days: number;
  cap_usd: number;
  paul_threshold_usd: number;
  /** Gemma refuses a ticket with no target ("At least one target is
   *  required", gemma2 2026-12-16), and a request has none until the agent
   *  fills it. The service names a placeholder (the latest geo-scrape
   *  watermark) to create the ticket with; the runner removes it once the
   *  studies are on the ticket. Null when the service could not read one. */
  placeholder_target: { target_type: "GEO_SCRAPE_WATERMARK"; target_id: number } | null;
}

export interface ScreeningEstimate {
  n_wanted: number;
  candidates_expected: number;
  candidates_max: number;
  usd_per_candidate: number;
  usd_expected: number;
  usd_max: number;
  include_rate: number;
  basis: "measured" | "prior";
  cap_usd: number;
  over_cap: boolean;
  needs_paul: boolean;
  approvers: string[];
  n_runs: number;
  note: string;
}

/** Client-side check of the criteria, mirroring the agents' `request.parse`
 *  (which stays the authority: the estimate route re-validates). Returns
 *  the first problem as a sentence, or null. */
export function criteriaProblem(
  c: ScreeningCriteria,
  limits: { max_studies: number; max_window_days: number },
): string | null {
  if (c.organisms.length === 0) return "Pick at least one organism.";
  if (c.data_types.length === 0) return "Pick at least one data type.";
  if (!c.released_from || !c.released_to) return "Give both release dates.";
  const d0 = Date.parse(c.released_from);
  const d1 = Date.parse(c.released_to);
  if (Number.isNaN(d0) || Number.isNaN(d1)) return "Release dates must be dates.";
  if (d0 > d1) return "The 'from' date is after the 'to' date.";
  const days = Math.round((d1 - d0) / 86_400_000);
  if (days > limits.max_window_days) {
    return `The release window is ${days} days; at most ${limits.max_window_days}.`;
  }
  if (!Number.isInteger(c.min_samples) || c.min_samples < 1) {
    return "Minimum samples must be a whole number, at least 1.";
  }
  if (c.max_samples !== null && c.max_samples < c.min_samples) {
    return "Maximum samples is below the minimum.";
  }
  if (!Number.isInteger(c.n_wanted) || c.n_wanted < 1 || c.n_wanted > limits.max_studies) {
    return `Number of studies must be between 1 and ${limits.max_studies}.`;
  }
  return null;
}

export function buildPayload(args: {
  criteria: ScreeningCriteria;
  comment: string;
  requestedBy: string;
  accessions: string[];
}): ScreeningRequestPayload {
  return {
    kind: SCREENING_REQUEST_KIND,
    criteria: args.criteria,
    comment: args.comment.trim(),
    requested_by: args.requestedBy,
    accessions: args.accessions,
  };
}

/** A readable ticket title from the criteria, when the requester gives none. */
export function titleFor(c: ScreeningCriteria): string {
  const what = [
    c.organisms.map((o) => ORGANISM_LABELS[o].toLowerCase()).join("/"),
    c.organism_part?.label,
    c.data_types.map((d) => (d === "bulk_rnaseq" ? "bulk" : "single-cell")).join("/"),
  ]
    .filter(Boolean)
    .join(" ");
  return `Find ${c.n_wanted} ${what} studies (${c.released_from} to ${c.released_to})`;
}

export function useScreeningOptions(enabled: boolean) {
  return useQuery({
    queryKey: ["screening-requests", "options"],
    queryFn: async () => await api.get<ScreeningOptions>("/screening-requests/options"),
    enabled,
    staleTime: 10 * 60_000,
    retry: false,
  });
}

/** Debounce a value (the estimate refetches as the criteria change). */
export function useDebounced<T>(value: T, ms = 400): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** The cost estimate for the criteria as they stand. `payload` null = do
 *  not ask (criteria incomplete). */
export function useScreeningEstimate(payload: ScreeningRequestPayload | null) {
  const key = payload ? JSON.stringify(payload) : "";
  return useQuery({
    queryKey: ["screening-requests", "estimate", key],
    queryFn: async () =>
      await api.post<ScreeningEstimate>("/screening-requests/estimate", payload),
    enabled: payload !== null,
    staleTime: 60_000,
    retry: false,
  });
}

/** Start the search now. A failure is not the requester's problem: the
 *  ticket runner's cron pass picks the request up within minutes. */
export async function kickScreeningRequest(ticketId: number): Promise<boolean> {
  try {
    await api.post<unknown>(`/screening-requests/${ticketId}/kick`, {});
    return true;
  } catch {
    return false;
  }
}

export function estimateErrorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.detail || err.message;
  return err instanceof Error ? err.message : "Estimate unavailable.";
}

export function formatUsd(x: number): string {
  if (x === 0) return "$0";
  if (x < 0.0005) return "under $0.001";
  if (x < 0.01) return `$${x.toFixed(3)}`;
  return `$${x.toFixed(x < 10 ? 2 : 0)}`;
}
