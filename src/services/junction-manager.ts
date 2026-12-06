/**
 * Junction orchestration service.
 *
 * Responsibilities:
 *  - serialize every mutation per junctionId (different junctions run in parallel),
 *  - drive the pure domain engine and persist the result before returning,
 *  - own all non-blocking timers (clearance steps, manual TTL, ACK timeout),
 *  - simulate the PLC controller (ACK / NACK / OFFLINE / DELAYED, with delay),
 *  - recover junctions left mid-transition after a process restart.
 *
 * No HTTP request handler ever sleeps: timers fire outside the request as
 * Node `setTimeout` callbacks that re-enter the per-junction queue.
 */

import { nextScheduledTimer, processInput } from "@/domain/engine";
import {
  isDirection,
  type AuditEvent,
  type ControllerResponse,
  type Direction,
  type EngineInput,
  type JunctionState,
  type ScheduledTimer,
  type SignalMap,
  type TimingConfig,
} from "@/domain/types";
import {
  JunctionNotFoundError,
  createJunction as createJunctionRow,
  listJunctions as listJunctionRows,
  loadJunction,
  queryAuditLogs,
  saveJunctionState,
  type AuditLogEntry,
  type AuditLogFilters,
  type CreateJunctionInput,
  type JunctionSnapshot,
  type ProcessedEventRecord,
} from "@/db/repository";
import { controllerSimulationConfig, defaultTimings } from "./config";
import { KeyedSerializer } from "./keyed-serializer";

// Node clamps setTimeout delays to a 32-bit signed integer.
const MAX_TIMEOUT_MS = 2_147_483_647;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
export type CommandConflictCode =
  | "EMERGENCY_ACTIVE"
  | "EMERGENCY_ALREADY_ACTIVE"
  | "JUNCTION_DEGRADED"
  | "CONTROLLER_NOT_ONLINE"
  | "DUPLICATE_MANUAL_OVERRIDE";

export class CommandConflictError extends Error {
  readonly code: CommandConflictCode;
  readonly details: Record<string, unknown>;

