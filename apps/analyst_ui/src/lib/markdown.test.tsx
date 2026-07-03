import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { renderMarkdown, type Linkify } from "./markdown";

/** Render to a container so we can assert on the produced DOM. */
function md(src: string, linkify?: Linkify) {
  const { container } = render(<>{renderMarkdown(src, linkify)}</>);
  return container;
}

describe("renderMarkdown — blocks", () => {
  it("renders a plain paragraph", () => {
    const c = md("Hello there.");
    const p = c.querySelector("p.md-p");
    expect(p?.textContent).toBe("Hello there.");
  });

  it("renders ATX headings, offset one level so they don't dominate the bubble", () => {
    const c = md("# Title\n\n## Section");
    // '#' → h2, '##' → h3 (headings are demoted one step under the chat bubble).
    expect(c.querySelector("h2.md-h1")?.textContent).toBe("Title");
    expect(c.querySelector("h3.md-h2")?.textContent).toBe("Section");
  });

  it("renders an unordered list", () => {
    const c = md("- one\n- two\n- three");
    const items = c.querySelectorAll("ul.md-ul > li");
    expect([...items].map((li) => li.textContent)).toEqual(["one", "two", "three"]);
  });

  it("renders an ordered list and keeps a non-1 start", () => {
    const c = md("3. third\n4. fourth");
    const ol = c.querySelector("ol.md-ol");
    expect(ol?.getAttribute("start")).toBe("3");
    expect(ol?.querySelectorAll("li").length).toBe(2);
  });

  it("nests a sub-list under its parent item", () => {
    const c = md("- parent\n  - child\n  - child2");
    const top = c.querySelectorAll(":scope > div > ul > li");
    expect(top.length).toBe(1);
    const nested = c.querySelector("ul > li > ul.md-ul");
    expect(nested?.querySelectorAll("li").length).toBe(2);
  });

  it("renders fenced code as a literal block (no inline parsing inside)", () => {
    const c = md("```python\nx = a ** b  # **not bold**\n```");
    const code = c.querySelector("pre.md-pre > code");
    expect(code?.className).toContain("lang-python");
    expect(code?.textContent).toBe("x = a ** b  # **not bold**");
    expect(code?.querySelector("strong")).toBeNull();
  });

  it("renders a blockquote with inner markdown", () => {
    const c = md("> note **bold**");
    const q = c.querySelector("blockquote.md-quote");
    expect(q?.querySelector("strong")?.textContent).toBe("bold");
  });

  it("renders a thematic break", () => {
    const c = md("above\n\n---\n\nbelow");
    expect(c.querySelector("hr.md-hr")).not.toBeNull();
  });

  it("renders a GFM table with alignment", () => {
    const c = md("| Name | Score |\n| :--- | ---: |\n| Ivan | 92 |\n| Mara | 7 |");
    const table = c.querySelector("table.md-table");
    expect(table).not.toBeNull();
    const headers = [...(table?.querySelectorAll("th") ?? [])].map((th) => th.textContent);
    expect(headers).toEqual(["Name", "Score"]);
    const firstRow = [...(table?.querySelectorAll("tbody tr")[0].querySelectorAll("td") ?? [])];
    expect(firstRow.map((td) => td.textContent)).toEqual(["Ivan", "92"]);
    // Right-aligned score column from the `---:` delimiter.
    expect((firstRow[1] as HTMLElement).style.textAlign).toBe("right");
  });

  it("keeps soft line breaks inside a paragraph", () => {
    const c = md("line one\nline two");
    const p = c.querySelector("p.md-p");
    expect(p?.querySelector("br")).not.toBeNull();
    expect(p?.textContent).toBe("line oneline two");
  });
});

describe("renderMarkdown — inline", () => {
  it("renders bold, italic, bold+italic and strikethrough", () => {
    const c = md("a **b** _c_ ***d*** ~~e~~");
    expect(c.querySelector("strong")?.textContent).toBe("b");
    expect(c.querySelector("em")?.textContent).toBe("c");
    expect(c.querySelector("strong em")?.textContent).toBe("d");
    expect(c.querySelector("del")?.textContent).toBe("e");
  });

  it("renders inline code without further parsing", () => {
    const c = md("call `screen_subject(name)` now");
    const code = c.querySelector("code.md-code");
    expect(code?.textContent).toBe("screen_subject(name)");
  });

  it("does not italicise inside snake_case identifiers", () => {
    const c = md("the customer_id_field value");
    expect(c.querySelector("em")).toBeNull();
    expect(c.textContent).toBe("the customer_id_field value");
  });

  it("renders a safe link as an external anchor", () => {
    const c = md("see [OpenSanctions](https://opensanctions.org)");
    const a = c.querySelector("a.md-link") as HTMLAnchorElement;
    expect(a.getAttribute("href")).toBe("https://opensanctions.org");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
    expect(a.textContent).toBe("OpenSanctions");
  });

  it("refuses a javascript: link, keeping the text but dropping the href", () => {
    const c = md("[click](javascript:alert(1))");
    expect(c.querySelector("a")).toBeNull();
    expect(c.textContent).toBe("click");
  });
});

describe("renderMarkdown — linkify integration & safety", () => {
  it("passes plain-text runs (including those inside emphasis) to linkify", () => {
    const seen: string[] = [];
    const linkify: Linkify = (text) => {
      seen.push(text);
      return text;
    };
    md("See **CASE-1** now", linkify);
    // The bold word and the surrounding prose are both linkified.
    expect(seen).toContain("CASE-1");
    expect(seen.join("")).toContain("See ");
  });

  it("does not linkify inside code spans or fenced code", () => {
    const seen: string[] = [];
    const linkify: Linkify = (text) => {
      seen.push(text);
      return text;
    };
    md("`CASE-1` and\n\n```\nCASE-2\n```", linkify);
    expect(seen).not.toContain("CASE-1");
    expect(seen).not.toContain("CASE-2");
  });

  it("never emits raw HTML — angle brackets are escaped as text", () => {
    const c = md("<img src=x onerror=alert(1)> and <b>hi</b>");
    expect(c.querySelector("img")).toBeNull();
    expect(c.querySelector("b")).toBeNull();
    expect(c.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("returns null for empty input", () => {
    const { container } = render(<>{renderMarkdown("")}</>);
    expect(container.textContent).toBe("");
  });

  it("renders a half-streamed bold marker as literal text", () => {
    // A token still mid-stream (no closer yet) must not blank the answer.
    const c = md("The total is **3");
    expect(c.querySelector("strong")).toBeNull();
    expect(c.textContent).toBe("The total is **3");
  });
});
