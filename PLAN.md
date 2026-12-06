# Implementation Plan

- [x] **Stage 0:** Scaffold Next.js 16 (App Router, TypeScript, Tailwind) and install `pg`, `dotenv`, `@types/pg`, `tsx`.
- [ ] **Stage 1:** Create `AGENTS.md`, `SPEC.md`, `PLAN.md`, `.env.local`, `src/db/schema.sql`, `src/db/pool.ts`, and `src/db/seed.ts`; verify tables in PostgreSQL.
- [ ] **Stage 2:** Implement pure `src/domain/` (`types.ts`, `invariants.ts`, `scheduler.ts`, `engine.ts`) and unit tests; verify invariants and scheduling without HTTP or DB.
- [ ] **Stage 3:** Implement per-junction concurrency queue, non-blocking clearance timers, controller ACK simulator, and `src/app/api/*` route handlers; verify typecheck and API behavior.
- [ ] **Stage 4:** Build Operator Console UI (live desired vs. actual signals, queues, real-time updates, manual/emergency/ACK controls, 1-click Concurrent Stress Test button, filterable audit log, junction switcher/creator, loading/error states).
- [ ] **Stage 5:** Write `README.md` with all 6 mandatory sections, run final checks (`npx tsc --noEmit`, `npm run build`), ensure repo visibility, and submit before the deadline.
