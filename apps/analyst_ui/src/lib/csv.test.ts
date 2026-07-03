import { afterEach, describe, expect, it, vi } from "vitest";
import { download, parseSubjectList, toCSV, validateSubjectList } from "./csv";

describe("toCSV", () => {
  it("renders headers + rows and quotes fields containing delimiters", () => {
    const csv = toCSV(
      [
        { name: "Plain", note: "no comma" },
        { name: "Has, comma", note: 'has "quote"' },
      ],
      [
        { key: "name", header: "Name" },
        { key: "note", header: "Note" },
      ],
    );
    const lines = csv.split("\n");
    expect(lines[0]).toBe("Name,Note");
    expect(lines[1]).toBe("Plain,no comma");
    expect(lines[2]).toBe('"Has, comma","has ""quote"""');
  });

  it.each([
    ["equals", "=SUM(1,1)"],
    ["plus", "+441234567890"],
    ["minus", "-10"],
    ["at", "@lookup"],
    ["tab", "\tTabbed"],
    ["carriage return", "\rReturn"],
  ])("sanitizes leading %s formula trigger", (_label, value) => {
    const csv = toCSV([{ value }], [{ key: "value", header: "Value" }]);
    expect(csv.split("\n")[1]).toBe(`"'${value}"`);
  });

  it("passes real numbers through verbatim so negative amounts stay numeric in Excel", () => {
    // A number is never a formula-injection vector; quote-prefixing `-1234.5`
    // would export it as text (issue #361).
    const csv = toCSV(
      [{ amount: -1234.5, count: 7 }],
      [
        { key: "amount", header: "Amount" },
        { key: "count", header: "Count" },
      ],
    );
    expect(csv.split("\n")[1]).toBe("-1234.5,7");
  });
});

describe("download", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("prefixes exports with a UTF-8 BOM so Excel decodes Arabic correctly", async () => {
    let captured: Blob | null = null;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: (b: Blob) => {
        captured = b;
        return "blob:test";
      },
      revokeObjectURL: () => {},
    });
    // Keep jsdom from attempting a real navigation on the anchor click.
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    download("evidence.csv", "الاسم,الدولة\nمثال,بلد مثال\n");
    click.mockRestore();
    expect(captured).not.toBeNull();
    // Assert the raw leading bytes: readAsText would silently CONSUME the BOM
    // while decoding, so only the byte view proves it is on the wire.
    const buf = await new Promise<ArrayBuffer>((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(fr.result as ArrayBuffer);
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(captured!);
    });
    const bytes = new Uint8Array(buf);
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM
    // And the Arabic payload follows intact.
    const text = new TextDecoder("utf-8").decode(bytes);
    expect(text).toContain("الاسم");
  });
});

describe("parseSubjectList", () => {
  it("parses one subject per line with optional dob/nationality columns", () => {
    const rows = parseSubjectList("Vladimir Putin\nDemo Watchlist, 1975, us\n\n  ");
    expect(rows).toEqual([
      { name: "Vladimir Putin", birth_date: undefined, nationality: undefined },
      { name: "Demo Watchlist", birth_date: "1975", nationality: "us" },
    ]);
  });

  it("skips a leading header row", () => {
    const rows = parseSubjectList("name, dob, nationality\nJohn Doe");
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("John Doe");
  });
});

describe("validateSubjectList", () => {
  it("keeps original line numbers and flags per-row problems", () => {
    const rows = validateSubjectList(
      "Jane Doe, 1980-01-01, us\n\n, 1990\nBob Smith, 13-05-1990\nAli Hassan, 1975, United States",
      50,
    );
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({ line: 1, name: "Jane Doe", birth_date: "1980-01-01", nationality: "us", problems: [] });
    // Blank line 2 is skipped; line numbers still point into the pasted text.
    expect(rows[1]).toMatchObject({ line: 3, name: "", problems: ["missingName"] });
    expect(rows[2]).toMatchObject({ line: 4, name: "Bob Smith", problems: ["badDob"] });
    expect(rows[3]).toMatchObject({ line: 5, name: "Ali Hassan", problems: ["badNationality"] });
  });

  it("accepts year-only dates and 2-3 letter nationality codes", () => {
    const rows = validateSubjectList("A, 1975, us\nB, 1975-10, IRQ\nC, 1975-10-07", 50);
    expect(rows.every((r) => r.problems.length === 0)).toBe(true);
  });

  it("skips a leading header row like parseSubjectList does", () => {
    const rows = validateSubjectList("name, dob, nationality\nJohn Doe", 50);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe("John Doe");
  });

  it("flags clean rows beyond the max as overLimit without hiding them", () => {
    const rows = validateSubjectList("A\nB\nC", 2);
    expect(rows.map((r) => r.problems)).toEqual([[], [], ["overLimit"]]);
  });

  it("does not count problem rows against the runnable cap", () => {
    const rows = validateSubjectList(", 1990\nA\nB", 2);
    // The malformed first row is not runnable, so A and B both fit the cap.
    expect(rows.map((r) => r.problems)).toEqual([["missingName"], [], []]);
  });
});
