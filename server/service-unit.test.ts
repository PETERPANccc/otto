import { describe, expect, it } from "vitest";

import {
  checkSentinelInstall, launchdPlist, sentinelCommand, sentinelLaunchdPlist, sentinelServicePlan, sentinelSystemdService, sentinelSystemdTimer,
  sentinelUnitCommand, serviceCommand, servicePlan, shippedSentinelCli, systemdUnit, unstableInstallWarning, type ServiceSpec,
} from "./service-unit.ts";

const spec: ServiceSpec = {
  node: "/usr/bin/node",
  script: "/usr/lib/node_modules/openmausbot/cli.js",
  serveArgs: ["--port", "8799", "--data-dir", "LOCAL_USER_HOME/.openmausbot", "--domain", "maus.example.com", "--no-pair"],
  dataDir: "LOCAL_USER_HOME/.openmausbot",
  user: "maus",
  home: "LOCAL_USER_HOME",
  bindsLowPorts: true,
  label: "agentada",
};

describe("service units", () => {
  it("runs the same serve command, with strip-types only for a checkout", () => {
    expect(serviceCommand(spec)).toEqual(["/usr/bin/node", "/usr/lib/node_modules/openmausbot/cli.js", "serve", ...spec.serveArgs]);
    expect(serviceCommand({ ...spec, script: "/srv/OpenMausBot/server/openmausbot.ts" })[1]).toBe("--experimental-strip-types");
  });

  it("renders a systemd unit that restarts, runs as the user, and grants low ports only for --domain", () => {
    const unit = systemdUnit(spec);
    expect(unit).toContain("Description=OpenMausBot (agentada)");
    expect(unit).toContain("User=maus");
    expect(unit).toContain("Environment=OMB_DATA_DIR=LOCAL_USER_HOME/.openmausbot");
    expect(unit).toContain("ExecStart=/usr/bin/node /usr/lib/node_modules/openmausbot/cli.js serve --port 8799 --data-dir LOCAL_USER_HOME/.openmausbot --domain maus.example.com --no-pair");
    expect(unit).toContain("ExecReload=/bin/kill -HUP $MAINPID");
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("AmbientCapabilities=CAP_NET_BIND_SERVICE");
    expect(unit).toContain("WantedBy=multi-user.target");
    const local = systemdUnit({ ...spec, bindsLowPorts: false, serveArgs: ["--port", "8799", "--data-dir", "LOCAL_USER_HOME/.openmausbot"] });
    expect(local).not.toContain("CAP_NET_BIND_SERVICE");
    expect(systemdUnit({ ...spec, dataDir: "LOCAL_USER_HOME/My Data", serveArgs: ["--data-dir", "LOCAL_USER_HOME/My Data"] })).toContain('ExecStart=/usr/bin/node /usr/lib/node_modules/openmausbot/cli.js serve --data-dir "LOCAL_USER_HOME/My Data"');
  });

  it("renders a launchd agent that keeps the server alive and logs under the data dir", () => {
    const plist = launchdPlist({ ...spec, home: "LOCAL_USER_HOME", dataDir: "LOCAL_USER_HOME/.openmausbot" });
    expect(plist).toContain("<string>com.openmausbot.serve</string>");
    expect(plist).toContain("<string>/usr/bin/node</string>");
    expect(plist).toContain("<string>serve</string>");
    expect(plist).toContain("<string>maus.example.com</string>");
    expect(plist).toContain("<key>KeepAlive</key>");
    expect(plist).toContain("LOCAL_USER_HOME/.openmausbot/logs/service.log");
    // ~/.local/bin is where the Claude Code native installer puts `claude` (and where `codex` and `tailscale` wrappers live)
    expect(plist).toContain("<string>LOCAL_USER_HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin</string>");
    expect(launchdPlist({ ...spec, serveArgs: ["--label", "a & b <c>"] })).toContain("<string>a &amp; b &lt;c&gt;</string>");
  });

  it("refuses to point a service at an npx cache, and knows where each platform's file goes", () => {
    expect(unstableInstallWarning("LOCAL_USER_HOME/.npm/_npx/abc123/node_modules/openmausbot/cli.js")).toMatch(/npm install -g openmausbot/);
    expect(unstableInstallWarning("/usr/lib/node_modules/openmausbot/cli.js")).toBeNull();
    const linux = servicePlan("linux", "LOCAL_USER_HOME/.openmausbot");
    expect(linux?.installed).toBe("/etc/systemd/system/openmausbot.service");
    expect(linux?.activate.join("\n")).toContain("systemctl enable --now openmausbot");
    const mac = servicePlan("darwin", "LOCAL_USER_HOME/.openmausbot", "LOCAL_USER_HOME");
    expect(mac?.installed).toBe("LOCAL_USER_HOME/Library/LaunchAgents/com.openmausbot.serve.plist");
    expect(mac?.activate.join("\n")).toContain("launchctl bootstrap gui/$(id -u)");
    expect(servicePlan("win32", "C:\\x")).toBeNull();
  });

  it("renders Sentinel as a launchd agent on an interval, under its own label, logging outside the data dir", () => {
    const out = "LOCAL_USER_HOME/Library/Application Support/openmausbot-sentinel";
    const sentinel = { node: "/usr/bin/node", script: "/usr/lib/node_modules/openmausbot/cli.js", dataDir: "LOCAL_USER_HOME/.openmausbot", home: "LOCAL_USER_HOME", out };
    expect(sentinelCommand(sentinel)).toEqual(["/usr/bin/node", "/usr/lib/node_modules/openmausbot/cli.js", "sentinel", "--once", "--data-dir", "LOCAL_USER_HOME/.openmausbot", "--out", out]);
    expect(sentinelCommand({ ...sentinel, script: "/srv/OpenMausBot/server/openmausbot.ts" })[1]).toBe("--experimental-strip-types");
    const plist = sentinelLaunchdPlist(sentinel);
    expect(plist).toContain("<string>com.openmausbot.sentinel</string>");
    expect(plist).toContain("<key>StartInterval</key>\n\t<integer>120</integer>");
    expect(plist).toContain("<string>sentinel</string>");
    expect(plist).not.toContain("KeepAlive");
    expect(plist).toContain(`<string>${out}/sentinel.log</string>`);
    expect(plist).not.toContain(".openmausbot/logs");
    const mac = sentinelServicePlan("darwin", out, "LOCAL_USER_HOME");
    expect(mac?.files).toEqual([{ name: "com.openmausbot.sentinel.plist", installed: "LOCAL_USER_HOME/Library/LaunchAgents/com.openmausbot.sentinel.plist" }]);
    // a path with a space is one argument in the printed commands
    expect(mac?.activate[0]).toBe("mkdir -p LOCAL_USER_HOME/Library/LaunchAgents && cp 'LOCAL_USER_HOME/Library/Application Support/openmausbot-sentinel/com.openmausbot.sentinel.plist' LOCAL_USER_HOME/Library/LaunchAgents/com.openmausbot.sentinel.plist");
    expect(mac?.deactivate[0]).toBe("launchctl bootout gui/$(id -u)/com.openmausbot.sentinel");
  });

  it("renders Sentinel as a systemd user timer, with no root", () => {
    const sentinel = { node: "/usr/bin/node", script: "/usr/lib/node_modules/openmausbot/cli.js", dataDir: "LOCAL_USER_HOME/My Data", home: "LOCAL_USER_HOME", out: "LOCAL_USER_HOME/.local/state/openmausbot-sentinel" };
    const unit = sentinelSystemdService(sentinel);
    expect(unit).toContain("Type=oneshot");
    expect(unit).toContain('ExecStart=/usr/bin/node /usr/lib/node_modules/openmausbot/cli.js sentinel --once --data-dir "LOCAL_USER_HOME/My Data" --out LOCAL_USER_HOME/.local/state/openmausbot-sentinel');
    expect(unit).not.toContain("User=");
    expect(sentinelSystemdTimer()).toContain("OnUnitActiveSec=120s");
    expect(sentinelSystemdTimer()).toContain("WantedBy=timers.target");
    const linux = sentinelServicePlan("linux", sentinel.out, "LOCAL_USER_HOME");
    expect(linux?.files.map((file) => file.installed)).toEqual(["LOCAL_USER_HOME/.config/systemd/user/openmausbot-sentinel.service", "LOCAL_USER_HOME/.config/systemd/user/openmausbot-sentinel.timer"]);
    expect(linux?.activate[0]).toContain("cp LOCAL_USER_HOME/.local/state/openmausbot-sentinel/openmausbot-sentinel.service");
    expect(linux?.activate.join("\n")).toContain("systemctl --user enable --now openmausbot-sentinel.timer");
    expect(linux?.activate.join("\n")).not.toContain("sudo");
    expect(sentinelServicePlan("win32", "C:\\x")).toBeNull();
  });

  it("finds the CLI the installed desktop app ships, and runs it as Node", () => {
    const app = "/Applications/OpenMausBot.app/Contents";
    const present = new Set([`${app}/MacOS/OpenMausBot`, `${app}/Resources/server/openmausbot.js`]);
    expect(shippedSentinelCli("darwin", "LOCAL_USER_HOME", (path) => present.has(path))).toEqual({ node: `${app}/MacOS/OpenMausBot`, script: `${app}/Resources/server/openmausbot.js` });
    const user = "LOCAL_USER_HOME/Applications/OpenMausBot.app/Contents";
    expect(shippedSentinelCli("darwin", "LOCAL_USER_HOME", (path) => path.startsWith(user))?.script).toBe(`${user}/Resources/server/openmausbot.js`);
    expect(shippedSentinelCli("linux", "LOCAL_USER_HOME", (path) => path.startsWith("/opt/OpenMausBot/"))).toEqual({ node: "/opt/OpenMausBot/openmausbot", script: "/opt/OpenMausBot/resources/server/openmausbot.js" });
    // an app with its script missing, or one released before Sentinel, is no CLI for it
    expect(shippedSentinelCli("darwin", "LOCAL_USER_HOME", (path) => path.endsWith("MacOS/OpenMausBot"))).toBeNull();
    expect(shippedSentinelCli("darwin", "LOCAL_USER_HOME", (path) => present.has(path), () => false)).toBeNull();
    expect(shippedSentinelCli("win32", "LOCAL_USER_HOME", () => true)).toBeNull();

    const spec = { node: `${app}/MacOS/OpenMausBot`, script: `${app}/Resources/server/openmausbot.js`, dataDir: "LOCAL_USER_HOME/.openmausbot", home: "LOCAL_USER_HOME", out: "/tmp/s", electronRunAsNode: true };
    expect(sentinelLaunchdPlist(spec)).toContain("<key>ELECTRON_RUN_AS_NODE</key>\n\t\t<string>1</string>");
    expect(sentinelSystemdService(spec)).toContain("Environment=ELECTRON_RUN_AS_NODE=1");
    expect(sentinelLaunchdPlist({ ...spec, electronRunAsNode: false })).not.toContain("ELECTRON_RUN_AS_NODE");
  });

  it("keeps every path one quoted value in the systemd unit, and refuses one no unit can hold", () => {
    const spec = { node: "/usr/bin/node", script: "/srv/omb/cli.js", dataDir: "LOCAL_USER_HOME/100% $HOME\\", home: "LOCAL_USER_HOME maus", out: "LOCAL_USER_HOME maus/.local/state/openmausbot-sentinel" };
    const unit = sentinelSystemdService(spec);
    expect(unit).toContain('Environment="HOME=LOCAL_USER_HOME maus"');
    // % is no specifier, $ no variable, and the trailing backslash no continuation
    expect(unit).toContain('"LOCAL_USER_HOME/100%% $$HOME\\\\"');
    expect(sentinelUnitCommand(unit)).toEqual({ node: "/usr/bin/node", script: "/srv/omb/cli.js" });
    expect(sentinelUnitCommand(sentinelSystemdService({ ...spec, script: "/srv/100% $x/cli.js" }))?.script).toBe("/srv/100% $x/cli.js");
    for (const bad of ["LOCAL_USER_HOME\n[Service]\nExecStartPre=/bin/true", "LOCAL_USER_HOME\r", "/home/\0maus"]) {
      expect(() => sentinelSystemdService({ ...spec, home: bad })).toThrow(/line break or NUL/);
      expect(() => sentinelLaunchdPlist({ ...spec, dataDir: bad })).toThrow(/line break or NUL/);
    }
  });

  it("reads back what an installed unit runs, and calls it stale when either path is gone", () => {
    const spec = { node: "/opt/node & co/bin/node", script: "/srv/omb/cli.js", dataDir: "LOCAL_USER_HOME/My Data", home: "LOCAL_USER_HOME", out: "LOCAL_USER_HOME/.local/state/openmausbot-sentinel" };
    expect(sentinelUnitCommand(sentinelLaunchdPlist(spec))).toEqual({ node: "/opt/node & co/bin/node", script: "/srv/omb/cli.js" });
    expect(sentinelUnitCommand(sentinelSystemdService(spec))).toEqual({ node: "/opt/node & co/bin/node", script: "/srv/omb/cli.js" });
    expect(sentinelUnitCommand("[Service]\nType=oneshot\n")).toBeNull();

    const unit = "LOCAL_USER_HOME/.config/systemd/user/openmausbot-sentinel.service";
    const timer = "LOCAL_USER_HOME/.config/systemd/user/openmausbot-sentinel.timer";
    const files = new Map([[unit, sentinelSystemdService(spec)]]);
    const fs = (present: string[]) => ({ exists: (path: string) => files.has(path) || present.includes(path), read: (path: string) => files.get(path)! });
    expect(checkSentinelInstall("linux", "LOCAL_USER_HOME", fs([spec.node, spec.script, timer]))).toMatchObject({ status: "ok", unit });
    expect(checkSentinelInstall("linux", "LOCAL_USER_HOME", fs([spec.node, timer]))).toMatchObject({ status: "stale", missing: ["/srv/omb/cli.js"] });
    // the service without its timer never runs
    expect(checkSentinelInstall("linux", "LOCAL_USER_HOME", fs([spec.node, spec.script]))).toMatchObject({ status: "stale", missing: [timer] });
    expect(checkSentinelInstall("darwin", "LOCAL_USER_HOME", fs([]))).toEqual({ status: "not_installed", unit: "LOCAL_USER_HOME/Library/LaunchAgents/com.openmausbot.sentinel.plist" });
    files.set(unit, "garbage");
    expect(checkSentinelInstall("linux", "LOCAL_USER_HOME", fs([]))).toEqual({ status: "unreadable", unit });
    expect(checkSentinelInstall("win32", "LOCAL_USER_HOME", fs([]))).toEqual({ status: "unsupported" });
  });
});
