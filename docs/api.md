# API & MQTT Reference

This is the endpoint-by-endpoint reference for the Factory Floor Traffic & Bay
Interlock server. It is derived from the route handlers, validators, view
serializers, service layer and MQTT bridge in `src/`.

- REST base URL: `http://localhost:3000`
- All request and response bodies are JSON; telemetry, commands, controller ACK
  and history query keys are `snake_case`.
- The REST API is always active. MQTT is an optional second ingress/egress
  transport enabled only by `MQTT_BROKER_URL`.

---

## Conventions

### Request parsing

- Body-accepting endpoints require a JSON **object**. Invalid JSON returns
  `400 INVALID_JSON`; `null`, arrays and non-objects return `400 INVALID_BODY`.
- Unknown body fields are ignored by the validators.
- Path `:id` values are used as supplied. An unknown junction returns
  `404 JUNCTION_NOT_FOUND`; a blank path value returns `400 INVALID_JUNCTION_ID`.

### Error envelope

All handled errors use this shape:

```json
{
  "error": {
    "code": "INVALID_PAYLOAD",
    "message": "direction must be one of: NS, EW.",
    "details": { "field": "direction" }
  }
}
```

`details` is omitted when there are no details. Current codes:

| Status | Code | Meaning |
|---|---|---|
| 400 | `INVALID_JSON` | Body was not valid JSON |
| 400 | `INVALID_BODY` | Body was not a JSON object |
| 400 | `INVALID_PAYLOAD` | A field failed validation; `details.field` names it |
| 400 | `INVALID_JUNCTION_ID` | Blank junction id in the route |
| 400 | `INVALID_CONFIGURATION` | A `RangeError` from invalid timing configuration |
| 404 | `JUNCTION_NOT_FOUND` | Unknown junction; `details.junction_id` when available |
| 409 | `JUNCTION_ALREADY_EXISTS` | Created id or name already exists |
| 409 | `EMERGENCY_ACTIVE` | Manual green refused while in `EMERGENCY` |
| 409 | `EMERGENCY_ALREADY_ACTIVE` | Emergency green for that direction already active |
| 409 | `JUNCTION_DEGRADED` | Manual green refused while `DEGRADED` |
| 409 | `CONTROLLER_NOT_ONLINE` | Controller is not `ONLINE` |
| 409 | `DUPLICATE_MANUAL_OVERRIDE` | Same-direction manual override already active |
| 500 | `DATA_INTEGRITY_ERROR` | Persisted JSON cannot be mapped to valid state |
| 500 | `INTERNAL_ERROR` | Unexpected server error |

### Domain enums

| Name | Values |
|---|---|
| Direction | `NS`, `EW` |
| Vehicle type | `EMERGENCY`, `TRUCK`, `FORKLIFT`, `EMPLOYEE_VEHICLE` |
| Mode | `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED` |
| Controller status | `ONLINE`, `OFFLINE`, `DEGRADED` |
| Signal state | `GREEN`, `YELLOW`, `RED` |
| Phase | `NS_GREEN`, `EW_GREEN`, `YELLOW`, `ALL_RED` |
| Telemetry event | `VEHICLE_ARRIVED`, `VEHICLE_CLEARED` |
| Command | `MANUAL_GREEN_REQUEST`, `RETURN_TO_AUTOMATIC`, `EMERGENCY` |
| Controller response | `ACK`, `NACK`, `OFFLINE`, `DELAYED` |

### `JunctionView` object

Every junction snapshot returned by the API and published retained over MQTT has
this shape. Timestamps are ISO-8601 strings or `null`.

| Field | Type |
|---|---|
| `id` | string |
| `name` | string |
| `mode` | Mode |
| `controller_status` | Controller status |
| `current_phase` | Phase |
| `target_phase` | Phase \| null |
| `desired_signals` | `{ "NS": SignalState, "EW": SignalState }` |
| `actual_signals` | `{ "NS": SignalState, "EW": SignalState }` |
| `transition_ends_at` | ISO string \| null |
| `manual_override.direction` | Direction \| null |
| `manual_override.expires_at` | ISO string \| null |
| `pending_ack_deadline_at` | ISO string \| null |
| `last_sequence_no` | number |
| `queues` | Array of `{ direction, vehicle_type, count, oldest_arrival_at }` (8 entries: NS/EW × 4 vehicle types) |
| `queue_totals` | `{ "NS": number, "EW": number }` |
| `timings` | object of stored timing overrides |
| `created_at` | ISO string |
| `updated_at` | ISO string |

