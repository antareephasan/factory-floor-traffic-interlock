"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, describeError, makeId } from "./api";
import type {
  AuditLogView,
  CommandRequest,
  CommandResponse,
  ControllerRequest,
  ControllerResponseResult,
  HistoryFilters,
  JunctionView,
  StressSummary,
  TelemetryRequest,
  TelemetryResponse,
  TransportStatus,
} from "./types";
import { ACTION_LABELS } from "./types";
import { PHASE_LABEL } from "./format";
import { AuditLog } from "./audit-log";
import { OperationsPanel, TestLabPanel } from "./control-panel";
import { IntersectionView } from "./intersection-view";
import { JunctionSwitcher } from "./junction-switcher";
import {
  Badge,
  Button,
  Card,
  Spinner,
  cn,
} from "./ui";

const POLL_INTERVAL_MS = 2000;
const TRANSPORT_POLL_MS = 5000;

type ConsoleZone = "operations" | "lab";

const ZONES: Array<{
  id: ConsoleZone;
  label: string;
  hint: string;
}> = [
  {
    id: "operations",
    label: "Operations",
    hint: "Telemetry, manual override and emergency preemption for day-to-day control.",
  },
  {
    id: "lab",
    label: "Test & fault lab",
    hint: "Controller simulator and concurrency checks for fault testing.",
  },
];

interface Toast {
  id: number;
  tone: "success" | "error";
  title: string;
  message: string;
}

const TOAST_LIMIT = 3;
const TOAST_SUCCESS_MS = 4500;
const TOAST_ERROR_MS = 9000;
const TOAST_EXIT_MS = 180;

