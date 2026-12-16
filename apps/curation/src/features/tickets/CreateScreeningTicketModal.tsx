import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { api } from "@/api/client";
import { useCreateTicket, type Ticket } from "@/api/tickets";

/**
 * "New screening ticket": a short create form.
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

export function CreateScreeningTicketModal({
  open,
  onClose,
  onCreated,
}: CreateScreeningTicketModalProps) {
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [datasets, setDatasets] = useState("");
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [resolving, setResolving] = useState(false);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const create = useCreateTicket();

  // Reset fields + focus the instruction each time the modal opens, so
  // reopening after a cancel starts clean.
  useEffect(() => {
    if (!open) return;
    setTitle("");
    setInstruction("");
    setDatasets("");
    setResolveError(null);
    setResolving(false);
    create.reset();
    const id = window.setTimeout(() => instructionRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
    // create is stable from useMutation; excluded intentionally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const busy = create.isPending || resolving;

  // Escape closes (unless a create is in flight).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, busy]);

  if (!open) return null;

  const canSubmit = instruction.trim().length > 0 && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    const body = instruction.trim();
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
    create.mutate(
      {
        type: "SCREENING",
        title: title.trim() || deriveTitle(body),
        body,
        targets: ids.map((id) => ({
          target_type: "EXPRESSION_EXPERIMENT" as const,
          target_id: id,
        })),
        // Open for additions, so datasets can be added later from a
        // dataset page's ticket menu.
        accepts_targets: true,
      },
      { onSuccess: (ticket) => onCreated(ticket) },
    );
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 p-4 pt-[10vh]"
      onClick={() => {
        if (!busy) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-screening-title"
    >
      <div
        className="w-full max-w-xl rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl"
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
            Say what this screen is for, and list the datasets to review
            yes/no. You can add more datasets later from a dataset's
            ticket menu.
          </p>
        </div>

        <div className="px-4 py-3 space-y-3">
          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
              Instruction
            </span>
            <textarea
              ref={instructionRef}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              onKeyDown={(e) => {
                // Cmd/Ctrl+Enter submits — quick keyboard path.
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void submit();
              }}
              rows={3}
              placeholder={
                "e.g. Mouse brain single-cell perturbation studies we might want to curate."
              }
              className="mt-1 w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1.5 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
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
              rows={3}
              placeholder={"GSE123456\nGSE234567"}
              className="mt-1 w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1.5 font-mono text-xs text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </label>

          <label className="block">
            <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
              Title <span className="text-slate-400">(optional)</span>
            </span>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
              placeholder="Auto-generated from your instruction if left blank"
              className="mt-1 w-full rounded border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 py-1.5 text-sm text-slate-800 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
            />
          </label>

          {resolveError ? (
            <div className="text-xs text-rose-700 dark:text-rose-400">
              {resolveError}
            </div>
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
              canSubmit
                ? "bg-blue-700 hover:bg-blue-800"
                : "bg-blue-700/50 cursor-not-allowed",
            )}
          >
            {resolving ? "Looking up…" : create.isPending ? "Creating…" : "Create ticket"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
