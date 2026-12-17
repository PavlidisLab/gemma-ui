/**
 * @vitest-environment jsdom
 *
 * "New screening ticket": describe the studies, an agent finds them.
 *
 * Pinned at the wire (remote mode):
 *  - the criteria + comment travel in the ticket PAYLOAD
 *    (`kind: "screening_request"`, payloadSchemaVersion 2), because Gemma
 *    only takes a payload at create and the agents' runner reads it there;
 *  - the ticket is open for additions (`acceptsTargets: true`), or the agent
 *    could not add the studies it finds;
 *  - the search is kicked at once after create;
 *  - the cost estimate appears once the criteria are valid, says when the
 *    request will be held for approval, and is not asked for while the
 *    criteria are incomplete;
 *  - PR #27's datasets box still turns accessions into targets and refuses
 *    what Gemma does not have.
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
  groundOrganismPart,
  parseDatasetRefs,
  resolveDatasetRefs,
} from "./CreateScreeningTicketModal";

const OPTIONS = {
  topics: ["brain", "scbrain", "tfperturb"],
  topics_error: null,
  organisms: ["human", "mouse", "rat"],
  data_types: ["bulk_rnaseq", "single_cell"],
  default_min_samples: 4,
  max_studies: 50,
  max_window_days: 366,
  cap_usd: 10,
  paul_threshold_usd: 1000,
  placeholder_target: { target_type: "GEO_SCRAPE_WATERMARK", target_id: 1 },
};

const ESTIMATE = {
  n_wanted: 5,
  candidates_expected: 20,
  candidates_max: 40,
  usd_per_candidate: 0.002,
  usd_expected: 0.04,
  usd_max: 0.08,
  include_rate: 0.25,
  basis: "prior",
  cap_usd: 10,
  over_cap: false,
  needs_paul: false,
  approvers: ["amaximo"],
  n_runs: 0,
  note: "no request has run yet",
};

function routeGets(datasets: unknown = { data: [] }) {
  getMock.mockImplementation(async (path: string) => {
    if (path.startsWith("/screening-requests/options")) return OPTIONS;
    if (path.startsWith("/rest/v2/datasets/")) return datasets;
    return [];
  });
}

function routePosts(estimate: unknown = ESTIMATE) {
  postMock.mockImplementation(async (path: string) => {
    if (path === "/screening-requests/estimate") return estimate;
    if (path === "/rest/v2/tickets") return { id: 321, type: "SCREENING", targets: [] };
    if (path.endsWith("/kick")) return { started: true };
    throw new Error(`unexpected POST ${path}`);
  });
}

function mount(onCreated = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CreateScreeningTicketModal
        open
        onClose={vi.fn()}
        onCreated={onCreated}
        requester="student1"
      />
    </QueryClientProvider>,
  );
  return onCreated;
}

const createButton = () => screen.getByRole("button", { name: /create and search/i });
const posts = (path: string) => postMock.mock.calls.filter((c) => c[0] === path);

describe("parseDatasetRefs / resolveDatasetRefs (kept from PR #27)", () => {
  it("splits and dedupes", () => {
    expect(parseDatasetRefs(" GSE1, gse1;GSE2\n\n 93656\tGSE2 ")).toEqual([
      "GSE1",
      "GSE2",
      "93656",
    ]);
  });
  it("resolves in one call and reports what Gemma omitted", async () => {
    const get = vi.fn().mockResolvedValue({ data: [{ id: 1, short_name: "GSE2018" }] });
    expect(await resolveDatasetRefs(["gse2018", "NOPE"], get)).toEqual({
      ids: [1],
      missing: ["NOPE"],
    });
  });
});

describe("groundOrganismPart", () => {
  it("takes the UBERON hit with exactly that label, else sends the label alone", () => {
    const hits = [
      { label: "brain ventricle", uri: "http://purl.obolibrary.org/obo/UBERON_0004086" },
      { label: "Brain", uri: "http://purl.obolibrary.org/obo/UBERON_0000955" },
      { label: "brain", uri: "http://www.ebi.ac.uk/efo/EFO_0000302" },
    ];
    expect(groundOrganismPart("brain", hits)).toEqual({
      label: "brain",
      uri: "http://purl.obolibrary.org/obo/UBERON_0000955",
    });
    expect(groundOrganismPart("brain", [])).toEqual({ label: "brain", uri: null });
  });
});

describe("CreateScreeningTicketModal — screening request", () => {
  beforeEach(() => {
    getMock.mockReset();
    postMock.mockReset();
    routeGets();
    routePosts();
  });
  afterEach(cleanup);

  it("offers the topics the agents' service read from Gemma", async () => {
    mount();
    expect(await screen.findByRole("button", { name: "scbrain" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "brain" })).toBeTruthy();
  });

  it("'Any topic' is on until a topic is picked, and clears the picks", async () => {
    mount();
    const any = await screen.findByRole("button", { name: "Any topic" });
    expect(any.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "scbrain" }));
    expect(any.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(any);
    expect(any.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "scbrain" }).getAttribute("aria-pressed")).toBe("false");
  });

  it("shows the cost estimate once the criteria are valid", async () => {
    mount();
    const box = await screen.findByTestId("screening-estimate", {}, { timeout: 3000 });
    expect(box.textContent).toMatch(/about \$0\.04/);
    expect(box.textContent).toMatch(/at most \$0\.08/);
    expect(box.textContent).toMatch(/about 20 candidates/);
    expect(box.textContent).toMatch(/\$0\.002 each/);
    expect(box.textContent).not.toMatch(/approve/);
  });

  it("says the ticket will wait for approval when over the cap", async () => {
    routePosts({ ...ESTIMATE, usd_expected: 6, usd_max: 12, over_cap: true });
    mount();
    const box = await screen.findByTestId("screening-estimate", {}, { timeout: 3000 });
    expect(box.textContent).toMatch(/Over the \$10 per-request cap/);
    expect(box.textContent).toMatch(/amaximo/);
  });

  it("says Paul must approve over $1,000", async () => {
    routePosts({ ...ESTIMATE, usd_max: 1500, over_cap: true, needs_paul: true });
    mount();
    const box = await screen.findByTestId("screening-estimate", {}, { timeout: 3000 });
    expect(box.textContent).toMatch(/Paul's approval/);
  });

  it("does not ask for an estimate or create while the criteria are incomplete", async () => {
    mount();
    // The defaults are valid, so one estimate is fetched at open; none after.
    await screen.findByTestId("screening-estimate", {}, { timeout: 3000 });
    const before = posts("/screening-requests/estimate").length;
    for (const o of ["Human", "Mouse", "Rat"]) {
      fireEvent.click(screen.getByRole("button", { name: o }));
    }
    expect(await screen.findByText("Pick at least one organism.")).toBeTruthy();
    expect((createButton() as HTMLButtonElement).disabled).toBe(true);
    await new Promise((r) => setTimeout(r, 600));
    expect(posts("/screening-requests/estimate")).toHaveLength(before);
  });

  it("🛑 creates the ticket with the request in its payload, open for additions, then kicks the search", async () => {
    const onCreated = mount();
    await screen.findByRole("button", { name: "brain" });
    fireEvent.click(screen.getByRole("button", { name: "brain" }));       // topic
    fireEvent.click(screen.getByRole("button", { name: "Human" }));       // off
    fireEvent.click(screen.getByRole("button", { name: "Rat" }));         // off
    fireEvent.click(screen.getByRole("button", { name: "Single-cell / nucleus" })); // off
    fireEvent.change(screen.getByLabelText("Number of studies wanted"), {
      target: { value: "5" },
    });
    fireEvent.change(screen.getByLabelText("Released from"), {
      target: { value: "2026-11-16" },
    });
    fireEvent.change(screen.getByLabelText("Released to"), {
      target: { value: "2026-12-16" },
    });
    fireEvent.change(screen.getByPlaceholderText(/plain English/), {
      target: { value: "knockout studies only" },
    });
    fireEvent.click(createButton());

    await waitFor(() => expect(posts("/rest/v2/tickets")).toHaveLength(1));
    const body = posts("/rest/v2/tickets")[0][1] as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "SCREENING",
      acceptsTargets: true,
      // Gemma refuses an empty ticket: the service's placeholder, removed
      // by the runner once the studies are added.
      targets: [{ targetType: "GEO_SCRAPE_WATERMARK", targetId: 1 }],
      payloadSchemaVersion: 2,
    });
    expect(body.title).toMatch(/Find 5 mouse bulk studies \(2026-11-16 to 2026-12-16\)/);
    expect(body.body).toMatch(/knockout studies only/);
    expect(JSON.parse(body.payload as string)).toEqual({
      kind: "screening_request",
      criteria: {
        topics: ["brain"],
        organism_part: null,
        organisms: ["mouse"],
        data_types: ["bulk_rnaseq"],
        released_from: "2026-11-16",
        released_to: "2026-12-16",
        min_samples: 4,
        max_samples: null,
        n_wanted: 5,
        skip_existing: true,
      },
      comment: "knockout studies only",
      requested_by: "student1",
      accessions: [],
    });
    await waitFor(() => expect(posts("/screening-requests/321/kick")).toHaveLength(1));
    await waitFor(() => expect(onCreated).toHaveBeenCalled());
  });

  it("refuses to create an empty ticket when no placeholder is available, and says why", async () => {
    getMock.mockImplementation(async (path: string) =>
      path.startsWith("/screening-requests/options")
        ? { ...OPTIONS, placeholder_target: null }
        : [],
    );
    mount();
    await screen.findByRole("button", { name: "brain" });
    fireEvent.click(createButton());
    expect(await screen.findByText(/needs at least one target/)).toBeTruthy();
    expect(posts("/rest/v2/tickets")).toHaveLength(0);
  });

  it("still refuses a typed dataset Gemma does not have, and names it", async () => {
    routeGets({ data: [{ id: 1, short_name: "GSE2018" }] });
    mount();
    fireEvent.click(screen.getByText(/Optional: specific datasets/));
    fireEvent.change(screen.getByPlaceholderText(/GSE123456/), {
      target: { value: "GSE2018, GSE0000" },
    });
    fireEvent.click(createButton());
    expect(await screen.findByText(/Not found in Gemma: GSE0000/)).toBeTruthy();
    expect(posts("/rest/v2/tickets")).toHaveLength(0);
  });
});