export function OperatorConsole() {
  const [junctions, setJunctions] = useState<JunctionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<JunctionView | null>(null);
  const [logs, setLogs] = useState<AuditLogView[]>([]);
  const [logCount, setLogCount] = useState(0);
  const [filters, setFilters] = useState<HistoryFilters>({});
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [live, setLive] = useState(true);
  const [zone, setZone] = useState<ConsoleZone>("operations");
  const [transport, setTransport] = useState<TransportStatus | null>(null);

  const selectedIdRef = useRef<string | null>(null);
  const filtersRef = useRef<HistoryFilters>({});
  const snapshotRef = useRef<JunctionView | null>(null);
  const inFlight = useRef(false);
  const historyVersion = useRef(0);
  const nextToastId = useRef(0);

  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  const pushToast = useCallback((toast: Omit<Toast, "id">) => {
    nextToastId.current += 1;
    const id = nextToastId.current;
    setToasts((current) =>
      [...current, { ...toast, id }].slice(-TOAST_LIMIT),
    );
  }, []);

  const dismissToast = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const loadAll = useCallback(
    async (
      preferredId?: string | null,
      options: { silent?: boolean } = {},
    ): Promise<void> => {
      if (inFlight.current) return;
      inFlight.current = true;
      if (!options.silent) setRefreshing(true);

      try {
        const list = await api.listJunctions();
        setJunctions(list.junctions);

        const wanted = preferredId ?? selectedIdRef.current;
        const target =
          list.junctions.find((junction) => junction.id === wanted) ??
          list.junctions[0] ??
          null;

        if (!target) {
          selectedIdRef.current = null;
          setSelectedId(null);
          setSnapshot(null);
          setLogs([]);
          setLogCount(0);
          setConnectionError(null);
          setLastUpdated(Date.now());
          return;
        }

        const version = historyVersion.current + 1;
        historyVersion.current = version;

        const [detail, history] = await Promise.all([
          api.getJunction(target.id),
          api.getHistory(target.id, filtersRef.current),
        ]);

        selectedIdRef.current = target.id;
        setSelectedId(target.id);
        setSnapshot(detail.junction);
        setConnectionError(null);
        setLastUpdated(Date.now());

        // A filter change during the poll wins over this (older) history read.
        if (historyVersion.current === version) {
          setLogs(history.logs);
          setLogCount(history.count);
          setHistoryError(null);
        }
      } catch (error) {
        setConnectionError(describeError(error));
      } finally {
        inFlight.current = false;
        setRefreshing(false);
        setLoading(false);
      }
    },
    [],
  );

  const loadHistory = useCallback(
    async (
      junctionId: string | null,
      nextFilters: HistoryFilters,
    ): Promise<void> => {
      if (!junctionId) {
        setLogs([]);
        setLogCount(0);
        return;
      }

      const version = historyVersion.current + 1;
      historyVersion.current = version;
      setHistoryLoading(true);
      setHistoryError(null);

      try {
        const response = await api.getHistory(junctionId, nextFilters);
        if (historyVersion.current !== version) return;
        setLogs(response.logs);
        setLogCount(response.count);
      } catch (error) {
        if (historyVersion.current !== version) return;
        setHistoryError(describeError(error));
      } finally {
        if (historyVersion.current === version) setHistoryLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    // Defer the first load out of the effect body: loadAll updates state
    // synchronously when it starts, which would cascade renders on mount.
    const handle = window.setTimeout(() => {
      void loadAll(null);
    }, 0);
    return () => window.clearTimeout(handle);
  }, [loadAll]);

  useEffect(() => {
    if (!live) return;

    const handle = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void loadAll(selectedIdRef.current, { silent: true });
    }, POLL_INTERVAL_MS);

    return () => window.clearInterval(handle);
  }, [live, loadAll]);

  // Transport status is independent of junction polling: a broker hiccup must
  // not surface as a console connection error, and REST always stays available.
  useEffect(() => {
    let cancelled = false;

    async function loadTransport() {
      try {
        const status = await api.getTransport();
        if (!cancelled) setTransport(status);
      } catch {
        // Keep the last known status; the badge defaults to REST-only.
      }
    }

    void loadTransport();
    const handle = window.setInterval(loadTransport, TRANSPORT_POLL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(handle);
    };
  }, []);

  useEffect(() => {
    function handleVisibility() {
      if (document.visibilityState === "visible") {
        void loadAll(selectedIdRef.current, { silent: true });
      }
    }

    document.addEventListener("visibilitychange", handleVisibility);
    return () =>
      document.removeEventListener("visibilitychange", handleVisibility);
  }, [loadAll]);

  async function perform<T>(
    label: string,
    task: () => Promise<T>,
    describe: (result: T) => string,
  ): Promise<T | null> {
    setPending(label);

    try {
      const result = await task();
      pushToast({
        tone: "success",
        title: label,
        message: describe(result),
      });
      return result;
    } catch (error) {
      pushToast({
        tone: "error",
        title: `${label} rejected`,
        message: describeError(error),
      });
      return null;
    } finally {
      setPending(null);
    }
  }

  function selectJunction(junctionId: string) {
    if (junctionId === selectedIdRef.current) return;
    selectedIdRef.current = junctionId;
    setSelectedId(junctionId);
    setSnapshot(null);
    setLogs([]);
    setLogCount(0);
    void loadAll(junctionId);
  }

  function changeFilters(next: HistoryFilters) {
    filtersRef.current = next;
    setFilters(next);
    void loadHistory(selectedIdRef.current, next);
  }

  function handleTelemetry(input: TelemetryRequest) {
    return perform<TelemetryResponse>(
      ACTION_LABELS.telemetry,
      async () => {
        const result = await api.sendTelemetry(input);
        await loadAll(input.junction_id, { silent: true });
        return result;
      },
      (result) =>
        `${result.status} · ${input.direction} now has ${result.junction.queue_totals[input.direction]} queued vehicle(s).`,
    );
  }

  function handleCommand(command: CommandRequest) {
    const junctionId = selectedIdRef.current;
    if (!junctionId) {
      pushToast({
        tone: "error",
        title: "No junction selected",
        message: "Select or create a junction before sending commands.",
      });
      return Promise.resolve(null);
    }

    const label =
      command.command_type === "MANUAL_GREEN_REQUEST"
        ? ACTION_LABELS.manual
        : command.command_type === "EMERGENCY"
          ? ACTION_LABELS.emergency
          : ACTION_LABELS.returnToAutomatic;

    return perform<CommandResponse>(
      label,
      async () => {
        const result = await api.sendCommand(junctionId, command);
        await loadAll(junctionId, { silent: true });
        return result;
      },
      (result) =>
        `${result.status} · mode ${result.junction.mode}, phase ${PHASE_LABEL[result.junction.current_phase]}. ${result.audit.length} audit event(s) recorded.`,
    );
  }

  function handleController(request: Omit<ControllerRequest, "junction_id">) {
    const junctionId = selectedIdRef.current;
    if (!junctionId) {
      pushToast({
        tone: "error",
        title: "No junction selected",
        message: "Select a junction before sending a controller response.",
      });
      return Promise.resolve(null);
    }

    return perform<ControllerResponseResult>(
      ACTION_LABELS.controller,
      async () => {
        const result = await api.sendControllerResponse({
          ...request,
          junction_id: junctionId,
        });
        await loadAll(junctionId, { silent: true });
        return result;
      },
      (result) => {
        const when =
          result.status === "SCHEDULED"
            ? `scheduled for ${
                result.applies_at
                  ? new Date(result.applies_at).toLocaleTimeString()
                  : "later"
              }`
            : "applied";
        return `${result.response} ${when} · controller ${result.junction.controller_status}, mode ${result.junction.mode}.`;
      },
    );
  }

  async function handleStressTest(): Promise<StressSummary | null> {
    const junctionId = selectedIdRef.current;
    const current = snapshotRef.current;

    if (!junctionId || !current) {
      pushToast({
        tone: "error",
        title: ACTION_LABELS.stress,
        message: "Select a junction before running the stress test.",
      });
      return null;
    }

    setPending(ACTION_LABELS.stress);

    const baseSequence = current.last_sequence_no;
    const stamp = makeId("stress");
    const truckId = `${stamp}-truck`;
    const forkliftId = `${stamp}-forklift`;

    const requests: Array<{ label: string; run: () => Promise<unknown> }> = [
      {
        label: "TRUCK arrival NS",
        run: () =>
          api.sendTelemetry({
            event_type: "VEHICLE_ARRIVED",
            event_id: makeId("evt"),
            junction_id: junctionId,
            vehicle_id: truckId,
            vehicle_type: "TRUCK",
            direction: "NS",
            sequence_no: baseSequence + 1,
            timestamp: new Date().toISOString(),
          }),
      },
      {
        label: "FORKLIFT arrival EW",
        run: () =>
          api.sendTelemetry({
            event_type: "VEHICLE_ARRIVED",
            event_id: makeId("evt"),
            junction_id: junctionId,
            vehicle_id: forkliftId,
            vehicle_type: "FORKLIFT",
            direction: "EW",
            sequence_no: baseSequence + 2,
            timestamp: new Date().toISOString(),
          }),
      },
      {
        label: "EMERGENCY preemption EW",
        run: () =>
          api.sendCommand(junctionId, {
            command_type: "EMERGENCY",
            direction: "EW",
            reason: "Concurrent stress test",
          }),
      },
      {
        label: "MANUAL green NS",
        run: () =>
          api.sendCommand(junctionId, {
            command_type: "MANUAL_GREEN_REQUEST",
            direction: "NS",
            duration_ms: 15_000,
            requested_by: "stress-test",
          }),
      },
      {
        label: "FORKLIFT cleared EW",
        run: () =>
          api.sendTelemetry({
            event_type: "VEHICLE_CLEARED",
            event_id: makeId("evt"),
            junction_id: junctionId,
            vehicle_id: forkliftId,
            vehicle_type: "FORKLIFT",
            direction: "EW",
            sequence_no: baseSequence + 3,
            timestamp: new Date().toISOString(),
          }),
      },
    ];

    try {
      const results = await Promise.allSettled(
        requests.map((request) => request.run()),
      );

      const details = results.map((result, index) =>
        result.status === "fulfilled"
          ? `${requests[index].label}: accepted`
          : `${requests[index].label}: ${describeError(result.reason)}`,
      );
      const accepted = results.filter(
        (result) => result.status === "fulfilled",
      ).length;

      // Give server timers a moment to advance clearance, then read back.
      await new Promise((resolve) => setTimeout(resolve, 400));

      let finalJunction: JunctionView | null = null;
      try {
        const response = await api.getJunction(junctionId);
        finalJunction = response.junction;
        snapshotRef.current = finalJunction;
        setSnapshot(finalJunction);
      } catch (error) {
        setConnectionError(describeError(error));
      }

      const violation = finalJunction
        ? (finalJunction.desired_signals.NS === "GREEN" &&
            finalJunction.desired_signals.EW === "GREEN") ||
          (finalJunction.actual_signals.NS === "GREEN" &&
            finalJunction.actual_signals.EW === "GREEN")
        : false;

      const summary: StressSummary = {
        total: requests.length,
        accepted,
        rejected: requests.length - accepted,
        details,
        invariant: violation ? "VIOLATION" : "OK",
        finalSignals: finalJunction?.actual_signals ?? null,
      };

      pushToast({
        tone: violation ? "error" : "success",
        title: ACTION_LABELS.stress,
        message: `${accepted}/${requests.length} requests accepted. ${
          violation
            ? "Conflicting greens detected — safety invariant violated."
            : "Serialization held: no conflicting greens."
        }`,
      });

      void loadAll(junctionId, { silent: true });
      return summary;
    } finally {
      setPending(null);
    }
  }

  async function handleCreateJunction(input: {
    id: string;
    name: string;
  }): Promise<boolean> {
    setPending(ACTION_LABELS.createJunction);

    try {
      const result = await api.createJunction(input);
      pushToast({
        tone: "success",
        title: "Junction created",
        message: `${result.junction.name} (${result.junction.id}) is ready for telemetry.`,
      });
      selectedIdRef.current = result.junction.id;
      setSelectedId(result.junction.id);
      setSnapshot(result.junction);
      snapshotRef.current = result.junction;
      await loadAll(result.junction.id);
      return true;
    } catch (error) {
      pushToast({
        tone: "error",
        title: "Junction creation rejected",
        message: describeError(error),
      });
      return false;
    } finally {
      setPending(null);
    }
  }

  const busy = pending !== null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-6 lg:px-8">
        <header className="flex flex-col gap-3 border-b border-slate-800/70 pb-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-[10px] font-semibold uppercase tracking-[0.3em] text-sky-400">
                Factory floor traffic &amp; bay interlock
              </p>
              <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white">
                Operator Console
              </h1>
              <p className="mt-1 max-w-2xl text-sm text-slate-400">
                Scan safety status first, then work in a zone: day-to-day
                operations or the test &amp; fault lab. Every action is an
                intent — the engine owns the safe clearance sequence.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
            <TransportBadge transport={transport} />

            <button
              type="button"
              onClick={() => setLive((value) => !value)}
              aria-pressed={live}
              title={
                !live
                  ? "Live updates are paused. Select to resume 2-second polling."
                  : connectionError
                    ? `Live polling retries every ${POLL_INTERVAL_MS / 1000}s after an error: ${connectionError}`
                    : `Live updates poll REST every ${POLL_INTERVAL_MS / 1000}s. Last sync ${
                        lastUpdated === null
                          ? "pending"
                          : new Date(lastUpdated).toLocaleTimeString()
                      }.`
              }
              className={cn(
                "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider transition",
                !live
                  ? "border-slate-700 bg-slate-800/60 text-slate-400"
                  : connectionError
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-300"
                    : "border-emerald-500/40 bg-emerald-500/10 text-emerald-300",
              )}
            >
              <span
                aria-hidden="true"
                className={cn(
                  "h-1.5 w-1.5 rounded-full",
                  !live
                    ? "bg-slate-500"
                    : connectionError
                      ? "animate-pulse bg-amber-400"
                      : "animate-pulse bg-emerald-400",
                )}
              />
              {!live
                ? "Paused"
                : connectionError
                  ? `Live · ${POLL_INTERVAL_MS / 1000}s · retrying`
                  : `Live · ${POLL_INTERVAL_MS / 1000}s poll`}
            </button>

            <span className="text-[11px] text-slate-500">
              {lastUpdated === null
                ? "Waiting for data…"
                : `Updated ${new Date(lastUpdated).toLocaleTimeString()}`}
            </span>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadAll(selectedIdRef.current)}
              pending={refreshing}
              disabled={busy}
            >
              Refresh
            </Button>
            </div>
          </div>

          {busy && (
            <p
              aria-live="polite"
              className="flex items-center gap-2 text-[11px] text-sky-300"
            >
              <Spinner className="h-3 w-3" />
              {pending} — waiting for the server to serialize this request…
            </p>
          )}
        </header>

        <JunctionSwitcher
          junctions={junctions}
          selectedId={selectedId}
          pending={pending === ACTION_LABELS.createJunction}
          onSelect={selectJunction}
          onCreate={handleCreateJunction}
        />

        {connectionError && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-200"
          >
            <div>
              <p className="font-semibold uppercase tracking-wider">
                Server / connection error
              </p>
              <p className="mt-0.5 opacity-90">{connectionError}</p>
            </div>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadAll(selectedIdRef.current)}
            >
              Retry
            </Button>
          </div>
        )}

        {snapshot ? (
          <>
            <IntersectionView junction={snapshot} />

            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div
                  role="tablist"
                  aria-label="Console zones"
                  className="inline-flex rounded-xl border border-slate-800 bg-slate-900/60 p-1"
                >
                  {ZONES.map((item) => {
                    const selected = zone === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => setZone(item.id)}
                        className={cn(
                          "whitespace-nowrap rounded-lg px-3 py-1.5 text-xs font-semibold transition",
                          selected
                            ? "bg-sky-500 text-slate-950 shadow-sm"
                            : "text-slate-400 hover:bg-slate-800/70 hover:text-slate-200",
                        )}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
                <p className="text-[11px] text-slate-500">
                  {ZONES.find((item) => item.id === zone)?.hint}
                </p>
              </div>

              {zone === "operations" ? (
                <OperationsPanel
                  key={snapshot.id}
                  junction={snapshot}
                  pending={pending}
                  onTelemetry={handleTelemetry}
                  onCommand={handleCommand}
                  onController={handleController}
                  onStressTest={handleStressTest}
                />
              ) : (
                <TestLabPanel
                  key={snapshot.id}
                  junction={snapshot}
                  pending={pending}
                  onTelemetry={handleTelemetry}
                  onCommand={handleCommand}
                  onController={handleController}
                  onStressTest={handleStressTest}
                />
              )}
            </section>

            <AuditLog
              logs={logs}
              count={logCount}
              loading={historyLoading}
              error={historyError}
              filters={filters}
              disabled={busy}
              onFiltersChange={changeFilters}
              onRefresh={() =>
                void loadHistory(selectedIdRef.current, filtersRef.current)
              }
            />
          </>
        ) : junctions.length === 0 && !loading ? (
          <Card title="No junctions configured">
            <div className="flex flex-col items-start gap-2 py-6 text-sm text-slate-400">
              <p>Create a junction above to begin monitoring the factory floor.</p>
              <Badge tone="neutral">POST /api/junctions</Badge>
            </div>
          </Card>
        ) : (
          <LoadingState />
        )}

      </div>

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: Toast[];
  onDismiss: (id: number) => void;
}) {
  return (
    <div
      role="region"
      aria-label="Action notifications"
      className="pointer-events-none fixed bottom-5 right-5 z-50 flex w-[calc(100vw-2.5rem)] max-w-sm flex-col gap-2 sm:w-full"
    >
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: Toast;
  onDismiss: (id: number) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (hovered || exiting) return;
    const duration = toast.tone === "error" ? TOAST_ERROR_MS : TOAST_SUCCESS_MS;
    const handle = window.setTimeout(() => setExiting(true), duration);
    return () => window.clearTimeout(handle);
  }, [hovered, exiting, toast.tone]);

  useEffect(() => {
    if (!exiting) return;
    const handle = window.setTimeout(() => onDismiss(toast.id), TOAST_EXIT_MS);
    return () => window.clearTimeout(handle);
  }, [exiting, onDismiss, toast.id]);

  const isError = toast.tone === "error";

  return (
    <div
      role={isError ? "alert" : "status"}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={cn(
        "pointer-events-auto w-full rounded-xl border bg-slate-900/95 p-4 text-sm shadow-xl shadow-black/40 backdrop-blur transition-colors",
        isError
          ? "border-rose-500/50 text-rose-100"
          : "border-emerald-500/50 text-emerald-100",
        exiting ? "toast-exit" : "toast-enter",
      )}
    >
      <div className="flex items-start gap-3">
        <span
          aria-hidden="true"
          className={cn(
            "mt-1.5 h-2 w-2 shrink-0 rounded-full",
            isError ? "bg-rose-400" : "bg-emerald-400",
          )}
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-wider">
            {toast.title}
          </p>
          <p className="mt-0.5 text-xs leading-relaxed opacity-90">
            {toast.message}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setExiting(true)}
          aria-label="Dismiss notification"
          className="rounded-md px-1.5 py-0.5 text-base leading-none opacity-70 transition hover:bg-white/10 hover:opacity-100"
        >
          ×
        </button>
      </div>
    </div>
  );
}

