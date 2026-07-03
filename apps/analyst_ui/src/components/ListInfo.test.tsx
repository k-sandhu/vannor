import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl, waitFor, within } from "@testing-library/react";

// Mock the single api call the metadata cache uses. Each test sets the resolved
// value (or makes it reject) so we exercise loaded / unknown / unavailable paths
// WITHOUT depending on the sister endpoint (#307) being merged.
const listSanctionsLists = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ listSanctionsLists }));

import "../i18n";
import { ListBadge, ListBadges } from "./ListInfo";
import { __resetListMetaCache } from "../lib/listMeta";
import type { ListInfo, ListsResponse } from "../api";

const OFAC: ListInfo = {
  name: "us_ofac_sdn",
  title: "OFAC SDN",
  category: "sanctions",
  entityCount: 12345,
  lastExport: 1700000000000,
  sourceUrl: "https://sanctionslist.ofac.treas.gov/",
  description: "US Treasury Specially Designated Nationals.",
  meaning:
    "Inclusion means a US-jurisdiction asset freeze + transaction prohibition; treat as a true sanctions match requiring escalation.",
  authority: "US Department of the Treasury (OFAC)",
};

const PEP: ListInfo = {
  name: "everypolitician",
  title: "EveryPolitician",
  category: "pep",
  description: "Aggregated register of politically exposed persons.",
  meaning: "Politically exposed — apply enhanced due diligence.",
  authority: "OpenSanctions",
};

/** The #307/#310 endpoint shape: rows wrapped in a `ListsResponse` object
 *  ({ lists, total, coverageVerified }) — NOT a bare array. */
const RESPONSE: ListsResponse = {
  lists: [OFAC, PEP],
  total: 2,
  coverageVerified: true,
};

beforeEach(() => {
  __resetListMetaCache();
  listSanctionsLists.mockReset();
  listSanctionsLists.mockResolvedValue(RESPONSE);
});

afterEach(() => {
  __resetListMetaCache();
});

