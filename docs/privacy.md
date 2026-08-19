# Privacy boundary

`dsh-local-diagnostics` is designed around data minimization. The event adapters extract only the following fields before handing data to the aggregate service:

- tool name, success/failure, dispatch duration, structured error name and code;
- Session event type;
- Agent error class name.

Dispatch durations are immediately folded into counts, totals, maxima, fixed histogram buckets, slow-call counts, and current or peak concurrency. The plugin does not retain an ordered call history or individual duration samples. Health status and approximate percentiles are derived only from those aggregates.

It does not retain or serialize:

- tool arguments;
- tool output or rendered content;
- user, system, or assistant messages;
- error messages or thrown objects;
- Session or Agent identifiers;
- file paths, environment variables, credentials, or model configuration.

All state is process-local and in memory. Per-session aggregates are keyed by the live `Session` object in a `WeakMap` and explicitly removed on `session/disposed`. No filesystem or network API is used.

The configured `maxDistinctValues` bounds exact names in each cardinality map. Additional values are grouped under `<other>`. The overflow bucket is in addition to the configured number of exact names.

The configured latency buckets have fixed length for the lifetime of the plugin. Observation windows use monotonic elapsed time and do not expose wall-clock timestamps.

## Timing semantics

`totalDispatchMs` measures the portion of a call observed inside this plugin's `tools/execute` waterfall wrapper. It includes downstream wrappers and the tool body, but not pre-execute approval or post-execute rendering. Calls rejected before dispatch have no duration and still appear in final success/failure counts through `tools/result`.

Histogram entries are cumulative counts whose `leMs` field is the configured upper bound. Calls above the highest bound are counted separately. Approximate p50 and p95 use the first bucket containing the requested rank; a rank above the highest bucket uses the observed maximum duration.

## Report scope

When `diagnostics_report` runs for an Agent, it returns only that Agent's live Session aggregate. A direct non-Agent ToolRuntime call returns the process aggregate. The report tool excludes its own tool metrics, although its durable `tool/call` boundary may already be present in Session event counts.
