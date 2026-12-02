// The one way the core says no. A command refused for a reason is refused with this error,
// and every surface shows its message as it is, so the dashboard, the CLI and an agent are
// never told different things.

export class Refusal extends Error {
  override name = "Refusal";
}
