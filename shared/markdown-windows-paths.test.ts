import { fromMarkdown } from "mdast-util-from-markdown";
import { describe, expect, it } from "vitest";

import { windowsPathDestinations } from "./markdown-windows-paths.ts";

type Node = { type: string; url?: string; value?: string; title?: string | null; children?: Node[] };

function parsed(markdown: string): { urls: string[]; titles: string[]; text: string } {
  const urls: string[] = [];
  const titles: string[] = [];
  let text = "";
  const pending: Node[] = [fromMarkdown(markdown, { mdastExtensions: [windowsPathDestinations] }) as Node];
  while (pending.length) {
    const node = pending.shift()!;
    if (node.url !== undefined) urls.push(node.url);
    if (node.title) titles.push(node.title);
    if (node.type === "text") text += node.value;
    pending.unshift(...(node.children ?? []));
  }
  return { urls, titles, text };
}

describe("Windows path destinations", () => {
  it("keeps a drive path's backslash before punctuation in links, images and definitions", () => {
    expect(parsed([
      "[a](LOCAL_USER_HOME\\.openmausbot\\_drafts\\-old\\report.md)",
      "![b](<D:\\.hidden\\chart one.png>)",
      "[c]: C:\\.cache\\notes.md",
    ].join("\n\n")).urls).toEqual([
      "LOCAL_USER_HOME\\.openmausbot\\_drafts\\-old\\report.md",
      "D:\\.hidden\\chart one.png",
      "C:\\.cache\\notes.md",
    ]);
  });

  it("still reads escaped backslashes, destination delimiters and character references", () => {
    expect(parsed([
      "[a](LOCAL_USER_HOME\\\\.openmausbot\\\\report.md)",
      "[b](C:\\Apps\\x\\(1\\).md)",
      "[c](<C:\\a\\<b\\>.md>)",
      "[d](LOCAL_USER_HOME&amp;B\\.x.md)",
    ].join("\n\n")).urls).toEqual([
      "LOCAL_USER_HOME\\.openmausbot\\report.md",
      "C:\\Apps\\x(1).md",
      "C:\\a<b>.md",
      "LOCAL_USER_HOME&B\\.x.md",
    ]);
  });

  it("leaves other destinations, titles and prose to ordinary Markdown escaping", () => {
    const result = parsed("[a](docs/\\_notes.md \"C:\\.title\") [b](LOCAL_USER_HOME/\\.x) LOCAL_USER_HOME\\.openmausbot");
    expect(result.urls).toEqual(["docs/_notes.md", "LOCAL_USER_HOME/.x"]);
    expect(result.titles).toEqual(["C:.title"]);
    expect(result.text).toContain("LOCAL_USER_HOME");
  });
});
