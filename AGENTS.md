# Agent Operating Rules — Factory Floor Traffic & Bay Interlock System

## Architecture Boundaries

- `src/domain/`: Pure, framework-agnostic TypeScript state machine, phase scheduler, safety invariant validators, and command/event arbitration. **Zero imports** from `next`, `react`, `pg`, browser APIs, or wall-clock/timer side effects. Must be directly unit-testable.
- `src/db/`: PostgreSQL connection pool (`pg`), SQL schema (`src/db/schema.sql`), query/repository helpers, and idempotent initialization/seed scripts.
- `src/services/`: Application orchestration layer combining the pure domain engine, per-junction serialized async execution (mutex/queue per `junctionId`), non-blocking transition timers, and PLC controller simulation/ACK handling.
- `src/app/api/`: Next.js App Router REST API route handlers.
- `src/app/` & `src/components/`: Responsive Operator Console UI using React, Next.js App Router, and Tailwind CSS.

## Hard Safety Invariants (Non-Negotiable)

1. **No Conflicting Greens:** `NS` (North-South) and `EW` (East-West) must never both be `GREEN`.
2. **Mandatory Clearance Sequence:** Transitions must follow `GREEN -> YELLOW (5000ms) -> ALL_RED (2000ms) -> GREEN` for the next direction. Never jump directly `GREEN -> GREEN`. Support a configurable timing scale (e.g., via env/config) for fast local testing while defaulting to `5000ms` yellow and `2000ms` all-red.
3. **No Direct State Writes:** Clients submit intents/events/commands (`VEHICLE_ARRIVED`, `VEHICLE_CLEARED`, `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `EMERGENCY`, controller ACKs), never raw signal states.
4. **Desired vs. Actual State:** Track `desired_signals` and `actual_signals` separately alongside `mode` (`AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`) and `controller_status` (`ONLINE`, `OFFLINE`, `DEGRADED`). If `actual_signals` diverges from `desired_signals`, a controller returns `NACK` or `OFFLINE`, or an ACK times out, transition to `DEGRADED` / fail-safe state.

## Coding & Workflow Standards

- **Never** use blocking `sleep()` inside HTTP request handlers.
- **Never** hardcode `"Junction A"` inside domain logic or reusable UI components; support multiple junctions dynamically (`Junction A`, `Junction B`, etc.).
- Keep functions small, strictly typed, and explicit about edge cases.
- After completing a stage, list modified/created files and provide exact verification commands (`npx tsc --noEmit`, unit tests, `curl` checks, or `npm run build`).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