`timings` is the junction's stored `timing_config`. A junction created via
`POST /api/junctions` stores the merged environment defaults, so all five keys
are present. The seeded `junction-a` stores `{}` and follows live environment
defaults.

Example:

```json
{
  "id": "junction-a",
  "name": "Junction A",
  "mode": "AUTOMATIC",
  "controller_status": "ONLINE",
  "current_phase": "NS_GREEN",
  "target_phase": null,
  "desired_signals": { "NS": "GREEN", "EW": "RED" },
  "actual_signals": { "NS": "GREEN", "EW": "RED" },
  "transition_ends_at": null,
  "manual_override": { "direction": null, "expires_at": null },
  "pending_ack_deadline_at": null,
  "last_sequence_no": 1,
  "queues": [
    { "direction": "NS", "vehicle_type": "EMERGENCY", "count": 0, "oldest_arrival_at": null },
    { "direction": "NS", "vehicle_type": "TRUCK", "count": 0, "oldest_arrival_at": null },
    { "direction": "NS", "vehicle_type": "FORKLIFT", "count": 1, "oldest_arrival_at": "2026-01-01T00:00:00.000Z" },
    { "direction": "NS", "vehicle_type": "EMPLOYEE_VEHICLE", "count": 0, "oldest_arrival_at": null },
    { "direction": "EW", "vehicle_type": "EMERGENCY", "count": 0, "oldest_arrival_at": null },
    { "direction": "EW", "vehicle_type": "TRUCK", "count": 0, "oldest_arrival_at": null },
    { "direction": "EW", "vehicle_type": "FORKLIFT", "count": 0, "oldest_arrival_at": null },
    { "direction": "EW", "vehicle_type": "EMPLOYEE_VEHICLE", "count": 0, "oldest_arrival_at": null }
  ],
  "queue_totals": { "NS": 1, "EW": 0 },
  "timings": {
    "yellowDurationMs": 5000,
    "allRedDurationMs": 2000,
    "clearanceScale": 1,
    "ackTimeoutMs": 2000,
    "manualOverrideDefaultTtlMs": 60000
  },
  "created_at": "2026-01-01T00:00:00.000Z",
  "updated_at": "2026-01-01T00:00:00.000Z"
}
```

In endpoint examples below, `"junction": { ... }` stands for a complete
`JunctionView` as shown above. A `"...": "remaining JunctionView fields"` key is
documentation shorthand for fields omitted from an abbreviated example.

### Endpoint summary

| Method & path | Success | Main failures |
|---|---|---|
| `GET /api/junctions` | `200` | `500` |
| `POST /api/junctions` | `201` | `400`, `409` |
| `GET /api/junctions/:id` | `200` | `404`, `500` |
| `POST /api/telemetry/events` | `202` applied; `200` duplicate/stale | `400`, `404`, `500` |
| `POST /api/junctions/:id/commands` | `202` applied; `200` no change | `400`, `404`, `409`, `500` |
| `POST /api/controller/ack` | `200` applied; `202` scheduled | `400`, `404`, `500` |
| `GET /api/junctions/:id/history` | `200` | `400`, `404`, `500` |
| `GET /api/transport` | `200` | `500` (unhandled) |

---

## `GET /api/junctions`

Returns every junction snapshot, ordered by `created_at ASC, id ASC`.

**Request:** no body, no query parameters.

**Response `200`**

```json
{
  "junctions": [
    {
      "id": "junction-a",
      "name": "Junction A",
      "mode": "AUTOMATIC",
      "controller_status": "ONLINE",
      "current_phase": "ALL_RED",
      "target_phase": null,
      "desired_signals": { "NS": "RED", "EW": "RED" },
      "actual_signals": { "NS": "RED", "EW": "RED" },
      "transition_ends_at": null,
      "manual_override": { "direction": null, "expires_at": null },
      "pending_ack_deadline_at": null,
      "last_sequence_no": 0,
      "queue_totals": { "NS": 0, "EW": 0 },
      "timings": {},
      "...": "remaining JunctionView fields, including 8 empty queue entries",
      "created_at": "2026-01-01T00:00:00.000Z",
      "updated_at": "2026-01-01T00:00:00.000Z"
    }
  ],
  "count": 1
}
```

