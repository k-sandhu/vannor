import { describe, expect, it, vi } from "vitest";
import { clickableRowProps } from "./rowProps";

/** Build a minimal KeyboardEvent stand-in with spies on the two methods the
 *  helper may call, so a test can assert default-prevention without a DOM. */
function keyEvent(key: string) {
  return {
    key,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as React.KeyboardEvent;
}

describe("clickableRowProps", () => {
  it("returns the props that make a <tr> operable: focusable, clickable, selectable", () => {
    const onActivate = vi.fn();
    const props = clickableRowProps(onActivate);

    expect(props.tabIndex).toBe(0);
    expect(props.onClick).toBeTypeOf("function");
    expect(props.onKeyDown).toBeTypeOf("function");
    // Keeps native <tr> row semantics (a row is not a button); operability
    // comes from tabIndex + key handling, not a role swap that would break
    // the table's accessibility tree.
    expect(props.role).toBeUndefined();
  });

  it("activates on click", () => {
    const onActivate = vi.fn();
    clickableRowProps(onActivate).onClick?.({} as React.MouseEvent);
    expect(onActivate).toHaveBeenCalledTimes(1);
  });

  it("activates on Enter", () => {
    const onActivate = vi.fn();
    const e = keyEvent("Enter");
    clickableRowProps(onActivate).onKeyDown?.(e);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("activates on Space and prevents the default page scroll", () => {
    const onActivate = vi.fn();
    const e = keyEvent(" ");
    clickableRowProps(onActivate).onKeyDown?.(e);
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(e.preventDefault).toHaveBeenCalled();
  });

  it("ignores other keys (Tab, arrows, typing) so they keep their behaviour", () => {
    const onActivate = vi.fn();
    const props = clickableRowProps(onActivate);
    for (const key of ["Tab", "ArrowDown", "a", "Escape"]) {
      const e = keyEvent(key);
      props.onKeyDown?.(e);
      expect(e.preventDefault).not.toHaveBeenCalled();
    }
    expect(onActivate).not.toHaveBeenCalled();
  });

  it("reflects selection via aria-selected when `selected` is given", () => {
    expect(clickableRowProps(() => {}, { selected: true })["aria-selected"]).toBe(true);
    expect(clickableRowProps(() => {}, { selected: false })["aria-selected"]).toBe(false);
    // Omitted entirely when the row has no selectable concept.
    expect("aria-selected" in clickableRowProps(() => {})).toBe(false);
  });

  it("reflects an expandable row via aria-expanded when `expanded` is given", () => {
    expect(clickableRowProps(() => {}, { expanded: true })["aria-expanded"]).toBe(true);
    expect(clickableRowProps(() => {}, { expanded: false })["aria-expanded"]).toBe(false);
    expect("aria-expanded" in clickableRowProps(() => {})).toBe(false);
  });

  it("always carries the clickable-row class and merges any extra className", () => {
    expect(clickableRowProps(() => {}).className).toContain("rowclick");
    const merged = clickableRowProps(() => {}, { className: "row-jumped" }).className;
    expect(merged).toContain("rowclick");
    expect(merged).toContain("row-jumped");
  });
});
