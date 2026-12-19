/**
 * @vitest-environment jsdom
 *
 * "New screening ticket" end to end, at the wire: what the form POSTs to
 * Gemma in remote mode.
 *
 * Two defects made this button useless against gemma2 (2026-12-16):
 *  - it minted `targets: []` (nothing ever fills a screening ticket from
 *    its instruction), and
 *  - `gemmaCreateBody` dropped `accepts_targets`, so the ticket could not
 *    be added to afterwards either (409 on "add to ticket").
 * Pinned here: the datasets typed in become EXPRESSION_EXPERIMENT
 * targets, and `acceptsTargets: true` reaches Gemma in camelCase.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = vi.fn();
const postMock = vi.fn();
vi.mock("@/api/client", async (orig) => ({
  ...(await orig<typeof import("@/api/client")>()),
  api: {
    get: (...a: unknown[]) => getMock(...a),
    post: (...a: unknown[]) => postMock(...a),
  },
}));

vi.mock("@/lib/gemmaMode", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/gemmaMode")>("@/lib/gemmaMode");
  return {
    ...actual,
    resolveGemmaMode: () => ({ ...actual.resolveGemmaMode(), mode: "remote" }),
  };
});

import {
  CreateScreeningTicketModal,
  parseDatasetRefs,
  resolveDatasetRefs,
} from "./CreateScreeningTicketModal";

function mount(onCreated = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CreateScreeningTicketModal open onClose={vi.fn()} onCreated={onCreated} />
    </QueryClientProvider>,
  );
  return onCreated;
}

const instructionBox = () => screen.getByPlaceholderText(/mouse brain/i);
const datasetsBox = () => screen.getByPlaceholderText(/GSE123456/);
const createButton = () => screen.getByRole("button", { name: /create ticket/i });

describe("parseDatasetRefs", () => {
  it("splits on commas, semicolons, whitespace and newlines; dedupes case-insensitively", () => {
    expect(parseDatasetRefs(" GSE1, gse1;GSE2\n\n 93656\tGSE2 ")).toEqual([
      "GSE1",
      "GSE2",
      "93656",
    ]);
    expect(parseDatasetRefs("   ")).toEqual([]);
  });
});

describe("resolveDatasetRefs", () => {
  it("resolves names and ids in one call and reports what Gemma omitted", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [
        { id: 1, short_name: "GSE2018" },
        { id: 93656, short_name: "GSE345407" },
      ],
      offset: 0,
      limit: 100,
    });
    const r = await resolveDatasetRefs(["gse2018", "93656", "NOPE"], get);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get.mock.calls[0][0]).toBe(
      "/rest/v2/datasets/gse2018,93656,NOPE?limit=100",
    );
    expect(r).toEqual({ ids: [1, 93656], missing: ["NOPE"] });
  });
});

describe("CreateScreeningTicketModal — remote create", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
  });
  afterEach(cleanup);

  it("🛑 POSTs the typed datasets as targets, open for additions", async () => {
    getMock.mockResolvedValue({
      data: [
        { id: 1, short_name: "GSE2018" },
        { id: 93656, short_name: "GSE345407" },
      ],
    });
    postMock.mockResolvedValue({ id: 999, type: "SCREENING", targets: [] });
    const onCreated = mount();

    fireEvent.change(instructionBox(), { target: { value: "Screen these. Mouse only." } });
    fireEvent.change(datasetsBox(), { target: { value: "GSE2018\nGSE345407" } });
    fireEvent.click(createButton());

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    const [path, body] = postMock.mock.calls[0];
    expect(path).toBe("/rest/v2/tickets");
    expect(body).toEqual({
      type: "SCREENING",
      title: "Screen these.",
      body: "Screen these. Mouse only.",
      acceptsTargets: true,
      targets: [
        { targetType: "EXPRESSION_EXPERIMENT", targetId: 1 },
        { targetType: "EXPRESSION_EXPERIMENT", targetId: 93656 },
      ],
    });
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
  });

  it("refuses to create when a dataset is not in Gemma, and names it", async () => {
    getMock.mockResolvedValue({ data: [{ id: 1, short_name: "GSE2018" }] });
    mount();

    fireEvent.change(instructionBox(), { target: { value: "x" } });
    fireEvent.change(datasetsBox(), { target: { value: "GSE2018, GSE0000" } });
    fireEvent.click(createButton());

    expect(await screen.findByText(/Not found in Gemma: GSE0000/)).toBeTruthy();
    expect(postMock).not.toHaveBeenCalled();
  });

  it("creates with no datasets (they can be added later) and still opens it for additions", async () => {
    postMock.mockResolvedValue({ id: 5, type: "SCREENING", targets: [] });
    mount();

    fireEvent.change(instructionBox(), { target: { value: "x" } });
    fireEvent.click(createButton());

    await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
    expect(getMock).not.toHaveBeenCalled();
    expect(postMock.mock.calls[0][1]).toMatchObject({
      targets: [],
      acceptsTargets: true,
    });
  });
});
