"use client";

import { useEffect, useState } from "react";
import type { Direction, JunctionView, SignalState } from "./types";
import { DIRECTIONS, SIGNAL_STATES, VEHICLE_TYPES } from "./types";
import {
  CONTROLLER_LABEL,
  CONTROLLER_TONE,
  MODE_LABEL,
  MODE_TONE,
  PHASE_LABEL,
  SIGNAL_LABEL,
  VEHICLE_DOT,
  VEHICLE_LABEL,
  formatRelative,
  formatSignalMap,
  formatWait,
} from "./format";
import { Badge, Card, cn } from "./ui";

const ACTIVE_LAMP: Record<SignalState, string> = {
  GREEN:
    "border-emerald-300 bg-emerald-400 shadow-[0_0_14px_rgba(52,211,153,0.9)]",
  YELLOW:
    "border-amber-300 bg-amber-400 shadow-[0_0_14px_rgba(251,191,36,0.9)]",
  RED: "border-rose-400 bg-rose-500 shadow-[0_0_14px_rgba(244,63,94,0.85)]",
};

const LAMP_TEXT: Record<SignalState, string> = {
  GREEN: "text-emerald-300",
  YELLOW: "text-amber-300",
  RED: "text-rose-400",
};

type AlertTone = "critical" | "warning" | "info" | "clear";

const ALERT_STYLES: Record<AlertTone, string> = {
  critical: "border-rose-500/50 bg-rose-500/10 text-rose-100",
  warning: "border-amber-400/45 bg-amber-400/10 text-amber-100",
  info: "border-sky-500/40 bg-sky-500/10 text-sky-100",
  clear: "border-emerald-500/35 bg-emerald-500/10 text-emerald-100",
};

const ALERT_MARK: Record<AlertTone, string> = {
  critical: "bg-rose-500 text-slate-950",
  warning: "bg-amber-400 text-slate-950",
  info: "bg-sky-400 text-slate-950",
  clear: "bg-emerald-400 text-slate-950",
};

/** Client clock that starts after mount to avoid hydration mismatches. */
function useNow(intervalMs: number): number | null {
  const [now, setNow] = useState<number | null>(null);

  useEffect(() => {
    // Defer the first tick out of the effect body: setting state synchronously
    // here would trigger a cascading render before the commit completes.
    const initial = window.setTimeout(() => setNow(Date.now()), 0);
    const handle = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(handle);
    };
  }, [intervalMs]);

  return now;
}

export function IntersectionView({ junction }: { junction: JunctionView }) {
  const now = useNow(500);

  return (
    <Card
      title="Intersection safety"
      subtitle={`${junction.name} · ${junction.id}`}
      actions={
        <>
          <Badge tone={MODE_TONE[junction.mode]}>
            {MODE_LABEL[junction.mode]} mode
          </Badge>
          <Badge tone={CONTROLLER_TONE[junction.controller_status]}>
            Controller {CONTROLLER_LABEL[junction.controller_status]}
          </Badge>
          <Badge tone="neutral">{PHASE_LABEL[junction.current_phase]}</Badge>
        </>
      }
    >
      <div className="space-y-4">
        <SafetyBanner junction={junction} now={now} />

        <div className="grid gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
            {DIRECTIONS.map((direction) => (
              <DirectionCard
                key={direction}
                junction={junction}
                direction={direction}
                now={now}
              />
            ))}
          </div>
          <QueueMatrix junction={junction} now={now} />
        </div>

        <Diagnostics junction={junction} now={now} />
      </div>
    </Card>
  );
}

