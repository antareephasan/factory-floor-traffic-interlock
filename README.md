# Factory Floor Traffic & Bay Interlock System

An event-driven traffic controller and operator console for shared factory-floor
junctions. It serializes rapid vehicle telemetry per junction, schedules NS/EW
green phases deterministically, enforces a mandatory yellow → all-red clearance,
tracks desired vs. actual PLC signals, and persists an immutable audit trail in
PostgreSQL.

Built with Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS 4 and a
plain `pg` PostgreSQL layer. No ORM and no external state store. The REST API is
always active. An optional MQTT bridge (disabled unless `MQTT_BROKER_URL` is set)
accepts the same telemetry and command payloads as REST, and the console header
shows a transport badge: **REST API** when MQTT is not configured, or
**REST + MQTT** with `connecting` / `reconnecting` / `offline` state when a
broker is configured.

---

## Setup & Run

### Prerequisites

- Node.js 22+ (developed on Node v22.15.1) and npm
- PostgreSQL 14+ (developed against a local PostgreSQL instance)
- pgAdmin (optional UI for creating the database / inspecting tables)

### 1. Create the database

Using pgAdmin:

1. Connect to your local PostgreSQL server.
2. Right-click **Databases → Create → Database…**
3. Name it `factory_interlock` (any name works; it must match `DATABASE_URL`).

Or from `psql`:

```sql
CREATE DATABASE factory_interlock;
```

### 2. Configure `.env.local`

Create `.env.local` in the project root (it is git-ignored):

```bash
DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/factory_interlock
```

`src/db/pool.ts` loads `.env.local`, then `.env`, but never overrides a
`DATABASE_URL` already present in the process environment. No other variable is
required; the optional tuning variables are listed below.

### 3. Install, seed, run

```bash
npm install
npx tsx src/db/seed.ts   # applies src/db/schema.sql idempotently + seeds junction-a
npm run dev              # http://localhost:3000
```

`seed.ts` is safe to re-run: DDL uses `CREATE ... IF NOT EXISTS` / `DROP
CONSTRAINT IF EXISTS`, and the seed uses `ON CONFLICT DO NOTHING`, so live state
and counters are never reset.

The server also runs the same idempotent initialization on every boot from
`src/instrumentation.ts`, before startup recovery and before the first request.
That means a brand-new database (for example a fresh Railway PostgreSQL service)
creates its tables automatically; the manual `seed.ts` step is only needed if
you want to initialize the schema without starting the server. Schema
application is serialized with a PostgreSQL advisory lock so several instances
can boot at once safely.

### 4. Verification commands

```bash
npx tsc --noEmit                              # typecheck
npx tsx --test src/domain/engine.test.ts      # 17 pure domain tests
npm run build                                 # production build
```

There is intentionally no `npm test` script; the test command above is the one
used by this project.

### Optional environment variables

| Variable | Default | Effect |
|---|---|---|
| `DATABASE_URL` | — (required) | PostgreSQL connection string |
| `YELLOW_DURATION_MS` | `5000` | Base yellow clearance duration |
| `ALL_RED_DURATION_MS` | `2000` | Base all-red clearance duration |
| `CLEARANCE_SCALE` | `1` | Multiplier applied only to yellow/all-red (e.g. `0.02` → 100 ms / 40 ms) |
| `ACK_TIMEOUT_MS` | `2000` | Time the PLC has to ACK a desired-signal change |
| `MANUAL_OVERRIDE_TTL_MS` | `60000` | Default manual-green lifetime |
| `CONTROLLER_SIMULATION` | `ACK` | Built-in simulated PLC response (`ACK`, `DELAYED`, `NACK`, `OFFLINE`, or `off`/`none`/`disabled`) |
| `CONTROLLER_SIMULATION_DELAY_MS` | `40` | Delay before the simulated PLC responds |
| `MQTT_BROKER_URL` | — (unset disables MQTT) | Broker URL, e.g. `mqtt://localhost:1883` |
| `MQTT_TOPIC_PREFIX` | `factory-interlock` | Prefix for all subscribed/published topics |
| `MQTT_USERNAME` | — | Optional broker username |
| `MQTT_PASSWORD` | — | Optional broker password |

Fast local demo (full clearance cycle in well under a second):

```bash
CLEARANCE_SCALE=0.02 CONTROLLER_SIMULATION_DELAY_MS=20 npm run dev
```

To drive acknowledgements only through `POST /api/controller/ack`:

```bash
CONTROLLER_SIMULATION=off npm run dev
```

### Optional MQTT transport

The REST API is always active; MQTT is an optional second transport layer. The
bridge is a clean no-op unless `MQTT_BROKER_URL` is set (unset or blank creates
no client and changes nothing). It starts from `src/instrumentation.ts` after
startup recovery, without blocking server boot, and connects in the background
(auto-reconnecting on disconnect).

