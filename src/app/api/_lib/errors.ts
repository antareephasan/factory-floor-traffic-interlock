/**
 * HTTP-shaped request error shared by the REST route handlers and the MQTT
 * bridge. Keeping it free of `next/server` lets payload validation be reused
 * outside a Next.js request (the bridge runs in the instrumentation hook).
 */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
