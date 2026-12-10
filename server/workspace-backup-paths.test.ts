import { describe, expect, it } from "vitest";
import { movedHome, restoreWorkspacePaths } from "./workspace-backup-paths.ts";

// Rebased paths are joined with the platform's separator, so on Windows they come back with backslashes.
const slashes = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll("\\\\", "/"));

describe("restoreWorkspacePaths", () => {
  it("moves working folders in the old Mac home folder to the new one", () => {
    const paths = restoreWorkspacePaths("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot");
    const bot = { id: "bot", cwd: "LOCAL_USER_HOME/maus/site", tasks: [
      { threadId: "t", cwd: "LOCAL_USER_HOME/maus/site", resumeCursors: { claude: "kept" } },
      { threadId: "w", cwd: "LOCAL_USER_HOME/.openmausbot/task-workspaces/bot/w" },
    ] };
    paths.definitions(bot, "bot");
    expect(slashes(bot)).toEqual({ id: "bot", cwd: "LOCAL_USER_HOME/maus/site", tasks: [
      { threadId: "t", cwd: "LOCAL_USER_HOME/maus/site", resumeCursors: { claude: "kept" } },
      { threadId: "w", cwd: "LOCAL_USER_HOME/.openmausbot/task-workspaces/bot/w" },
    ] });
    expect(paths.text("Work in LOCAL_USER_HOME/maus/site and LOCAL_USER_HOME/.openmausbot/files. Not LOCAL_USER_HOME/x."))
      .toBe("Work in LOCAL_USER_HOME/maus/site and LOCAL_USER_HOME/.openmausbot/files. Not LOCAL_USER_HOME/x.");
    const message = { text: "hi", attachments: [{ path: "LOCAL_USER_HOME/Desktop/a.png" }] };
    paths.message(message);
    expect(slashes(message.attachments[0]!.path)).toBe("LOCAL_USER_HOME/Desktop/a.png");
    expect(paths.leftBehind()).toBeNull();
  });

  it("moves a Windows home folder the same way", () => {
    const paths = restoreWorkspacePaths("LOCAL_USER_HOME\\.openmausbot", "LOCAL_USER_HOME\\.openmausbot");
    const room = { id: "room", cwd: "LOCAL_USER_HOME\\Projects\\site" };
    paths.definitions(room);
    expect(room.cwd.replaceAll("\\", "/")).toBe("LOCAL_USER_HOME/Projects/site");
  });

  it("matches a Windows home folder whatever the case of Users", () => {
    expect(movedHome("LOCAL_USER_HOME\\.openmausbot", "LOCAL_USER_HOME\\.openmausbot")).toEqual(["LOCAL_USER_HOME", "LOCAL_USER_HOME"]);
  });

  it("moves a working folder whose name Windows reserves, like con, between Macs", () => {
    const bot = { cwd: "LOCAL_USER_HOME/con/site" };
    const paths = restoreWorkspacePaths("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot");
    paths.definitions(bot, "bot");
    expect(slashes(bot.cwd)).toBe("LOCAL_USER_HOME/con/site");
    expect(paths.text("See LOCAL_USER_HOME/con/site")).toBe("See LOCAL_USER_HOME/con/site");
    const escape = { cwd: "LOCAL_USER_HOME/../root/site" };
    paths.definitions(escape, "bot");
    expect(escape.cwd).toBe("LOCAL_USER_HOME/../root/site");
  });

  it("leaves paths outside the home folder as they are", () => {
    const room = { cwd: "/Volumes/work/site" };
    restoreWorkspacePaths("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot").definitions(room);
    expect(room.cwd).toBe("/Volumes/work/site");
  });

  it("moves nothing for the same home, a Cloud home, another kind of computer or a data folder set elsewhere", () => {
    expect(movedHome("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME/.openmausbot", "/var/lib/openmausbot/ada/.openmausbot")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME\\.openmausbot", "LOCAL_USER_HOME/.openmausbot")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME/data", "LOCAL_USER_HOME/data")).toBeNull();
    expect(movedHome("LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME/.openmausbot")).toEqual(["LOCAL_USER_HOME", "LOCAL_USER_HOME"]);
    const bot = { cwd: "LOCAL_USER_HOME/site" };
    restoreWorkspacePaths("LOCAL_USER_HOME/.openmausbot", "/var/lib/openmausbot/ada/.openmausbot").definitions(bot);
    expect(bot.cwd).toBe("LOCAL_USER_HOME/site");
  });
});
