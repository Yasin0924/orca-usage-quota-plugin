import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  FetchSourceError,
  buildSshArgs,
  describeSource,
  fetchUsageSnapshot,
  scrubSecret,
  type ProcessRunner,
} from './fetcher.ts'
import type { PublicPluginSettings } from './protocol.ts'

const BASE_SETTINGS: PublicPluginSettings = {
  sourceMode: 'ssh',
  sshTarget: 'my-orca-server',
  sshPort: 22,
  sshIdentityFile: '',
  remoteCommand: 'python3 /opt/orca-agent-tools/agy-usage-stats.py --json',
  httpUrl: '',
  localCommand: 'python3 /opt/orca-agent-tools/agy-usage-stats.py --json',
  refreshIntervalMinutes: 5,
  statusBarMode: 'today',
  defaultQuotaMode: 'rem',
}

const VALID_JSON = JSON.stringify({
  generatedAt: '2026/12/23 15:00:00',
  today: '2026-12-23',
  geminiFiles: 1,
  codexSessions: 1,
  hasUnpriced: false,
  unpricedModels: [],
  rows: [],
  sessions: [],
  accounts: { antigravity: [], codex: [] },
})

describe('fetcher engine (SSH / HTTP / Local)', () => {
  test('buildSshArgs sets BatchMode, respects port=0 and identityFile, and uses -- separator', () => {
    const withPort = buildSshArgs({ ...BASE_SETTINGS, sshPort: 2222, sshIdentityFile: '~/.ssh/test_key' })
    assert.ok(withPort.includes('BatchMode=yes'))
    assert.ok(withPort.includes('-p'))
    assert.ok(withPort.includes('2222'))
    assert.ok(withPort.includes('-i'))
    assert.equal(withPort[withPort.length - 3], '--')
    assert.equal(withPort[withPort.length - 2], 'my-orca-server')
    assert.equal(withPort[withPort.length - 1], BASE_SETTINGS.remoteCommand)

    const followConfig = buildSshArgs({ ...BASE_SETTINGS, sshPort: 0 })
    assert.equal(followConfig.includes('-p'), false)
  })

  test('SSH mode parses JSON and surfaces diagnostic hints on auth failure / timeout', async () => {
    const calls: Array<{ command: string; args?: string[]; shell?: boolean }> = []
    const okRunner: ProcessRunner = {
      async run(opts) {
        calls.push({ command: opts.command, args: opts.args, shell: opts.shell })
        return { stdout: VALID_JSON, stderr: '', exitCode: 0, signal: null, timedOut: false, aborted: false }
      },
    }

    const ok = await fetchUsageSnapshot(BASE_SETTINGS, null, undefined, { processRunner: okRunner })
    assert.equal(ok.snapshot.today, '2026-12-23')
    assert.equal(calls[0].command, 'ssh')
    assert.equal(calls[0].shell, false)

    const deniedRunner: ProcessRunner = {
      async run() {
        return {
          stdout: '',
          stderr: 'Permission denied (publickey).',
          exitCode: 255,
          signal: null,
          timedOut: false,
          aborted: false,
        }
      },
    }
    await assert.rejects(
      () => fetchUsageSnapshot(BASE_SETTINGS, null, undefined, { processRunner: deniedRunner }),
      (err: unknown) => err instanceof FetchSourceError && /鉴权失败/.test(err.message) && /BatchMode/.test(err.hint)
    )

    const timeoutRunner: ProcessRunner = {
      async run() {
        return { stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM', timedOut: true, aborted: false }
      },
    }
    await assert.rejects(
      () => fetchUsageSnapshot(BASE_SETTINGS, null, undefined, { processRunner: timeoutRunner }),
      (err: unknown) => err instanceof FetchSourceError && /超时/.test(err.message)
    )
  })

  test('HTTP mode sends Bearer token when present and scrubs secret from any error', async () => {
    const secret = 'tok_super_secret_98765'
    let capturedAuth: string | undefined

    const okFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      capturedAuth = headers?.Authorization
      return new Response(VALID_JSON, { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof globalThis.fetch

    const httpSettings: PublicPluginSettings = {
      ...BASE_SETTINGS,
      sourceMode: 'http',
      httpUrl: 'https://metrics.example.test/usage.json?x=1',
    }
    assert.equal(describeSource(httpSettings), 'HTTP · metrics.example.test')

    const res = await fetchUsageSnapshot(httpSettings, secret, undefined, { fetchFn: okFetch })
    assert.equal(res.snapshot.today, '2026-12-23')
    assert.equal(capturedAuth, `Bearer ${secret}`)

    // 401 returns clear hint without leaking token
    const unauthFetch = (async () => new Response('Unauthorized', { status: 401 })) as typeof globalThis.fetch
    await assert.rejects(
      () => fetchUsageSnapshot(httpSettings, secret, undefined, { fetchFn: unauthFetch }),
      (err: unknown) =>
        err instanceof FetchSourceError &&
        /401/.test(err.message) &&
        !err.message.includes(secret) &&
        !err.hint.includes(secret)
    )

    // Network error that echoes secret gets scrubbed
    const leakingFetch = (async () => {
      throw new Error(`failed with header ${secret}`)
    }) as typeof globalThis.fetch
    await assert.rejects(
      () => fetchUsageSnapshot(httpSettings, secret, undefined, { fetchFn: leakingFetch }),
      (err: unknown) =>
        err instanceof FetchSourceError &&
        !err.message.includes(secret) &&
        err.message.includes('[REDACTED]')
    )
    assert.equal(scrubSecret(`hello ${secret}`, secret), 'hello [REDACTED]')
  })

  test('Local mode executes shell command and handles non-zero exit', async () => {
    const localSettings: PublicPluginSettings = {
      ...BASE_SETTINGS,
      sourceMode: 'local',
      localCommand: 'python3 /opt/orca-agent-tools/agy-usage-stats.py --json',
    }
    const runner: ProcessRunner = {
      async run(opts) {
        assert.equal(opts.shell, true)
        assert.equal(opts.command, localSettings.localCommand)
        return { stdout: VALID_JSON, stderr: '', exitCode: 0, signal: null, timedOut: false, aborted: false }
      },
    }
    const res = await fetchUsageSnapshot(localSettings, null, undefined, { processRunner: runner })
    assert.equal(res.snapshot.geminiFiles, 1)

    const badRunner: ProcessRunner = {
      async run() {
        return { stdout: '', stderr: 'Traceback: file missing', exitCode: 1, signal: null, timedOut: false, aborted: false }
      },
    }
    await assert.rejects(
      () => fetchUsageSnapshot(localSettings, null, undefined, { processRunner: badRunner }),
      (err: unknown) => err instanceof FetchSourceError && /退出码 1/.test(err.message)
    )
  })
})
