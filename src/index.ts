/** Privacy-first, process-local diagnostics for DeepSeek Harness. */

import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import {
  defineTool,
  type ToolExecutionResult,
  type ValueSchemaSpec,
} from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'

export const name = 'local-diagnostics'
export const inject = ['tools']
export const REPORT_TOOL_NAME = 'diagnostics_report'

const DEFAULT_MAX_DISTINCT_VALUES = 128
const DEFAULT_HISTOGRAM_BUCKETS_MS = [10, 50, 100, 500, 1_000, 5_000]
const DEFAULT_SLOW_THRESHOLD_MS = 1_000
const DEFAULT_WARNING_RATE = 0.1
const DEFAULT_CRITICAL_RATE = 0.3
const OTHER_VALUE = '<other>'
const REPORT_SORTS = ['name', 'slowest', 'most-called', 'most-failed'] as const
const REPORT_LIMITS = [5, 10, 20, 50, 100] as const

export interface Config {
  /** Maximum exact names retained in each cardinality map; overflow is grouped under `<other>`. */
  maxDistinctValues: number
  /** Strictly increasing dispatch-duration histogram upper bounds in milliseconds. */
  histogramBucketsMs: number[]
  /** Dispatch duration at or above which a timed call is slow. */
  slowThresholdMs: number
  /** Failure rate at or above which health becomes degraded. */
  warningFailureRate: number
  /** Failure rate at or above which health becomes unhealthy. */
  criticalFailureRate: number
  /** Slow-call rate at or above which health becomes degraded. */
  warningSlowCallRate: number
  /** Slow-call rate at or above which health becomes unhealthy. */
  criticalSlowCallRate: number
}

export const Config: Schema<Config> = Schema.object({
  maxDistinctValues: Schema.number().step(1).min(1).default(DEFAULT_MAX_DISTINCT_VALUES),
  histogramBucketsMs: Schema.array(Schema.number().min(1)).min(1).default([...DEFAULT_HISTOGRAM_BUCKETS_MS]),
  slowThresholdMs: Schema.number().min(1).default(DEFAULT_SLOW_THRESHOLD_MS),
  warningFailureRate: Schema.number().min(0).max(1).default(DEFAULT_WARNING_RATE),
  criticalFailureRate: Schema.number().min(0).max(1).default(DEFAULT_CRITICAL_RATE),
  warningSlowCallRate: Schema.number().min(0).max(1).default(DEFAULT_WARNING_RATE),
  criticalSlowCallRate: Schema.number().min(0).max(1).default(DEFAULT_CRITICAL_RATE),
})

export interface CountEntry {
  name: string
  count: number
}

export interface LatencyBucketEntry {
  leMs: number
  calls: number
}

export interface LatencySummary {
  timedCalls: number
  totalDispatchMs: number
  averageDispatchMs: number
  maxDispatchMs: number
  approximateP50DispatchMs: number
  approximateP95DispatchMs: number
  slowCalls: number
  slowCallRate: number
  buckets: LatencyBucketEntry[]
  aboveHighestBucket: number
}

export interface ToolMetricEntry extends LatencySummary {
  name: string
  calls: number
  successes: number
  failures: number
  failureRate: number
  inFlight: number
  peakInFlight: number
}

export type HealthStatus = 'healthy' | 'degraded' | 'unhealthy'
export type ReportSort = typeof REPORT_SORTS[number]

export interface SnapshotOptions {
  sort?: ReportSort
  limit?: number
}

export interface DiagnosticsReport {
  version: 2
  scope: 'process' | 'session'
  window: {
    observedForMs: number
  }
  privacy: {
    capturesArguments: false
    capturesContent: false
    capturesMessages: false
    capturesSessionIds: false
    persistsToDisk: false
  }
  health: {
    status: HealthStatus
    failureRate: number
    slowCallRate: number
    slowThresholdMs: number
  }
  tools: LatencySummary & {
    calls: number
    successes: number
    failures: number
    failureRate: number
    inFlight: number
    peakInFlight: number
    byName: ToolMetricEntry[]
    errorsByCode: CountEntry[]
    errorsByName: CountEntry[]
  }
  sessionEvents: {
    total: number
    byType: CountEntry[]
  }
  agentErrors: {
    total: number
    byName: CountEntry[]
  }
}

export interface ToolObservation {
  name: string
  isError: boolean
  durationMs?: number
  errorCode?: string
  errorName?: string
}

interface MutableLatency {
  timedCalls: number
  totalDispatchMs: number
  maxDispatchMs: number
  slowCalls: number
  bucketCounts: number[]
  aboveHighestBucket: number
}

