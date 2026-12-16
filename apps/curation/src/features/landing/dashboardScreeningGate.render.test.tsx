/**
 * @vitest-environment jsdom
 *
 * "+ New screening ticket" — the create gate.
 *
 * Greyed 2026-08-27 when the form could only mint an instruction with
 * empty `targets` and nothing turned that into candidates. Re-enabled
 * 2026-12-16: the form now takes the datasets itself and opens the
 * ticket for additions (see `CreateScreeningTicketModal`).
 *
 * 🛑 The gate stays ONE const. If it is turned off again the button must
 * grey (not vanish) and say why: a curator who cannot see the
 * affordance cannot tell "not built yet" from "I lack the permission"
 * or "it moved".
 *
 * The `ml-auto` hand-off between this button and the import one is
 * pinned by `dashboardImportGate` and is unaffected.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { CuratorDashboard } from "./CuratorDashboard";
import {
  SCREENING_TICKET_CREATE_ENABLED,
  SCREENING_TICKET_DISABLED_TITLE,
} from "@/features/tickets/CreateScreeningTicketModal";

// Same shim as dashboardImportGate: this jsdom has no localStorage and
// the dashboard mounts the theme menu, which reads it.
if (!window.localStorage) {
  const store = new Map<string, string>();
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size;
      },
    },
  });
}

vi.mock("@/api/datasets", async (orig) => {
  const actual = await orig<typeof import("@/api/datasets")>();
  return {
    ...actual,
    useDatasets: () => ({ data: [], isLoading: false, isError: false }),
  };
});

vi.mock("@/api/tickets", async (orig) => {
  const actual = await orig<typeof import("@/api/tickets")>();
  return {
    ...actual,
    useTickets: () => ({ data: [], isLoading: false, isFetching: false }),
  };
});

function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CuratorDashboard reviewer="local-curator" onSelect={vi.fn()} />
    </QueryClientProvider>,
  );
}

const screeningButton = () =>
  screen.getByRole("button", { name: /new screening ticket/i });

describe("dashboard — screening-ticket create gate", () => {
  beforeEach(() => open());
  afterEach(cleanup);

  it("shows the button", () => {
    expect(screeningButton()).toBeTruthy();
  });

  it("is enabled — students start their own screens from here", () => {
    expect(SCREENING_TICKET_CREATE_ENABLED).toBe(true);
    expect((screeningButton() as HTMLButtonElement).disabled).toBe(false);
    expect(screeningButton().getAttribute("title")).not.toBe(
      SCREENING_TICKET_DISABLED_TITLE,
    );
  });

  it("opens the create modal when clicked", () => {
    fireEvent.click(screeningButton());
    // Match the modal's HEADING, not its text — the button's own label
    // is "+ New screening ticket" and a text query matches that instead.
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: /new screening ticket/i }),
    ).toBeTruthy();
  });

  it("keeps the gate a single const, not a hardcoded value", () => {
    expect((screeningButton() as HTMLButtonElement).disabled).toBe(
      !SCREENING_TICKET_CREATE_ENABLED,
    );
  });
});
