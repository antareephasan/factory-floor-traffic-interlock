import { NextResponse } from "next/server";
import { HttpError } from "./errors";

/** An error with an explicit HTTP status and machine-readable code. */
export { HttpError };

export function jsonOk<T>(body: T, status = 200): NextResponse {
  return NextResponse.json(body, { status });
}

export function jsonError(
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): NextResponse {
  return NextResponse.json(
    { error: { code, message, ...(Object.keys(details).length > 0 ? { details } : {}) } },
    { status },
  );
}

/** Reads a JSON object body; malformed input becomes a 400, never a crash. */
export async function readJsonObject(
  request: Request,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "INVALID_BODY", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

function errorName(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const name = (error as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unexpected server error.";
}

/**
 * Maps every expected failure to a clear status code and error body.
 *
 * Errors are recognised by `name` as well as `instanceof`: Next.js bundles the
 * service/data layers separately from route handlers, so a class imported in
 * two graphs can be the same type yet a different identity.
 */
export function handleRouteError(error: unknown): NextResponse {
  if (error instanceof HttpError) {
    return jsonError(error.status, error.code, error.message, error.details);
  }

  const name = errorName(error);

  if (name === "JunctionNotFoundError") {
    const junctionId = (error as { junctionId?: unknown }).junctionId;
    return jsonError(404, "JUNCTION_NOT_FOUND", errorMessage(error), {
      ...(typeof junctionId === "string" ? { junction_id: junctionId } : {}),
    });
  }
  if (name === "JunctionAlreadyExistsError") {
    return jsonError(409, "JUNCTION_ALREADY_EXISTS", errorMessage(error));
  }
  if (name === "CommandConflictError") {
    const conflict = error as { code?: unknown; details?: unknown };
    return jsonError(
      409,
      typeof conflict.code === "string" ? conflict.code : "COMMAND_CONFLICT",
      errorMessage(error),
      typeof conflict.details === "object" && conflict.details !== null
        ? (conflict.details as Record<string, unknown>)
        : {},
    );
  }
  if (name === "RepositoryDataError") {
    console.error("[api] persisted data integrity error:", errorMessage(error));
    return jsonError(500, "DATA_INTEGRITY_ERROR", errorMessage(error));
  }
  if (name === "RangeError") {
    return jsonError(400, "INVALID_CONFIGURATION", errorMessage(error));
  }

  console.error("[api] unhandled error:", error);
  return jsonError(500, "INTERNAL_ERROR", "Unexpected server error.");
}

/** Extracts the route id from Next.js 16 async params. */
export async function readJunctionId(
  context: { params: Promise<{ id: string }> },
): Promise<string> {
  const { id } = await context.params;
  if (!id || !id.trim()) {
    throw new HttpError(400, "INVALID_JUNCTION_ID", "Junction id is required.");
  }
  return id;
}
