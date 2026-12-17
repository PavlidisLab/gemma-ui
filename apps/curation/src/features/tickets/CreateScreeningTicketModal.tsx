import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { api } from "@/api/client";
import { useCreateTicket, type Ticket } from "@/api/tickets";
import { useAnnotationSearch } from "@/api/annotations";
import { resolveGemmaMode } from "@/lib/gemmaMode";
import {
  buildPayload,
  criteriaProblem,
  DATA_TYPE_LABELS,
  estimateErrorMessage,
  formatUsd,
  kickScreeningRequest,
  ORGANISM_LABELS,
  SCREENING_REQUEST_SCHEMA_VERSION,
  titleFor,
  useDebounced,
  useScreeningEstimate,
  useScreeningOptions,
  type DataType,
  type Organism,
  type OrganismPart,
  type ScreeningCriteria,
  type ScreeningEstimate,
} from "@/api/screeningRequests";

/**
 * "New screening ticket": describe the studies you want, an agent finds them.
 *
 * 2026-12-16 (Amanda): so that people without a Claude Code seat (students,
 * Rachel) can start a screen, the dialog takes CRITERIA (topic, organism
 * part, organism, data type, GEO release window, samples per study), a
 * NUMBER of studies and a plain-English comment. The ticket is created on
 * Gemma carrying them in its payload (`kind: "screening_request"`); the
 * agents' screening-request runner searches GEO, screens each candidate
 * (the lab's rules plus the comment) and fills the targets with
 * INCLUDE / REJECT / UNDECIDED and a reason. Once the criteria are valid the
 * dialog shows the cost estimate the runner will enforce, and says when the
 * request will be held for approval (over the per-request cap, or over
 * Paul's $1,000 rule). Wire: `@/api/screeningRequests`.
 *
 * The earlier form (PR #27) is kept as the optional "specific datasets" box:
 * typed accessions become EXPRESSION_EXPERIMENT targets at once.
 *
 * Original notes (PR #27):
 *
 * A screening ticket asks the curator to decide yes/no on a set of
 * datasets rather than curate them. Its targets are what the batch
 * runner and the yes/no screen work on, so the form takes the datasets
 * directly: GEO accessions / Gemma short names or numeric ids, pasted
 * as a list. The plain-language instruction goes in `body` as a note to
 * whoever screens. Nothing reads it to pick datasets.
 *
 * History: the form shipped as instruction-only (`targets: []`) on the
 * promise that an agent would turn the instruction into candidates.
 * Nothing did (measured 2026-08-27: every SCREENING producer POSTs an
 * already-populated ticket), so the button was greyed on 2026-08-27.
 * Re-enabled 2026-12-16 for the lab's students to start their own
 * screens, by letting the curator supply the targets and by opening the
 * ticket for later additions (`accepts_targets: true`, which the remote
 * create body also used to drop; see `gemmaCreateBody`). The
 * instruction → candidates consumer is still not built.
 *
 * Centred modal via createPortal (mirrors JsonViewer /
 * ProposerDetailsDialog) so it escapes any overflow context; Escape /
 * click-outside cancels.
 */
/** Screening-ticket create gate, kept as a single const (the
 *  `SHOW_PARK_AFFORDANCE` pattern in `features/audit/auditPresentation.ts`)
 *  so it can be turned off again in one place. Greyed, not hidden, when
 *  false. See `dashboardScreeningGate.render.test.tsx`. */
export const SCREENING_TICKET_CREATE_ENABLED = true;

/** Shown on the button when the gate is off. */
export const SCREENING_TICKET_DISABLED_TITLE = "To be implemented";

export interface CreateScreeningTicketModalProps {
  open: boolean;
  onClose: () => void;
  /** Fired with the freshly created ticket so the caller can navigate
   *  to it (typically `#/tickets/{id}`). */
  onCreated: (ticket: Ticket) => void;
  /** Who is asking (the signed-in curator / student); recorded in the
   *  request payload so the search reports to them. */
  requester?: string;
}

