"use client";

import { useState } from "react";
import type { JunctionView, Mode } from "./types";
import { MODE_LABEL } from "./format";
import { Button, Field, cn, inputClass } from "./ui";

interface JunctionSwitcherProps {
  junctions: JunctionView[];
  selectedId: string | null;
  pending: boolean;
  onSelect: (junctionId: string) => void;
  onCreate: (input: { id: string; name: string }) => Promise<boolean>;
}

const JUNCTION_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;

const MODE_DOT: Record<Mode, string> = {
  AUTOMATIC: "bg-emerald-400",
  MANUAL: "bg-sky-400",
  EMERGENCY: "bg-rose-400",
  DEGRADED: "bg-amber-400",
};

const MODE_TEXT: Record<Mode, string> = {
  AUTOMATIC: "text-emerald-400",
  MANUAL: "text-sky-400",
  EMERGENCY: "text-rose-400",
  DEGRADED: "text-amber-400",
};

/** Next unused "junction-x" id / "Junction X" name, derived from live data. */
function suggestJunction(junctions: JunctionView[]): {
  id: string;
  name: string;
} {
  const usedIds = new Set(junctions.map((junction) => junction.id));
  const usedNames = new Set(junctions.map((junction) => junction.name));

  for (let index = 1; index < 26; index += 1) {
    const letter = String.fromCharCode(97 + index);
    const id = `junction-${letter}`;
    const name = `Junction ${letter.toUpperCase()}`;
    if (!usedIds.has(id) && !usedNames.has(name)) return { id, name };
  }

  const suffix = Date.now().toString(36).slice(-4);
  return { id: `junction-${suffix}`, name: `Junction ${suffix.toUpperCase()}` };
}

export function JunctionSwitcher({
  junctions,
  selectedId,
  pending,
  onSelect,
  onCreate,
}: JunctionSwitcherProps) {
  const [formOpen, setFormOpen] = useState(false);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  function openForm() {
    const suggestion = suggestJunction(junctions);
    setId(suggestion.id);
    setName(suggestion.name);
    setError(null);
    setFormOpen(true);
  }

  function closeForm() {
    if (pending) return;
    setFormOpen(false);
    setError(null);
  }

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedId = id.trim();
    const trimmedName = name.trim();

    if (!JUNCTION_ID_PATTERN.test(trimmedId)) {
      setError(
        "Id must be 1–64 lowercase letters, digits or dashes, starting and ending with a letter or digit.",
      );
      return;
    }
    if (!trimmedName) {
      setError("Name is required.");
      return;
    }

    setError(null);
    const created = await onCreate({ id: trimmedId, name: trimmedName });
    if (created) {
      setFormOpen(false);
      setId("");
      setName("");
    }
  }

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900/40 p-3">
      <div className="flex items-center justify-between gap-3 px-1 pb-2">
        <h2 className="text-[10px] font-semibold uppercase tracking-[0.25em] text-slate-500">
          Junctions
        </h2>
        {!formOpen && (
          <Button variant="ghost" size="sm" onClick={openForm}>
            + New junction
          </Button>
        )}
      </div>

      <div className="flex flex-wrap items-stretch gap-2">
        {junctions.map((junction) => {
          const selected = junction.id === selectedId;
          const queued =
            (junction.queue_totals.NS ?? 0) + (junction.queue_totals.EW ?? 0);

          return (
            <button
              key={junction.id}
              type="button"
              onClick={() => onSelect(junction.id)}
              aria-pressed={selected}
              className={cn(
                "group flex min-w-[10.5rem] flex-1 flex-col items-start gap-1 rounded-xl border px-3 py-2 text-left transition sm:flex-none",
                selected
                  ? "border-sky-500/70 bg-sky-500/10 ring-1 ring-sky-500/30"
                  : "border-slate-800 bg-slate-900/60 hover:border-slate-700 hover:bg-slate-800/60",
              )}
            >
              <span className="flex w-full items-center justify-between gap-2">
                <span className="truncate text-sm font-semibold text-slate-100">
                  {junction.name}
                </span>
                <span
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    MODE_DOT[junction.mode],
                  )}
                />
              </span>
              <span className="flex w-full items-center justify-between gap-2 text-[10px] uppercase tracking-wider text-slate-500">
                <span className={cn("font-semibold", MODE_TEXT[junction.mode])}>
                  {MODE_LABEL[junction.mode]}
                </span>
                <span className="whitespace-nowrap">
                  {queued} queued
                </span>
              </span>
            </button>
          );
        })}

        {junctions.length === 0 && (
          <p className="px-1 py-2 text-xs text-slate-500">
            No junctions yet — use “New junction” to create the first one.
          </p>
        )}
      </div>

      {formOpen && (
        <form
          onSubmit={handleSubmit}
          className="mt-3 rounded-xl border border-slate-800 bg-slate-950/50 p-3"
        >
          <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <Field label="Junction id" hint="Used in API paths.">
              <input
                className={inputClass}
                value={id}
                onChange={(event) => setId(event.target.value)}
                placeholder="junction-b"
                disabled={pending}
                required
              />
            </Field>
            <Field label="Display name">
              <input
                className={inputClass}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Junction B"
                disabled={pending}
                required
              />
            </Field>
            <div className="flex gap-2">
              <Button
                type="submit"
                size="md"
                pending={pending}
                disabled={pending}
              >
                Create
              </Button>
              <Button
                variant="secondary"
                size="md"
                onClick={closeForm}
                disabled={pending}
              >
                Cancel
              </Button>
            </div>
          </div>
          {error && (
            <p className="mt-2 text-xs text-rose-300" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

