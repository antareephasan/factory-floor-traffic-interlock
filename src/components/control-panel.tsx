"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import type {
  CommandRequest,
  CommandResponse,
  ControllerRequest,
  ControllerResponse,
  ControllerResponseResult,
  Direction,
  JunctionView,
  SignalMap,
  SignalState,
  StressSummary,
  TelemetryEventType,
  TelemetryRequest,
  TelemetryResponse,
  VehicleType,
} from "./types";
import {
  ACTION_LABELS,
  CONTROLLER_RESPONSES,
  DIRECTIONS,
  SIGNAL_STATES,
  TELEMETRY_EVENT_TYPES,
  VEHICLE_TYPES,
} from "./types";
import { makeId } from "./api";
import {
  CONTROLLER_RESPONSE_LABEL,
  MODE_LABEL,
  SIGNAL_LABEL,
  TELEMETRY_EVENT_LABEL,
  VEHICLE_LABEL,
  formatClock,
} from "./format";
import {
  Badge,
  Button,
  Field,
  InlineError,
  cn,
  inputClass,
  selectClass,
} from "./ui";

interface ControlPanelProps {
  junction: JunctionView | null;
  pending: string | null;
  onTelemetry: (input: TelemetryRequest) => Promise<TelemetryResponse | null>;
  onCommand: (command: CommandRequest) => Promise<CommandResponse | null>;
  onController: (
    request: Omit<ControllerRequest, "junction_id">,
  ) => Promise<ControllerResponseResult | null>;
  onStressTest: () => Promise<StressSummary | null>;
}

/** Day-to-day operator actions: telemetry, manual override, emergency. */
export function OperationsPanel(props: ControlPanelProps) {
  const busy = props.pending !== null;
  const disabled = !props.junction || busy;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-3">
      <TelemetryForm
        junction={props.junction}
        pending={props.pending}
        disabled={disabled}
        onTelemetry={props.onTelemetry}
      />
      <ManualOverrideForm
        junction={props.junction}
        pending={props.pending}
        disabled={disabled}
        onCommand={props.onCommand}
      />
      <EmergencyForm
        pending={props.pending}
        disabled={disabled}
        onCommand={props.onCommand}
      />
    </div>
  );
}

/** Test and fault simulation: controller responses + concurrency check. */
export function TestLabPanel(props: ControlPanelProps) {
  const busy = props.pending !== null;
  const disabled = !props.junction || busy;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
      <ControllerForm
        junction={props.junction}
        pending={props.pending}
        disabled={disabled}
        onController={props.onController}
      />
      <StressTestCard
        junction={props.junction}
        pending={props.pending}
        disabled={disabled}
        onStressTest={props.onStressTest}
      />
    </div>
  );
}

const ZONE_TONES = {
  default: "border-slate-800",
  danger: "border-rose-500/30",
  accent: "border-sky-500/30",
} as const;

function ZoneCard({
  title,
  description,
  tone = "default",
  footer,
  children,
}: {
  title: string;
  description: string;
  tone?: keyof typeof ZONE_TONES;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={cn(
        "flex flex-col overflow-hidden rounded-2xl border bg-slate-900/60 shadow-lg shadow-black/20 backdrop-blur",
        ZONE_TONES[tone],
      )}
    >
      <header className="border-b border-slate-800/80 px-4 py-3">
        <h3 className="text-sm font-semibold tracking-wide text-slate-100">
          {title}
        </h3>
        <p className="mt-0.5 text-xs leading-relaxed text-slate-400">
          {description}
        </p>
      </header>
      <div className="flex flex-1 flex-col gap-3 p-4">{children}</div>
      {footer && (
        <div className="border-t border-slate-800/70 bg-slate-950/30 px-4 py-2 text-[11px] leading-relaxed text-slate-500">
          {footer}
        </div>
      )}
    </section>
  );
}

