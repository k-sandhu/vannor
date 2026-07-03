import { describe, expect, it } from "vitest";
import { sortTopicsBySeverity, topicFallback, topicLabelKey, topicTone } from "./topics";

describe("topics", () => {
  it("maps prohibitive codes red and diligence codes amber", () => {
    expect(topicTone("sanction")).toBe("red");
    expect(topicTone("crime.terror")).toBe("red");
    expect(topicTone("role.pep")).toBe("amber");
    expect(topicTone("role.rca")).toBe("amber");
  });

  it("defaults unknown codes to gray with a humanized fallback", () => {
    expect(topicTone("some.future_code")).toBe("gray");
    expect(topicFallback("export.control")).toBe("Export Control");
  });

  it("builds dot-free i18n keys", () => {
    expect(topicLabelKey("role.pep")).toBe("topic_role_pep");
    expect(topicLabelKey("sanction")).toBe("topic_sanction");
  });

  it("orders worst-first for capped chip rows", () => {
    expect(sortTopicsBySeverity(["wd.something", "role.pep", "sanction"])).toEqual([
      "sanction",
      "role.pep",
      "wd.something",
    ]);
  });
});
