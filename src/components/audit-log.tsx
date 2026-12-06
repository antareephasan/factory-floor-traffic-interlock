"use client";

import { Fragment, useState } from "react";
import type {
  AuditLogView,
  Direction,
  HistoryFilters,
  Mode,
} from "./types";
import {
  ACTION_LABELS,
  AUDIT_EVENT_TYPES,
  DIRECTIONS,
  MODES,
} from "./types";
import {
  MODE_LABEL,
  MODE_TONE,
  auditEventLabel,
  formatClock,
  formatDetailEntries,
} from "./format";
import {
  Badge,
  Button,
  Card,
  Field,
  cn,
  selectClass,
} from "./ui";

interface AuditLogProps {
  logs: AuditLogView[];
  count: number;
  loading: boolean;
  error: string | null;
  filters: HistoryFilters;
  disabled: boolean;
  onFiltersChange: (filters: HistoryFilters) => void;
  onRefresh: () => void;
}

const LIMIT_OPTIONS = [50, 100, 200, 500];

export function AuditLog({
  logs,
  count,
  loading,
  error,
  filters,
  disabled,
  onFiltersChange,
  onRefresh,
}: AuditLogProps) {
  const hasFilters = Boolean(
    filters.event_type || filters.direction || filters.mode || filters.limit,
  );
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());

  function toggleRaw(id: number) {
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <Card
      title="Audit & event history"
      subtitle="Append-only log, newest first. Details are shown as key-value pairs; raw JSON is one click away."
      className="min-w-0"
      actions={
        <>
          <Badge tone="neutral">{count} entries</Badge>
          <Button
            variant="secondary"
            size="sm"
            onClick={onRefresh}
            pending={loading}
            disabled={disabled}
          >
            {ACTION_LABELS.refresh}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <Field label="Event type">
            <select
              className={selectClass}
              value={filters.event_type ?? ""}
              onChange={(event) =>
                onFiltersChange({
                  ...filters,
                  event_type: event.target.value || undefined,
                })
              }
              disabled={disabled}
            >
              <option value="">All events</option>
              {AUDIT_EVENT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {auditEventLabel(type)}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Direction">
            <select
              className={selectClass}
              value={filters.direction ?? ""}
              onChange={(event) =>
                onFiltersChange({
                  ...filters,
                  direction: (event.target.value || undefined) as
                    | Direction
                    | undefined,
                })
              }
              disabled={disabled}
            >
              <option value="">Both directions</option>
              {DIRECTIONS.map((direction) => (
                <option key={direction} value={direction}>
                  {direction}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Mode">
            <select
              className={selectClass}
              value={filters.mode ?? ""}
              onChange={(event) =>
                onFiltersChange({
                  ...filters,
                  mode: (event.target.value || undefined) as Mode | undefined,
                })
              }
              disabled={disabled}
            >
              <option value="">All modes</option>
              {MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {MODE_LABEL[mode]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Limit">
            <select
              className={selectClass}
              value={String(filters.limit ?? 100)}
              onChange={(event) =>
                onFiltersChange({
                  ...filters,
                  limit: Number(event.target.value),
                })
              }
              disabled={disabled}
            >
              {LIMIT_OPTIONS.map((limit) => (
                <option key={limit} value={limit}>
                  {limit} rows
                </option>
              ))}
            </select>
          </Field>
        </div>

        {hasFilters && (
          <div className="flex justify-end">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onFiltersChange({})}
              disabled={disabled}
            >
              Clear filters
            </Button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-2 text-xs text-rose-300"
          >
            <span>{error}</span>
            <Button variant="ghost" size="sm" onClick={onRefresh}>
              Retry
            </Button>
          </div>
        )}

        <div
          className={cn(
            "overflow-x-auto rounded-lg border border-slate-800 transition",
            loading && "opacity-60",
          )}
        >
          <table className="w-full min-w-[48rem] border-collapse text-left">
            <thead className="bg-slate-950/80">
              <tr className="text-[9px] uppercase tracking-wider text-slate-500">
                <th className="px-3 py-2 font-semibold">Time</th>
                <th className="px-3 py-2 font-semibold">Event</th>
                <th className="px-3 py-2 font-semibold">Direction</th>
                <th className="px-3 py-2 font-semibold">Mode</th>
                <th className="px-3 py-2 font-semibold">Details</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => {
                const entries = formatDetailEntries(log.details);
                const isOpen = expanded.has(log.id);

                return (
                  <Fragment key={log.id}>
                    <tr className="border-t border-slate-800/70 align-top transition hover:bg-slate-800/30">
                      <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-slate-400">
                        {formatClock(log.created_at)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-xs font-medium text-slate-200">
                        <span title={log.event_type}>
                          {auditEventLabel(log.event_type)}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-xs text-slate-400">
                        {log.direction ?? "—"}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        {log.mode ? (
                          <Badge tone={MODE_TONE[log.mode]}>
                            {MODE_LABEL[log.mode]}
                          </Badge>
                        ) : (
                          <span className="text-xs text-slate-500">—</span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 flex-wrap gap-1">
                            {entries.length === 0 ? (
                              <span className="text-[11px] text-slate-500">
                                No details recorded
                              </span>
                            ) : (
                              entries.map((entry) => (
                                <span
                                  key={entry.key}
                                  title={`${entry.key}: ${entry.value}`}
                                  className="inline-flex max-w-full items-baseline gap-1 rounded-md border border-slate-800 bg-slate-950/60 px-1.5 py-0.5 text-[11px]"
                                >
                                  <span className="text-[9px] uppercase tracking-wider text-slate-500">
                                    {entry.label}
                                  </span>
                                  <span className="break-all text-slate-300">
                                    {entry.value}
                                  </span>
                                </span>
                              ))
                            )}
                          </div>
                          {entries.length > 0 && (
                            <button
                              type="button"
                              onClick={() => toggleRaw(log.id)}
                              aria-expanded={isOpen}
                              className="shrink-0 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[10px] font-medium text-slate-500 transition hover:bg-slate-800/70 hover:text-slate-300"
                            >
                              {isOpen ? "Hide JSON" : "Raw JSON"}
                            </button>
                          )}
                        </div>
                        {isOpen && (
                          <pre className="mt-2 overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-slate-800 bg-slate-950/80 p-2 font-mono text-[10px] leading-relaxed text-slate-400">
                            {JSON.stringify(log.details, null, 2)}
                          </pre>
                        )}
                      </td>
                    </tr>
                  </Fragment>
                );
              })}

              {logs.length === 0 && !loading && (
                <tr>
                  <td
                    colSpan={5}
                    className="px-3 py-8 text-center text-xs text-slate-500"
                  >
                    {hasFilters
                      ? "No audit entries match these filters."
                      : "No audit entries yet for this junction."}
                  </td>
                </tr>
              )}

              {logs.length === 0 && loading && (
                <tr>
                  <td
                    colSpan={5}
                    className="px-3 py-8 text-center text-xs text-slate-500"
                  >
                    Loading audit history…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </Card>
  );
}
