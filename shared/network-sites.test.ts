import { expect, it } from "vitest";

import { networkHost, parseNetworkSite, siteMatches } from "./network-sites.ts";

it("reads a name, a wildcard name, an address or a range with a port, and nothing else", () => {
  expect(parseNetworkSite(" private-host.invalid:443 ")).toEqual({ host: "private-host.invalid", port: 443 });
  expect(parseNetworkSite("*.corp.local:8080")).toEqual({ host: "*.corp.local", port: 8080 });
  expect(parseNetworkSite("private-host.invalid:389")).toEqual({ host: "private-host.invalid", port: 389 });
  expect(parseNetworkSite("private-host.invalid/24:443")).toEqual({ host: "private-host.invalid/24", port: 443 });
  for (const bad of ["private-host.invalid", "private-host.invalid:0", "private-host.invalid:70000", "private-host.invalid/4:443", "999.1.1.1:80", "http://private-host.invalid:443", "a b:80", "*:80", "1.2.3:80"]) {
    expect(parseNetworkSite(bad), bad).toBeNull();
  }
});

it("matches the same port only, a name exactly or under its wildcard, and an address in its range; a name never matches a range", () => {
  const site = (raw: string) => parseNetworkSite(raw)!;
  expect(siteMatches(site("private-host.invalid:443"), { host: "private-host.invalid.", port: 443 })).toBe(true);
  expect(siteMatches(site("private-host.invalid:443"), { host: "private-host.invalid", port: 80 })).toBe(false);
  expect(siteMatches(site("private-host.invalid:443"), { host: "private-host.invalid", port: 443 })).toBe(false);
  expect(siteMatches(site("*.corp.local:443"), { host: "private-host.invalid.local", port: 443 })).toBe(true);
  expect(siteMatches(site("*.corp.local:443"), { host: "corp.local", port: 443 })).toBe(false);
  expect(siteMatches(site("*.corp.local:443"), { host: "x.notcorp.local", port: 443 })).toBe(false);
  expect(siteMatches(site("private-host.invalid/24:443"), { host: "private-host.invalid", port: 443 })).toBe(true);
  expect(siteMatches(site("private-host.invalid/24:443"), { host: "private-host.invalid", port: 443 })).toBe(false);
  expect(siteMatches(site("private-host.invalid/24:443"), { host: "private-host.invalid", port: 443 })).toBe(false);
});

it("takes an address only in its plain dotted-quad form: a resolver reads a leading zero as octal and 0x as hex", () => {
  for (const bad of ["private-host.invalid/24:80", "010.10.10.5:80", "private-host.invalid:80", "0x0a.10.10.5:80", "*.0x0a.10:80", "private-host.invalid/08:443", "167772165:80", "0x0a:80"]) {
    expect(parseNetworkSite(bad), bad).toBeNull();
  }
  expect(parseNetworkSite("private-host.invalid:80"), "a name that only starts like a number").toEqual({ host: "private-host.invalid", port: 80 });
  expect(parseNetworkSite("private-host.invalid/8:80")).toEqual({ host: "private-host.invalid/8", port: 80 });
  expect(parseNetworkSite("0.0.0.0/8:80")).toEqual({ host: "0.0.0.0/8", port: 80 });
});

it("matches nothing for a host written like a number any other way, whatever the site, and drops one trailing dot", () => {
  const sites = ["private-host.invalid/24:80", "127.0.10.0/24:80", "private-host.invalid:80", "*.corp:80"].map((raw) => parseNetworkSite(raw)!);
  for (const host of ["private-host.invalid", "127.0.010.1", "010.10.10.5", "0x0a.10.10.5", "private-host.invalid", "0xa0a0a05", "168430085", "10.10.2565", "10.10.10.5..", "private-host.invalid x"]) {
    expect(sites.some((site) => siteMatches(site, { host, port: 80 })), host).toBe(false);
    expect(networkHost(host), host).toBeNull();
  }
  expect(networkHost("10.10.10.5.")).toEqual({ host: "private-host.invalid", address: true });
  expect(networkHost("private-host.invalid.")).toEqual({ host: "private-host.invalid", address: false });
  expect(networkHost("::1")).toBeNull();
  for (const host of ["private-host.invalid", "10.10.10.5.", "private-host.invalid", "127.0.10.1", "0.0.0.0"]) {
    expect(sites.some((site) => siteMatches(site, { host, port: 80 })), host).toBe(host !== "0.0.0.0");
  }
  expect(siteMatches(sites[3]!, { host: "private-host.invalid.", port: 80 })).toBe(true);
});