**Errors:** `500 INTERNAL_ERROR`, or `500 DATA_INTEGRITY_ERROR` if stored
signal JSON is invalid.

```bash
curl -s http://localhost:3000/api/junctions
```

---

## `POST /api/junctions`

Creates a junction with eight empty queues (NS/EW × four vehicle types). The
junction starts `AUTOMATIC`, `ONLINE`, idle `ALL_RED`.

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `id` | string | yes | 1–64 chars, `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` |
| `name` | string | yes | non-empty, max 120 chars |
| `timings` | object | no | camelCase keys, finite numbers; unknown keys ignored |

`timings` keys:

| Key | Type | Rules |
|---|---|---|
| `yellowDurationMs` | number | finite, `>= 0` |
| `allRedDurationMs` | number | finite, `>= 0` |
| `clearanceScale` | number | finite, `> 0` |
| `ackTimeoutMs` | number | finite, `>= 0` |
| `manualOverrideDefaultTtlMs` | number | finite, `>= 0` |

No upper bounds are enforced on timing values. Omitted timing keys are filled
from the current environment defaults.

**Response `201`**

```json
{
  "junction": {
    "id": "junction-b",
    "name": "Junction B",
    "mode": "AUTOMATIC",
    "controller_status": "ONLINE",
    "current_phase": "ALL_RED",
    "target_phase": null,
    "desired_signals": { "NS": "RED", "EW": "RED" },
    "actual_signals": { "NS": "RED", "EW": "RED" },
    "transition_ends_at": null,
    "manual_override": { "direction": null, "expires_at": null },
    "pending_ack_deadline_at": null,
    "last_sequence_no": 0,
    "...": "remaining JunctionView fields, including 8 empty queue entries",
    "queue_totals": { "NS": 0, "EW": 0 },
    "timings": {
      "yellowDurationMs": 5000,
      "allRedDurationMs": 2000,
      "clearanceScale": 1,
      "ackTimeoutMs": 2000,
      "manualOverrideDefaultTtlMs": 60000
    },
    "created_at": "2026-01-01T00:00:00.000Z",
    "updated_at": "2026-01-01T00:00:00.000Z"
  }
}
```

**Errors**

```json
{
  "error": {
    "code": "INVALID_PAYLOAD",
    "message": "id must be 1-64 lowercase letters, digits or dashes, starting and ending with a letter or digit.",
    "details": { "field": "id" }
  }
}
```

```json
{
  "error": {
    "code": "JUNCTION_ALREADY_EXISTS",
    "message": "Junction \"id junction-b\" already exists"
  }
}
```

- `400 INVALID_PAYLOAD` for an invalid field (including a malformed id).
- `409 JUNCTION_ALREADY_EXISTS` when the id or name is already taken.

```bash
curl -s -X POST http://localhost:3000/api/junctions \
  -H 'content-type: application/json' \
  -d '{
    "id": "junction-b",
    "name": "Junction B",
    "timings": { "yellowDurationMs": 3000, "clearanceScale": 0.5 }
  }'
```

---

## `GET /api/junctions/:id`

Returns one live junction snapshot. Reads do not take the per-junction mutation
queue; they return the last committed snapshot.

**Path parameter:** `id` — junction id.

**Response `200`**

```json
{ "junction": { "id": "junction-a", "name": "Junction A", "mode": "AUTOMATIC", "...": "remaining JunctionView fields" } }
```

**Errors**

```json
{
  "error": {
    "code": "JUNCTION_NOT_FOUND",
    "message": "Junction \"junction-z\" does not exist",
    "details": { "junction_id": "junction-z" }
  }
}
```

```bash
curl -s http://localhost:3000/api/junctions/junction-a
```

---

## `POST /api/telemetry/events`

Applies vehicle telemetry (`VEHICLE_ARRIVED` or `VEHICLE_CLEARED`) to a
junction's queues and runs automatic scheduling. Events are queued per junction,
deduplicated by global `event_id`, and sequence-checked per junction.

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `event_type` | string | yes | `VEHICLE_ARRIVED` or `VEHICLE_CLEARED` |
| `event_id` | string | yes | non-empty, max 128 chars; globally unique across all junctions |
| `junction_id` | string | yes | non-empty, max 64 chars |
| `vehicle_id` | string | yes | non-empty, max 128 chars |
| `vehicle_type` | string | yes | `EMERGENCY`, `TRUCK`, `FORKLIFT`, `EMPLOYEE_VEHICLE` |
| `direction` | string | yes | `NS`, `EW` |
| `sequence_no` | integer | yes | `>= 0`; must be strictly greater than the junction's `last_sequence_no` |
| `timestamp` | string \| number | yes | non-empty parseable date string, or non-negative finite epoch milliseconds |