/** Derive a compact title from the instruction when the curator leaves
 *  the title blank — first sentence / line, trimmed to a sane length so
 *  the ticket card + detail header stay readable. */
export function deriveTitle(instruction: string): string {
  const firstLine = instruction.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const firstSentence = firstLine.split(/(?<=[.?!])\s/)[0]?.trim() || firstLine;
  const base = firstSentence || "Screening";
  return base.length > 80 ? base.slice(0, 77).trimEnd() + "…" : base;
}

/** Split the datasets box into distinct references, in order. Accepts
 *  any mix of commas, semicolons, whitespace and newlines. */
export function parseDatasetRefs(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const ref = raw.trim();
    if (!ref) continue;
    const key = ref.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

type DatasetRow = { id: number; short_name?: string };

/** Resolve dataset references to Gemma experiment ids in ONE call:
 *  `GET /rest/v2/datasets/{a,b,c}` takes ids and short names alike
 *  (case-insensitive) and silently OMITS what it cannot find, so the
 *  missing ones are worked out here and reported rather than dropped.
 *  Numeric refs are sent too, so a typo'd id fails here instead of as
 *  a 400 on the create. `get` is injectable for tests. */
export async function resolveDatasetRefs(
  refs: string[],
  get: (path: string) => Promise<unknown> = (p) => api.get<unknown>(p),
): Promise<{ ids: number[]; missing: string[] }> {
  if (refs.length === 0) return { ids: [], missing: [] };
  const raw = await get(
    `/rest/v2/datasets/${refs.map(encodeURIComponent).join(",")}?limit=100`,
  );
  // Paginated, so the client leaves the envelope on; accept both.
  const rows: DatasetRow[] = Array.isArray(raw)
    ? (raw as DatasetRow[])
    : Array.isArray((raw as { data?: unknown })?.data)
      ? (raw as { data: DatasetRow[] }).data
      : [];
  const byId = new Map<string, number>();
  const byName = new Map<string, number>();
  for (const r of rows) {
    byId.set(String(r.id), r.id);
    if (r.short_name) byName.set(r.short_name.toUpperCase(), r.id);
  }
  const ids: number[] = [];
  const missing: string[] = [];
  for (const ref of refs) {
    const id = /^\d+$/.test(ref) ? byId.get(ref) : byName.get(ref.toUpperCase());
    if (id === undefined) missing.push(ref);
    else if (!ids.includes(id)) ids.push(id);
  }
  return { ids, missing };
}

/** Organism parts offered without typing. Labels only: each is grounded
 *  at selection time through Gemma's own term search (UBERON hit with the
 *  same label), never with a URI written here. "brain" first: Rachel's
 *  screens need it. */
export const ORGANISM_PART_CHOICES = [
  "brain",
  "spinal cord",
  "retina",
  "blood",
  "liver",
  "heart",
  "lung",
  "kidney",
  "skeletal muscle tissue",
  "adipose tissue",
] as const;

/** Pick the UBERON term with exactly this label out of term-search hits. */
export function groundOrganismPart(
  label: string,
  hits: Array<{ label: string; uri: string | null }> | undefined,
): OrganismPart {
  const want = label.trim().toLowerCase();
  const hit = (hits ?? []).find(
    (h) => h.uri && /UBERON_\d+/.test(h.uri) && h.label.trim().toLowerCase() === want,
  );
  return { label: label.trim(), uri: hit?.uri ?? null };
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function defaultCriteria(minSamples = 4): ScreeningCriteria {
  const today = new Date();
  const from = new Date(today.getTime() - 30 * 86_400_000);
  return {
    topics: [],
    organism_part: null,
    organisms: ["human", "mouse", "rat"],
    data_types: ["bulk_rnaseq", "single_cell"],
    released_from: isoDay(from),
    released_to: isoDay(today),
    min_samples: minSamples,
    max_samples: null,
    n_wanted: 10,
    skip_existing: true,
  };
}

function toggle<T>(list: T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

/** The ticket body people read on the ticket page: the request in words. */
export function requestBody(c: ScreeningCriteria, comment: string, requester: string): string {
  const lines = [
    `Screening request${requester ? ` from ${requester}` : ""}: find ${c.n_wanted} studies.`,
    "",
    `- Topic: ${c.topics.length ? c.topics.join(", ") : "any"}`,
    `- Organism part: ${c.organism_part ? c.organism_part.label : "any"}`,
    `- Organism: ${c.organisms.map((o) => ORGANISM_LABELS[o]).join(", ")}`,
    `- Data type: ${c.data_types.map((d) => DATA_TYPE_LABELS[d]).join(", ")}`,
    `- GEO release: ${c.released_from} to ${c.released_to}`,
    `- Samples per study: ${c.min_samples} to ${c.max_samples ?? "no maximum"}`,
    `- Skip studies already in Gemma or on other tickets: ${c.skip_existing ? "yes" : "no"}`,
  ];
  if (comment.trim()) lines.push("", `Anything else: ${comment.trim()}`);
  return lines.join("\n");
}

const inputCls =
  "mt-1 w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-500 focus:outline-none";
const labelCls = "text-xs font-medium text-slate-600 dark:text-slate-300";

function Chip({
  on,
  onClick,
  children,
}: {
  on: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        "text-xs px-2 py-0.5 rounded border",
        on
          ? "bg-blue-700 border-blue-700 text-white"
          : "border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800",
      )}
    >
      {children}
    </button>
  );
}

export function EstimateLine({
  estimate,
  isLoading,
  error,
  problem,
}: {
  estimate: ScreeningEstimate | undefined;
  isLoading: boolean;
  error: unknown;
  problem: string | null;
}) {
  if (problem) {
    return <div className="text-xs text-slate-500 dark:text-slate-400">{problem}</div>;
  }
  if (isLoading && !estimate) {
    return <div className="text-xs text-slate-500 dark:text-slate-400">Estimating cost…</div>;
  }
  if (error || !estimate) {
    return (
      <div className="text-xs text-slate-500 dark:text-slate-400" data-testid="estimate-unavailable">
        Cost estimate unavailable ({estimateErrorMessage(error)}). The request is
        still checked against the cost cap before the agent runs.
      </div>
    );
  }
  const e = estimate;
  return (
    <div
      data-testid="screening-estimate"
      className={cn(
        "rounded border px-2.5 py-2 text-xs",
        e.over_cap
          ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
          : "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-800/60 dark:text-slate-200",
      )}
    >
      <div>
        <span className="font-medium">Estimated agent cost: about {formatUsd(e.usd_expected)}</span>
        {" "}(at most {formatUsd(e.usd_max)}) to screen about {e.candidates_expected} candidate
        {e.candidates_expected === 1 ? "" : "s"} for {e.n_wanted} stud
        {e.n_wanted === 1 ? "y" : "ies"}, {formatUsd(e.usd_per_candidate)} each.
      </div>
      {e.over_cap ? (
        <div className="mt-1 font-medium">
          {e.needs_paul
            ? "Over $1,000: the ticket will wait for Paul's approval before the agent runs."
            : `Over the ${formatUsd(e.cap_usd)} per-request cap: the ticket will wait for ${e.approvers.join(" or ")} to approve before the agent runs.`}
        </div>
      ) : null}
      <div className="mt-1 text-slate-500 dark:text-slate-400">
        {e.basis === "measured" ? "Based on earlier requests: " : "First estimate: "}
        {e.note}. Searching GEO itself is free.
      </div>
    </div>
  );
}

export function CreateScreeningTicketModal({
  open,
  onClose,
  onCreated,
  requester = "",
}: CreateScreeningTicketModalProps) {
  const [criteria, setCriteria] = useState<ScreeningCriteria>(() => defaultCriteria());
  const [partChoice, setPartChoice] = useState<string>("");
  const [partOther, setPartOther] = useState("");
  const [comment, setComment] = useState("");
  const [title, setTitle] = useState("");
  const [datasets, setDatasets] = useState("");
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const firstRef = useRef<HTMLSelectElement>(null);
  const create = useCreateTicket();
  const options = useScreeningOptions(open);
  const remote = resolveGemmaMode().mode === "remote";

  // Reset each time the modal opens, so reopening after a cancel starts clean.
  useEffect(() => {
    if (!open) return;
    setCriteria(defaultCriteria());
    setPartChoice("");
    setPartOther("");
    setComment("");
    setTitle("");
    setDatasets("");
    setResolveError(null);
    setResolving(false);
    create.reset();
    const id = window.setTimeout(() => firstRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
    // create is stable from useMutation; excluded intentionally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Ground the organism part through Gemma's term search.
  const partLabel = (partChoice === "__other" ? partOther : partChoice).trim();
  const debouncedPart = useDebounced(partLabel, 300);
  const partSearch = useAnnotationSearch(debouncedPart, null, {
    enabled: open && debouncedPart.length > 1,
    limit: 25,
  });
  const organismPart: OrganismPart | null = partLabel
    ? groundOrganismPart(partLabel, debouncedPart === partLabel ? partSearch.data : undefined)
    : null;

  const limits = {
    max_studies: options.data?.max_studies ?? 50,
    max_window_days: options.data?.max_window_days ?? 366,
  };
  const fullCriteria: ScreeningCriteria = { ...criteria, organism_part: organismPart };
  const problem = criteriaProblem(fullCriteria, limits);
  const payload = useMemo(
    () =>
      buildPayload({
        criteria: fullCriteria,
        comment,
        requestedBy: requester,
        accessions: parseDatasetRefs(datasets),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(fullCriteria), comment, requester, datasets],
  );
  // The comment and accessions do not move the estimate much; debounce all
  // of it so typing does not fire a request per keystroke.
  const debouncedPayload = useDebounced(problem ? null : payload, 400);
  const estimate = useScreeningEstimate(open ? debouncedPayload : null);

  const busy = create.isPending || resolving;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, busy]);

  if (!open) return null;

  const set = (patch: Partial<ScreeningCriteria>) => setCriteria((c) => ({ ...c, ...patch }));
  const canSubmit = !problem && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setResolveError(null);
    let ids: number[] = [];
    const refs = parseDatasetRefs(datasets);
    if (refs.length > 0) {
      setResolving(true);
      try {
        const r = await resolveDatasetRefs(refs);
        if (r.missing.length > 0) {
          setResolveError(
            `Not found in Gemma: ${r.missing.join(", ")}. Fix or remove ` +
              `${r.missing.length === 1 ? "it" : "them"} and try again.`,
          );
          return;
        }
        ids = r.ids;
      } catch (e) {
        setResolveError(
          `Couldn't look up the datasets${e instanceof Error ? `: ${e.message}` : "."}`,
        );
        return;
      } finally {
        setResolving(false);
      }
    }
    const targets: Array<{
      target_type: "EXPRESSION_EXPERIMENT" | "GEO_SCRAPE_WATERMARK";
      target_id: number;
    }> = ids.map((id) => ({ target_type: "EXPRESSION_EXPERIMENT" as const, target_id: id }));
    if (targets.length === 0) {
      // Gemma refuses a ticket with no target; seed the placeholder the
      // agents' service names (the runner removes it after filling).
      const ph = options.data?.placeholder_target;
      if (!ph) {
        setResolveError(
          "Gemma needs at least one target on a new ticket, and the agents' service " +
            "that supplies the placeholder is not reachable. Add a dataset under " +
            "Optional, or try again later.",
        );
        return;
      }
      targets.push(ph);
    }
    create.mutate(
      {
        type: "SCREENING",
        title: title.trim() || titleFor(fullCriteria),
        body: requestBody(fullCriteria, comment, requester),
        targets,
        // Open for additions: the agent adds the studies it finds.
        accepts_targets: true,
        payload: JSON.stringify(payload),
        payload_schema_version: SCREENING_REQUEST_SCHEMA_VERSION,
      },
      {
        onSuccess: (ticket) => {
          void kickScreeningRequest(ticket.id);
          onCreated(ticket);
        },
      },
    );
  };

  const topics = options.data?.topics ?? [];

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-[5vh] overflow-y-auto"
      onClick={() => {
        if (!busy) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-screening-title"
    >
      <div
        className="w-full max-w-2xl rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-4 py-3 border-b border-slate-200 dark:border-slate-700">
          <h2
            id="create-screening-title"
            className="text-sm font-semibold text-slate-900 dark:text-slate-100"
          >
            New screening ticket
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Describe the studies you want. An agent searches GEO, screens each
            candidate against the lab's rules and your comment, and adds them
            to the ticket marked include / reject / undecided, with a reason,
            for you to review.
          </p>
          {!remote ? (
            <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">
              Local mode: the ticket goes to the local store, and the agent only
              searches for tickets on Gemma.
            </p>
          ) : null}
        </div>

        <div className="px-4 py-3 space-y-3">
          <div>
            <span className={labelCls}>Topic</span>
            <div className="mt-1 flex flex-wrap gap-1.5" role="group" aria-label="Topic">
              {/* The scrape always matches on at least one of Gemma's topic
                  matchers; sending none means "all of them". So "Any topic"
                  is that state, shown as a choice rather than as an absence. */}
              {topics.length > 0 ? (
                <Chip on={criteria.topics.length === 0} onClick={() => set({ topics: [] })}>
                  Any topic
                </Chip>
              ) : null}
              {topics.map((t) => (
                <Chip
                  key={t}
                  on={criteria.topics.includes(t)}
                  onClick={() => set({ topics: toggle(criteria.topics, t) })}
                >
                  {t}
                </Chip>
              ))}
              {options.isLoading ? (
                <span className="text-xs text-slate-400">Loading topics…</span>
              ) : topics.length === 0 ? (
                <span className="text-xs text-slate-400">
                  Topics unavailable
                  {options.data?.topics_error ? ` (${options.data.topics_error})` : ""}; the
                  search uses all of Gemma's matchers.
                </span>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className={labelCls}>Organism part</span>
              <select
                ref={firstRef}
                aria-label="Organism part"
                value={partChoice}
                onChange={(e) => setPartChoice(e.target.value)}
                className={inputCls}
              >
                <option value="">Any</option>
                {ORGANISM_PART_CHOICES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
                <option value="__other">Other…</option>
              </select>
              {partChoice === "__other" ? (
                <input
                  type="text"
                  aria-label="Other organism part"
                  value={partOther}
                  onChange={(e) => setPartOther(e.target.value)}
                  placeholder="e.g. hypothalamus"
                  className={inputCls}
                />
              ) : null}
              {organismPart ? (
                <span className="text-[11px] text-slate-400" data-testid="organism-part-grounding">
                  {organismPart.uri
                    ? organismPart.uri.replace(/^.*\//, "").replace("_", ":")
                    : partSearch.isFetching || debouncedPart !== partLabel
                      ? "looking up the term…"
                      : "no UBERON term found; sent as text"}
                </span>
              ) : null}
            </label>

            <div>
              <span className={labelCls}>Organism</span>
              <div className="mt-1 flex gap-1.5" role="group" aria-label="Organism">
                {(Object.keys(ORGANISM_LABELS) as Organism[]).map((o) => (
                  <Chip
                    key={o}
                    on={criteria.organisms.includes(o)}
                    onClick={() => set({ organisms: toggle(criteria.organisms, o) })}
                  >
                    {ORGANISM_LABELS[o]}
                  </Chip>
                ))}
              </div>
              <span className={cn(labelCls, "block mt-2")}>Data type</span>
              <div className="mt-1 flex gap-1.5" role="group" aria-label="Data type">
                {(Object.keys(DATA_TYPE_LABELS) as DataType[]).map((d) => (
                  <Chip
                    key={d}
                    on={criteria.data_types.includes(d)}
                    onClick={() => set({ data_types: toggle(criteria.data_types, d) })}
                  >
                    {DATA_TYPE_LABELS[d]}
                  </Chip>
                ))}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <label className="block">
              <span className={labelCls}>Released from</span>
              <input
                type="date"
                aria-label="Released from"
                value={criteria.released_from}
                onChange={(e) => set({ released_from: e.target.value })}
                className={inputCls}
              />
            </label>
            <label className="block">
              <span className={labelCls}>Released to</span>
              <input
                type="date"
                aria-label="Released to"
                value={criteria.released_to}
                onChange={(e) => set({ released_to: e.target.value })}
                className={inputCls}
              />
            </label>
            <label className="block">
              <span className={labelCls}>Samples, min</span>
              <input
                type="number"
                min={1}
                aria-label="Minimum samples"
                value={criteria.min_samples}
                onChange={(e) => set({ min_samples: Number(e.target.value) })}
                className={inputCls}
              />
            </label>
            <label className="block">
              <span className={labelCls}>Samples, max</span>
              <input
                type="number"
                min={1}
                aria-label="Maximum samples"
                value={criteria.max_samples ?? ""}
                placeholder="none"
                onChange={(e) =>
                  set({ max_samples: e.target.value === "" ? null : Number(e.target.value) })
                }
                className={inputCls}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
            <label className="block">
              <span className={labelCls}>
                Number of studies wanted{" "}
                <span className="text-slate-400">(up to {limits.max_studies})</span>
              </span>
              <input
                type="number"
                min={1}
                max={limits.max_studies}
                aria-label="Number of studies wanted"
                value={criteria.n_wanted}
                onChange={(e) => set({ n_wanted: Number(e.target.value) })}
                className={inputCls}
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-600 dark:text-slate-300 pb-1.5">
              <input
                type="checkbox"
                checked={criteria.skip_existing}
                onChange={(e) => set({ skip_existing: e.target.checked })}
              />
              Skip studies already in Gemma or on other tickets
            </label>
          </div>

          <label className="block">
            <span className={labelCls}>Anything else?</span>
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={3}
              placeholder={
                "In plain English, anything the fields above don't cover, e.g. " +
                "\"knockout studies only\" or \"no cell lines; prefer studies with a paper\"."
              }
              className={inputCls}
            />
          </label>

          <details className="text-xs">
            <summary className="cursor-pointer text-slate-500 dark:text-slate-400">
              Optional: specific datasets already in Gemma, and a title
            </summary>
            <div className="mt-2 space-y-3">
              <label className="block">
                <span className={labelCls}>
                  Datasets{" "}
                  <span className="text-slate-400">
                    (GEO accessions or Gemma ids, one per line or comma-separated)
                  </span>
                </span>
                <textarea
                  value={datasets}
                  onChange={(e) => {
                    setDatasets(e.target.value);
                    setResolveError(null);
                  }}
                  rows={2}
                  placeholder={"GSE123456\nGSE234567"}
                  className={cn(inputCls, "font-mono text-xs")}
                />
              </label>
              <label className="block">
                <span className={labelCls}>Title</span>
                <input
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={titleFor(fullCriteria)}
                  className={inputCls}
                />
              </label>
            </div>
          </details>

          <EstimateLine
            estimate={estimate.data}
            isLoading={estimate.isLoading || (debouncedPayload === null && !problem)}
            error={estimate.error}
            problem={problem}
          />

          {resolveError ? (
            <div className="text-xs text-rose-700 dark:text-rose-400">{resolveError}</div>
          ) : null}
          {create.isError ? (
            <div className="text-xs text-rose-700 dark:text-rose-400">
              Couldn't create the ticket
              {create.error instanceof Error ? `: ${create.error.message}` : "."}
            </div>
          ) : null}
        </div>

        <div className="px-4 py-3 border-t border-slate-200 dark:border-slate-700 flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="text-xs px-2.5 py-1 rounded text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSubmit}
            className={cn(
              "text-xs px-3 py-1 rounded text-white",
              canSubmit ? "bg-blue-700 hover:bg-blue-800" : "bg-blue-700/50 cursor-not-allowed",
            )}
          >
            {resolving ? "Looking up…" : create.isPending ? "Creating…" : "Create and search"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