function TransportBadge({ transport }: { transport: TransportStatus | null }) {
  const mqtt = transport?.mqtt;

  let label = "REST API";
  let tone = "border-slate-700 bg-slate-800/60 text-slate-300";
  let dot = "bg-sky-400";
  let title =
    "REST API is active. MQTT is not configured (MQTT_BROKER_URL is unset or blank).";

  if (mqtt?.enabled) {
    const broker = mqtt.broker ?? "configured broker";
    const prefix = mqtt.topic_prefix ? ` · prefix ${mqtt.topic_prefix}` : "";

    if (mqtt.status === "connected") {
      label = "REST + MQTT";
      tone = "border-emerald-500/40 bg-emerald-500/10 text-emerald-300";
      dot = "animate-pulse bg-emerald-400";
      title = `REST API active · MQTT connected to ${broker}${prefix}.`;
    } else if (mqtt.status === "connecting" || mqtt.status === "reconnecting") {
      label = `REST + MQTT · ${mqtt.status}`;
      tone = "border-amber-500/40 bg-amber-500/10 text-amber-300";
      dot = "animate-pulse bg-amber-400";
      title = `REST API active · MQTT ${mqtt.status} to ${broker}${prefix}.`;
    } else {
      label = "REST + MQTT · offline";
      tone = "border-rose-500/40 bg-rose-500/10 text-rose-300";
      dot = "bg-rose-400";
      title = `REST API active · MQTT offline (${broker}${prefix}).`;
    }
  }

  return (
    <span
      role="status"
      title={title}
      className={cn(
        "inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider",
        tone,
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden="true" />
      {label}
    </span>
  );
}

function LoadingState() {
  return (
    <div className="space-y-4" aria-busy="true" aria-live="polite">
      <span className="sr-only">Loading junction state…</span>
      <div className="h-80 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/50" />
      <div className="h-10 w-72 animate-pulse rounded-xl border border-slate-800 bg-slate-900/50" />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="h-72 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/50" />
        <div className="h-72 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/50" />
        <div className="h-72 animate-pulse rounded-2xl border border-slate-800 bg-slate-900/50" />
      </div>
    </div>
  );
}
