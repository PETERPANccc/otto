/** A user-selected local window, not a logged-in account, verified vendor or message transport. */
export type WorkbenchConnection = {
  memberId: string; platform: string; name: string; kind: "local-window";
  status: "linked" | "unavailable";
};

/** Candidates exist only for the requesting window's short-lived selection; no OS handles cross HTTP. */
export type WorkbenchWindowSelection = {
  choices: { choiceId: string; title: string; app: string }[]; expiresAt: number;
};

export const workbenchPlatforms = [
  "codex", "workbuddy", "deepseek", "muse", "grok-bot", "doubao", "claude-code", "hermes",
  "aily", "antigravity", "chatgpt", "claude", "copilot", "cursor", "dumate", "gemini", "instinct", "kimi",
  "lingguang", "manus", "openclaw", "opencode", "pi", "qoder", "qwen", "trae", "wabi", "zcode", "other",
] as const;