function SafetyBanner({
  junction,
  now,
}: {
  junction: JunctionView;
  now: number | null;
}) {
  const bothGreenDesired =
    junction.desired_signals.NS === "GREEN" &&
    junction.desired_signals.EW === "GREEN";
  const bothGreenActual =
    junction.actual_signals.NS === "GREEN" &&
    junction.actual_signals.EW === "GREEN";
  const divergence = DIRECTIONS.filter(
    (direction) =>
      junction.desired_signals[direction] !== junction.actual_signals[direction],
  );

  const critical: string[] = [];
  const warnings: string[] = [];

  if (bothGreenDesired || bothGreenActual) {
    const scope =
      bothGreenDesired && bothGreenActual
        ? "both desired and actual states"
        : bothGreenDesired
          ? "the desired state"
          : "the PLC's actual state";
    critical.push(
      `Both NS and EW report GREEN in ${scope}. Stop traffic and inspect the controller now.`,
    );
  }
  if (junction.controller_status === "OFFLINE") {
    critical.push(
      "The controller is OFFLINE. The junction holds all-red until it reconnects.",
    );
  }
  if (junction.mode === "DEGRADED") {
    critical.push(
      "The junction is DEGRADED. Fail-safe all-red is enforced and command intents are rejected.",
    );
  }
  if (junction.mode === "EMERGENCY") {
    warnings.push(
      "Emergency preemption is active. Automatic and manual service are suspended.",
    );
  }
  if (divergence.length > 0) {
    warnings.push(
      `${divergence
        .map(
          (direction) =>
            `${direction}: desired ${SIGNAL_LABEL[
              junction.desired_signals[direction]
            ].toLowerCase()}, actual ${SIGNAL_LABEL[
              junction.actual_signals[direction]
            ].toLowerCase()}`,
        )
        .join(" · ")}. Awaiting controller confirmation.`,
    );
  }
  if (junction.controller_status === "DEGRADED") {
    warnings.push(
      "The controller reports DEGRADED. Acknowledgements may be delayed or rejected.",
    );
  }

  let tone: AlertTone;
  let title: string;
  let messages: string[];

  if (critical.length > 0) {
    tone = "critical";
    title = "Safety interlock fault";
    messages = [...critical, ...warnings];
  } else if (warnings.length > 0) {
    tone = "warning";
    title = "Controller attention required";
    messages = warnings;
  } else if (junction.mode === "MANUAL") {
    tone = "info";
    title = "Manual control active";
    const manual = junction.manual_override;
    messages = [
      manual.direction
        ? `Manual override is serving ${manual.direction} until ${formatRelative(
            manual.expires_at,
            now,
          )}. The clearance sequence still runs yellow → all red.`
        : "Manual mode is active and automatic scheduling is paused.",
    ];
  } else {
    tone = "clear";
    title = "All clear — signals confirmed";
    messages = [
      `Desired matches actual (${formatSignalMap(
        junction.actual_signals,
      )}). Automatic scheduling is serving the floor.`,
    ];
  }

  return (
    <div
      role={tone === "critical" || tone === "warning" ? "alert" : "status"}
      className={cn(
        "flex items-start gap-3 rounded-xl border px-3.5 py-3",
        ALERT_STYLES[tone],
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full text-sm font-bold",
          ALERT_MARK[tone],
        )}
      >
        {tone === "clear" ? "✓" : "!"}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-semibold">{title}</p>
        <ul className="mt-1 space-y-0.5">
          {messages.map((message) => (
            <li
              key={message}
              className="text-xs leading-relaxed opacity-90"
            >
              {message}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function DirectionCard({
  junction,
  direction,
  now,
}: {
  junction: JunctionView;
  direction: Direction;
  now: number | null;
}) {
  const desired = junction.desired_signals[direction];
  const actual = junction.actual_signals[direction];
  const mismatch = desired !== actual;
  const total = junction.queue_totals[direction] ?? 0;
  const oldest = junction.queues
    .filter((entry) => entry.direction === direction)
    .map((entry) => entry.oldest_arrival_at)
    .filter((value): value is string => value !== null)
    .sort()[0] ?? null;
  const longName = direction === "NS" ? "North–South" : "East–West";

  return (
    <article
      className={cn(
        "rounded-xl border p-3.5",
        mismatch
          ? "border-amber-400/50 bg-amber-400/5"
          : "border-slate-800 bg-slate-950/40",
      )}
    >
      <header className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold tracking-tight text-slate-100">
            {direction}
          </h3>
          <p className="text-[11px] text-slate-500">{longName} approach</p>
        </div>
        <div className="text-right">
          <p className="font-mono text-2xl font-semibold leading-none tabular-nums text-slate-100">
            {total}
          </p>
          <p className="mt-1 text-[10px] uppercase tracking-wider text-slate-500">
            queued
          </p>
        </div>
      </header>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <SignalReadout label="Desired" state={desired} />
        <SignalReadout label="Actual" state={actual} />
      </div>

      <footer className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 pt-2 text-[11px] text-slate-500">
        <span>
          {junction.current_phase === `${direction}_GREEN`
            ? "Currently serving"
            : "Waiting for green"}
          {junction.target_phase === `${direction}_GREEN` &&
            junction.current_phase !== `${direction}_GREEN` &&
            " · next green"}
        </span>
        <span>
          {total > 0 && oldest
            ? `Oldest wait ${formatWait(oldest, now)}`
            : "No vehicles waiting"}
        </span>
      </footer>

      {mismatch && (
        <p className="mt-2 text-[11px] font-medium text-amber-300">
          Not confirmed — desired {SIGNAL_LABEL[desired].toLowerCase()}, actual{" "}
          {SIGNAL_LABEL[actual].toLowerCase()}.
        </p>
      )}
    </article>
  );
}

function SignalReadout({
  label,
  state,
}: {
  label: string;
  state: SignalState;
}) {
  return (
    <div className="rounded-lg border border-slate-800/80 bg-slate-900/60 px-2.5 py-2">
      <p className="text-[9px] font-semibold uppercase tracking-wider text-slate-500">
        {label}
      </p>
      <div className="mt-1 flex items-center gap-1.5">
        {SIGNAL_STATES.map((candidate) => (
          <span
            key={candidate}
            title={SIGNAL_LABEL[candidate]}
            className={cn(
              "h-3.5 w-3.5 rounded-full border-2 transition",
              candidate === state
                ? ACTIVE_LAMP[candidate]
                : "border-slate-700 bg-slate-800/80",
            )}
          />
        ))}
        <span
          className={cn(
            "ml-auto text-xs font-semibold",
            LAMP_TEXT[state],
          )}
        >
          {SIGNAL_LABEL[state]}
        </span>
      </div>
    </div>
  );
}

function QueueMatrix({
  junction,
  now,
}: {
  junction: JunctionView;
  now: number | null;
}) {
  const totals = VEHICLE_TYPES.map((vehicleType) =>
    DIRECTIONS.reduce((sum, direction) => {
      const entry = junction.queues.find(
        (queue) =>
          queue.direction === direction &&
          queue.vehicle_type === vehicleType,
      );
      return sum + Math.max(0, entry?.count ?? 0);
    }, 0),
  );
  const grandTotal = totals.reduce((sum, value) => sum + value, 0);

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-950/40 p-3.5">
      <header className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-slate-100">
            Queue by priority
          </h3>
          <p className="text-[11px] text-slate-500">
            Highest priority first · oldest wait per direction
          </p>
        </div>
        <p className="whitespace-nowrap font-mono text-xs tabular-nums text-slate-400">
          {grandTotal} total
        </p>
      </header>

      <table className="mt-2 w-full border-collapse text-left">
        <thead>
          <tr className="text-[9px] uppercase tracking-wider text-slate-500">
            <th className="py-1.5 pr-2 font-semibold">Priority</th>
            <th className="px-2 py-1.5 text-right font-semibold">NS</th>
            <th className="px-2 py-1.5 text-right font-semibold">EW</th>
            <th className="pl-2 py-1.5 text-right font-semibold">All</th>
          </tr>
        </thead>
        <tbody>
          {VEHICLE_TYPES.map((vehicleType, index) => (
            <tr key={vehicleType} className="border-t border-slate-800/70">
              <th scope="row" className="py-1.5 pr-2 font-normal">
                <span className="flex items-center gap-1.5 text-xs text-slate-300">
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full",
                      VEHICLE_DOT[vehicleType],
                    )}
                  />
                  {VEHICLE_LABEL[vehicleType]}
                </span>
              </th>
              {DIRECTIONS.map((direction) => {
                const entry = junction.queues.find(
                  (queue) =>
                    queue.direction === direction &&
                    queue.vehicle_type === vehicleType,
                );
                const count = Math.max(0, entry?.count ?? 0);

                return (
                  <td
                    key={direction}
                    className="px-2 py-1.5 text-right align-middle"
                  >
                    <span
                      className={cn(
                        "font-mono text-sm tabular-nums",
                        count > 0
                          ? "font-semibold text-slate-100"
                          : "text-slate-600",
                      )}
                    >
                      {count}
                    </span>
                    {count > 0 && entry?.oldest_arrival_at && (
                      <span className="ml-1 text-[10px] text-slate-500">
                        {formatWait(entry.oldest_arrival_at, now)}
                      </span>
                    )}
                  </td>
                );
              })}
              <td className="pl-2 py-1.5 text-right font-mono text-sm font-semibold tabular-nums text-slate-200">
                {totals[index]}
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className="border-t border-slate-700 text-[11px] uppercase tracking-wider text-slate-400">
            <th scope="row" className="py-2 pr-2 text-left font-semibold">
              Direction total
            </th>
            {DIRECTIONS.map((direction) => (
              <td
                key={direction}
                className="px-2 py-2 text-right font-mono text-sm font-semibold tabular-nums text-slate-100"
              >
                {junction.queue_totals[direction] ?? 0}
              </td>
            ))}
            <td className="pl-2 py-2 text-right font-mono text-sm font-semibold tabular-nums text-slate-100">
              {grandTotal}
            </td>
          </tr>
        </tfoot>
      </table>
    </section>
  );
}

function Diagnostics({
  junction,
  now,
}: {
  junction: JunctionView;
  now: number | null;
}) {
  const manual = junction.manual_override;

  const items: Array<{ label: string; value: string }> = [
    { label: "Last sequence", value: String(junction.last_sequence_no) },
    {
      label: "Clearance ends",
      value: formatRelative(junction.transition_ends_at, now),
    },
    {
      label: "ACK deadline",
      value: formatRelative(junction.pending_ack_deadline_at, now),
    },
    {
      label: "Manual override",
      value: manual.direction
        ? `${manual.direction} · ${formatRelative(manual.expires_at, now)}`
        : "None",
    },
    {
      label: "Phase / target",
      value: `${PHASE_LABEL[junction.current_phase]}${
        junction.target_phase ? ` → ${PHASE_LABEL[junction.target_phase]}` : ""
      }`,
    },
    { label: "Timings", value: timingSummary(junction) },
  ];

  return (
    <details className="group rounded-xl border border-slate-800/70 bg-slate-950/30">
      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 px-3 py-2 text-[11px] text-slate-500 [&::-webkit-details-marker]:hidden">
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-semibold uppercase tracking-wider text-slate-400">
            Diagnostics
          </span>
          <span>
            Sequence <b className="font-mono text-slate-300">#{junction.last_sequence_no}</b>
          </span>
          <span>
            Clearance{" "}
            <b className="font-mono text-slate-300">
              {formatRelative(junction.transition_ends_at, now)}
            </b>
          </span>
          <span>
            ACK{" "}
            <b className="font-mono text-slate-300">
              {formatRelative(junction.pending_ack_deadline_at, now)}
            </b>
          </span>
        </span>
        <span className="whitespace-nowrap text-slate-400 transition group-open:text-slate-300">
          Details <span className="group-open:hidden">▾</span>
          <span className="hidden group-open:inline">▴</span>
        </span>
      </summary>

      <dl className="grid gap-2 border-t border-slate-800/70 px-3 py-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {items.map((item) => (
          <div key={item.label} className="min-w-0">
            <dt className="text-[9px] uppercase tracking-wider text-slate-500">
              {item.label}
            </dt>
            <dd className="truncate font-mono text-[11px] text-slate-300">
              {item.value}
            </dd>
          </div>
        ))}
      </dl>
    </details>
  );
}

function timingSummary(junction: JunctionView): string {
  const yellow = junction.timings.yellowDurationMs;
  const allRed = junction.timings.allRedDurationMs;
  const scale = junction.timings.clearanceScale;

  if (yellow === undefined && allRed === undefined) return "Server defaults";

  return [
    yellow === undefined ? null : `yellow ${yellow}ms`,
    allRed === undefined ? null : `all-red ${allRed}ms`,
    scale === undefined ? null : `scale ×${scale}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