interface MutableToolMetric extends MutableLatency {
  calls: number
  successes: number
  failures: number
  inFlight: number
  peakInFlight: number
}

function mutableLatency(bucketCount: number): MutableLatency {
  return {
    timedCalls: 0,
    totalDispatchMs: 0,
    maxDispatchMs: 0,
    slowCalls: 0,
    bucketCounts: Array.from({ length: bucketCount }, () => 0),
    aboveHighestBucket: 0,
  }
}

function mutableToolMetric(bucketCount: number): MutableToolMetric {
  return {
    calls: 0,
    successes: 0,
    failures: 0,
    inFlight: 0,
    peakInFlight: 0,
    ...mutableLatency(bucketCount),
  }
}

function observeDuration(target: MutableLatency, durationMs: number, config: Config): void {
  target.timedCalls++
  target.totalDispatchMs += durationMs
  target.maxDispatchMs = Math.max(target.maxDispatchMs, durationMs)
  if (durationMs >= config.slowThresholdMs) target.slowCalls++

  const bucket = config.histogramBucketsMs.findIndex(upperBound => durationMs <= upperBound)
  if (bucket === -1) target.aboveHighestBucket++
  else target.bucketCounts[bucket] = (target.bucketCounts[bucket] ?? 0) + 1
}

class BoundedCounter {
  private readonly counts = new Map<string, number>()

  constructor(private readonly maxDistinctValues: number) {}

  increment(value: string): void {
    const known = this.counts.get(value)
    if (known !== undefined) {
      this.counts.set(value, known + 1)
      return
    }
    if (this.counts.size < this.maxDistinctValues) {
      this.counts.set(value, 1)
      return
    }
    this.counts.set(OTHER_VALUE, (this.counts.get(OTHER_VALUE) ?? 0) + 1)
  }

  entries(): CountEntry[] {
    return [...this.counts]
      .map(([name, count]) => ({ name, count }))
      .sort((left, right) => left.name.localeCompare(right.name))
  }
}

class MutableAggregate {
  toolCalls = 0
  toolSuccesses = 0
  toolFailures = 0
  inFlight = 0
  peakInFlight = 0
  sessionEventTotal = 0
  agentErrorTotal = 0

  readonly startedAt = performance.now()
  readonly latency: MutableLatency
  readonly tools = new Map<string, MutableToolMetric>()
  readonly toolErrorCodes: BoundedCounter
  readonly toolErrorNames: BoundedCounter
  readonly sessionEventTypes: BoundedCounter
  readonly agentErrorNames: BoundedCounter

  constructor(readonly config: Config) {
    this.latency = mutableLatency(config.histogramBucketsMs.length)
    this.toolErrorCodes = new BoundedCounter(config.maxDistinctValues)
    this.toolErrorNames = new BoundedCounter(config.maxDistinctValues)
    this.sessionEventTypes = new BoundedCounter(config.maxDistinctValues)
    this.agentErrorNames = new BoundedCounter(config.maxDistinctValues)
  }

  beginTool(name: string): void {
    this.inFlight++
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight)
    const metric = this.toolMetric(name)
    metric.inFlight++
    metric.peakInFlight = Math.max(metric.peakInFlight, metric.inFlight)
  }

  finishTool(name: string): void {
    this.inFlight = Math.max(0, this.inFlight - 1)
    const metric = this.toolMetric(name)
    metric.inFlight = Math.max(0, metric.inFlight - 1)
  }

  observeTool(observation: ToolObservation): void {
    this.toolCalls++
    if (observation.isError) this.toolFailures++
    else this.toolSuccesses++

    const metric = this.toolMetric(observation.name)
    metric.calls++
    if (observation.isError) metric.failures++
    else metric.successes++

    const durationMs = observation.durationMs
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      observeDuration(this.latency, durationMs, this.config)
      observeDuration(metric, durationMs, this.config)
    }

    if (!observation.isError) return
    this.toolErrorCodes.increment(observation.errorCode ?? 'UNCLASSIFIED')
    this.toolErrorNames.increment(observation.errorName ?? 'Error')
  }

  private toolMetric(name: string): MutableToolMetric {
    const known = this.tools.get(name)
    if (known !== undefined) return known

    const key = this.tools.size < this.config.maxDistinctValues ? name : OTHER_VALUE
    const overflow = this.tools.get(key)
    if (overflow !== undefined) return overflow

    const metric = mutableToolMetric(this.config.histogramBucketsMs.length)
    this.tools.set(key, metric)
    return metric
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    localDiagnostics: LocalDiagnosticsService
  }
}

