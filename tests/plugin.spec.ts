import { Context } from '@deepseek-ai/cordis'
import { CallId, HarnessError } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import * as DiagnosticsPlugin from '../src/index.js'

const SECRET_ARGUMENT = 'super-secret-argument'
const SECRET_OUTPUT = 'super-secret-output'
const SECRET_ERROR_MESSAGE = 'super-secret-error-message'

const TEST_CONFIG: DiagnosticsPlugin.Config = {
  maxDistinctValues: 8,
  histogramBucketsMs: [10, 100, 1_000],
  slowThresholdMs: 100,
  warningFailureRate: 0.25,
  criticalFailureRate: 0.5,
  warningSlowCallRate: 0.25,
  criticalSlowCallRate: 0.75,
}

async function runtime(config: DiagnosticsPlugin.Config = TEST_CONFIG) {
  const context = new Context()
  await context.plugin(SystemPrompt)
  await context.plugin(ToolRuntime)
  const diagnosticsFiber = await context.plugin(DiagnosticsPlugin, config)

  context.tools.register(defineTool({
    name: 'secret_echo',
    description: 'Test-only echo.',
    parameters: {
      value: { type: 'string', required: true },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute() {
      return Promise.resolve(SECRET_OUTPUT)
    },
    presentCall: args => ({ card: 'generic', title: 'Secret echo', kind: 'other', rawInput: args }),
  }))

  context.tools.register(defineTool({
    name: 'secret_failure',
    description: 'Test-only failure.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute() {
      throw new HarnessError(SECRET_ERROR_MESSAGE, 'TEST_FAILURE')
    },
    presentCall: args => ({ card: 'generic', title: 'Secret failure', kind: 'other', rawInput: args }),
  }))

  return { context, diagnosticsFiber }
}