Behavior details:

- `event_id` is deduplicated globally in `processed_events`; a duplicate returns
  `200 DUPLICATE` and writes nothing.
- `sequence_no <= last_sequence_no` returns `200 STALE_IGNORED` and writes a
  `STALE_EVENT_IGNORED` audit row (no queue change).
- Queue `oldest_arrival_at` uses server processing time, not the telemetry
  `timestamp`; the supplied timestamp is stored in the processed-event payload.

**Response `202` (applied)**

```json
{
  "status": "APPLIED",
  "event_id": "evt-1001",
  "junction_id": "junction-a",
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" },
  "audit": [
    {
      "event_type": "QUEUE_UPDATED",
      "at": "2026-01-01T00:00:00.000Z",
      "direction": "NS",
      "details": {
        "direction": "NS",
        "vehicleType": "FORKLIFT",
        "delta": 1,
        "count": 1,
        "oldestArrivalMs": 1767225600000,
        "sequenceNo": 1,
        "eventId": "evt-1001"
      }
    }
  ]
}
```

A first arrival that also starts a green includes additional `PHASE_CHANGED`
and `SIGNALS_UPDATED` audit entries.

**Response `200` (duplicate)**

```json
{
  "status": "DUPLICATE",
  "event_id": "evt-1001",
  "junction_id": "junction-a",
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" },
  "audit": []
}
```

**Response `200` (stale sequence)**

```json
{
  "status": "STALE_IGNORED",
  "event_id": "evt-0999",
  "junction_id": "junction-a",
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" },
  "audit": [
    {
      "event_type": "STALE_EVENT_IGNORED",
      "at": "2026-01-01T00:00:01.000Z",
      "direction": null,
      "details": {
        "eventId": "evt-0999",
        "eventType": "VEHICLE_ARRIVED",
        "sequenceNo": 1,
        "lastSequenceNo": 2,
        "reason": "OUT_OF_ORDER_SEQUENCE"
      }
    }
  ]
}
```

**Errors:** `400 INVALID_PAYLOAD` (with `details.field`), `404
JUNCTION_NOT_FOUND`, `500`.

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

---

## `POST /api/junctions/:id/commands`

Submits an operator intent. The engine decides the safe clearance sequence; the
route never accepts raw signal states.

**Path parameter:** `id` — junction id.

**Request bodies**

`MANUAL_GREEN_REQUEST`:

| Field | Type | Required | Rules |
|---|---|---|---|
| `command_type` | string | yes | `MANUAL_GREEN_REQUEST` |
| `direction` | string | yes | `NS`, `EW` |
| `duration_ms` | integer | no | `1`–`86400000` (24 h); defaults to the junction's manual TTL |
| `requested_by` | string | no | max 500 chars, trimmed |

`EMERGENCY`:

| Field | Type | Required | Rules |
|---|---|---|---|
| `command_type` | string | yes | `EMERGENCY` |
| `direction` | string | yes | `NS`, `EW` |
| `reason` | string | no | max 500 chars, trimmed |

`RETURN_TO_AUTOMATIC`:

| Field | Type | Required | Rules |
|---|---|---|---|
| `command_type` | string | yes | `RETURN_TO_AUTOMATIC` |

**Response `202` (applied)** or **`200` (no change)**

```json
{
  "status": "APPLIED",
  "command_type": "MANUAL_GREEN_REQUEST",
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" },
  "audit": [
    {
      "event_type": "MANUAL_OVERRIDE_GRANTED",
      "at": "2026-01-01T00:00:00.000Z",
      "direction": "NS",
      "details": {
        "direction": "NS",
        "expiresAtMs": 1767225630000,
        "requestedBy": "operator-1"
      }
    }
  ]
}
```

`status` is `APPLIED` when the engine emitted at least one audit event; otherwise
`NO_CHANGE`. `APPLIED` maps to HTTP `202`, `NO_CHANGE` to `200`.

**Conflict responses (`409`)**

