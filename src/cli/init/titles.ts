// The setup steps, in order, and their titles.

export const STEPS = ["tools", "agents", "data", "you", "cv", "search", "mail", "model", "passwords", "nights", "finish"] as const;
export type StepId = (typeof STEPS)[number];

export const TITLES: Record<StepId, string> = {
  tools: "Tools",
  agents: "Your agents",
  data: "Your data folder",
  you: "About you",
  cv: "Your CV, experience and stories",
  search: "What you are looking for",
  mail: "Mailbox for portal accounts",
  model: "Model endpoint",
  passwords: "Portal passwords",
  nights: "Notifications and nightly runs",
  finish: "Finish",
};
