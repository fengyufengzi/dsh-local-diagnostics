import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const temporaryRoot = await mkdtemp(join(tmpdir(), 'dsh-local-diagnostics-consumer-'))
const packDirectory = join(temporaryRoot, 'pack')
const consumerDirectory = join(temporaryRoot, 'consumer')

const expectedFiles = [
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'cordis.patch.yml',
  'docs/acceptance-test.md',
  'docs/privacy.md',
  'lib/index.d.ts',
  'lib/index.d.ts.map',
  'lib/index.js',
  'lib/index.js.map',
  'package.json',
]

function run(command, args, cwd, capture = false) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  })
}

try {
  await mkdir(packDirectory)
  await mkdir(consumerDirectory)

  const packed = JSON.parse(run('npm', [
    'pack',
    '--ignore-scripts',
    '--json',
    '--pack-destination',
    packDirectory,
  ], projectRoot, true))
  assert.equal(packed.length, 1)
  assert.deepEqual(
    packed[0].files.map(file => file.path).sort(),
    expectedFiles,
  )

  const tarball = join(packDirectory, packed[0].filename)
  await writeFile(join(consumerDirectory, 'package.json'), `${JSON.stringify({
    name: 'dsh-local-diagnostics-packed-consumer',
    private: true,
    type: 'module',
    dependencies: {
      '@deepseek-ai/cordis': '4.0.1',
      '@deepseek-ai/dsh-agent': '0.1.0-rc.6',
      '@deepseek-ai/dsh-attachment': '0.1.0-rc.6',
      '@deepseek-ai/dsh-brand': '0.1.0-rc.6',
      '@deepseek-ai/dsh-code-runtime': '0.1.0-rc.6',
      '@deepseek-ai/dsh-invariants': '0.1.0-rc.6',
      '@deepseek-ai/dsh-llm': '0.1.0-rc.6',
      '@deepseek-ai/dsh-scope': '0.1.0-rc.6',
      '@deepseek-ai/dsh-session': '0.1.0-rc.6',
      '@deepseek-ai/dsh-system-prompt': '0.1.0-rc.6',
      '@deepseek-ai/dsh-timeout': '0.1.0-rc.6',
      '@deepseek-ai/dsh-tools': '0.1.0-rc.6',
      '@deepseek-ai/dsh-typert-protocol': '0.1.0-rc.6',
      '@deepseek-ai/dsh-user-approval': '0.1.0-rc.6',
      'dsh-local-diagnostics': `file:${tarball}`,
    },
  }, null, 2)}\n`)

  await writeFile(join(consumerDirectory, 'verify.mjs'), `
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { CallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as Diagnostics from 'dsh-local-diagnostics'

assert.match(import.meta.resolve('dsh-local-diagnostics'), /node_modules.*lib\\/index\\.js$/)

const context = new Context()
await context.plugin(SystemPrompt)
await context.plugin(ToolRuntime)
const plugin = await context.plugin(Diagnostics, { maxDistinctValues: 8 })

try {
  assert.deepEqual(context.tools.schemas().map(schema => schema.name), ['diagnostics_report'])
  const result = await context.tools.execute({
    signal: new AbortController().signal,
    callId: CallId('packed-consumer-report'),
    name: 'diagnostics_report',
    arguments: {},
  })
  assert.equal(result.isError, false)
  assert.equal(result.value.version, 2)
  assert.equal(result.value.scope, 'process')
  assert.equal(result.value.health.status, 'healthy')
  assert.equal(result.value.privacy.persistsToDisk, false)

  await plugin.dispose()
  assert.deepEqual(context.tools.schemas(), [])
} finally {
  await context.fiber.dispose()
}
`)

  run('npm', [
    'install',
    '--ignore-scripts',
    '--legacy-peer-deps',
    '--no-audit',
    '--no-fund',
  ], consumerDirectory)
  run(process.execPath, ['verify.mjs'], consumerDirectory)
  console.log('packed consumer test passed')
} finally {
  await rm(temporaryRoot, { recursive: true, force: true })
}