function TelemetryForm({
  junction,
  pending,
  disabled,
  onTelemetry,
}: {
  junction: JunctionView | null;
  pending: string | null;
  disabled: boolean;
  onTelemetry: ControlPanelProps["onTelemetry"];
}) {
  const [eventType, setEventType] =
    useState<TelemetryEventType>("VEHICLE_ARRIVED");
  const [direction, setDirection] = useState<Direction>("NS");
  const [vehicleType, setVehicleType] = useState<VehicleType>("TRUCK");
  const [vehicleId, setVehicleId] = useState("");
  const [sequenceNo, setSequenceNo] = useState(() =>
    String((junction?.last_sequence_no ?? 0) + 1),
  );
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!junction) return;

    const trimmedVehicleId = vehicleId.trim();
    const sequence = Number(sequenceNo);

    if (!trimmedVehicleId) {
      setError("Enter a vehicle id.");
      return;
    }
    if (!Number.isInteger(sequence) || sequence < 0) {
      setError("Sequence number must be a non-negative integer.");
      return;
    }

    setError(null);
    const result = await onTelemetry({
      event_type: eventType,
      event_id: makeId("evt"),
      junction_id: junction.id,
      vehicle_id: trimmedVehicleId,
      vehicle_type: vehicleType,
      direction,
      sequence_no: sequence,
      timestamp: new Date().toISOString(),
    });

    if (result) {
      setSequenceNo(String(result.junction.last_sequence_no + 1));
      setVehicleId("");
    }
  }

  return (
    <ZoneCard
      title="Vehicle telemetry"
      description="Simulate a loop detector or bay sensor event. Arrivals and clearances only — the engine decides the phase."
      footer={
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span>
            Last applied sequence:{" "}
            <b className="font-mono text-slate-300">
              #{junction?.last_sequence_no ?? "—"}
            </b>
          </span>
          <span>Idempotent by event id</span>
        </span>
      }
    >
      <form onSubmit={handleSubmit} className="flex flex-1 flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Event">
            <select
              className={selectClass}
              value={eventType}
              onChange={(event) =>
                setEventType(event.target.value as TelemetryEventType)
              }
              disabled={disabled}
            >
              {TELEMETRY_EVENT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {TELEMETRY_EVENT_LABEL[type]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Direction">
            <select
              className={selectClass}
              value={direction}
              onChange={(event) =>
                setDirection(event.target.value as Direction)
              }
              disabled={disabled}
            >
              {DIRECTIONS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Vehicle type">
            <select
              className={selectClass}
              value={vehicleType}
              onChange={(event) =>
                setVehicleType(event.target.value as VehicleType)
              }
              disabled={disabled}
            >
              {VEHICLE_TYPES.map((type) => (
                <option key={type} value={type}>
                  {VEHICLE_LABEL[type]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Sequence no." hint="Out-of-order values are ignored.">
            <input
              className={inputClass}
              type="number"
              min={0}
              step={1}
              value={sequenceNo}
              onChange={(event) => setSequenceNo(event.target.value)}
              disabled={disabled}
              required
            />
          </Field>

          <div className="sm:col-span-2">
            <Field label="Vehicle id">
              <input
                className={inputClass}
                value={vehicleId}
                onChange={(event) => setVehicleId(event.target.value)}
                placeholder="FL-104"
                disabled={disabled}
                required
              />
            </Field>
          </div>
        </div>

        {error && <InlineError>{error}</InlineError>}

        <Button
          type="submit"
          className="mt-auto w-full"
          pending={pending === ACTION_LABELS.telemetry}
          disabled={disabled}
        >
          {eventType === "VEHICLE_ARRIVED"
            ? "Send vehicle arrived"
            : "Send vehicle cleared"}
        </Button>
      </form>
    </ZoneCard>
  );
}

function ManualOverrideForm({
  junction,
  pending,
  disabled,
  onCommand,
}: {
  junction: JunctionView | null;
  pending: string | null;
  disabled: boolean;
  onCommand: ControlPanelProps["onCommand"];
}) {
  const [direction, setDirection] = useState<Direction>("NS");
  const [ttlSeconds, setTtlSeconds] = useState("60");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = ttlSeconds.trim();

    let durationMs: number | undefined;
    if (trimmed !== "") {
      const seconds = Number(trimmed);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        setError("TTL must be a positive number of seconds.");
        return;
      }
      durationMs = Math.round(seconds * 1000);
    }

    setError(null);
    await onCommand({
      command_type: "MANUAL_GREEN_REQUEST",
      direction,
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
      requested_by: "operator-console",
    });
  }

  async function handleReturn() {
    setError(null);
    await onCommand({ command_type: "RETURN_TO_AUTOMATIC" });
  }

  const manual = junction?.manual_override;

  return (
    <ZoneCard
      title="Manual override"
      description="Request a green for one direction. Clearance still runs yellow → all red before the next green."
      footer={
        <span className="flex flex-wrap items-center justify-between gap-2">
          <span>
            Current mode:{" "}
            <b className="text-slate-300">
              {junction ? MODE_LABEL[junction.mode] : "—"}
            </b>
          </span>
          <span>
            {manual?.direction
              ? `Override ${manual.direction} until ${
                  manual.expires_at
                    ? formatClock(manual.expires_at)
                    : "further notice"
                }`
              : "No override active"}
          </span>
        </span>
      }
    >
      <form onSubmit={handleSubmit} className="flex flex-1 flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Green direction">
            <select
              className={selectClass}
              value={direction}
              onChange={(event) =>
                setDirection(event.target.value as Direction)
              }
              disabled={disabled}
            >
              {DIRECTIONS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </Field>

          <Field label="TTL (seconds)" hint="Empty uses the junction default.">
            <input
              className={inputClass}
              type="number"
              min={1}
              step={1}
              value={ttlSeconds}
              onChange={(event) => setTtlSeconds(event.target.value)}
              placeholder="default"
              disabled={disabled}
            />
          </Field>
        </div>

        {error && <InlineError>{error}</InlineError>}

        <div className="mt-auto grid gap-2 sm:grid-cols-2">
          <Button
            type="submit"
            pending={pending === ACTION_LABELS.manual}
            disabled={disabled}
          >
            Request {direction} green
          </Button>
          <Button
            variant="secondary"
            onClick={handleReturn}
            pending={pending === ACTION_LABELS.returnToAutomatic}
            disabled={disabled}
          >
            Return to auto
          </Button>
        </div>
      </form>
    </ZoneCard>
  );
}

function EmergencyForm({
  pending,
  disabled,
  onCommand,
}: {
  pending: string | null;
  disabled: boolean;
  onCommand: ControlPanelProps["onCommand"];
}) {
  const [direction, setDirection] = useState<Direction>("EW");
  const [reason, setReason] = useState("");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const result = await onCommand({
      command_type: "EMERGENCY",
      direction,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    });
    if (result) setReason("");
  }

  return (
    <ZoneCard
      title="Emergency preemption"
      description="Immediately preempts automatic or manual service for the selected direction using the safe clearance sequence."
      tone="danger"
      footer="Emergency mode stays active until an operator returns the junction to automatic."
    >
      <form onSubmit={handleSubmit} className="flex flex-1 flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Emergency direction">
            <select
              className={selectClass}
              value={direction}
              onChange={(event) =>
                setDirection(event.target.value as Direction)
              }
              disabled={disabled}
            >
              {DIRECTIONS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Reason" hint="Optional, recorded in the audit log.">
            <input
              className={inputClass}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder="Ambulance approaching"
              maxLength={500}
              disabled={disabled}
            />
          </Field>
        </div>

        <Button
          type="submit"
          variant="danger"
          className="mt-auto w-full"
          pending={pending === ACTION_LABELS.emergency}
          disabled={disabled}
        >
          Trigger {direction} emergency
        </Button>
      </form>
    </ZoneCard>
  );
}

const CONTROLLER_SEND_LABEL: Record<ControllerResponse, string> = {
  ACK: "Send acknowledgement",
  NACK: "Send rejection",
  OFFLINE: "Send offline",
  DELAYED: "Send late acknowledgement",
};

function ControllerForm({
  junction,
  pending,
  disabled,
  onController,
}: {
  junction: JunctionView | null;
  pending: string | null;
  disabled: boolean;
  onController: ControlPanelProps["onController"];
}) {
  const [response, setResponse] = useState<ControllerResponse>("ACK");
  const [delayMs, setDelayMs] = useState("0");
  const [divergent, setDivergent] = useState(false);
  const [nsSignal, setNsSignal] = useState<SignalState>("GREEN");
  const [ewSignal, setEwSignal] = useState<SignalState>("RED");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    const delay = Number(delayMs || "0");
    if (!Number.isInteger(delay) || delay < 0) {
      setError("Delay must be a non-negative integer (ms).");
      return;
    }

    const actualSignals: SignalMap | undefined = divergent
      ? { NS: nsSignal, EW: ewSignal }
      : undefined;

    setError(null);
    await onController({
      response,
      ...(delay > 0 ? { delay_ms: delay } : {}),
      ...(actualSignals ? { actual_signals: actualSignals } : {}),
      reason: "OPERATOR_CONSOLE",
    });
  }

  return (
    <ZoneCard
      title="Controller simulator"
      description="Stand in for the PLC acknowledgement path. Use a deliberate NACK, OFFLINE or mismatch to verify the fail-safe."
      footer={
        <span>
          Pending ACK deadline:{" "}
          <b className="font-mono text-slate-300">
            {junction?.pending_ack_deadline_at
              ? formatClock(junction.pending_ack_deadline_at)
              : "none"}
          </b>
        </span>
      }
    >
      <form onSubmit={handleSubmit} className="flex flex-1 flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Response">
            <select
              className={selectClass}
              value={response}
              onChange={(event) =>
                setResponse(event.target.value as ControllerResponse)
              }
              disabled={disabled}
            >
              {CONTROLLER_RESPONSES.map((item) => (
                <option key={item} value={item}>
                  {CONTROLLER_RESPONSE_LABEL[item]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Delay (ms)" hint="Above 0 schedules the response.">
            <input
              className={inputClass}
              type="number"
              min={0}
              step={1}
              value={delayMs}
              onChange={(event) => setDelayMs(event.target.value)}
              disabled={disabled}
            />
          </Field>
        </div>

        <label className="flex items-start gap-2 rounded-lg border border-slate-800 bg-slate-950/40 px-2.5 py-2 text-[11px] text-slate-400">
          <input
            type="checkbox"
            className="mt-0.5 h-3.5 w-3.5 accent-sky-500"
            checked={divergent}
            onChange={(event) => setDivergent(event.target.checked)}
            disabled={disabled || response !== "ACK"}
          />
          <span>
            Report custom actual signals — verifies the DEGRADED fail-safe on
            divergence.
          </span>
        </label>

        {divergent && response === "ACK" && (
          <div className="grid gap-3 sm:grid-cols-2">
            {DIRECTIONS.map((direction) => {
              const value = direction === "NS" ? nsSignal : ewSignal;
              const onChange =
                direction === "NS" ? setNsSignal : setEwSignal;

              return (
                <Field key={direction} label={`Actual ${direction}`}>
                  <select
                    className={selectClass}
                    value={value}
                    onChange={(event) =>
                      onChange(event.target.value as SignalState)
                    }
                    disabled={disabled}
                  >
                    {SIGNAL_STATES.map((state) => (
                      <option key={state} value={state}>
                        {SIGNAL_LABEL[state]}
                      </option>
                    ))}
                  </select>
                </Field>
              );
            })}
          </div>
        )}

        {error && <InlineError>{error}</InlineError>}

        <Button
          type="submit"
          variant="secondary"
          className="mt-auto w-full"
          pending={pending === ACTION_LABELS.controller}
          disabled={disabled}
        >
          {CONTROLLER_SEND_LABEL[response]}
        </Button>
      </form>
    </ZoneCard>
  );
}

const HIGHLIGHT_RING: Record<"OK" | "VIOLATION", string> = {
  OK: "border-emerald-500/30 bg-emerald-500/5",
  VIOLATION: "border-rose-500/50 bg-rose-500/10",
};

const SIGNAL_PILL: Record<SignalState, string> = {
  GREEN: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
  YELLOW: "border-amber-400/40 bg-amber-400/10 text-amber-300",
  RED: "border-rose-500/40 bg-rose-500/10 text-rose-300",
};

function StressTestCard({
  junction,
  pending,
  disabled,
  onStressTest,
}: {
  junction: JunctionView | null;
  pending: string | null;
  disabled: boolean;
  onStressTest: () => Promise<StressSummary | null>;
}) {
  const [summary, setSummary] = useState<StressSummary | null>(null);

  async function handleClick() {
    const result = await onStressTest();
    if (result) setSummary(result);
  }

  return (
    <ZoneCard
      title="Concurrent stress test"
      description="Fires five mixed requests at once — two arrivals, an emergency, a conflicting manual green and a clearance — against the per-junction queue."
      tone="accent"
      footer="Rejections are expected. Two conflicting greens never are."
    >
      <div className="flex flex-wrap gap-1.5">
        <Badge tone="sky">2 arrivals</Badge>
        <Badge tone="red">Emergency</Badge>
        <Badge tone="purple">Manual green</Badge>
        <Badge tone="neutral">Clearance</Badge>
      </div>

      <Button
        onClick={handleClick}
        className="w-full"
        pending={pending === ACTION_LABELS.stress}
        disabled={disabled || !junction}
      >
        Run 5 concurrent requests
      </Button>

      {summary && (
        <div
          className={cn(
            "space-y-2.5 rounded-xl border px-3 py-2.5 text-xs",
            HIGHLIGHT_RING[summary.invariant],
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold text-slate-200">
              {summary.accepted}/{summary.total} accepted · {summary.rejected}{" "}
              rejected
            </span>
            <Badge tone={summary.invariant === "OK" ? "green" : "red"}>
              {summary.invariant === "OK"
                ? "No conflicting greens"
                : "Safety violation"}
            </Badge>
          </div>

          <ul className="space-y-1">
            {summary.details.map((detail) => {
              const separator = detail.indexOf(": ");
              const label =
                separator === -1 ? detail : detail.slice(0, separator);
              const message =
                separator === -1 ? "" : detail.slice(separator + 2);
              const accepted = message.trim() === "accepted";

              return (
                <li
                  key={detail}
                  className="flex items-start justify-between gap-2"
                >
                  <span className="text-slate-300">{label}</span>
                  <span
                    className={cn(
                      "shrink-0 text-right",
                      accepted ? "text-emerald-300" : "text-amber-300",
                    )}
                  >
                    {message}
                  </span>
                </li>
              );
            })}
          </ul>

          {summary.finalSignals && (
            <div className="flex flex-wrap items-center gap-1.5 border-t border-white/10 pt-2">
              <span className="text-[10px] uppercase tracking-wider text-slate-500">
                Final actual
              </span>
              {DIRECTIONS.map((direction) => (
                <span
                  key={direction}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[10px] font-semibold",
                    SIGNAL_PILL[summary.finalSignals![direction]],
                  )}
                >
                  {direction} {SIGNAL_LABEL[summary.finalSignals![direction]]}
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </ZoneCard>
  );
}