/** In-memory aggregate service. Its public observation API accepts only pre-sanitized metadata. */
export class LocalDiagnosticsService extends Service {
  private readonly process: MutableAggregate
  private readonly sessions = new WeakMap<Session, MutableAggregate>()
  private readonly disposedSessions = new WeakSet<Session>()

  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'localDiagnostics')
    this.process = new MutableAggregate(config)
  }

  beginTool(session: Session | undefined, name: string): void {
    this.process.beginTool(name)
    if (session !== undefined) this.sessionAggregate(session)?.beginTool(name)
  }

  finishTool(session: Session | undefined, name: string): void {
    this.process.finishTool(name)
    if (session !== undefined) this.sessions.get(session)?.finishTool(name)
  }

  observeTool(session: Session | undefined, observation: ToolObservation): void {
    this.process.observeTool(observation)
    if (session !== undefined) this.sessionAggregate(session)?.observeTool(observation)
  }

  observeSessionEvent(session: Session, eventType: string): void {
    this.process.sessionEventTotal++
    this.process.sessionEventTypes.increment(eventType)
    const aggregate = this.sessionAggregate(session)
    if (aggregate !== undefined) {
      aggregate.sessionEventTotal++
      aggregate.sessionEventTypes.increment(eventType)
    }
  }

  observeAgentError(session: Session, errorName: string): void {
    this.process.agentErrorTotal++
    this.process.agentErrorNames.increment(errorName)
    const aggregate = this.sessionAggregate(session)
    if (aggregate !== undefined) {
      aggregate.agentErrorTotal++
      aggregate.agentErrorNames.increment(errorName)
    }
  }

  forgetSession(session: Session): void {
    this.sessions.delete(session)
    this.disposedSessions.add(session)
  }

  snapshot(session?: Session, options: SnapshotOptions = {}): DiagnosticsReport {
    const aggregate = session === undefined
      ? this.process
      : this.sessions.get(session) ?? new MutableAggregate(this.config)
    return reportFromAggregate(aggregate, session === undefined ? 'process' : 'session', options)
  }

  private sessionAggregate(session: Session): MutableAggregate | undefined {
    if (this.disposedSessions.has(session)) return undefined
    const known = this.sessions.get(session)
    if (known !== undefined) return known
    const aggregate = new MutableAggregate(this.config)
    this.sessions.set(session, aggregate)
    return aggregate
  }
}

function rounded(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : rounded(numerator / denominator)
}

function approximatePercentile(latency: MutableLatency, config: Config, percentile: number): number {
  if (latency.timedCalls === 0) return 0
  const rank = Math.ceil(latency.timedCalls * percentile)
  let cumulative = 0
  for (const [index, count] of latency.bucketCounts.entries()) {
    cumulative += count
    if (cumulative >= rank) return config.histogramBucketsMs[index] ?? latency.maxDispatchMs
  }
  return rounded(latency.maxDispatchMs)
}

function latencySummary(latency: MutableLatency, config: Config): LatencySummary {
  let cumulative = 0
  return {
    timedCalls: latency.timedCalls,
    totalDispatchMs: rounded(latency.totalDispatchMs),
    averageDispatchMs: ratio(latency.totalDispatchMs, latency.timedCalls),
    maxDispatchMs: rounded(latency.maxDispatchMs),
    approximateP50DispatchMs: approximatePercentile(latency, config, 0.5),
    approximateP95DispatchMs: approximatePercentile(latency, config, 0.95),
    slowCalls: latency.slowCalls,
    slowCallRate: ratio(latency.slowCalls, latency.timedCalls),
    buckets: config.histogramBucketsMs.map((leMs, index) => {
      cumulative += latency.bucketCounts[index] ?? 0
      return { leMs, calls: cumulative }
    }),
    aboveHighestBucket: latency.aboveHighestBucket,
  }
}

function healthStatus(failureRate: number, slowCallRate: number, config: Config): HealthStatus {
  if (failureRate === 0 && slowCallRate === 0) return 'healthy'
  if (failureRate >= config.criticalFailureRate || slowCallRate >= config.criticalSlowCallRate) {
    return 'unhealthy'
  }
  if (failureRate >= config.warningFailureRate || slowCallRate >= config.warningSlowCallRate) {
    return 'degraded'
  }
  return 'healthy'
}