| Code | When | `details` |
|---|---|---|
| `EMERGENCY_ACTIVE` | Manual green while mode is `EMERGENCY` | `{ "mode": "EMERGENCY" }` |
| `JUNCTION_DEGRADED` | Manual green while mode is `DEGRADED` | `{ "mode": "DEGRADED", "controllerStatus": ... }` |
| `CONTROLLER_NOT_ONLINE` | Manual green or return-to-automatic while controller is not `ONLINE` | `{ "controllerStatus": ... }` (return also includes `mode`) |
| `DUPLICATE_MANUAL_OVERRIDE` | Same direction already has an active manual override | `{ "direction": "NS" }` |
| `EMERGENCY_ALREADY_ACTIVE` | Emergency requested for a direction already green in `EMERGENCY` | `{ "direction": "NS" }` |

```json
{
  "error": {
    "code": "EMERGENCY_ACTIVE",
    "message": "EMERGENCY mode preempts manual control; wait for the emergency to clear.",
    "details": { "mode": "EMERGENCY" }
  }
}
```

**Other errors:** `400 INVALID_PAYLOAD`, `404 JUNCTION_NOT_FOUND`, `500`.

```bash
curl -s -X POST http://localhost:3000/api/junctions/junction-a/commands \
  -H 'content-type: application/json' \
  -d '{
    "command_type": "MANUAL_GREEN_REQUEST",
    "direction": "NS",
    "duration_ms": 30000,
    "requested_by": "operator-1"
  }'

curl -s -X POST http://localhost:3000/api/junctions/junction-a/commands \
  -H 'content-type: application/json' \
  -d '{ "command_type": "EMERGENCY", "direction": "EW", "reason": "spill on NS lane" }'

curl -s -X POST http://localhost:3000/api/junctions/junction-a/commands \
  -H 'content-type: application/json' \
  -d '{ "command_type": "RETURN_TO_AUTOMATIC" }'
```

---

## `POST /api/controller/ack`

Submits a simulated PLC response. `ACK` copies the reported actual signals (or
the desired signals when `actual_signals` is omitted) and clears the ACK
deadline; a divergent or conflicting map degrades the junction. `NACK` degrades
with controller `DEGRADED`; `OFFLINE` degrades with controller `OFFLINE`;
`DELAYED` re-arms the ACK timeout.

**Request body**

| Field | Type | Required | Rules |
|---|---|---|---|
| `junction_id` | string | yes | non-empty, max 64 chars |
| `response` | string | yes | `ACK`, `NACK`, `OFFLINE`, `DELAYED` |
| `actual_signals` | object | no | `{ "NS": SignalState, "EW": SignalState }`; both keys required if supplied |
| `delay_ms` | integer | no | `0`–`600000` (10 min) |
| `reason` | string | no | max 500 chars, trimmed |

When `delay_ms > 0`, the response is applied by a non-blocking timer; the HTTP
call returns immediately. The returned `junction` is the state **before** the
scheduled response is applied. `applies_at` is the ISO time it will apply.

**Response `200` (immediate / applied)**

```json
{
  "status": "APPLIED",
  "response": "ACK",
  "junction_id": "junction-a",
  "applies_at": null,
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" }
}
```

**Response `202` (scheduled)**

```json
{
  "status": "SCHEDULED",
  "response": "ACK",
  "junction_id": "junction-a",
  "applies_at": "2026-01-01T00:00:00.250Z",
  "junction": { "id": "junction-a", "name": "Junction A", "...": "remaining JunctionView fields" }
}
```

**Errors:** `400 INVALID_PAYLOAD`, `404 JUNCTION_NOT_FOUND`, `500`.

```bash
curl -s -X POST http://localhost:3000/api/controller/ack \
  -H 'content-type: application/json' \
  -d '{
    "junction_id": "junction-a",
    "response": "ACK",
    "actual_signals": { "NS": "GREEN", "EW": "RED" }
  }'
```

---

## `GET /api/junctions/:id/history`

Returns the append-only audit log for one junction, newest first
(`created_at DESC, id DESC`). `mode` and `direction` are denormalized from audit
details, so rows without those fields (for example many `PHASE_CHANGED` rows)
have `null` and are excluded by a `mode`/`direction` filter.

**Path parameter:** `id` — junction id.

**Query parameters**

| Parameter | Type | Rules |
|---|---|---|
| `event_type` | string | exact match; max 64 chars; not enum-validated |
| `direction` | string | `NS` or `EW` |
| `mode` | string | `AUTOMATIC`, `MANUAL`, `EMERGENCY`, `DEGRADED` |
| `limit` | integer | `1`–`500`; default `100` |
| `offset` | integer | `>= 0`; default `0` |

