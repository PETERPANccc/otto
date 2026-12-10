import { describe, expect, it } from "vitest";

import { defaultSentinelOut, isInside } from "./paths.ts";

describe("sentinel paths", () => {
  it("keeps Sentinel's files in the platform's state folder, outside the data dir", () => {
    expect(defaultSentinelOut("LOCAL_USER_HOME/.openmausbot", "darwin", "LOCAL_USER_HOME", {})).toBe("LOCAL_USER_HOME/Library/Application Support/openmausbot-sentinel");
    expect(defaultSentinelOut("LOCAL_USER_HOME/.openmausbot", "linux", "LOCAL_USER_HOME", {})).toBe("LOCAL_USER_HOME/.local/state/openmausbot-sentinel");
    expect(defaultSentinelOut("LOCAL_USER_HOME/.openmausbot", "linux", "LOCAL_USER_HOME", { XDG_STATE_HOME: "/var/state/maus" })).toBe("/var/state/maus/openmausbot-sentinel");
    // a relative XDG_STATE_HOME is invalid by the spec and ignored
    expect(defaultSentinelOut("LOCAL_USER_HOME/.openmausbot", "linux", "LOCAL_USER_HOME", { XDG_STATE_HOME: "state" })).toBe("LOCAL_USER_HOME/.local/state/openmausbot-sentinel");
    expect(defaultSentinelOut("LOCAL_USER_HOME\\.openmausbot", "win32", "LOCAL_USER_HOME", { LOCALAPPDATA: "D:\\Local" })).toBe("D:\\Local\\openmausbot-sentinel");
  });

  it("gives any other data dir its own subfolder, the same one every time", () => {
    const other = defaultSentinelOut("/srv/omb-data", "linux", "LOCAL_USER_HOME", {});
    expect(other).toMatch(/^\/home\/maus\/\.local\/state\/openmausbot-sentinel\/data-[0-9a-f]{12}$/);
    expect(defaultSentinelOut("/srv/omb-data", "linux", "LOCAL_USER_HOME", {})).toBe(other);
    expect(defaultSentinelOut("/srv/omb-data-2", "linux", "LOCAL_USER_HOME", {})).not.toBe(other);
  });

  it("knows when a folder is inside another", () => {
    expect(isInside("/d/omb/sentinel", "/d/omb", "linux")).toBe(true);
    expect(isInside("/d/omb", "/d/omb", "linux")).toBe(true);
    expect(isInside("/d/omb-sentinel", "/d/omb", "linux")).toBe(false);
    expect(isInside("/d", "/d/omb", "linux")).toBe(false);
    expect(isInside("C:\\d\\omb\\x", "C:\\d\\omb", "win32")).toBe(true);
    // A name that merely begins with two dots is a child; only ".." itself, or a step through it, leaves the folder.
    expect(isInside("/d/omb/..notes", "/d/omb", "linux")).toBe(true);
    expect(isInside("C:\\d\\omb\\..notes", "C:\\d\\omb", "win32")).toBe(true);
    expect(isInside("/d/omb/..", "/d/omb", "linux")).toBe(false);
    expect(isInside("/d/omb/../omb-other/x", "/d/omb", "linux")).toBe(false);
    expect(isInside("C:\\d\\omb\\..\\x", "C:\\d\\omb", "win32")).toBe(false);
  });
});