  constructor(
    code: CommandConflictCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "CommandConflictError";
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------
export type OperatorCommand =
  | {
      type: "MANUAL_GREEN_REQUEST";
      direction: Direction;
      durationMs?: number;
      requestedBy?: string;
    }
  | { type: "RETURN_TO_AUTOMATIC" }
  | { type: "EMERGENCY"; direction: Direction; reason?: string };

export interface TelemetryOutcome {
  status: "APPLIED" | "DUPLICATE" | "STALE_IGNORED";
  snapshot: JunctionSnapshot;
  auditEvents: AuditEvent[];
}

export interface CommandOutcome {
  status: "APPLIED" | "NO_CHANGE";
  snapshot: JunctionSnapshot;
  auditEvents: AuditEvent[];
}

export interface ControllerAckRequest {
  response: ControllerResponse;
  actualSignals?: SignalMap;
  reason?: string;
  /** Simulated latency before the response is applied (non-blocking). */
  delayMs?: number;
}

export interface ControllerAckOutcome {
  status: "APPLIED" | "SCHEDULED";
  response: ControllerResponse;
  appliesAt: string | null;
  snapshot: JunctionSnapshot;
}

/**
 * Called after a mutation has been committed to PostgreSQL and the in-memory
 * snapshot replaced. Used by the optional MQTT bridge to publish state.
 */
export type StateCommittedListener = (
  snapshot: JunctionSnapshot,
  auditEvents: readonly AuditEvent[],
) => void;

export interface JunctionRecoveryRecord {
  junctionId: string;
  name: string;
  actions: string[];
}

export interface RecoveryReport {
  recovered: JunctionRecoveryRecord[];
  failures: Array<{ junctionId: string; message: string }>;
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------
export class JunctionManager {
  private readonly serializer = new KeyedSerializer();
  private readonly cache = new Map<string, JunctionSnapshot>();
  private readonly timerHandles = new Map<string, NodeJS.Timeout>();
  private readonly delayedResponses = new Set<NodeJS.Timeout>();
  private readonly simulatedSignatures = new Map<string, string>();
  private readonly simulatedAcks = new Set<NodeJS.Timeout>();
  private readonly stateListeners = new Set<StateCommittedListener>();

  /**
   * Registers a committed-state observer (e.g. the MQTT bridge). Returns an
   * unsubscribe function. Listener failures never affect persistence.
   */
  onStateCommitted(listener: StateCommittedListener): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private notifyStateCommitted(
    snapshot: JunctionSnapshot,
    auditEvents: readonly AuditEvent[],
  ): void {
    for (const listener of this.stateListeners) {
      try {
        listener(snapshot, auditEvents);
      } catch (error) {
        console.error(
          `[junction-manager] state listener failed for ${snapshot.junctionId}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------
  async listJunctions(): Promise<JunctionSnapshot[]> {
    const snapshots = await listJunctionRows();
    for (const snapshot of snapshots) {
      if (!this.cache.has(snapshot.junctionId)) {
        this.cache.set(snapshot.junctionId, snapshot);
      }
    }
    return snapshots;
  }

  async getJunction(junctionId: string): Promise<JunctionSnapshot | null> {
    return this.loadSnapshot(junctionId);
  }

  async getHistory(
    junctionId: string,
    filters: AuditLogFilters = {},
  ): Promise<AuditLogEntry[]> {
    await this.requireSnapshot(junctionId);
    return queryAuditLogs(junctionId, filters);
  }

  // -------------------------------------------------------------------------
  // Creation
  // -------------------------------------------------------------------------
  async createJunction(input: CreateJunctionInput): Promise<JunctionSnapshot> {
    const timings: TimingConfig = { ...defaultTimings(), ...input.timings };
    const snapshot = await createJunctionRow({ ...input, timings });

    this.cache.set(snapshot.junctionId, snapshot);
    this.armTimers(snapshot);
    this.notifyStateCommitted(snapshot, []);
    return snapshot;
  }

  // -------------------------------------------------------------------------
  // Telemetry
  // -------------------------------------------------------------------------
  async submitTelemetry(
    event: Extract<EngineInput, { type: "VEHICLE_ARRIVED" | "VEHICLE_CLEARED" }>,
  ): Promise<TelemetryOutcome> {
    return this.serializer.run(event.junctionId, async () => {
      const existing = await this.requireSnapshot(event.junctionId);

      const processedEvent: ProcessedEventRecord = {
        eventId: event.eventId,
        junctionId: event.junctionId,
        sequenceNo: event.sequenceNo,
        eventType: event.type,
        vehicleId: event.vehicleId,
        vehicleType: event.vehicleType,
        direction: event.direction,
        payload: {
          direction: event.direction,
          vehicleType: event.vehicleType,
          vehicleId: event.vehicleId,
          eventType: event.type,
          sequenceNo: event.sequenceNo,
          timestamp: new Date(event.timestampMs).toISOString(),
        },
      };

      const outcome = await this.applyInputLocked(existing, event, {
        processedEvent,
      });

      if (outcome.duplicate) {
        return {
          status: "DUPLICATE",
          snapshot: existing,
          auditEvents: [],
        };
      }

      const stale = outcome.auditEvents.some(
        (audit) => audit.type === "STALE_EVENT_IGNORED",
      );

      return {
        status: stale ? "STALE_IGNORED" : "APPLIED",
        snapshot: outcome.snapshot,
        auditEvents: outcome.auditEvents,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Operator commands
  // -------------------------------------------------------------------------
  async submitCommand(
    junctionId: string,
    command: OperatorCommand,
  ): Promise<CommandOutcome> {
    return this.serializer.run(junctionId, async () => {
      const existing = await this.requireSnapshot(junctionId);
      this.assertCommandAllowed(existing, command);

      const input: EngineInput =
        command.type === "MANUAL_GREEN_REQUEST"
          ? {
              type: "MANUAL_GREEN_REQUEST",
              direction: command.direction,
              ...(command.durationMs === undefined
                ? {}
                : { durationMs: command.durationMs }),
              ...(command.requestedBy === undefined
                ? {}
                : { requestedBy: command.requestedBy }),
            }
          : command.type === "EMERGENCY"
            ? {
                type: "EMERGENCY",
                direction: command.direction,
                ...(command.reason === undefined ? {} : { reason: command.reason }),
              }
            : { type: "RETURN_TO_AUTOMATIC" };

      const outcome = await this.applyInputLocked(existing, input);

      return {
        status: outcome.auditEvents.length > 0 ? "APPLIED" : "NO_CHANGE",
        snapshot: outcome.snapshot,
        auditEvents: outcome.auditEvents,
      };
    });
  }

  /**
   * Explicit controller response. With `delayMs > 0` the response is applied
   * by a timer, so the HTTP call returns immediately (`SCHEDULED`).
   */
  async submitControllerResponse(
    junctionId: string,
    request: ControllerAckRequest,
  ): Promise<ControllerAckOutcome> {
    const current = await this.requireSnapshot(junctionId);
    const delayMs = Math.max(0, Math.trunc(request.delayMs ?? 0));

    if (delayMs === 0) {
      const snapshot = await this.serializer.run(junctionId, () =>
        this.applyControllerResponseLocked(junctionId, request),
      );
      return {
        status: "APPLIED",
        response: request.response,
        appliesAt: null,
        snapshot,
      };
    }

    const appliesAt = new Date(Date.now() + delayMs);
    const handle = setTimeout(() => {
      this.delayedResponses.delete(handle);
      void this.serializer
        .run(junctionId, () =>
          this.applyControllerResponseLocked(junctionId, request),
        )
        .catch((error: unknown) => {
          console.error(
            `[junction-manager] delayed controller response failed for ${junctionId}:`,
            error instanceof Error ? error.message : error,
          );
        });
    }, delayMs);
    handle.unref?.();
    this.delayedResponses.add(handle);

    return {
      status: "SCHEDULED",
      response: request.response,
      appliesAt: appliesAt.toISOString(),
      snapshot: current,
    };
  }

  // -------------------------------------------------------------------------
  // Startup recovery
  // -------------------------------------------------------------------------
  /**
   * Loads every junction and safely resolves or re-arms anything left in
   * flight before the process restarted. Never skips a clearance step: a
   * YELLOW junction only advances to ALL_RED, and an ALL_RED junction only
   * advances to the next green once its own deadline has passed.
   */
  async recoverJunctionsOnStartup(): Promise<RecoveryReport> {
    const snapshots = await listJunctionRows();
    const report: RecoveryReport = { recovered: [], failures: [] };

    for (const snapshot of snapshots) {
      this.cache.set(snapshot.junctionId, snapshot);

      try {
        const actions = await this.serializer.run(snapshot.junctionId, () =>
          this.recoverOne(snapshot.junctionId),
        );
        report.recovered.push({
          junctionId: snapshot.junctionId,
          name: snapshot.name,
          actions,
        });
      } catch (error) {
        report.failures.push({
          junctionId: snapshot.junctionId,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return report;
  }

  private async recoverOne(junctionId: string): Promise<string[]> {
    const actions: string[] = [];
    let current = await this.requireSnapshot(junctionId);
    const now = Date.now();

    if (
      current.state.mode === "MANUAL" &&
      current.state.manualOverrideExpiresAtMs !== null &&
      current.state.manualOverrideExpiresAtMs <= now
    ) {
      current = (
        await this.applyInputLocked(current, {
          type: "TIMER_ELAPSED",
          timerKind: "MANUAL_OVERRIDE_EXPIRY",
        })
      ).snapshot;
      actions.push("MANUAL_OVERRIDE_EXPIRED");
    }

    if (
      current.state.pendingAckDeadlineMs !== null &&
      current.state.pendingAckDeadlineMs <= now
    ) {
      current = (
        await this.applyInputLocked(current, {
          type: "TIMER_ELAPSED",
          timerKind: "ACK_TIMEOUT",
        })
      ).snapshot;
      actions.push("ACK_TIMEOUT_ENFORCED");
    }

    const midClearance =
      current.state.currentPhase === "YELLOW" ||
      (current.state.currentPhase === "ALL_RED" &&
        current.state.targetPhase !== null);

    if (
      midClearance &&
      current.state.transitionEndsAtMs !== null &&
      current.state.transitionEndsAtMs <= now
    ) {
      current = (
        await this.applyInputLocked(current, {
          type: "TIMER_ELAPSED",
          timerKind: "CLEARANCE_PHASE",
        })
      ).snapshot;
      actions.push("CLEARANCE_STEP_ADVANCED");
    }

    // Restore automatic service for an idle all-red junction with demand.
    if (
      current.state.mode === "AUTOMATIC" &&
      current.state.controllerStatus === "ONLINE" &&
      current.state.currentPhase === "ALL_RED" &&
      current.state.transitionEndsAtMs === null
    ) {
      const tick = await this.applyInputLocked(current, { type: "TICK" });
      current = tick.snapshot;
      if (tick.auditEvents.some((audit) => audit.type === "PHASE_CHANGED")) {
        actions.push("AUTOMATIC_SCHEDULE_RESTORED");
      }
    }

    if (current.state.transitionEndsAtMs !== null) {
      actions.push("CLEARANCE_REARMED");
    }
    if (current.state.pendingAckDeadlineMs !== null) {
      actions.push("ACK_TIMEOUT_REARMED");
      this.maybeSimulateController(current);
    }

    // Re-arm even when no engine input was needed (e.g. deadline still ahead).
    this.armTimers(current);
    return actions;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------
  private async loadSnapshot(
    junctionId: string,
  ): Promise<JunctionSnapshot | null> {
    const cached = this.cache.get(junctionId);
    if (cached) return cached;

    const loaded = await loadJunction(junctionId);
    if (loaded) this.cache.set(junctionId, loaded);
    return loaded;
  }

  private async requireSnapshot(junctionId: string): Promise<JunctionSnapshot> {
    const snapshot = await this.loadSnapshot(junctionId);
    if (!snapshot) throw new JunctionNotFoundError(junctionId);
    return snapshot;
  }

  private timingsFor(snapshot: JunctionSnapshot): TimingConfig {
    return { ...defaultTimings(), ...snapshot.timings };
  }

  private assertCommandAllowed(
    snapshot: JunctionSnapshot,
    command: OperatorCommand,
  ): void {
    const { state } = snapshot;
    const online = state.controllerStatus === "ONLINE";

    if (command.type === "MANUAL_GREEN_REQUEST") {
      if (state.mode === "EMERGENCY") {
        throw new CommandConflictError(
          "EMERGENCY_ACTIVE",
          "EMERGENCY mode preempts manual control; wait for the emergency to clear.",
          { mode: state.mode },
        );
      }
      if (state.mode === "DEGRADED") {
        throw new CommandConflictError(
          "JUNCTION_DEGRADED",
          "The junction is DEGRADED and only accepts a controller recovery ACK.",
          { mode: state.mode, controllerStatus: state.controllerStatus },
        );
      }
      if (!online) {
        throw new CommandConflictError(
          "CONTROLLER_NOT_ONLINE",
          "The controller is not ONLINE; manual greens cannot be applied.",
          { controllerStatus: state.controllerStatus },
        );
      }
      if (
        state.mode === "MANUAL" &&
        state.manualOverrideDirection === command.direction
      ) {
        throw new CommandConflictError(
          "DUPLICATE_MANUAL_OVERRIDE",
          `A manual green for ${command.direction} is already active.`,
          { direction: command.direction },
        );
      }
      return;
    }

    if (command.type === "EMERGENCY") {
      if (
        state.mode === "EMERGENCY" &&
        (state.currentPhase === "NS_GREEN" || state.currentPhase === "EW_GREEN") &&
        state.currentPhase === `${command.direction}_GREEN`
      ) {
        throw new CommandConflictError(
          "EMERGENCY_ALREADY_ACTIVE",
          `An emergency green for ${command.direction} is already active.`,
          { direction: command.direction },
        );
      }
      return;
    }

    // A DEGRADED junction recovers by ACKing the all-red fail-safe first; that
    // ACK restores controller ONLINE, which is what the engine requires here.
    if (!online) {
      throw new CommandConflictError(
        "CONTROLLER_NOT_ONLINE",
        "The controller is not ONLINE; acknowledge controller recovery before returning to automatic.",
        { controllerStatus: state.controllerStatus, mode: state.mode },
      );
    }
  }

  private async applyControllerResponseLocked(
    junctionId: string,
    request: ControllerAckRequest,
  ): Promise<JunctionSnapshot> {
    const existing = await this.requireSnapshot(junctionId);
    const input: EngineInput = {
      type: "CONTROLLER_ACK",
      response: request.response,
      ...(request.actualSignals
        ? { actualSignals: { ...request.actualSignals } }
        : {}),
      ...(request.reason ? { reason: request.reason } : {}),
    };

    const outcome = await this.applyInputLocked(existing, input);
    return outcome.snapshot;
  }

  /**
   * Runs one engine input, persists state + audit (+ event dedupe) atomically,
   * then re-arms timers and the simulated controller.
   * Must be called inside the junction's serialized section.
   */
  private async applyInputLocked(
    existing: JunctionSnapshot,
    input: EngineInput,
    options: { processedEvent?: ProcessedEventRecord } = {},
  ): Promise<{
    snapshot: JunctionSnapshot;
    auditEvents: AuditEvent[];
    duplicate: boolean;
  }> {
    const nowMs = Date.now();
    const result = processInput(
      existing.state,
      input,
      nowMs,
      this.timingsFor(existing),
    );

    const saved = await saveJunctionState(result.nextState, {
      auditEvents: result.emittedAuditEvents,
      timings: existing.timings,
      ...(options.processedEvent ? { processedEvent: options.processedEvent } : {}),
    });

    if (!saved) {
      return {
        snapshot: existing,
        auditEvents: [],
        duplicate: true,
      };
    }

    const snapshot: JunctionSnapshot = {
      ...existing,
      state: result.nextState,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.cache.set(existing.junctionId, snapshot);

    this.armTimers(snapshot);
    this.maybeSimulateController(snapshot);
    this.notifyStateCommitted(snapshot, result.emittedAuditEvents);

    return { snapshot, auditEvents: result.emittedAuditEvents, duplicate: false };
  }

  // -------------------------------------------------------------------------
  // Timers
  // -------------------------------------------------------------------------
  private clearTimer(junctionId: string): void {
    const handle = this.timerHandles.get(junctionId);
    if (handle) {
      clearTimeout(handle);
      this.timerHandles.delete(junctionId);
    }
  }

  /** Arms exactly one timer: the earliest deadline implied by the state. */
  private armTimers(snapshot: JunctionSnapshot): void {
    const junctionId = snapshot.junctionId;
    this.clearTimer(junctionId);

    const timer = nextScheduledTimer(snapshot.state);
    if (!timer) return;

    const delay = Math.min(
      Math.max(0, timer.fireAtMs - Date.now()),
      MAX_TIMEOUT_MS,
    );

    const handle = setTimeout(() => {
      this.timerHandles.delete(junctionId);
      void this.runTimer(junctionId).catch((error: unknown) => {
        console.error(
          `[junction-manager] timer failed for ${junctionId}:`,
          error instanceof Error ? error.message : error,
        );
      });
    }, delay);
    handle.unref?.();
    this.timerHandles.set(junctionId, handle);
  }

  private async runTimer(junctionId: string): Promise<void> {
    await this.serializer.run(junctionId, async () => {
      const existing = this.cache.get(junctionId);
      if (!existing) return;

      const timer: ScheduledTimer | null = nextScheduledTimer(existing.state);
      if (!timer) return;

      // Fired early (or clamped): keep waiting for the real deadline.
      if (timer.fireAtMs > Date.now() + 1) {
        this.armTimers(existing);
        return;
      }

      await this.applyInputLocked(existing, {
        type: "TIMER_ELAPSED",
        timerKind: timer.kind,
      });
    });
  }

  // -------------------------------------------------------------------------
  // Controller simulation
  // -------------------------------------------------------------------------
  private signalsMatch(state: JunctionState): boolean {
    return (
      state.desiredSignals.NS === state.actualSignals.NS &&
      state.desiredSignals.EW === state.actualSignals.EW
    );
  }

  /**
   * Simulates the PLC acknowledging a new desired-signal set. One simulation
   * per desired-signal change, so a DELAYED response cannot loop forever.
   */
  private maybeSimulateController(snapshot: JunctionSnapshot): void {
    const simulation = controllerSimulationConfig();
    if (!simulation.response) return;

    const { state } = snapshot;
    if (state.mode === "DEGRADED" || state.controllerStatus !== "ONLINE") return;
    if (state.pendingAckDeadlineMs === null) return;
    if (this.signalsMatch(state)) return;

    const signature = [
      state.currentPhase,
      state.targetPhase,
      state.desiredSignals.NS,
      state.desiredSignals.EW,
    ].join("|");

    if (this.simulatedSignatures.get(snapshot.junctionId) === signature) return;
    this.simulatedSignatures.set(snapshot.junctionId, signature);

    const response = simulation.response;
    const delayMs = Math.max(1, simulation.delayMs);

    const handle = setTimeout(() => {
      this.simulatedAcks.delete(handle);
      void this.serializer
        .run(snapshot.junctionId, async () => {
          const current = this.cache.get(snapshot.junctionId);
          if (!current) return;
          if (current.state.mode === "DEGRADED") return;
          if (current.state.controllerStatus !== "ONLINE") return;
          if (current.state.pendingAckDeadlineMs === null) return;
          if (this.signalsMatch(current.state)) return;

          await this.applyControllerResponseLocked(snapshot.junctionId, {
            response,
            reason: "SIMULATED_PLC",
          });
        })
        .catch((error: unknown) => {
          console.error(
            `[junction-manager] simulated ACK failed for ${snapshot.junctionId}:`,
            error instanceof Error ? error.message : error,
          );
        });
    }, delayMs);
    handle.unref?.();
    this.simulatedAcks.add(handle);
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  /** Stops all timers and forgets cached state (tests / graceful shutdown). */
  shutdown(): void {
    for (const handle of this.timerHandles.values()) clearTimeout(handle);
    this.timerHandles.clear();

    for (const handle of this.delayedResponses) clearTimeout(handle);
    this.delayedResponses.clear();

    for (const handle of this.simulatedAcks) clearTimeout(handle);
    this.simulatedAcks.clear();

    this.simulatedSignatures.clear();
    this.cache.clear();
  }
}

// ---------------------------------------------------------------------------
// Singleton (survives Next.js dev hot reloads)
// ---------------------------------------------------------------------------
const globalForManager = globalThis as typeof globalThis & {
  factoryJunctionManager?: JunctionManager;
};

export function getJunctionManager(): JunctionManager {
  if (!globalForManager.factoryJunctionManager) {
    globalForManager.factoryJunctionManager = new JunctionManager();
  }
  return globalForManager.factoryJunctionManager;
}

/** True when a value is a valid operator direction (re-used by routes). */
export function isValidDirection(value: unknown): value is Direction {
  return isDirection(value);
}