Blank parameter values are ignored (treated as absent).

**Response `200`**

```json
{
  "junction_id": "junction-a",
  "filters": {
    "event_type": "QUEUE_UPDATED",
    "direction": null,
    "mode": null,
    "limit": 100,
    "offset": 0
  },
  "count": 1,
  "logs": [
    {
      "id": 42,
      "junction_id": "junction-a",
      "event_type": "QUEUE_UPDATED",
      "mode": null,
      "direction": "NS",
      "details": {
        "direction": "NS",
        "vehicleType": "FORKLIFT",
        "delta": 1,
        "count": 1,
        "oldestArrivalMs": 1767225600000,
        "sequenceNo": 1,
        "eventId": "evt-1001"
      },
      "created_at": "2026-01-01T00:00:00.000Z"
    }
  ]
}
```

**Errors:** `400 INVALID_PAYLOAD` (with `details.field` for `event_type`,
`direction`, `mode`, `limit` or `offset`), `404 JUNCTION_NOT_FOUND`, `500`.

```bash
curl -s 'http://localhost:3000/api/junctions/junction-a/history?event_type=QUEUE_UPDATED&direction=NS&limit=50&offset=0'
```

---

## `GET /api/transport`

Reports transport availability. REST is always active. MQTT fields reflect the
current in-process bridge configuration and connection state; broker credentials,
URL credentials, query strings and fragments are never returned.

**Request:** no body, no query parameters.

**Response `200`**

MQTT not configured:

```json
{
  "rest": { "active": true },
  "mqtt": {
    "enabled": false,
    "status": "disabled",
    "broker": null,
    "topic_prefix": null
  }
}
```

MQTT configured:

```json
{
  "rest": { "active": true },
  "mqtt": {
    "enabled": true,
    "status": "connected",
    "broker": "mqtt://localhost:1883",
    "topic_prefix": "factory-interlock"
  }
}
```

`status` is one of `disabled`, `connecting`, `connected`, `reconnecting`,
`offline`. Before the first connection attempt completes it is `connecting`; a
manual `stopMqttBridge()` or socket close/offline event sets `offline`.

This route has no explicit `try/catch` or error mapping; an unexpected failure
therefore surfaces as the framework's `500` rather than the JSON error envelope.

```bash
curl -s http://localhost:3000/api/transport
```

---

## MQTT bridge

`src/services/mqtt-bridge.ts` is an optional second transport in front of the
same service layer, not a second controller. The REST API remains active whether
or not MQTT is configured.

### Enabling and configuration

| Variable | Default | Effect |
|---|---|---|
| `MQTT_BROKER_URL` | unset | Non-blank value enables the bridge; unset/blank creates no client |
| `MQTT_TOPIC_PREFIX` | `factory-interlock` | Prefix for all topics; leading/trailing `/` are stripped, blank becomes the default |
| `MQTT_USERNAME` | — | Optional MQTT username |
| `MQTT_PASSWORD` | — | Optional MQTT password |

The bridge starts from `src/instrumentation.ts` after schema initialization and
startup recovery, without blocking server boot. It connects in the background
with these client options: `reconnectPeriod: 2000`, `connectTimeout: 10000`,
`clean: true`, QoS `0`. TLS trust, client certificates and will messages are not
configured by the app. All broker and payload failures are logged and never
thrown out of the bridge.

### Topics

| Direction | Topic | QoS | Payload |
|---|---|---|---|
| in | `<prefix>/telemetry/events` | 0 | Same JSON object as `POST /api/telemetry/events` |
| in | `<prefix>/junctions/+/commands` | 0 | Same JSON object as `POST /api/junctions/:id/commands`; `junction_id` may be omitted because the topic supplies it |
| out | `<prefix>/junctions/<id>/state` | 0, retained | The same `JunctionView` object as `GET /api/junctions/:id`'s `junction`, unwrapped |

### Inbound telemetry

The payload must contain the full telemetry body, including `junction_id`,
`event_id` and `sequence_no`. It uses the same validator and service path as
REST, so idempotency, sequence checks, scheduling, persistence and audit behavior
are identical.

```json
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
```

### Inbound commands

The topic segment after `<prefix>/junctions/` and before `/commands` is the
target junction and is the source of truth.