The console header badge reflects live transport status: **REST API** when MQTT
is not configured, **REST + MQTT** when connected, and
**REST + MQTT · connecting / reconnecting / offline** while the broker link is
not up. The badge reads `GET /api/transport`, which reports only a sanitized
broker label (`protocol://host:port`); `MQTT_USERNAME`, `MQTT_PASSWORD`, URL
credentials, query strings and fragments are never returned.

```bash
curl -s http://localhost:3000/api/transport
# MQTT unset:
# {"rest":{"active":true},"mqtt":{"enabled":false,"status":"disabled","broker":null,"topic_prefix":null}}
# MQTT connected:
# {"rest":{"active":true},"mqtt":{"enabled":true,"status":"connected","broker":"mqtt://localhost:1883","topic_prefix":"factory-interlock"}}
```

```bash
MQTT_BROKER_URL=mqtt://localhost:1883 npm run dev
# optional: MQTT_TOPIC_PREFIX=factory-interlock MQTT_USERNAME=... MQTT_PASSWORD=...
```

Topics (default prefix `factory-interlock`):

| Direction | Topic | Payload |
|---|---|---|
| in | `<prefix>/telemetry/events` | Same JSON body as `POST /api/telemetry/events` (including `junction_id`, `event_id`, `sequence_no`) |
| in | `<prefix>/junctions/+/commands` | Same JSON body as `POST /api/junctions/:id/commands`; `junction_id` may be omitted because the topic supplies it |
| out | `<prefix>/junctions/<id>/state` | Retained junction snapshot, same shape as `GET /api/junctions/:id`'s `junction` |

A payload `junction_id` that conflicts with the command topic is rejected
(logged, not applied); the topic is the source of truth. Invalid JSON,
validation failures, unknown junctions and command conflicts are logged and
dropped without stopping the bridge. State snapshots are published after each
committed mutation and again for every junction when the bridge (re)connects.

Both inbound payloads are byte-for-byte the REST bodies. Working examples:

```jsonc
// factory-interlock/telemetry/events  (same body as POST /api/telemetry/events)
{
  "event_type": "VEHICLE_ARRIVED",
  "event_id": "mqtt-evt-1",
  "junction_id": "junction-a",
  "vehicle_id": "FL-201",
  "vehicle_type": "FORKLIFT",
  "direction": "NS",
  "sequence_no": 1,
  "timestamp": "2026-01-01T00:00:00.000Z"
}

// factory-interlock/junctions/junction-a/commands  (same body as the REST route;
// junction_id is optional because the topic supplies it)
{
  "command_type": "MANUAL_GREEN_REQUEST",
  "direction": "NS",
  "duration_ms": 15000
}
```

#### Quick local broker (Docker)

```bash
# anonymous local broker on port 1883; one line for reviewers
docker run -it --rm --name mqtt -p 1883:1883 \
  eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf
```

#### Eclipse Mosquitto on Windows

1. Install Mosquitto from <https://mosquitto.org/download/>, keeping the default
   location `C:\Program Files\mosquitto`. The installer registers a Windows
   service that normally starts on port `1883`.
2. Confirm the service exists and check its state:

   ```bat
   sc query mosquitto
   ```

3. To run the broker in the foreground with verbose packet logs, stop the
   service first so it releases the port, then start the console broker:

   ```bat
   net stop mosquitto
   "C:\Program Files\mosquitto\mosquitto.exe" -v
   ```

   Add `-p 1884` if you prefer a different port; then point the app at it with
   `MQTT_BROKER_URL=mqtt://localhost:1884`.
4. If startup fails with an "Address already in use" / socket error `10048`,
   another broker is already bound to `1883` (a running Mosquitto service,
   Docker container, or another MQTT broker). Find and stop it:

   ```bat
   netstat -ano | findstr :1883
   net stop mosquitto
   ```

5. When finished, restart the service with `net start mosquitto` (the app
   reconnects automatically).

Quick local test with Docker and the Mosquitto CLI clients:

```bash
# 1. anonymous local broker
docker run -it --rm --name mqtt -p 1883:1883 \
  eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf

# 2. server (fast clearance so transitions are visible)
MQTT_BROKER_URL=mqtt://localhost:1883 CLEARANCE_SCALE=0.02 npm run dev

# 3. watch committed state and inbound commands
mosquitto_sub -h localhost -p 1883 -t 'factory-interlock/junctions/+/state' -v
mosquitto_sub -h localhost -p 1883 -t 'factory-interlock/telemetry/events' -v

# 4. send telemetry (same JSON as the REST example below)
mosquitto_pub -h localhost -p 1883 \
  -t factory-interlock/telemetry/events \
  -m '{"event_type":"VEHICLE_ARRIVED","event_id":"mqtt-evt-1","junction_id":"junction-a","vehicle_id":"FL-201","vehicle_type":"FORKLIFT","direction":"NS","sequence_no":1,"timestamp":"2026-01-01T00:00:00.000Z"}'

# 5. send a manual override (junction_id comes from the topic)
mosquitto_pub -h localhost -p 1883 \
  -t factory-interlock/junctions/junction-a/commands \
  -m '{"command_type":"MANUAL_GREEN_REQUEST","direction":"NS","duration_ms":15000}'
```

