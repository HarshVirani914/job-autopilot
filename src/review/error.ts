// A request the dashboard's server refuses, with the HTTP status it answers. Owns nothing else.

/** A refusal of a dashboard request; `status` is the HTTP status. */
export class ReviewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
