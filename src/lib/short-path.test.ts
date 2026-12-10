import { describe, expect, it } from "vitest";

import { shortPath } from "./short-path";

describe("shortPath", () => {
  it("shortens home and real children of home", () => {
    expect(shortPath("LOCAL_USER_HOME", "LOCAL_USER_HOME")).toBe("~");
    expect(shortPath("LOCAL_USER_HOME/work", "LOCAL_USER_HOME")).toBe("~/work");
    expect(shortPath("LOCAL_USER_HOME\\work", "LOCAL_USER_HOME")).toBe("~\\work");
  });

  it("leaves siblings that merely share a prefix alone", () => {
    expect(shortPath("LOCAL_USER_HOME", "LOCAL_USER_HOME")).toBe("LOCAL_USER_HOME");
  });

  it("passes paths through when home is unknown", () => {
    expect(shortPath("LOCAL_USER_HOME/work", undefined)).toBe("LOCAL_USER_HOME/work");
  });
});
