/**
 * Sample-to-sample correlations as OVERLAID density curves on ONE axis,
 * with a rug under each curve. Two panels with their own axes made the
 * "without regression" and "with regression" shapes impossible to read
 * against each other; here a shift or a tightening is one glance.
 * Pure presentational: the caller hands over the correlations (see
 * `offDiagonalCorrelations`).
 *
 * Checked before writing this: ContinuousFactorView / ContinuousFactorCard
 * bin weighted factor measurements and PvalueHistogramStrip draws a
 * server-binned p-value distribution; neither overlays series on a
 * signed [-1, 1] axis.
 *
 * Each curve is area-normalized, so the two are comparable whatever the
 * pair counts. Gaussian kernel, Silverman bandwidth per series, computed
 * on a fine histogram so a large matrix costs bins x kernel, not pairs.
 */

const TEXT = "#1f2937";
const SUBTLE = "#6b7280";
const GRID = "#e5e7eb";

export interface CorrelationDensitySeries {
  label: string;
  /** Off-diagonal correlations, one per sample pair. */
  values: number[];
  /** Curve and rug colour. */
  color: string;
  /** Shown instead of the curve when there is nothing to draw. */
  note?: string;
}

const GRID_N = 300;
const MAX_RUG = 1500;

export function CorrelationDensity({
  series,
}: {
  series: CorrelationDensitySeries[];
}) {
  const drawn = series.filter((s) => s.values.length > 1);
  const all = drawn.flatMap((s) => s.values);
  const lo = all.length ? Math.min(...all) : 0;
  const hi = all.length ? Math.max(...all) : 1;
  const pad = Math.max(0.01, (hi - lo) * 0.05);
  const x0 = Math.max(-1, lo - pad);
  const x1 = Math.min(1, Math.max(x0 + 0.02, hi + pad));
  const dx = (x1 - x0) / GRID_N;

  const curves = drawn.map((s) => ({ s, d: density(s.values, x0, x1) }));
  const yMax = Math.max(1e-9, ...curves.flatMap((c) => c.d));

  const W = 760;
  const rugH = 7;
  const padL = 40;
  const padR = 10;
  const padT = 10;
  const rugBlock = drawn.length * (rugH + 2) + 6;
  const padB = 30 + rugBlock;
  const H = 280 + rugBlock;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const X = (v: number) => padL + ((v - x0) / (x1 - x0)) * plotW;
  const Y = (d: number) => padT + plotH * (1 - d / yMax);
  const ticks = Array.from({ length: 6 }, (_, i) => x0 + ((x1 - x0) * i) / 5);

  return (
    <div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 mb-1 text-xs text-slate-700 dark:text-slate-200">
        {series.map((s) => (
          <span key={s.label} className="inline-flex items-center gap-1.5">
            <span
              className="inline-block w-3 h-[3px] rounded"
              style={{ background: s.color }}
            />
            {s.label}
            <span className="text-slate-500 dark:text-slate-400">
              {s.values.length > 1
                ? `${s.values.length.toLocaleString()} pairs · median ${median(s.values).toFixed(2)}`
                : (s.note ?? "no correlations to show")}
            </span>
          </span>
        ))}
      </div>
      {drawn.length === 0 ? null : (
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="w-full h-auto"
          role="img"
          aria-label="Overlaid density of sample-to-sample correlations"
        >
          {[0, 0.5, 1].map((f) => (
            <line
              key={f}
              x1={padL}
              x2={W - padR}
              y1={padT + plotH * (1 - f)}
              y2={padT + plotH * (1 - f)}
              stroke={GRID}
            />
          ))}
          <text x={padL - 5} y={padT + 4} textAnchor="end" fontSize={10} fill={SUBTLE}>
            density
          </text>
          {curves.map(({ s, d }) => {
            const line = d
              .map((v, i) => `${i ? "L" : "M"}${X(x0 + i * dx).toFixed(1)},${Y(v).toFixed(1)}`)
              .join("");
            return (
              <g key={s.label}>
                <path
                  d={`${line}L${X(x1).toFixed(1)},${Y(0)}L${X(x0).toFixed(1)},${Y(0)}Z`}
                  fill={s.color}
                  fillOpacity={0.18}
                />
                <path d={line} fill="none" stroke={s.color} strokeWidth={2} />
              </g>
            );
          })}
          {drawn.map((s, si) => {
            const stride = Math.max(1, Math.ceil(s.values.length / MAX_RUG));
            const y = padT + plotH + 8 + si * (rugH + 2);
            return (
              <g key={s.label} stroke={s.color} strokeOpacity={0.35} strokeWidth={1}>
                {s.values
                  .filter((_, i) => i % stride === 0)
                  .map((v, i) => (
                    <line key={i} x1={X(v)} x2={X(v)} y1={y} y2={y + rugH} />
                  ))}
              </g>
            );
          })}
          {ticks.map((t) => (
            <text
              key={t}
              x={X(t)}
              y={H - 14}
              textAnchor="middle"
              fontSize={10}
              fill={SUBTLE}
            >
              {t.toFixed(2)}
            </text>
          ))}
          <text x={padL + plotW / 2} y={H - 2} textAnchor="middle" fontSize={10} fill={TEXT}>
            sample-to-sample correlation
          </text>
        </svg>
      )}
    </div>
  );
}

/** Area-normalized Gaussian KDE on GRID_N + 1 points over [x0, x1],
 *  smoothed from a fine histogram. */
function density(values: number[], x0: number, x1: number): number[] {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  const sorted = [...values].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))];
  const iqr = (q(0.75) - q(0.25)) / 1.34;
  const spread = Math.min(sd, iqr > 0 ? iqr : sd) || 0.01;
  // Silverman's rule of thumb, floored so a degenerate spread still draws.
  const h = Math.max(0.005, 0.9 * spread * n ** -0.2);
  const dx = (x1 - x0) / GRID_N;
  const fine = new Array<number>(GRID_N + 1).fill(0);
  for (const v of values) {
    const k = Math.round((v - x0) / dx);
    if (k >= 0 && k <= GRID_N) fine[k] += 1;
  }
  const reach = Math.ceil((4 * h) / dx);
  const out = new Array<number>(GRID_N + 1).fill(0);
  for (let i = 0; i <= GRID_N; i++) {
    let acc = 0;
    for (let j = Math.max(0, i - reach); j <= Math.min(GRID_N, i + reach); j++) {
      if (fine[j] === 0) continue;
      const u = ((i - j) * dx) / h;
      acc += fine[j] * Math.exp(-0.5 * u * u);
    }
    out[i] = acc / (n * h * Math.sqrt(2 * Math.PI));
  }
  return out;
}

function median(v: number[]): number {
  const a = [...v].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
