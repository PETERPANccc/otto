import { describe, expect, it } from "vitest";

import { outsideFileRefused, type OutsideFilePlace } from "./outside-file-guard.ts";

const mac: OutsideFilePlace = { home: "/Users/LOCAL_USER", platform: "darwin", env: {} };
const linux: OutsideFilePlace = { home: "/home/LOCAL_USER", platform: "linux", env: {} };
const windows: OutsideFilePlace = {
  home: "C:\\Users\\LOCAL_USER", platform: "win32",
  env: { APPDATA: "C:\\Users\\LOCAL_USER\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\LOCAL_USER\\AppData\\Local" },
};

describe("files a self-hosted owner may open from outside the workspace", () => {
  it("allows an ordinary document", () => {
    expect(outsideFileRefused("/Users/LOCAL_USER/Documents/plan.md", mac)).toBe(false);
    expect(outsideFileRefused("/home/LOCAL_USER/projects/site/README.md", linux)).toBe(false);
    expect(outsideFileRefused("C:\\Users\\LOCAL_USER\\Documents\\report.pdf", windows)).toBe(false);
  });

  it.each([
    "/home/LOCAL_USER/.ssh/config", "/home/LOCAL_USER/.aws/credentials", "/home/LOCAL_USER/.gnupg/pubring.kbx", "/home/LOCAL_USER/.config/gh/hosts.yml",
    "/home/LOCAL_USER/.claude/settings.json", "/home/LOCAL_USER/.codex/auth.json", "/home/LOCAL_USER/.pi/agent/auth.json",
    "/home/LOCAL_USER/.openmausbot-profiles/default/config.json", "/home/LOCAL_USER/.openmausbot/config.json", "/home/LOCAL_USER/.npmrc",
    "/home/LOCAL_USER/projects/site/.env", "/srv/app/.git/config",
  ])("refuses a hidden file or a file in a hidden folder: %s", (path) => {
    expect(outsideFileRefused(path, linux)).toBe(true);
  });

  it.each([
    "id_rsa", "id_rsa.pub", "id_ed25519", "id_ecdsa_work", "server.pem", "tls.KEY", "cert.p12", "cert.pfx", "vault.kdbx",
    "credentials", "credentials.json", "production.env",
    "deploy.ppk", "backup.kdb", "server.jks", "app.keystore", "AuthKey_7A2B3C4D5E.p8", "private.asc", "secring.gpg",
  ])("refuses a name that looks like a key or credential: %s", (name) => {
    expect(outsideFileRefused(`/home/LOCAL_USER/Downloads/${name}`, linux)).toBe(true);
  });

  it.each([
    "/Users/LOCAL_USER/Library/Keychains/login.keychain-db", "/Library/Keychains/System.keychain", "/Users/LOCAL_USER/Library/Cookies/Cookies.binarycookies",
    "/Users/LOCAL_USER/Library/Application Support/Google/Chrome/Default/Login Data",
    "/Users/LOCAL_USER/Library/Application Support/Firefox/Profiles/x/logins.json", "/users/LOCAL_USER/library/keychains/login.keychain-db",
  ])("refuses a macOS secret store: %s", (path) => {
    expect(outsideFileRefused(path, mac)).toBe(true);
  });

  it.each([
    "C:\\Users\\LOCAL_USER\\AppData\\Roaming\\Microsoft\\Credentials\\ABC", "C:\\Users\\LOCAL_USER\\AppData\\Roaming\\Microsoft\\Protect\\S-1\\x",
    "C:\\Users\\LOCAL_USER\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data",
    "C:\\Users\\LOCAL_USER\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies",
    "c:\\users\\LOCAL_USER\\appdata\\roaming\\microsoft\\credentials\\abc",
  ])("refuses a Windows secret store: %s", (path) => {
    expect(outsideFileRefused(path, windows)).toBe(true);
  });

  it("does not refuse another folder that merely shares a store's prefix", () => {
    expect(outsideFileRefused("/Users/LOCAL_USER/Library/KeychainsNotes/plan.md", mac)).toBe(false);
    expect(outsideFileRefused("/Users/LOCAL_USER/Library/Application Support/Notes/plan.md", mac)).toBe(false);
  });
});
