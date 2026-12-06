# Technical Specification — Factory Floor Traffic & Bay Interlock System

## Context & Scope

Industrial IoT traffic and bay interlock system for factory corridors shared by forklifts, AGVs, delivery trucks, and emergency vehicles across multiple junctions (`Junction A`, `Junction B`, etc.).

- **Primary focus:** Event-driven backend, per-junction concurrency safety, deterministic scheduling, and fault tolerance.
- **Secondary focus:** Functional Operator Console UI + complete `README.md`.

## Domain Entities & Priority Order

- **Directions:** `NS` (North-South), `EW` (East-West).
- **Vehicle types (highest to lowest priority):**
  1. `EMERGENCY`
  2. `TRUCK`
  3. `FORKLIFT`
  4. `EMPLOYEE_VEHICLE`
- **Modes:** `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED`.
- **Controller statuses:** `ONLINE`, `OFFLINE`, `DEGRADED`.

## Required REST Endpoints

- `POST /api/telemetry/events`: Handles `VEHICLE_ARRIVED` and `VEHICLE_CLEARED` (`event_id`, `junction_id`, `vehicle_id`, `vehicle_type`, `direction`, `sequence_no`, `timestamp`).
  - Reject malformed payloads with `400`.
  - Deduplicate by `event_id` idempotently.
  - Handle out-of-order `sequence_no` safely and clamp queue counts so they never drop below `0`.
- `POST /api/junctions/:id/commands`: Handles `MANUAL_GREEN_REQUEST` (with direction and optional TTL/expiration) and `RETURN_TO_AUTOMATIC` (plus emergency preemption handling).
- `POST /api/controller/ack`: Simulates `ACK`, `NACK`, `OFFLINE`, and `DELAYED` controller responses and updates `actual_signals` / `controller_status` / `DEGRADED` mode safely.
- `GET /api/junctions/:id/history`: Returns immutable audit logs filterable by `event_type`, `direction`, and `mode`.
- `POST /api/junctions`: Dynamically creates/configures a new junction.
- `GET /api/junctions` (and `GET /api/junctions/:id`): Fetches live junction states, queues, and signal snapshots for the UI.

## Scheduling, Overrides & Recovery

- **Deterministic phase scoring:** Combine queue size, vehicle priority weights, wait time, and anti-starvation protection; output both selected phase and score breakdown.
- **Manual override & emergency preemption:** `EMERGENCY` preempts normal scheduling or active `MANUAL` mode via a safe clearance sequence (`YELLOW -> ALL_RED -> GREEN`) for the emergency direction; conflicting manual commands and TTL expiration must be handled deterministically.
- **Concurrency & crash recovery:** Serialize mutations per junction so rapid events do not corrupt state; persist state, queues, processed events, and audit logs in PostgreSQL, and recover mid-transition (`YELLOW` / `ALL_RED` / `target_phase`) state cleanly on restart.

## Mandatory `README.md` Sections

1. Architecture & Concurrency Strategy
2. Scheduling & State Machine
3. Crash Recovery Protocol
4. Assumptions / Questions / Requirement Issues
5. Implementation Status & Next Steps
6. AI/Tool Usage