Without local Mosquitto clients, the installed `mqtt` package can publish a
message with `npx tsx`:

```bash
npx tsx -e "import {connect} from 'mqtt'; const c=connect('mqtt://localhost:1883'); c.on('connect',()=>c.publish('factory-interlock/telemetry/events', JSON.stringify({event_type:'VEHICLE_ARRIVED',event_id:'mqtt-evt-1',junction_id:'junction-a',vehicle_id:'FL-201',vehicle_type:'FORKLIFT',direction:'NS',sequence_no:1,timestamp:new Date().toISOString()}), {qos:0}, ()=>c.end()));"
```

If `MQTT_BROKER_URL` is unset or blank, no MQTT client is created and the server
behaves exactly as before.

### Operator console tour

Open `http://localhost:3000`:

1. The seeded **Junction A** appears with live desired/actual signals, queues and
   audit history (polled every 2 s; pause or refresh manually in the header).
2. Check the header transport badge (**REST API** or **REST + MQTT**), then create
   another junction with **New junction**; it is created empty and all-red.
3. Use **Vehicle telemetry** to simulate `VEHICLE_ARRIVED` / `VEHICLE_CLEARED`.
4. Use **Manual override**, **Emergency preemption**, and **Controller response**
   to exercise modes, clearance and degradation.
5. Click **Run 5 concurrent requests** to fire five mixed mutations at once and
   see the serialized result plus a post-run "no conflicting greens" assertion.

---

## API & MQTT Reference

For the complete endpoint-by-endpoint reference — every method, path, field,
status code, error envelope, example response and `curl` command — see
**[docs/api.md](docs/api.md)**. The MQTT topic/payload contract is documented
there as well. The summary below is unchanged.

All endpoints accept/return JSON. Telemetry and command bodies are `snake_case`;
the create-junction body uses snake_case keys except its optional `timings`
object, whose keys are camelCase (`yellowDurationMs`, `allRedDurationMs`,
`clearanceScale`, `ackTimeoutMs`, `manualOverrideDefaultTtlMs`).

| Method & path | Purpose | Success | Notable failures |
|---|---|---|---|
| `GET /api/junctions` | List every junction snapshot | `200` | `500` |
| `POST /api/junctions` | Create a junction + 8 empty queues | `201` | `400` invalid id/name/timings, `409` duplicate id or name |
| `GET /api/junctions/:id` | One live snapshot | `200` | `404` |
| `POST /api/telemetry/events` | `VEHICLE_ARRIVED` / `VEHICLE_CLEARED` | `202` applied, `200` duplicate or stale | `400` malformed, `404` unknown junction |
| `POST /api/junctions/:id/commands` | `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `EMERGENCY` | `202` applied, `200` no change | `400`, `404`, `409` conflict |
| `POST /api/controller/ack` | Simulated `ACK` / `NACK` / `OFFLINE` / `DELAYED` | `200` applied, `202` scheduled (delayed) | `400`, `404` |
| `GET /api/junctions/:id/history` | Filterable audit log, newest first | `200` | `400` bad filters, `404` |
| `GET /api/transport` | REST status plus sanitized MQTT connection state | `200` | `500` |

History filters: `event_type`, `direction` (`NS`/`EW`), `mode`, `limit`
(default 100, max 500), `offset`. Command conflicts return `409` with codes
`EMERGENCY_ACTIVE`, `EMERGENCY_ALREADY_ACTIVE`, `JUNCTION_DEGRADED`,
`CONTROLLER_NOT_ONLINE` or `DUPLICATE_MANUAL_OVERRIDE`.

Telemetry example:

```bash
curl -s -X POST http://localhost:3000/api/telemetry/events \
  -H 'content-type: application/json' \
  -d '{
    "event_type": "VEHICLE_ARRIVED",
    "event_id": "evt-1001",
    "junction_id": "junction-a",
    "vehicle_id": "FL-104",
    "vehicle_type": "FORKLIFT",
    "direction": "NS",
    "sequence_no": 1,
    "timestamp": "2026-01-01T00:00:00.000Z"
  }'
```

Events are validated for a non-empty `event_id`, a non-empty `junction_id`, a
non-negative integer `sequence_no`, a known vehicle type/direction, and an ISO
timestamp or epoch-millisecond number. `MANUAL_GREEN_REQUEST.duration_ms` must
be 1 ms–24 h; ACK `delay_ms` must be 0–10 min.

---

## 1. Architecture & Concurrency Strategy

### Layers

```
src/domain/        Pure TypeScript state machine, scheduler, safety invariants.
                   Imports only domain types — no next/react/pg/browser APIs,
                   no wall clock, no timers. Every time-dependent call takes
                   an explicit `nowMs`.
src/db/            PostgreSQL pool (lazy singleton), schema.sql, repository
                   (row ↔ JunctionState mapping, atomic transactions), seed.