function compareTools(sort: ReportSort): (left: ToolMetricEntry, right: ToolMetricEntry) => number {
  const byName = (left: ToolMetricEntry, right: ToolMetricEntry) => left.name.localeCompare(right.name)
  if (sort === 'slowest') {
    return (left, right) => right.approximateP95DispatchMs - left.approximateP95DispatchMs || byName(left, right)
  }
  if (sort === 'most-called') {
    return (left, right) => right.calls - left.calls || byName(left, right)
  }
  if (sort === 'most-failed') {
    return (left, right) => right.failures - left.failures || byName(left, right)
  }
  return byName
}

function reportFromAggregate(
  aggregate: MutableAggregate,
  scope: DiagnosticsReport['scope'],
  options: SnapshotOptions,
): DiagnosticsReport {
  const config = aggregate.config
  const failureRate = ratio(aggregate.toolFailures, aggregate.toolCalls)
  const aggregateLatency = latencySummary(aggregate.latency, config)
  const byName = [...aggregate.tools]
    .map(([name, metric]): ToolMetricEntry => ({
      name,
      calls: metric.calls,
      successes: metric.successes,
      failures: metric.failures,
      failureRate: ratio(metric.failures, metric.calls),
      inFlight: metric.inFlight,
      peakInFlight: metric.peakInFlight,
      ...latencySummary(metric, config),
    }))
    .sort(compareTools(options.sort ?? 'name'))
    .slice(0, options.limit)

  return {
    version: 2,
    scope,
    window: {
      observedForMs: rounded(Math.max(0, performance.now() - aggregate.startedAt)),
    },
    privacy: {
      capturesArguments: false,
      capturesContent: false,
      capturesMessages: false,
      capturesSessionIds: false,
      persistsToDisk: false,
    },
    health: {
      status: healthStatus(failureRate, aggregateLatency.slowCallRate, config),
      failureRate,
      slowCallRate: aggregateLatency.slowCallRate,
      slowThresholdMs: config.slowThresholdMs,
    },
    tools: {
      calls: aggregate.toolCalls,
      successes: aggregate.toolSuccesses,
      failures: aggregate.toolFailures,
      failureRate,
      inFlight: aggregate.inFlight,
      peakInFlight: aggregate.peakInFlight,
      ...aggregateLatency,
      byName,
      errorsByCode: aggregate.toolErrorCodes.entries(),
      errorsByName: aggregate.toolErrorNames.entries(),
    },
    sessionEvents: {
      total: aggregate.sessionEventTotal,
      byType: aggregate.sessionEventTypes.entries(),
    },
    agentErrors: {
      total: aggregate.agentErrorTotal,
      byName: aggregate.agentErrorNames.entries(),
    },
  }
}

/** Normalize an arbitrary thrown value without retaining its message or object. */
export function normalizeErrorName(error: unknown): string {
  try {
    if (error instanceof Error && error.name.length > 0) return error.name
    if (typeof error === 'object' && error !== null
      && 'name' in error && typeof error.name === 'string' && error.name.length > 0) {
      return error.name
    }
  } catch {
    return 'UnknownError'
  }
  return 'UnknownError'
}

function validateConfig(config: Config): void {
  for (let index = 1; index < config.histogramBucketsMs.length; index++) {
    if ((config.histogramBucketsMs[index - 1] ?? 0) >= (config.histogramBucketsMs[index] ?? 0)) {
      throw new Error('local-diagnostics: histogramBucketsMs must be strictly increasing')
    }
  }
  if (config.warningFailureRate > config.criticalFailureRate) {
    throw new Error('local-diagnostics: warningFailureRate must not exceed criticalFailureRate')
  }
  if (config.warningSlowCallRate > config.criticalSlowCallRate) {
    throw new Error('local-diagnostics: warningSlowCallRate must not exceed criticalSlowCallRate')
  }
}

const COUNT_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    count: { type: 'integer', required: true },
  },
} satisfies ValueSchemaSpec

const LATENCY_BUCKET_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    leMs: { type: 'number', required: true },
    calls: { type: 'integer', required: true },
  },
} satisfies ValueSchemaSpec

const LATENCY_PROPERTIES = {
  timedCalls: { type: 'integer', required: true },
  totalDispatchMs: { type: 'number', required: true },
  averageDispatchMs: { type: 'number', required: true },
  maxDispatchMs: { type: 'number', required: true },
  approximateP50DispatchMs: { type: 'number', required: true },
  approximateP95DispatchMs: { type: 'number', required: true },
  slowCalls: { type: 'integer', required: true },
  slowCallRate: { type: 'number', required: true },
  buckets: { type: 'array', items: LATENCY_BUCKET_SCHEMA, required: true },
  aboveHighestBucket: { type: 'integer', required: true },
} as const