describe("ListBadge", () => {
  it("renders the human title (not the raw code) once metadata loads", async () => {
    render(<ListBadge code="us_ofac_sdn" />);
    // Async: the cache resolves after mount.
    expect(await rtl.findByText("OFAC SDN")).toBeInTheDocument();
    expect(rtl.queryByText("us_ofac_sdn")).not.toBeInTheDocument();
  });

  it("applies the category tone (sanctions → red, PEP → amber)", async () => {
    render(
      <>
        <ListBadge code="us_ofac_sdn" />
        <ListBadge code="everypolitician" />
      </>,
    );
    const sanctionsChip = await rtl.findByText("OFAC SDN");
    expect(sanctionsChip.className).toContain("red");
    const pepChip = await rtl.findByText("EveryPolitician");
    expect(pepChip.className).toContain("amber");
  });

  it("opens a popover with the title, meaning, authority and source link", async () => {
    render(<ListBadge code="us_ofac_sdn" />);
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.click(chip);

    const pop = await rtl.findByTestId("listinfo-popover");
    // What being ON the list MEANS for AML — the point of the feature.
    expect(within(pop).getByText(/asset freeze/i)).toBeInTheDocument();
    expect(within(pop).getByText(/escalation/i)).toBeInTheDocument();
    // Authority + description.
    expect(within(pop).getByText(OFAC.authority as string)).toBeInTheDocument();
    expect(within(pop).getByText(/Specially Designated/)).toBeInTheDocument();
    // Source link points at the real list source, new tab.
    const link = within(pop).getByRole("link");
    expect(link).toHaveAttribute("href", OFAC.sourceUrl);
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("opens the popover on hover/focus too, and closes on Escape", async () => {
    render(<ListBadge code="us_ofac_sdn" />);
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.mouseEnter(chip.parentElement as HTMLElement);
    expect(await rtl.findByTestId("listinfo-popover")).toBeInTheDocument();
    fireEvent.keyDown(chip, { key: "Escape" });
    await waitFor(() =>
      expect(rtl.queryByTestId("listinfo-popover")).not.toBeInTheDocument(),
    );
  });

  it("renders the popover through a portal OUTSIDE the chip's clipped container (#309)", async () => {
    // Simulate the HitsTable surface: the chip sits inside an overflow:hidden card
    // and an overflow:auto scroll wrapper. A non-portaled absolute popover would be
    // clipped by these; the portal must escape them by living on <body> instead.
    const { container } = render(
      <div className="card" style={{ overflow: "hidden" }}>
        <div className="tbl-wrap" style={{ overflow: "auto" }}>
          <ListBadge code="us_ofac_sdn" />
        </div>
      </div>,
    );
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.click(chip);
    const pop = await rtl.findByTestId("listinfo-popover");
    // The panel is NOT a descendant of the clipped subtree the component rendered…
    expect(container.contains(pop)).toBe(false);
    expect(pop.closest(".tbl-wrap")).toBeNull();
    expect(pop.closest(".card")).toBeNull();
    // …it is portaled to document.body, so no overflow ancestor can clip it.
    expect(document.body.contains(pop)).toBe(true);
  });

  it("is a focus-managed disclosure, not an ARIA tooltip with interactive children (#309)", async () => {
    // ARIA tooltips must not contain interactive descendants; this panel has a
    // 'View source' link, so it must use a non-tooltip role.
    render(<ListBadge code="us_ofac_sdn" />);
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.click(chip);
    const pop = await rtl.findByTestId("listinfo-popover");
    expect(pop).toHaveAttribute("role", "dialog");
    expect(pop.getAttribute("role")).not.toBe("tooltip");
    // The trigger advertises a popup it controls (focus-managed, not hover-tip).
    expect(chip).toHaveAttribute("aria-haspopup", "dialog");
    expect(chip).toHaveAttribute("aria-controls", pop.id);
  });

  it("stays open while focus moves from the chip INTO the panel's link (#309)", async () => {
    // A keyboard user tabbing toward 'View source' must not dismiss the panel.
    render(<ListBadge code="us_ofac_sdn" />);
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.focus(chip);
    const pop = await rtl.findByTestId("listinfo-popover");
    const link = within(pop).getByRole("link");
    // Blur the chip with the link as the next focus target (focus moving INTO the
    // panel) — the panel must remain open.
    fireEvent.blur(chip, { relatedTarget: link });
    // Give the leave-timer a chance to (wrongly) fire; it must not.
    await new Promise((res) => setTimeout(res, 180));
    expect(rtl.getByTestId("listinfo-popover")).toBeInTheDocument();
    // Escape from inside the panel closes it.
    fireEvent.keyDown(pop, { key: "Escape" });
    await waitFor(() =>
      expect(rtl.queryByTestId("listinfo-popover")).not.toBeInTheDocument(),
    );
  });

  it("closes when focus leaves both the chip and the panel (#309)", async () => {
    render(
      <>
        <ListBadge code="us_ofac_sdn" />
        <button type="button">outside</button>
      </>,
    );
    const chip = await rtl.findByText("OFAC SDN");
    fireEvent.focus(chip);
    await rtl.findByTestId("listinfo-popover");
    const outside = rtl.getByText("outside");
    // Focus jumps to an element outside both chip and panel → close.
    fireEvent.blur(chip, { relatedTarget: outside });
    await waitFor(() =>
      expect(rtl.queryByTestId("listinfo-popover")).not.toBeInTheDocument(),
    );
  });

  it("falls back to a humanized name + category-default meaning for an unknown list", async () => {
    render(<ListBadge code="us_ofac_sdn_unlisted" />);
    // Heuristic categorises an "ofac/sdn" code as sanctions even without metadata.
    const chip = await rtl.findByText("Us Ofac Sdn Unlisted");
    expect(chip.className).toContain("red");
    fireEvent.click(chip);
    const pop = await rtl.findByTestId("listinfo-popover");
    // The sanctions category-default blurb, since the code is unknown.
    expect(within(pop).getByText(/requiring escalation/i)).toBeInTheDocument();
    // And an explicit "details not available" note.
    expect(within(pop).getByText(/not available/i)).toBeInTheDocument();
  });

  it("degrades to a humanized name when the endpoint is unavailable (403/503)", async () => {
    listSanctionsLists.mockRejectedValue(new Error("Gateway 403: forbidden"));
    render(<ListBadge code="gb_fcdo_sanctions" />);
    // No metadata → humanized code, no throw.
    expect(await rtl.findByText("Gb Fcdo Sanctions")).toBeInTheDocument();
  });
});

describe("ListBadges (capped row)", () => {
  it("fetches the metadata endpoint only ONCE for a row of chips", async () => {
    render(<ListBadges codes={["us_ofac_sdn", "everypolitician"]} max={8} />);
    await rtl.findByText("OFAC SDN");
    await rtl.findByText("EveryPolitician");
    expect(listSanctionsLists).toHaveBeenCalledTimes(1);
  });

  it("caps the row and expands with +N more", async () => {
    render(<ListBadges codes={["a", "b", "c", "d", "e"]} max={3} />);
    const more = await rtl.findByText(/\+2 more/);
    fireEvent.click(more);
    // After expanding, the 5th humanized code is shown.
    expect(rtl.getByText("E")).toBeInTheDocument();
  });

  it("renders a dash for an empty code list", () => {
    render(<ListBadges codes={[]} />);
    expect(rtl.getByText("—")).toBeInTheDocument();
  });

  it("the +N more expander stops propagation so it doesn't select an enclosing row (#309)", async () => {
    // Mimic a HitsTable selectable row: an onClick on a wrapping element that the
    // expander click must NOT bubble to.
    const onRowClick = vi.fn();
    render(
      <div onClick={onRowClick} data-testid="row">
        <ListBadges codes={["a", "b", "c", "d", "e"]} max={3} />
      </div>,
    );
    const more = await rtl.findByText(/\+2 more/);
    fireEvent.click(more);
    // Expander toggled (5th code now shown) …
    expect(rtl.getByText("E")).toBeInTheDocument();
    // … but the enclosing row's click handler did NOT fire.
    expect(onRowClick).not.toHaveBeenCalled();
  });
});
