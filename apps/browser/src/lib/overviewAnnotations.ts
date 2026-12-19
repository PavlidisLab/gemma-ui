import { statementsShareSubject } from "@gemma/ontology";
import type {
  DatasetAnnotation,
  DatasetAnnotationPair,
  ExperimentalDesign,
} from "./types";

/**
 * The dataset Overview's annotation chips, trimmed for an overview.
 *
 * Three changes from the flat annotation list:
 *
 * 1. Quantity pairs are left out: dose, duration and time to sampling
 *    (`delivered at dose`, `delivered for duration`, `sampled after`).
 *    The Design tab still shows them.
 * 2. Rows on ONE factor value that share a subject become one chip with
 *    the subject once. Gemma holds two pairs per statement, so a subject
 *    with more is stored as two statements, and this route serves each
 *    as its own row: GSE244113 FV 368965 arrives as
 *    `protein · derives from · Gzmb` and
 *    `protein · delivered at dose · 500 ng/mL · delivered for duration · 20 h`.
 * 3. Chips left identical once quantities are gone are shown once —
 *    `amniotic fluid` at two doses is one chip here.
 *
 * Joining is per factor value on purpose. The same subject on two
 * different values is two levels of the design, and when what remains
 * differs they stay two chips: dataset 27773's two `Tardbp` treatments
 * differ only by `has modifier → peptide 15` vs `peptides 10 and 12`.
 *
 * Rows are traced to their factor value through the design endpoint,
 * whose statements carry the same ids. A row that can't be traced (an
 * experiment tag, or the design not loaded) is never joined, only
 * de-duplicated.
 */

/** Local ids of the quantity predicates, matched on the URI's local
 *  name so both TGEMO namespaces count. */
const QUANTITY_PREDICATE_IDS = new Set([
  "TGEMO_00166", // delivered at dose
  "TGEMO_00167", // delivered for duration
  "TGEMO_00202", // sampled after
]);
const QUANTITY_PREDICATE_LABELS = new Set([
  "delivered at dose",
  "delivered for duration",
  "sampled after",
]);

export function isQuantityPair(p: DatasetAnnotationPair): boolean {
  const uri = (p.predicateUri ?? "").trim();
  if (uri) {
    const local = uri.match(/(TGEMO_\d+)$/)?.[1];
    return !!local && QUANTITY_PREDICATE_IDS.has(local);
  }
  return QUANTITY_PREDICATE_LABELS.has((p.predicate ?? "").trim().toLowerCase());
}

/** Statement / characteristic id → factor value id, from the design. */
export function factorValueIdByStatementId(
  design: ExperimentalDesign | null | undefined,
): Map<number, number> {
  const m = new Map<number, number>();
  for (const f of design?.experimentalFactors ?? []) {
    for (const v of f.values ?? []) {
      if (v.id == null) continue;
      for (const s of v.statements ?? []) {
        if (typeof s.id === "number") m.set(s.id, v.id);
      }
      for (const c of v.characteristics ?? []) {
        if (typeof c.id === "number") m.set(c.id, v.id);
      }
    }
  }
  return m;
}

function asSubject(a: DatasetAnnotation) {
  return {
    category: { label: a.className, uri: a.classUri },
    subject: { label: a.termName, uri: a.termUri },
  };
}

function pairKey(p: DatasetAnnotationPair): string {
  return [p.predicateUri || p.predicate || "", p.objectUri || p.object || ""]
    .join("|")
    .toLowerCase();
}

function samePairs(a: DatasetAnnotationPair[], b: DatasetAnnotationPair[]): boolean {
  const ka = new Set(a.map(pairKey));
  const kb = new Set(b.map(pairKey));
  return ka.size === kb.size && [...ka].every((k) => kb.has(k));
}

export function overviewAnnotations(
  annotations: readonly DatasetAnnotation[],
  fvIdByStatementId: ReadonlyMap<number, number>,
): DatasetAnnotation[] {
  const out: { a: DatasetAnnotation; fvId: number | null }[] = [];
  for (const raw of annotations) {
    const a: DatasetAnnotation = {
      ...raw,
      statements: raw.statements.filter((p) => !isQuantityPair(p)),
    };
    const fvId = raw.id != null ? (fvIdByStatementId.get(raw.id) ?? null) : null;
    const host =
      fvId != null
        ? out.find(
            (o) => o.fvId === fvId && statementsShareSubject(asSubject(o.a), asSubject(a)),
          )
        : undefined;
    if (host) {
      const seen = new Set(host.a.statements.map(pairKey));
      host.a = {
        ...host.a,
        // Show the grounded subject when only one of the rows has it.
        ...(host.a.termUri || !a.termUri
          ? {}
          : { termName: a.termName, termUri: a.termUri }),
        statements: [
          ...host.a.statements,
          ...a.statements.filter((p) => !seen.has(pairKey(p))),
        ],
      };
      continue;
    }
    const duplicate = out.some(
      (o) =>
        statementsShareSubject(asSubject(o.a), asSubject(a)) &&
        samePairs(o.a.statements, a.statements),
    );
    if (duplicate) continue;
    out.push({ a, fvId });
  }
  return collapseNumericCategories(out.map((o) => o.a));
}

/** Fewest distinct numbers in one category before they read as a
 *  measured quantity rather than a handful of labels. */
const MIN_NUMERIC_VALUES = 3;

const PLAIN_NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)$/;

function asPlainNumber(a: DatasetAnnotation): number | null {
  if (a.objectClass !== "FactorValue" || a.termUri || a.statements.length > 0) return null;
  const t = a.termName.trim();
  return PLAIN_NUMBER.test(t) ? Number(t) : null;
}

/** A continuous factor (age, weight, …) arrives as one bare-number row
 *  per distinct value — GSE295998 has fifteen `age` rows, 58 to 90 —
 *  and rendered one chip each they read as fifteen categories. A category
 *  whose every row is an ungrounded plain number, with at least
 *  {@link MIN_NUMERIC_VALUES} of them, becomes one chip with the range
 *  and the count. The rows carry no unit; the Design tab has it. The
 *  annotations route does not say which factors are continuous, and the
 *  design endpoint can be empty, so this reads the values themselves. */
function collapseNumericCategories(rows: DatasetAnnotation[]): DatasetAnnotation[] {
  const byCat = new Map<string, DatasetAnnotation[]>();
  for (const a of rows) {
    const list = byCat.get(a.className) ?? [];
    list.push(a);
    byCat.set(a.className, list);
  }
  const collapsed = new Set<string>();
  for (const [cat, list] of byCat) {
    if (list.length >= MIN_NUMERIC_VALUES && list.every((a) => asPlainNumber(a) != null)) {
      collapsed.add(cat);
    }
  }
  if (collapsed.size === 0) return rows;
  const out: DatasetAnnotation[] = [];
  const done = new Set<string>();
  for (const a of rows) {
    if (!collapsed.has(a.className)) {
      out.push(a);
      continue;
    }
    if (done.has(a.className)) continue;
    done.add(a.className);
    const nums = byCat.get(a.className)!.map((r) => asPlainNumber(r) as number);
    const lo = Math.min(...nums);
    const hi = Math.max(...nums);
    out.push({
      ...a,
      id: null,
      termName: `${lo}\u2013${hi} (${nums.length} values)`,
    });
  }
  return out;
}
