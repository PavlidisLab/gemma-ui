/**
 * The distribution of ALL sample-to-sample correlations, plain and with
 * the design regressed out, overlaid on ONE axis (density + rug).
 *
 * The outlier detector reads the regressed matrix. A study whose design
 * dominates (donors sampled in several regions, say) makes most samples
 * look far from the rest in the plain matrix, and a curator cannot tell
 * "these samples are outliers" from "this is the design" by looking at
 * one heatmap. Overlaid curves on one axis show whether regressing
 * the design pulls the bulk together.
 *
 * Counts every pair, flagged samples included: it describes the data the
 * detector was given, not the masked view the tile shows.
 */
import { useEffect } from "react";
import {
  CorrelationDensity,
  offDiagonalCorrelations,
} from "@gemma/diagnostics";
import { useSampleCorrelation } from "@/api/diagnostics";

export function CorrelationDensityDialog({
  experimentId,
  onClose,
}: {
  experimentId: number | string;
  onClose: () => void;
}) {
  const plain = useSampleCorrelation(experimentId, "full");
  const regressed = useSampleCorrelation(experimentId, "regressed");
  useEffect(() => {
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [onClose]);

  const loading = plain.isLoading || regressed.isLoading;
  const n = plain.data?.matrix?.bio_assay_ids.length ?? 0;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/40 flex items-center justify-center p-6"
      onClick={onClose}
    >
      <div
        className="bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 rounded shadow-lg w-[min(95vw,980px)] max-h-[90vh] overflow-auto"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-700 flex items-center justify-between">
          <span className="font-semibold text-slate-800 dark:text-slate-100">
            Sample-to-sample correlations
            {n ? (
              <span className="ml-2 text-[11px] font-normal text-slate-500 dark:text-slate-400">
                · {n} samples · every pair counted once, flagged samples included
              </span>
            ) : null}
          </span>
          <button
            type="button"
            className="text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
            onClick={onClose}
            aria-label="close"
          >
            ×
          </button>
        </div>
        <div className="p-3">
          {loading ? (
            <p className="text-xs text-slate-500 dark:text-slate-400">loading…</p>
          ) : (
            <CorrelationDensity
              series={[
                {
                  label: "Without regression",
                  color: "#2563eb",
                  values: offDiagonalCorrelations(plain.data?.matrix?.values),
                  note: plain.data?.reason || "No matrix returned.",
                },
                {
                  label: "Design regressed out",
                  color: "#f59e0b",
                  values: offDiagonalCorrelations(regressed.data?.matrix?.values),
                  note:
                    regressed.data?.reason ||
                    (regressed.error as Error | null)?.message ||
                    "This dataset has no regressed matrix.",
                },
              ]}
            />
          )}
        </div>
      </div>
    </div>
  );
}
