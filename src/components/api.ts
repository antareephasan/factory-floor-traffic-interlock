/**
 * Thin typed client for the console REST API.
 *
 * Clients only ever submit intents (telemetry / commands / controller
 * responses); signal state is read, never written. `no-store` keeps polling
 * from serving stale snapshots.
 */

import type {
  CommandRequest,
  CommandResponse,
  ControllerRequest,
  ControllerResponseResult,
  CreateJunctionRequest,
  HistoryFilters,
  HistoryResponse,
  JunctionListResponse,
  JunctionResponse,
  TelemetryRequest,
  TelemetryResponse,
  TransportStatus,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Human-readable error text for banners, including the machine code. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    const prefix =
      error.status === 0 ? "" : `${error.status} ${error.code}: `;
    return `${prefix}${error.message}`;
  }
  if (error instanceof Error) return error.message;
  return "Unexpected error.";
}

/** UUID where available, with a timestamp fallback for older browsers. */
export function makeId(prefix: string): string {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}-${suffix}`;
}

/**
 * A request that never settles would leave the polling loop's `inFlight`
 * guard stuck, silently freezing live updates. Bound every call instead.
 */
const REQUEST_TIMEOUT_MS = 10_000;

function timeoutError(): ApiError {
  return new ApiError(
    0,
    "TIMEOUT",
    `The interlock API did not respond within ${REQUEST_TIMEOUT_MS / 1000}s. Live updates will retry automatically.`,
  );
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    let response: Response;

    try {
      response = await fetch(path, {
        ...init,
        cache: "no-store",
        signal: controller.signal,
        headers: init.body
          ? { "content-type": "application/json", ...(init.headers ?? {}) }
          : init.headers,
      });
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      throw new ApiError(
        0,
        "NETWORK_ERROR",
        "Cannot reach the interlock API. Check that the Next.js server and PostgreSQL are running.",
      );
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      if (controller.signal.aborted) throw timeoutError();
      throw new ApiError(
        0,
        "NETWORK_ERROR",
        "The interlock API response could not be read. Live updates will retry automatically.",
      );
    }

    let payload: unknown = null;
    if (text.length > 0) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const body = (payload ?? {}) as {
        error?: { code?: unknown; message?: unknown; details?: unknown };
      };
      const code =
        typeof body.error?.code === "string"
          ? body.error.code
          : `HTTP_${response.status}`;
      const message =
        typeof body.error?.message === "string"
          ? body.error.message
          : `Request failed with status ${response.status}.`;
      const details = body.error?.details;

      throw new ApiError(
        response.status,
        code,
        message,
        typeof details === "object" && details !== null
          ? (details as Record<string, unknown>)
          : undefined,
      );
    }

    return payload as T;
  } finally {
    clearTimeout(timer);
  }
}

const junctionPath = (id: string) =>
  `/api/junctions/${encodeURIComponent(id)}`;

export const api = {
  async getTransport(): Promise<TransportStatus> {
    return request<TransportStatus>("/api/transport");
  },

  async listJunctions(): Promise<JunctionListResponse> {
    return request<JunctionListResponse>("/api/junctions");
  },

  async getJunction(id: string): Promise<JunctionResponse> {
    return request<JunctionResponse>(junctionPath(id));
  },

  async createJunction(
    input: CreateJunctionRequest,
  ): Promise<JunctionResponse> {
    return request<JunctionResponse>("/api/junctions", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async sendTelemetry(input: TelemetryRequest): Promise<TelemetryResponse> {
    return request<TelemetryResponse>("/api/telemetry/events", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async sendCommand(
    junctionId: string,
    command: CommandRequest,
  ): Promise<CommandResponse> {
    return request<CommandResponse>(`${junctionPath(junctionId)}/commands`, {
      method: "POST",
      body: JSON.stringify(command),
    });
  },

  async sendControllerResponse(
    input: ControllerRequest,
  ): Promise<ControllerResponseResult> {
    return request<ControllerResponseResult>("/api/controller/ack", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  async getHistory(
    junctionId: string,
    filters: HistoryFilters = {},
  ): Promise<HistoryResponse> {
    const params = new URLSearchParams();
    if (filters.event_type) params.set("event_type", filters.event_type);
    if (filters.direction) params.set("direction", filters.direction);
    if (filters.mode) params.set("mode", filters.mode);
    if (filters.limit !== undefined) params.set("limit", String(filters.limit));
    if (filters.offset !== undefined) {
      params.set("offset", String(filters.offset));
    }

    const query = params.toString();
    return request<HistoryResponse>(
      `${junctionPath(junctionId)}/history${query ? `?${query}` : ""}`,
    );
  },
};