src/services/      Orchestration: per-junction serializer, non-blocking timers,
                   controller simulation, startup recovery, config, and the
                   optional MQTT bridge (mqtt-bridge.ts).
src/app/api/       Next.js route handlers: HTTP parsing/validation + response
                   shaping only; they call the singleton JunctionManager.
src/components/    Operator console (client components) calling the REST API.
src/app/           App Router page/layout rendering the console.
```

Request lifecycle for a mutation:

```
route handler → validate payload → JunctionManager
  → KeyedSerializer.run(junctionId, …)        ← per-junction queue
    → load cached snapshot
    → domain.processInput(state, input, nowMs, timings)
    → repository.saveJunctionState(...)         ← ONE DB transaction
    → update in-memory snapshot
    → re-arm one timer / maybe simulate PLC
  → serialize response (snake_case view, ISO timestamps)
```

### Per-junction serialization

`src/services/keyed-serializer.ts` keeps a promise chain per key
(`junctionId`). A task only starts after every earlier task for the same key has
settled, and a rejection never poisons the chain. Different junction ids have
independent chains, so Junction A and Junction B can mutate concurrently.

`JunctionManager` puts **every** mutation inside the serializer: telemetry,
operator commands, controller responses (immediate and delayed), timer callbacks,
and startup recovery for that junction. Reads (`GET`) do not take the queue; they
return the last committed snapshot, which is consistent because a snapshot is
only swapped after its transaction commits.

The serializer is in-process. That is sufficient for this single-Node-instance
deployment and is discussed as a production limitation in §5.

### Non-blocking timers

No HTTP handler calls `sleep()` or waits for a clearance to finish. Instead:

- The domain returns the earliest pending deadline (`nextScheduledTimer`) among
  transition, ACK timeout and manual TTL.
- The manager arms exactly **one** `setTimeout` per junction for that deadline
  (`unref()`ed so it never holds the process open), clamped to Node's 32-bit
  maximum.
- When it fires, the callback re-enters the junction's serializer, re-reads the
  timer from state, and — if the deadline is still in the future (early fire) —
  simply re-arms. A late fire applies exactly one clearance step.
- `delay_ms` controller responses and the simulated PLC use the same
  non-blocking timer approach, and re-enter the serializer when they run.

The client therefore receives `202`/`200` immediately; the state advances later
when the deadline expires.

### Operator console

The console is a set of client components. It polls `GET /api/junctions`,
`GET /api/junctions/:id` and the history endpoint every 2 seconds (skipping
hidden tabs), can be paused, and offers manual refresh. It never writes signal
state: every button POSTs an intent (telemetry, command, controller response).
Actions refresh immediately after completing, and in-flight controls are
disabled and labelled with the pending action.

### Safety boundaries

- Routes never compute signal states; they validate and delegate.
- The domain never persists or schedules; it returns `nextState`, audit events
  and the next deadline.
- PostgreSQL holds state, queues, dedupe records and audit rows; the repository
  commits them atomically.
- The UI never mutates state directly; it reads views and submits intents.

### Optional MQTT bridge

`src/services/mqtt-bridge.ts` is a second transport in front of the *same*
service layer, not a second controller:

```
MQTT message → parseJsonObject → parseTelemetryPayload | parseCommandPayload
             (exact functions used by the REST routes)
  → JunctionManager.submitTelemetry / submitCommand
    → KeyedSerializer.run(junctionId, …)        ← same per-junction queue
      → domain.processInput                     ← same invariants
      → one PostgreSQL transaction              ← same dedupe/audit
      → committed-state listener                ← publishes retained snapshot
```

Consequences: MQTT telemetry is deduplicated by `event_id` and sequence-checked
exactly like HTTP; commands are subject to the same conflict rules; a message
can never write a raw signal state. QoS 0 is used because the persisted audit
trail and `event_id` dedupe are the source of truth rather than broker
redelivery. All broker and payload failures are logged, never thrown out of the
bridge.

---

## 2. Scheduling & State Machine

### State model

`JunctionState` tracks, per junction:

- `mode`: `AUTOMATIC` | `MANUAL` | `EMERGENCY` | `DEGRADED`
- `controllerStatus`: `ONLINE` | `OFFLINE` | `DEGRADED`
- `desiredSignals` / `actualSignals`: `{ NS, EW }` of `GREEN|YELLOW|RED`
- `currentPhase`: `NS_GREEN` | `EW_GREEN` | `YELLOW` | `ALL_RED`
- `targetPhase`: the green being cleared toward (only during `YELLOW` / an
  in-flight `ALL_RED`)
- `transitionEndsAtMs`, `pendingAckDeadlineMs`, `manualOverrideDirection`,
  `manualOverrideExpiresAtMs`, `lastSequenceNo`
- `queues`: one counter per direction × vehicle type
  (`EMERGENCY`, `TRUCK`, `FORKLIFT`, `EMPLOYEE_VEHICLE`).

Clearance is modeled as a single shared `YELLOW` phase plus `targetPhase`,
rather than separate `NS_YELLOW` / `EW_YELLOW` phases. During yellow, the
outgoing direction shows `YELLOW` and the target direction stays `RED`.

### Phase scoring (deterministic)

Defined in `src/domain/scheduler.ts`:

```
weight(EMERGENCY) = 1000, weight(TRUCK) = 300,
weight(FORKLIFT) = 100, weight(EMPLOYEE_VEHICLE) = 10