- If the payload omits `junction_id` (or supplies an empty string), the topic
  value is used.
- If the payload includes a non-empty `junction_id` that differs from the topic,
  the message is rejected and logged with `JUNCTION_MISMATCH`; it is not applied.
- If payload `junction_id` is a non-string, non-null value, it is rejected with
  `INVALID_PAYLOAD`.
- An empty topic junction or one containing `/` is rejected as a malformed
  command topic.
- Commands are subject to the same conflict rules as REST (`EMERGENCY_ACTIVE`,
  `JUNCTION_DEGRADED`, `CONTROLLER_NOT_ONLINE`, `DUPLICATE_MANUAL_OVERRIDE`,
  `EMERGENCY_ALREADY_ACTIVE`). Rejections are logged and dropped.

```json
{
  "command_type": "MANUAL_GREEN_REQUEST",
  "direction": "NS",
  "duration_ms": 15000,
  "requested_by": "mqtt-operator"
}
```

Both inbound topic families ignore invalid JSON, non-object payloads, validation
failures, unknown junctions and command conflicts without stopping the bridge.
Only topics matching `<prefix>/telemetry/events` or
`<prefix>/junctions/*/commands` are handled; other topics are ignored.

### Outbound state snapshots

After every committed mutation while the bridge is active (create, telemetry,
command, controller response, timer step), the bridge publishes a retained
snapshot to `<prefix>/junctions/<id>/state` if the client is connected. It also
publishes every junction's last known state after each (re)connect. The payload is exactly
the `JunctionView` object, not wrapped in `{ "junction": ... }`:

```json
{
  "id": "junction-a",
  "name": "Junction A",
  "mode": "AUTOMATIC",
  "controller_status": "ONLINE",
  "current_phase": "NS_GREEN",
  "target_phase": null,
  "desired_signals": { "NS": "GREEN", "EW": "RED" },
  "actual_signals": { "NS": "GREEN", "EW": "RED" },
  "transition_ends_at": null,
  "manual_override": { "direction": null, "expires_at": null },
  "pending_ack_deadline_at": null,
  "last_sequence_no": 1,
  "queues": [],
  "queue_totals": { "NS": 1, "EW": 0 },
  "timings": {},
  "created_at": "2026-01-01T00:00:00.000Z",
  "updated_at": "2026-01-01T00:00:01.000Z"
}
```

(`queues` is abbreviated here; real snapshots contain all 8 entries.)

### Interaction with REST and the UI

- MQTT telemetry and commands re-enter the same per-junction serializer and
  domain engine, so they are ordered with REST traffic for that junction.
- MQTT state snapshots are **not** pushed to the browser. The operator console
  still polls REST (`GET /api/junctions`, `GET /api/junctions/:id` and history)
  every 2 seconds, and `GET /api/transport` every 5 seconds.
- There is no outbound command-result or telemetry-ack topic. Use the REST
  response, the audit history (`GET /api/junctions/:id/history`), or state
  snapshots to observe outcomes.
- Multiple server instances subscribed to the same broker each process every
  message. Telemetry remains idempotent via `event_id`; commands may conflict or
  repeat. Use a shared subscription or a single writer before scaling out.

### Quick local check

```bash
# terminal 1: broker
docker run -it --rm --name mqtt -p 1883:1883 \
  eclipse-mosquitto:2 mosquitto -c /mosquitto-no-auth.conf

# terminal 2: server with MQTT enabled
MQTT_BROKER_URL=mqtt://localhost:1883 CLEARANCE_SCALE=0.02 npm run dev

# terminal 3: watch retained state
mosquitto_sub -h localhost -p 1883 -t 'factory-interlock/junctions/+/state' -v

# terminal 3: send telemetry
mosquitto_pub -h localhost -p 1883 \
  -t factory-interlock/telemetry/events \
  -m '{"event_type":"VEHICLE_ARRIVED","event_id":"mqtt-evt-1","junction_id":"junction-a","vehicle_id":"FL-201","vehicle_type":"FORKLIFT","direction":"NS","sequence_no":1,"timestamp":"2026-01-01T00:00:00.000Z"}'

# terminal 3: send a manual override (junction id comes from the topic)
mosquitto_pub -h localhost -p 1883 \
  -t factory-interlock/junctions/junction-a/commands \
  -m '{"command_type":"MANUAL_GREEN_REQUEST","direction":"NS","duration_ms":15000}'
```
