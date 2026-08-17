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
const OTHER_VALUE = '<other>'

export interface Config {
  /** Maximum exact names retained in each cardinality map; overflow is grouped under `<other>`. */
  maxDistinctValues: number
}

export const Config: Schema<Config> = Schema.object({
  maxDistinctValues: Schema.number().step(1).min(1).default(DEFAULT_MAX_DISTINCT_VALUES),
})

export interface CountEntry {
  name: string
  count: number
}

export interface ToolMetricEntry {
  name: string
  calls: number
  successes: number
  failures: number
  timedCalls: number
  totalDispatchMs: number
  averageDispatchMs: number
}

export interface DiagnosticsReport {
  version: 1
  scope: 'process' | 'session'
  privacy: {
    capturesArguments: false
    capturesContent: false
    capturesMessages: false
    capturesSessionIds: false
    persistsToDisk: false
  }
  tools: {
    calls: number
    successes: number
    failures: number
    timedCalls: number
    totalDispatchMs: number
    averageDispatchMs: number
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

interface MutableToolMetric {
  calls: number
  successes: number
  failures: number
  timedCalls: number
  totalDispatchMs: number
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
  timedCalls = 0
  totalDispatchMs = 0
  sessionEventTotal = 0
  agentErrorTotal = 0

  readonly tools = new Map<string, MutableToolMetric>()
  readonly toolErrorCodes: BoundedCounter
  readonly toolErrorNames: BoundedCounter
  readonly sessionEventTypes: BoundedCounter
  readonly agentErrorNames: BoundedCounter

  constructor(readonly maxDistinctValues: number) {
    this.toolErrorCodes = new BoundedCounter(maxDistinctValues)
    this.toolErrorNames = new BoundedCounter(maxDistinctValues)
    this.sessionEventTypes = new BoundedCounter(maxDistinctValues)
    this.agentErrorNames = new BoundedCounter(maxDistinctValues)
  }

  observeTool(observation: ToolObservation): void {
    this.toolCalls++
    if (observation.isError) this.toolFailures++
    else this.toolSuccesses++

    const durationMs = observation.durationMs
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      this.timedCalls++
      this.totalDispatchMs += durationMs
    }

    const metric = this.toolMetric(observation.name)
    metric.calls++
    if (observation.isError) metric.failures++
    else metric.successes++
    if (durationMs !== undefined && Number.isFinite(durationMs) && durationMs >= 0) {
      metric.timedCalls++
      metric.totalDispatchMs += durationMs
    }

    if (!observation.isError) return
    this.toolErrorCodes.increment(observation.errorCode ?? 'UNCLASSIFIED')
    this.toolErrorNames.increment(observation.errorName ?? 'Error')
  }

  private toolMetric(name: string): MutableToolMetric {
    const known = this.tools.get(name)
    if (known !== undefined) return known

    const key = this.tools.size < this.maxDistinctValues ? name : OTHER_VALUE
    const overflow = this.tools.get(key)
    if (overflow !== undefined) return overflow

    const metric: MutableToolMetric = {
      calls: 0,
      successes: 0,
      failures: 0,
      timedCalls: 0,
      totalDispatchMs: 0,
    }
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

  constructor(ctx: Context, private readonly maxDistinctValues: number) {
    super(ctx, 'localDiagnostics')
    this.process = new MutableAggregate(maxDistinctValues)
  }

  observeTool(session: Session | undefined, observation: ToolObservation): void {
    this.process.observeTool(observation)
    if (session !== undefined) this.sessionAggregate(session).observeTool(observation)
  }

  observeSessionEvent(session: Session, eventType: string): void {
    this.process.sessionEventTotal++
    this.process.sessionEventTypes.increment(eventType)
    const aggregate = this.sessionAggregate(session)
    aggregate.sessionEventTotal++
    aggregate.sessionEventTypes.increment(eventType)
  }

  observeAgentError(session: Session, errorName: string): void {
    this.process.agentErrorTotal++
    this.process.agentErrorNames.increment(errorName)
    const aggregate = this.sessionAggregate(session)
    aggregate.agentErrorTotal++
    aggregate.agentErrorNames.increment(errorName)
  }

  forgetSession(session: Session): void {
    this.sessions.delete(session)
  }

  snapshot(session?: Session): DiagnosticsReport {
    const aggregate = session === undefined
      ? this.process
      : this.sessions.get(session) ?? new MutableAggregate(this.maxDistinctValues)
    return reportFromAggregate(aggregate, session === undefined ? 'process' : 'session')
  }

  private sessionAggregate(session: Session): MutableAggregate {
    const known = this.sessions.get(session)
    if (known !== undefined) return known
    const aggregate = new MutableAggregate(this.maxDistinctValues)
    this.sessions.set(session, aggregate)
    return aggregate
  }
}

function rounded(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

function average(total: number, count: number): number {
  return count === 0 ? 0 : rounded(total / count)
}

function reportFromAggregate(aggregate: MutableAggregate, scope: DiagnosticsReport['scope']): DiagnosticsReport {
  const totalDispatchMs = rounded(aggregate.totalDispatchMs)
  const byName = [...aggregate.tools]
    .map(([name, metric]): ToolMetricEntry => ({
      name,
      calls: metric.calls,
      successes: metric.successes,
      failures: metric.failures,
      timedCalls: metric.timedCalls,
      totalDispatchMs: rounded(metric.totalDispatchMs),
      averageDispatchMs: average(metric.totalDispatchMs, metric.timedCalls),
    }))
    .sort((left, right) => left.name.localeCompare(right.name))

  return {
    version: 1,
    scope,
    privacy: {
      capturesArguments: false,
      capturesContent: false,
      capturesMessages: false,
      capturesSessionIds: false,
      persistsToDisk: false,
    },
    tools: {
      calls: aggregate.toolCalls,
      successes: aggregate.toolSuccesses,
      failures: aggregate.toolFailures,
      timedCalls: aggregate.timedCalls,
      totalDispatchMs,
      averageDispatchMs: average(aggregate.totalDispatchMs, aggregate.timedCalls),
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

const COUNT_ENTRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    count: { type: 'integer', required: true },
  },
} satisfies ValueSchemaSpec

const TOOL_METRIC_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    name: { type: 'string', required: true },
    calls: { type: 'integer', required: true },
    successes: { type: 'integer', required: true },
    failures: { type: 'integer', required: true },
    timedCalls: { type: 'integer', required: true },
    totalDispatchMs: { type: 'number', required: true },
    averageDispatchMs: { type: 'number', required: true },
  },
} satisfies ValueSchemaSpec

const REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    version: { type: 'integer', const: 1, required: true },
    scope: { type: 'string', enum: ['process', 'session'], required: true },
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
    tools: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        calls: { type: 'integer', required: true },
        successes: { type: 'integer', required: true },
        failures: { type: 'integer', required: true },
        timedCalls: { type: 'integer', required: true },
        totalDispatchMs: { type: 'number', required: true },
        averageDispatchMs: { type: 'number', required: true },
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
  const diagnostics = new LocalDiagnosticsService(ctx, config.maxDistinctValues)
  const durations = new WeakMap<object, number>()

  ctx.on('tools/execute', async (exec, next): Promise<ToolExecutionResult> => {
    if (exec.name === REPORT_TOOL_NAME) return next()
    const started = performance.now()
    try {
      return await next()
    } finally {
      durations.set(exec, Math.max(0, performance.now() - started))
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
    description: 'Return aggregate local runtime diagnostics without prompts, messages, tool arguments, result content, or session identifiers.',
    parameters: {},
    output: {
      schema: REPORT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute(_args, exec) {
      return Promise.resolve(diagnostics.snapshot(exec.agent?.session))
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Local diagnostics report',
      kind: 'search',
      rawInput: args,
    }),
  }))
}
