import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen as rtl } from "@testing-library/react";
import "../i18n";
import { HitsTable } from "./HitsTable";
import type { ScreenHit } from "../api";

const hits: ScreenHit[] = [
  {
    id: "a",
    caption: "Vladimir Putin",
    schema: "Person",
    score: 0.95,
    match: true,
    datasets: ["us_ofac_sdn", "eu_fsf", "un_ga"],
    topics: ["sanction", "role.pep"],
  },
  {
    id: "b",
    caption: "Demo Watchlist Person",
    schema: "Person",
    score: 1,
    match: true,
    datasets: ["demo_local_blacklist"],
    topics: ["sanction"],
  },
];

describe("HitsTable", () => {
  it("renders captions, score %, and dataset/topic badges", () => {
    render(<HitsTable hits={hits} />);
    expect(rtl.getByText("Vladimir Putin")).toBeInTheDocument();
    expect(rtl.getByText("95%")).toBeInTheDocument();
    expect(rtl.getByText("100%")).toBeInTheDocument();
    // Dataset codes render as context-bearing ListBadges (#308): humanized title
    // when no list metadata is loaded (no endpoint mocked here → empty cache).
    expect(rtl.getByText("Us Ofac Sdn")).toBeInTheDocument();
    expect(rtl.getByText("Demo Local Blacklist")).toBeInTheDocument();
  });

  it("renders topics as readable labels, not raw codes", () => {
    render(<HitsTable hits={hits} />);
    expect(rtl.getAllByText("Sanctioned").length).toBe(2);
    expect(rtl.getByText("PEP")).toBeInTheDocument();
    expect(rtl.queryByText("role.pep")).not.toBeInTheDocument();
  });

  it("shows DOB · nationality per row so same-name candidates are scannable (#362)", () => {
    const withProps: ScreenHit[] = [
      {
        id: "p1",
        caption: "Mohammed Khan",
        schema: "Person",
        score: 0.8,
        match: false,
        datasets: ["x"],
        topics: [],
        properties: { birthDate: ["1975-04-12"], nationality: ["pk"] },
      },
      {
        id: "p2",
        caption: "Mohammed Khan",
        schema: "Person",
        score: 0.79,
        match: false,
        datasets: ["x"],
        topics: [],
        properties: { birthDate: ["1988"] }, // nationality absent → DOB only
      },
      {
        id: "p3",
        caption: "No Props Co",
        schema: "Company",
        score: 0.5,
        match: false,
        datasets: ["x"],
        topics: [],
      },
    ];
    render(<HitsTable hits={withProps} />);
    expect(rtl.getByText("1975-04-12 · PK")).toBeInTheDocument(); // DOB + upper nationality
    expect(rtl.getByText("1988")).toBeInTheDocument(); // DOB alone when nationality missing
    // A hit with no properties renders no sub-line (nothing to disambiguate on).
    expect(rtl.queryByText(/·/)).toBeTruthy(); // the first row's separator exists
  });

  it("collapses overflow datasets into a +N more label", () => {
    const many: ScreenHit[] = [
      {
        id: "c",
        caption: "Many Lists",
        schema: "Person",
        score: 0.8,
        match: false,
        datasets: ["d1", "d2", "d3", "d4", "d5"],
        topics: [],
      },
    ];
    render(<HitsTable hits={many} />);
    expect(rtl.getByText(/\+2 more/)).toBeInTheDocument();
  });

  it("wraps the table in a bounded TableScroll so the header pins inside the card (#206)", () => {
    const { container } = render(<HitsTable hits={hits} />);
    const table = container.querySelector("table.tbl");
    expect(table).not.toBeNull();
    // The shared TableScroll wrapper scopes sticky headers to .tbl-wrap.
    expect(table?.closest(".tbl-wrap")).not.toBeNull();
  });

  it("clicking the dataset '+N more' expander does NOT select the row (#309)", () => {
    // Row #a has 3 datasets; the dataset column caps at max=3, so make a hit with
    // >3 datasets to surface the '+N more' expander, and wire onSelect (which makes
    // each row clickable via clickableRowProps).
    const many: ScreenHit[] = [
      {
        id: "a",
        caption: "Many Lists",
        schema: "Person",
        score: 0.8,
        match: false,
        datasets: ["us_ofac_sdn", "eu_fsf", "un_ga", "gb_fcdo_sanctions", "ca_dfatd"],
        topics: [],
      },
    ];
    const onSelect = vi.fn();
    render(<HitsTable hits={many} onSelect={onSelect} />);
    const more = rtl.getByText(/\+2 more/);
    fireEvent.click(more);
    // The expander toggled (a previously-hidden code is now visible) …
    expect(rtl.getByText("Gb Fcdo Sanctions")).toBeInTheDocument();
    // … but the row's onSelect was NOT fired by the expander click.
    expect(onSelect).not.toHaveBeenCalled();
  });
});