const TOOL_METRIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    calls: { type: 'integer', required: true },
    successes: { type: 'integer', required: true },
    failures: { type: 'integer', required: true },
    failureRate: { type: 'number', required: true },
    inFlight: { type: 'integer', required: true },
    peakInFlight: { type: 'integer', required: true },
    ...LATENCY_PROPERTIES,
  },
} satisfies ValueSchemaSpec

const REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    version: { type: 'integer', const: 2, required: true },
    scope: { type: 'string', enum: ['process', 'session'], required: true },
    window: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        observedForMs: { type: 'number', required: true },
      },
    },
    privacy: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        capturesArguments: { type: 'boolean', const: false, required: true },
        capturesContent: { type: 'boolean', const: false, required: true },
        capturesMessages: { type: 'boolean', const: false, required: true },
        capturesSessionIds: { type: 'boolean', const: false, required: true },
        persistsToDisk: { type: 'boolean', const: false, required: true },
      },
    },
    health: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'], required: true },
        failureRate: { type: 'number', required: true },
        slowCallRate: { type: 'number', required: true },
        slowThresholdMs: { type: 'number', required: true },
      },
    },
    tools: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        calls: { type: 'integer', required: true },
        successes: { type: 'integer', required: true },
        failures: { type: 'integer', required: true },
        failureRate: { type: 'number', required: true },
        inFlight: { type: 'integer', required: true },
        peakInFlight: { type: 'integer', required: true },
        ...LATENCY_PROPERTIES,
        byName: { type: 'array', items: TOOL_METRIC_SCHEMA, required: true },
        errorsByCode: { type: 'array', items: COUNT_ENTRY_SCHEMA, required: true },
        errorsByName: { type: 'array', items: COUNT_ENTRY_SCHEMA, required: true },
      },
    },
    sessionEvents: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        total: { type: 'integer', required: true },
        byType: { type: 'array', items: COUNT_ENTRY_SCHEMA, required: true },
      },
    },
    agentErrors: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        total: { type: 'integer', required: true },
        byName: { type: 'array', items: COUNT_ENTRY_SCHEMA, required: true },
      },
    },
  },
} satisfies ValueSchemaSpec

/** Install the aggregate service, event observers, timing wrapper, and report tool. */
export function apply(ctx: Context, config: Config): void {
  validateConfig(config)
  const diagnostics = new LocalDiagnosticsService(ctx, config)
  const durations = new WeakMap<object, number>()

  ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
    if (exec.name === REPORT_TOOL_NAME) return next()
    const started = performance.now()
    diagnostics.beginTool(exec.agent?.session, exec.name)
    try {
      return await next()
    } finally {
      durations.set(exec, Math.max(0, performance.now() - started))
      diagnostics.finishTool(exec.agent?.session, exec.name)
    }
  })

  ctx.on('tools/result', (exec, result) => {
    if (exec.name === REPORT_TOOL_NAME) return
    const durationMs = durations.get(exec)
    durations.delete(exec)
    diagnostics.observeTool(exec.agent?.session, {
      name: exec.name,
      isError: result.isError,
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(result.isError && result.error.info?.code !== undefined
        ? { errorCode: result.error.info.code }
        : {}),
      ...(result.isError && result.error.info?.name !== undefined
        ? { errorName: result.error.info.name }
        : {}),
    })
  })

  ctx.on('session/event', (session, event) => {
    diagnostics.observeSessionEvent(session, event.type)
  })
  ctx.on('session/disposed', session => diagnostics.forgetSession(session))
  ctx.on('agent/error', ({ agent, error }) => {
    diagnostics.observeAgentError(agent.session, normalizeErrorName(error))
  })

  ctx.tools.register(defineTool({
    name: REPORT_TOOL_NAME,
    description: 'Return actionable aggregate diagnostics for the current Session without prompts, messages, tool arguments, result content, or session identifiers.',
    parameters: {
      sort: {
        type: 'string',
        enum: REPORT_SORTS,
        description: 'Order tool metrics by name, latency, call count, or failure count.',
      },
      limit: {
        type: 'integer',
        enum: REPORT_LIMITS,
        description: 'Maximum number of per-tool metric rows to return.',
      },
    },
    output: {
      schema: REPORT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(args, exec) {
      return Promise.resolve(diagnostics.snapshot(exec.agent?.session, args))
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Local diagnostics report',
      kind: 'search',
      rawInput: args,
    }),
  }))
}