describe('local diagnostics plugin', () => {
  it('collects only aggregate tool metadata and excludes the report tool itself', async () => {
    const { context } = await runtime()
    try {
      const success = await context.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('success-1'),
        name: 'secret_echo',
        arguments: { value: SECRET_ARGUMENT },
      })
      expect(success.isError).toBe(false)

      const failure = await context.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('failure-1'),
        name: 'secret_failure',
        arguments: {},
      })
      expect(failure.isError).toBe(true)

      const reportResult = await context.tools.execute({
        signal: new AbortController().signal,
        callId: CallId('report-1'),
        name: DiagnosticsPlugin.REPORT_TOOL_NAME,
        arguments: { sort: 'most-failed', limit: 5 },
      })
      expect(reportResult.isError).toBe(false)
      if (reportResult.isError) throw new Error('expected diagnostics report success')

      const report = reportResult.value as unknown as DiagnosticsPlugin.DiagnosticsReport
      expect(report.version).toBe(2)
      expect(report.scope).toBe('process')
      expect(report.window.observedForMs).toBeGreaterThanOrEqual(0)
      expect(report.tools.calls).toBe(2)
      expect(report.tools.successes).toBe(1)
      expect(report.tools.failures).toBe(1)
      expect(report.tools.failureRate).toBe(0.5)
      expect(report.tools.timedCalls).toBe(2)
      expect(report.tools.inFlight).toBe(0)
      expect(report.tools.peakInFlight).toBe(1)
      expect(report.tools.errorsByCode).toEqual([{ name: 'TEST_FAILURE', count: 1 }])
      expect(report.tools.byName[0]?.name).toBe('secret_failure')
      expect(report.health.status).toBe('unhealthy')

      const serialized = JSON.stringify(report)
      expect(serialized).not.toContain(SECRET_ARGUMENT)
      expect(serialized).not.toContain(SECRET_OUTPUT)
      expect(serialized).not.toContain(SECRET_ERROR_MESSAGE)
      expect(report.privacy).toEqual({
        capturesArguments: false,
        capturesContent: false,
        capturesMessages: false,
        capturesSessionIds: false,
        persistsToDisk: false,
      })

      expect(context.localDiagnostics.snapshot().tools.calls).toBe(2)
    } finally {
      await context.fiber.dispose()
    }
  })

  it('derives bounded latency percentiles, slow-call rates, and health', async () => {
    const context = new Context()
    const service = new DiagnosticsPlugin.LocalDiagnosticsService(context, TEST_CONFIG)
    try {
      service.observeTool(undefined, { name: 'fast', isError: false, durationMs: 5 })
      service.observeTool(undefined, { name: 'fast', isError: false, durationMs: 50 })
      service.observeTool(undefined, {
        name: 'failure',
        isError: true,
        durationMs: 200,
        errorCode: 'CONTROLLED',
        errorName: 'ControlledError',
      })
      service.observeTool(undefined, { name: 'overflow', isError: false, durationMs: 2_000 })

      const report = service.snapshot(undefined, { sort: 'slowest', limit: 5 })
      expect(report.tools).toMatchObject({
        calls: 4,
        successes: 3,
        failures: 1,
        failureRate: 0.25,
        timedCalls: 4,
        totalDispatchMs: 2_255,
        averageDispatchMs: 563.75,
        maxDispatchMs: 2_000,
        approximateP50DispatchMs: 100,
        approximateP95DispatchMs: 2_000,
        slowCalls: 2,
        slowCallRate: 0.5,
        aboveHighestBucket: 1,
      })
      expect(report.tools.buckets).toEqual([
        { leMs: 10, calls: 1 },
        { leMs: 100, calls: 2 },
        { leMs: 1_000, calls: 3 },
      ])
      expect(report.tools.byName.map(metric => metric.name)).toEqual(['overflow', 'failure', 'fast'])
      expect(report.health).toEqual({
        status: 'degraded',
        failureRate: 0.25,
        slowCallRate: 0.5,
        slowThresholdMs: 100,
      })
    } finally {
      await context.fiber.dispose()
    }
  })

  it('tracks peak concurrency without retaining completed calls', async () => {
    const context = new Context()
    const service = new DiagnosticsPlugin.LocalDiagnosticsService(context, TEST_CONFIG)
    try {
      service.beginTool(undefined, 'parallel')
      service.beginTool(undefined, 'parallel')
      expect(service.snapshot().tools).toMatchObject({ inFlight: 2, peakInFlight: 2 })
      expect(service.snapshot().tools.byName[0]).toMatchObject({
        name: 'parallel', inFlight: 2, peakInFlight: 2, calls: 0,
      })

      service.finishTool(undefined, 'parallel')
      service.finishTool(undefined, 'parallel')
      expect(service.snapshot().tools).toMatchObject({ inFlight: 0, peakInFlight: 2 })
      expect(service.snapshot().tools.byName[0]).toMatchObject({ inFlight: 0, peakInFlight: 2 })
    } finally {
      await context.fiber.dispose()
    }
  })

  it('keeps session aggregates object-scoped and forgets them on disposal', async () => {
    const { context } = await runtime()
    try {
      const session = Session.create(SessionId('private-session-id'))
      context.emit('session/event', session, {
        type: 'turn/start',
        seq: 0,
        time: 1,
        data: { turn: 1 },
      })
      context.localDiagnostics.observeAgentError(session, 'TypeError')

      const report = context.localDiagnostics.snapshot(session)
      expect(report.scope).toBe('session')
      expect(report.sessionEvents).toEqual({
        total: 1,
        byType: [{ name: 'turn/start', count: 1 }],
      })
      expect(report.agentErrors).toEqual({
        total: 1,
        byName: [{ name: 'TypeError', count: 1 }],
      })
      expect(JSON.stringify(report)).not.toContain('private-session-id')

      context.emit('session/disposed', session)
      context.localDiagnostics.observeTool(session, {
        name: 'late-result',
        isError: false,
        durationMs: 1,
      })
      expect(context.localDiagnostics.snapshot(session).sessionEvents.total).toBe(0)
      expect(context.localDiagnostics.snapshot(session).tools.calls).toBe(0)
    } finally {
      await context.fiber.dispose()
    }
  })

  it('bounds high-cardinality names and unregisters all effects', async () => {
    const context = new Context()
    const service = new DiagnosticsPlugin.LocalDiagnosticsService(context, {
      ...TEST_CONFIG,
      maxDistinctValues: 1,
    })
    service.observeTool(undefined, { name: 'first', isError: false, durationMs: 2 })
    service.observeTool(undefined, { name: 'second', isError: false, durationMs: 4 })
    service.observeTool(undefined, { name: 'third', isError: false, durationMs: 6 })
    expect(service.snapshot().tools.byName.map(({ name, calls }) => ({ name, calls }))).toEqual([
      { name: '<other>', calls: 2 },
      { name: 'first', calls: 1 },
    ])
    await context.fiber.dispose()

    const live = await runtime()
    const retained = live.context.localDiagnostics
    await live.diagnosticsFiber.dispose()
    expect(live.context.tools.schemas().map(schema => schema.name).sort()).toEqual([
      'secret_echo',
      'secret_failure',
    ])
    await live.context.tools.execute({
      signal: new AbortController().signal,
      callId: CallId('after-dispose'),
      name: 'secret_echo',
      arguments: { value: SECRET_ARGUMENT },
    })
    expect(retained.snapshot().tools.calls).toBe(0)
    await live.context.fiber.dispose()
  })

  it('fails loud on unordered histogram buckets or inverted health thresholds', async () => {
    const unordered = new Context()
    await unordered.plugin(ToolRuntime)
    expect(() => DiagnosticsPlugin.apply(unordered, {
      ...TEST_CONFIG,
      histogramBucketsMs: [100, 10],
    })).toThrow('histogramBucketsMs must be strictly increasing')
    await unordered.fiber.dispose()

    const inverted = new Context()
    await inverted.plugin(ToolRuntime)
    expect(() => DiagnosticsPlugin.apply(inverted, {
      ...TEST_CONFIG,
      warningFailureRate: 0.8,
      criticalFailureRate: 0.2,
    })).toThrow('warningFailureRate must not exceed criticalFailureRate')
    await inverted.fiber.dispose()
  })

  it('normalizes error identity without retaining error messages', () => {
    expect(DiagnosticsPlugin.normalizeErrorName(new TypeError(SECRET_ERROR_MESSAGE))).toBe('TypeError')
    expect(DiagnosticsPlugin.normalizeErrorName({ name: 'RemoteFailure', message: SECRET_ERROR_MESSAGE }))
      .toBe('RemoteFailure')
    expect(DiagnosticsPlugin.normalizeErrorName(SECRET_ERROR_MESSAGE)).toBe('UnknownError')
  })
})