demandScore        = Σ count(vehicleType) × weight(vehicleType)
oldestWaitMs       = oldest arrival among this direction's non-empty queues,
                     clamped to [0, 60_000]
waitScore          = (oldestWaitMs / 1000) × 2
antiStarvation     = 0 if this direction is currently green
                     else (oldestWaitMs / 1000) × 5
emergencyBonus     = 100_000 if any EMERGENCY is queued in this direction
totalScore          = demandScore + waitScore + antiStarvation + emergencyBonus
```

Selection:

1. No demand in either direction → no phase selected.
2. Demand in only one direction → that direction.
3. Otherwise the higher `totalScore` wins.
4. On an exact tie, the currently-green direction wins **if it has demand**;
   otherwise NS wins for determinism.

Automatic scheduling runs on every applied telemetry event, on `TICK` (used by
startup recovery), and when a manual override expires or returns to automatic.
It only:
- starts a green from an idle `ALL_RED`, or
- yields the active green when the other direction scores **strictly** higher.

An active green is never interrupted while `YELLOW` / an in-flight `ALL_RED`
transition is running. Ties deliberately keep the active green, so a
same-priority arrival in the opposite direction does not force a yield; only a
higher score (more/priority demand, accumulated wait, or emergency demand) does.
`EMERGENCY` arriving via telemetry adds the 100 000 bonus, which effectively
forces the next yield; the explicit `EMERGENCY` command preempts immediately.

Known limitation: scoring is event-driven, not periodically re-evaluated. A
waiting direction's anti-starvation score grows only when another engine input
arrives (see §5).

### Mandatory clearance sequence

Safety invariants in `src/domain/invariants.ts`:

- **No conflicting greens.** NS and EW must never both be `GREEN` (checked for
  both desired and actual maps).
- **Allowed transitions only:**
  `NS_GREEN → YELLOW`, `EW_GREEN → YELLOW`, `YELLOW → ALL_RED`,
  `ALL_RED → NS_GREEN | EW_GREEN`. `GREEN → GREEN` and
  `GREEN → ALL_RED` are illegal.
- A green always transitions through `YELLOW` (5000 ms base), then `ALL_RED`
  (2000 ms base), then the next green. From an **idle** `ALL_RED`, entering the
  selected green directly is the legal final step.
- `CLEARANCE_SCALE` multiplies only yellow and all-red; ACK timeouts and manual
  TTLs are absolute. Defaults remain 5000 ms / 2000 ms.
- Early timer firings are ignored (deadline retained). Late firings advance one
  step and set the next step's full duration.
- A retarget during yellow/all-red (e.g. emergency changes the target) updates
  `targetPhase` without restarting or skipping the current step.

Timer ordering uses the earliest of the transition deadline, ACK deadline and
manual-expiry deadline.

### Command/intent-only inputs

Clients submit `VEHICLE_ARRIVED`, `VEHICLE_CLEARED`, `MANUAL_GREEN_REQUEST`,
`RETURN_TO_AUTOMATIC`, `EMERGENCY`, controller responses and (internally) timer
ticks. There is no endpoint that accepts a raw signal map as desired state.

### Desired vs. actual handling

On every desired-signal change, an ACK deadline is scheduled if the controller is
`ONLINE` (default 2000 ms). `actualSignals` only changes when a controller
response arrives:

- `ACK` (no `actual_signals`) copies the desired map and clears the pending ACK.
- `ACK` with a divergent map, or with conflicting greens, degrades the junction.
- `NACK` → `DEGRADED` (controller `DEGRADED`), desired all-red.
- `OFFLINE` → `DEGRADED` (controller `OFFLINE`), desired all-red.
- `DELAYED` re-arms the ACK deadline.
- ACK timeout → `DEGRADED` (controller `DEGRADED`), desired all-red.

Degrading cancels the transition, manual override and pending ACK, and sets
`DEGRADED` + all-red desired signals. The UI highlights any desired/actual
mismatch and the degraded state.

Recovery from `DEGRADED` is two-step: send an `ACK` (this restores controller
`ONLINE` and applies actual signals) and then `RETURN_TO_AUTOMATIC`. An `ACK`
alone does not leave `DEGRADED`.

### Manual override rules

`MANUAL_GREEN_REQUEST` sets `mode = MANUAL`, records the direction and
`expiresAt = now + durationMs` (or the default 60 s), and starts a safe clearance
if the direction is not already green. It is rejected (`409`) when:

- the junction is in `EMERGENCY` (`EMERGENCY_ACTIVE`),
- the junction is `DEGRADED` (`JUNCTION_DEGRADED`),
- the controller is not `ONLINE` (`CONTROLLER_NOT_ONLINE`),
- the same direction already has an active manual override
  (`DUPLICATE_MANUAL_OVERRIDE`).

A manual override TTL is enforced two ways: a dedicated timer, and a check at the
start of every `processInput`, so an expired override can never authorize a
later action. Expiry returns the junction to `AUTOMATIC`, clears the override,
and immediately re-runs scheduling. `RETURN_TO_AUTOMATIC` also clears the
override and resumes automatic service, but is refused while the controller is
not `ONLINE`.

### Emergency preemption

`EMERGENCY` sets `mode = EMERGENCY`, clears any manual override and TTL, and
starts/retargets the clearance toward the requested direction. From an idle
all-red it goes straight to the emergency green. If the emergency direction is
already green, any pending clearance toward the other direction is cancelled.
Emergency mode has no automatic timeout: it persists until an operator sends
`RETURN_TO_AUTOMATIC`. Repeating an emergency for a direction that is already
green is rejected with `EMERGENCY_ALREADY_ACTIVE`.

---

## 3. Crash Recovery Protocol

### Persistence

`src/db/schema.sql` defines:

- **`junctions`** — one row per junction: mode, current/target phase, desired and
  actual signals (JSONB), controller status, `last_sequence_no`, manual override,
  transition and ACK deadlines, `timing_config`, timestamps. CHECK constraints
  restrict modes, statuses, directions and phases; phase constraints were
  migrated to the single-`YELLOW` model.
- **`junction_queues`** — one row per junction × direction × vehicle type, with a
  non-negative count and `oldest_arrival_at`.
- **`processed_events`** — `event_id` primary key plus junction, sequence,
  type, vehicle and original payload. This is the idempotency record.
- **`audit_logs`** — append-only history with event type, derived mode/direction,
  JSON details and timestamp; indexed by junction/time, event type, direction
  and mode.

Every mutation is committed in **one transaction** by
`saveJunctionState`: insert the processed event (`ON CONFLICT DO NOTHING`; a
duplicate returns `false` and writes nothing), update the junction row, upsert all
eight queue rows, and append the audit events. Therefore either the state change,
its dedupe record and its audit rows all exist, or none do.

Deduplication happens before the sequence check: the same `event_id` is a
`DUPLICATE` (200) and changes nothing; an older/equal `sequence_no` becomes
`STALE_IGNORED` (200) with a `STALE_EVENT_IGNORED` audit row.

### Startup recovery

`src/instrumentation.ts` runs once per Node server process (skipped for non-Node
runtimes and the production build phase) and calls
`JunctionManager.recoverJunctionsOnStartup()`. It never blocks boot; failures are
logged.

For each junction, inside that junction's serializer, recovery:

1. Loads the snapshot.
2. If a manual override is expired, applies `MANUAL_OVERRIDE_EXPIRY` (returns to
   `AUTOMATIC` and reschedules).
3. If the ACK deadline is overdue, applies `ACK_TIMEOUT` and degrades.
4. If the junction is mid-clearance (`YELLOW`, or `ALL_RED` with a target) and
   its deadline has passed, applies **one** `CLEARANCE_PHASE` step. It never
   skips yellow: an overdue yellow becomes all-red with a fresh full all-red
   deadline, which then fires normally.
5. If the junction is `AUTOMATIC`, `ONLINE`, idle all-red with no transition,
   sends a `TICK` so queued demand is served without waiting for telemetry.
6. Re-arms the single earliest timer, and re-runs the simulated-controller path
   if an ACK deadline remains.

If a deadline is still in the future at restart, nothing is changed; the timer is
simply re-armed, so a yellow that had 2 s left continues to completion. A
clearance step that was overdue when the process died completes immediately at
boot, and the following step receives its own full duration.

This protocol was exercised manually during development by killing the dev
server during `YELLOW`: on restart the log showed
`CLEARANCE_STEP_ADVANCED`, `CLEARANCE_REARMED`, `ACK_TIMEOUT_REARMED`, and the
audit trail contained `NS_GREEN → YELLOW → ALL_RED → EW_GREEN` with no skipped
step.

### What is not persisted

Timers themselves are not rows; the deadlines are. The serializer queue, the
snapshot cache and simulated-PLC timers are in-process and rebuilt on boot. The
Next.js dev server's hot reload is not a crash/restart of the Node process; it
does not re-run `instrumentation.ts` recovery.

---

## 4. Assumptions / Questions / Requirement Issues

Decisions and ambiguities encountered while implementing the spec:

1. **Clearance modeling.** The spec names `GREEN → YELLOW → ALL_RED → GREEN` but
   the Stage 1 draft used `NS_YELLOW`/`EW_YELLOW`. The domain now models a single
   shared `YELLOW` whose outgoing direction is carried by `targetPhase`; the
   schema migrates the phase constraints accordingly. `schema.sql` remains
   idempotent.
2. **Sequence numbers are junction-global and strictly increasing.** An event
   with `sequence_no <= last_sequence_no` is stale and ignored, even if it is for
   a different direction/vehicle type. This is safe (no rewind) but means
   separate per-direction counter streams would require per-direction sequence
   tracking.
3. **Event dedupe is global by `event_id`.** `processed_events.event_id` is the
   primary key, so the same event id cannot be applied to a second junction.
4. **Wait time uses server receipt time.** `oldest_arrival_at` is set to the time
   the event was processed (`nowMs`), not the telemetry `timestamp`. The original
   timestamp is stored in `processed_events.payload_json` for replay/audit.
5. **Scoring is event-driven.** There is no periodic scheduling tick, so
   anti-starvation accumulates only when another event/timer/command arrives.
   A production controller should run a periodic re-evaluation timer.
6. **Active-green ties are sticky.** A same-priority arrival in the opposite
   direction does not force a yield; it needs additional demand/wait score or an
   `EMERGENCY`. This avoids rapid phase flapping.
7. **Emergency persists.** There is no automatic emergency timeout; the operator
   must explicitly return to automatic. This assumes an operator is present.
8. **Degraded recovery requires two actions.** An ACK restores controller health
   and actual signals but leaves `mode = DEGRADED`; `RETURN_TO_AUTOMATIC` is then
   required. This avoids silently resuming automatic traffic after a fault.
9. **Desired/actual divergence is only judged on ACK/failure.** Transient
   differences while the PLC applies a change are expected and displayed, not
   treated as faults until the controller reports.
10. **Per-junction timings are fixed at creation.** `POST /api/junctions` merges
    environment defaults into the stored `timing_config`; later env changes do
    not alter existing created junctions. The seeded `junction-a` stores `{}` and
    therefore follows live environment values.
11. **The simulated PLC defaults to ACK.** It acknowledges one desired-signal
    signature once, after ~40 ms, so ACK-timeout degradation is masked unless
    `CONTROLLER_SIMULATION=off` or an explicit NACK/OFFLINE/divergent ACK is
    submitted. `DELAYED` responses can re-arm the deadline but not loop forever
    because each signature is simulated once.
12. **Audit filters use denormalized columns.** `mode`/`direction` on
    `audit_logs` are derived from audit details; events without those fields
    (e.g. many `PHASE_CHANGED` rows) appear as `—` and are excluded by a
    mode/direction filter.
13. **Multi-junction creation is supported but independent.** Junctions share no
    interlock logic; each has its own queues, mode and scheduler. Junction ids
    must match `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$`, and names are unique.
14. **The "bay interlock" portion is represented as vehicle demand/queues.**
    There is no separate bay entity, dock assignment or door/gate hardware model.
15. **Append-only audit is enforced by code, not database permissions.** No
    trigger prevents a direct SQL UPDATE/DELETE of `audit_logs`.
16. **Safety is enforced in the domain, not by DB constraints.** JSONB signal
    maps are validated by the engine; the database restricts phase/mode/status
    enums but cannot itself assert "no two greens".
17. **5–6 hour trade-offs.** Polling instead of SSE/WebSockets, in-process cache
    and locking, simulation instead of PLC protocols, no auth, and manual
    integration testing (only the pure domain has an automated test suite).
18. **MQTT is an optional ingress, not a PLC protocol.** The bridge consumes
    `telemetry/events` and `junctions/+/commands` with the REST validators and
    publishes retained `<prefix>/junctions/<id>/state` snapshots. The topic
    junction wins over a conflicting payload `junction_id` (the message is
    rejected). QoS is 0 and there is no per-message acknowledgment/outbox.
    Messages are processed in-process by the single Node instance; if several
    instances subscribe to the same broker, each would process every command
    (telemetry stays idempotent via `event_id`, commands may conflict or repeat).
    Use a shared subscription or a single writer before scaling the bridge out.
19. **MQTT auth/TLS uses client defaults.** Only `MQTT_USERNAME`/`MQTT_PASSWORD`
    are wired; TLS certificates, client certificates and will messages are not
    configured by the app.
20. **Transport status is a live, sanitized read.** `GET /api/transport` reports
    the in-process MQTT connection state (`disabled`, `connecting`, `connected`,
    `reconnecting`, `offline`) and only the broker's protocol/host/port. It never
    returns credentials. Before the first connection attempt completes the status
    is `connecting`; after a manual `stopMqttBridge()` it is `offline`. The
    console falls back to **REST API** if the endpoint cannot be reached.

---

## 5. Implementation Status & Next Steps

### Completed

| Stage | Deliverable | State |
|---|---|---|
| 0 | Next.js 16 + TypeScript + Tailwind scaffold, `pg`/`dotenv`/`tsx` | Done |
| 1 | `schema.sql`, lazy pool, idempotent seed; tables verified in PostgreSQL | Done |
| 2 | Pure domain engine, scheduler, invariants, 17 unit tests | Done |
| 3 | Repository, per-junction serializer, timers, PLC simulation, recovery, REST API | Done |
| 4 | Operator Console (live view, controls, stress test, audit filters, junction manager) | Done |
| 5 | This README | Done |
| 6 | Optional MQTT transport: bridge service, startup wiring, `GET /api/transport`, UI transport badge, docs | Done |

Verification performed in this workspace:

- `npx tsc --noEmit` passes; `npm run build` completes and lists all API routes
  as dynamic (`ƒ`).
- `npx tsx --test src/domain/engine.test.ts` → 17/17 passing.
- A scripted API smoke test (42 checks) covered create/duplicate, malformed
  payloads, dedupe, stale events, simulated ACK, emergency yield, manual
  override, command conflicts, divergent ACK → `DEGRADED`, delayed responses,
  history filters and 404/400 paths.
- 25 simultaneous same-junction telemetry events were serialized with no errors,
  the expected applied/stale split, and an exact queue delta; a second junction
  was unaffected.
- Crash recovery was exercised by killing the server during yellow (see §3).
- MQTT was exercised end-to-end against a local broker at
  `mqtt://localhost:1883`: telemetry applied (sequence/dedupe path intact), a
  `MANUAL_GREEN_REQUEST` with its junction id taken from the topic applied, a
  payload `junction_id` that contradicted the topic was rejected and logged,
  retained state snapshots were published, and the junction was restored to
  `AUTOMATIC`. With `MQTT_BROKER_URL` blank the bridge returns `null` without
  creating a client, and `GET /api/transport` reports `disabled` with a null
  broker; with the broker running it reports `connected` and the sanitized
  broker URL. The console badge was checked against both states.

