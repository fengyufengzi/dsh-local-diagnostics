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

async function runtime() {
  const context = new Context()
  await context.plugin(SystemPrompt)
  await context.plugin(ToolRuntime)
  const diagnosticsFiber = await context.plugin(DiagnosticsPlugin, { maxDistinctValues: 8 })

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
        arguments: {},
      })
      expect(reportResult.isError).toBe(false)
      if (reportResult.isError) throw new Error('expected diagnostics report success')

      const report = reportResult.value as unknown as DiagnosticsPlugin.DiagnosticsReport
      expect(report.scope).toBe('process')
      expect(report.tools.calls).toBe(2)
      expect(report.tools.successes).toBe(1)
      expect(report.tools.failures).toBe(1)
      expect(report.tools.timedCalls).toBe(2)
      expect(report.tools.errorsByCode).toEqual([{ name: 'TEST_FAILURE', count: 1 }])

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
      expect(context.localDiagnostics.snapshot(session).sessionEvents.total).toBe(0)
    } finally {
      await context.fiber.dispose()
    }
  })

  it('bounds high-cardinality names and unregisters all effects', async () => {
    const context = new Context()
    const service = new DiagnosticsPlugin.LocalDiagnosticsService(context, 1)
    service.observeTool(undefined, { name: 'first', isError: false, durationMs: 2 })
    service.observeTool(undefined, { name: 'second', isError: false, durationMs: 4 })
    service.observeTool(undefined, { name: 'third', isError: false, durationMs: 6 })
    expect(service.snapshot().tools.byName).toEqual([
      {
        name: '<other>', calls: 2, successes: 2, failures: 0,
        timedCalls: 2, totalDispatchMs: 10, averageDispatchMs: 5,
      },
      {
        name: 'first', calls: 1, successes: 1, failures: 0,
        timedCalls: 1, totalDispatchMs: 2, averageDispatchMs: 2,
      },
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

  it('normalizes error identity without retaining error messages', () => {
    expect(DiagnosticsPlugin.normalizeErrorName(new TypeError(SECRET_ERROR_MESSAGE))).toBe('TypeError')
    expect(DiagnosticsPlugin.normalizeErrorName({ name: 'RemoteFailure', message: SECRET_ERROR_MESSAGE }))
      .toBe('RemoteFailure')
    expect(DiagnosticsPlugin.normalizeErrorName(SECRET_ERROR_MESSAGE)).toBe('UnknownError')
  })
})