### Simplified / partial

- No real PLC/OPC-UA integration; the controller is simulated in-process. The
  optional MQTT bridge only carries telemetry/command intents and state
  snapshots — it is not a PLC gateway.
- Only the domain has automated tests. Repository/API/UI/recovery checks were
  manual scripts and browser use, not a committed integration/e2e suite.
- Single Node process: serialization, cache and timers are in-memory. Multiple
  instances (or multiple serverless workers) would race on the same junction.
- No authentication, RBAC, operator identity verification or rate limiting.
  `requested_by` is free-text.
- UI polls; there is no SSE/WebSocket push. History UI exposes `limit` but not
  `offset` pagination.
- No migration framework; schema evolution is idempotent SQL executed by seed.
- No periodic scheduling re-evaluation (see §4.5).
- No structured logging, metrics, tracing or alerting beyond console logs.

### Recommended next steps for production

1. **Real controller integration** — a controller-facing MQTT/OPC-UA/Modbus
   gateway (distinct from the operator-intent MQTT bridge), PLC heartbeat,
   hardware-confirmed signal feedback, and an outbox for command delivery.
2. **Distributed coordination** — PostgreSQL advisory locks per junction, a
   Redis lock, or a single-writer queue, so horizontal scaling cannot interleave
   mutations; move snapshot caching to a shared store.
3. **Security** — authentication, role-based permissions (view / override /
   emergency), operator identity in audit rows, and command rate limiting.
4. **Test depth** — integration tests against an ephemeral PostgreSQL
   (Testcontainers), API contract tests, crash/restart tests in CI, and browser
   end-to-end tests for the console.
5. **Scheduling robustness** — a periodic tick (e.g. every 500 ms) so wait-time
   aging and starvation protection do not depend on new telemetry.
6. **Real-time UI** — SSE or WebSocket push, optimistic pending states, alarm
   acknowledgement and audible/visual emergency indicators.
7. **Operations** — migration tooling, structured audit export, metrics for
   queue depth/ACK latency/degradations, and alerting on divergence or timeout.

---

## 6. AI/Tool Usage

- **Code generation:** Freebuff, the coding agent used for this project, running
  on **DeepSeek V4.1 Flash**. It generated and iterated on the scaffold, schema,
  pure domain engine, tests, repository, serializer, timers, controller
  simulation, API routes, and the Operator Console, and drafted this README.
- **Planning and review:** the implementation followed the staged plan in
  `PLAN.md` and the boundaries in `AGENTS.md`/`SPEC.md`. Architecture decisions
  (single shared `YELLOW` + `targetPhase`, keyed serializer instead of a global
  lock, persisted deadlines rather than persisted timers, degraded-recovery
  gating) were proposed by the assistant during earlier stages and accepted
  after review.
- **Verification:** the AI agent also ran and reported the verification commands —
  TypeScript typecheck, domain unit tests, production build, scripted API
  requests, concurrent-event checks, and a manual crash/restart during yellow.
  These are the results cited in §5. The generated code was reviewed by reading
  the modules, running the tests and inspecting the persisted database state.
- **Not used:** no other AI coding services, code generators or copied external
  implementations were used. Dependencies are limited to `next`, `react`,
  `react-dom`, `pg`, `dotenv`, `mqtt`, `tailwindcss`, `typescript`, `tsx` and
  standard type packages.
- **Caveat:** AI-generated code should still receive an independent security and
  concurrency review before operating real factory equipment; this build
  simulates the PLC and has no authentication.
