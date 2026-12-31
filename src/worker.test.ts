import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { OrcaWorkerApi } from 'orca/worker'
import type { ProcessRunner } from './fetcher.ts'
import type { PluginStateResponse, UsageUpdatedEvent } from './protocol.ts'
import { RANGE_FILTERS } from './protocol.ts'
import { parseUsageSnapshot, utf8ByteLength } from './snapshot.ts'
import activate, { __setWorkerRuntimeOptionsForTest, deactivate } from './worker.ts'

interface MockWorkerHarness {
  orca: OrcaWorkerApi
  storage: Map<string, unknown>
  settings: Map<string, unknown>
  secrets: Map<string, string>
  posts: Array<{ event: string; payload: unknown }>
  hostCalls: Array<{ method: string; params: unknown }>
  logs: string[]
  request<T = unknown>(name: string, input?: unknown): Promise<T>
  command(id: string, args?: unknown): Promise<unknown>
  changeSetting(key: string, value: unknown): void
}

function createMockWorkerHarness(initial?: {
  storage?: Record<string, unknown>
  settings?: Record<string, unknown>
  secrets?: Record<string, string>
}): MockWorkerHarness {
  const storage = new Map<string, unknown>(Object.entries(initial?.storage ?? {}))
  const settings = new Map<string, unknown>(Object.entries(initial?.settings ?? {}))
  const secrets = new Map<string, string>(Object.entries(initial?.secrets ?? {}))
  const handlers = new Map<string, (input: unknown, ctx: unknown) => Promise<unknown> | unknown>()
  const commands = new Map<string, (args: unknown, ctx: unknown) => Promise<unknown> | unknown>()
  const settingListeners = new Set<(event: { key: string }) => void>()
  const posts: Array<{ event: string; payload: unknown }> = []
  const hostCalls: Array<{ method: string; params: unknown }> = []
  const logs: string[] = []

  const supportedMethods = new Set([
    'statusBar.update',
    'notifications.show',
    'secrets.protection',
  ])

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['storage:own', 'settings:own', 'secrets:own', 'notifications:show'],
    log(msg: string) {
      logs.push(msg)
    },
    host: {
      has(method: string) {
        return supportedMethods.has(method)
      },
      async call(method: string, params: unknown) {
        hostCalls.push({ method, params })
        if (method === 'secrets.protection') {
          return { status: 'os-keyring' }
        }
        if (method === 'statusBar.update') {
          return { ok: true }
        }
        if (method === 'notifications.show') {
          return { delivered: true }
        }
        throw new Error(`Unexpected method: ${method}`)
      },
    },
    storage: {
      async get(key: string) {
        return storage.has(key) ? storage.get(key) : null
      },
      async set(key: string, value: unknown) {
        storage.set(key, structuredClone(value))
      },
      async delete(key: string) {
        storage.delete(key)
      },
      async keys() {
        return Array.from(storage.keys())
      },
      onDidChange() {
        return { dispose() {} }
      },
    },
    settings: {
      async get(key: string) {
        return settings.has(key) ? settings.get(key) : undefined
      },
      async set(key: string, value: unknown) {
        settings.set(key, value)
      },
      onDidChange(cb: (event: { key: string }) => void) {
        settingListeners.add(cb)
        return {
          dispose() {
            settingListeners.delete(cb)
          },
        }
      },
    },
    secrets: {
      async get(key: string) {
        return secrets.get(key) ?? null
      },
      async set(key: string, value: string) {
        secrets.set(key, value)
      },
      async delete(key: string) {
        secrets.delete(key)
      },
      onDidChange() {
        return { dispose() {} }
      },
    },
    panels: {
      handle(name: string, fn: (input: unknown, ctx: unknown) => Promise<unknown> | unknown) {
        handlers.set(name, fn)
      },
      post(event: string, payload: unknown) {
        posts.push({ event, payload })
      },
    },
    commands: {
      register(id: string, fn: (args: unknown, ctx: unknown) => Promise<unknown> | unknown) {
        commands.set(id, fn)
      },
    },
    events: {
      on() {
        return { dispose() {} }
      },
    },
    hooks: {
      on() {
        return { dispose() {} }
      },
    },
  } as unknown as OrcaWorkerApi

  return {
    orca,
    storage,
    settings,
    secrets,
    posts,
    hostCalls,
    logs,
    async request<T = unknown>(name: string, input?: unknown): Promise<T> {
      const fn = handlers.get(name)
      if (!fn) throw new Error(`unknown_method: ${name}`)
      return (await fn(input, { panel: { id: 'dashboard' } })) as T
    },
    async command(id: string, args?: unknown): Promise<unknown> {
      const fn = commands.get(id)
      if (!fn) throw new Error(`unknown_command: ${id}`)
      return fn(args, {})
    },
    changeSetting(key: string, value: unknown) {
      settings.set(key, value)
      for (const listener of settingListeners) {
        listener({ key })
      }
    },
  }
}

function sampleRawPayload(used5h = 30, usedWk = 29, cxUsed5h = 5): string {
  const futureMs = 1_900_000_000_000
  return JSON.stringify({
    generatedAt: '2026/12/23 15:30:00',
    today: '2026-12-23',
    geminiFiles: 10,
    codexSessions: 4,
    hasUnpriced: false,
    unpricedModels: [],
    rows: [
      {
        s: 'gemini',
        d: '2026-12-23',
        m: 'Gemini 4 Neon (High)',
        b: 'Bot-Demo',
        c: 8,
        i: 12000,
        k: 88000,
        o: 3200,
        t: 1500,
        p: 0.06,
      },
    ],
    sessions: [{ src: 'gemini', bot: 'Bot-Demo', days: ['2026-12-23'] }],
    accounts: {
      antigravity: [
        {
          provider: 'gemini',
          email: 'ag-demo@example.test',
          active: true,
          plan: 'Antigravity',
          status: 'ok',
          error: null,
          updatedLabel: '12-23 15:29',
          buckets: [
            { id: 'gemini-5h', name: 'Gemini 5h', usedPercent: used5h, resetsAt: futureMs, resetsLabel: '12-23 19:41', expired: false },
            { id: 'gemini-weekly', name: 'Gemini Weekly', usedPercent: usedWk, resetsAt: futureMs + 86_400_000, resetsLabel: '12-26 20:44', expired: false },
          ],
        },
      ],
      codex: [
        {
          provider: 'codex',
          email: 'cx-demo@example.test',
          active: true,
          plan: 'Team',
          status: 'ok',
          error: null,
          updatedLabel: '12-23 15:29',
          buckets: [
            { id: 'codex-5h', name: '5小时限额', usedPercent: cxUsed5h, resetsAt: futureMs, resetsLabel: '12-23 17:37', expired: false },
            { id: 'codex-weekly', name: '周限额', usedPercent: 20, resetsAt: futureMs + 86_400_000, resetsLabel: '12-27 06:11', expired: false },
          ],
        },
      ],
    },
  })
}

afterEach(async () => {
  await deactivate()
  __setWorkerRuntimeOptionsForTest({})
})

describe('trusted-worker integration', () => {
  test('sends the partial reference price to the status bar when restoring today’s usage', async () => {
    const snapshot = parseUsageSnapshot(sampleRawPayload())
    const model = '上下文压缩 (Checkpoint)'
    snapshot.hasUnpriced = true
    snapshot.unpricedModels = [model]
    snapshot.rows.push({ ...snapshot.rows[0], m: model, p: 0 })
    __setWorkerRuntimeOptionsForTest({ skipInitialRefresh: true })
    const harness = createMockWorkerHarness({ storage: { cachedSnapshotV1: { snapshot } } })
    activate(harness.orca)
    await harness.request('usage.getState')
    const call = harness.hostCalls.find((c) => c.method === 'statusBar.update')
    assert.ok(call)
    const { text, tooltip } = call.params as { text: string; tooltip: string }
    assert.equal(text, '今日 206.4K · $0.06+')
    assert.match(tooltip, /参考价 \$0\.06\+（含未定价模型）/)
  })

  test('sends a host-safe statusBar.update when restoring a large account cache', async () => {
    const snapshot = parseUsageSnapshot(sampleRawPayload(0, 0, 0))
    snapshot.accounts.codex[0].buckets[1].usedPercent = 60
    for (const [provider, count] of [['antigravity', 6], ['codex', 4]] as const) {
      const accounts = snapshot.accounts[provider]
      while (accounts.length < count) {
        accounts.push({ ...accounts[0], active: false, email: '🚀'.repeat(100) + '@example.test' })
      }
    }
    __setWorkerRuntimeOptionsForTest({ skipInitialRefresh: true, now: () => 1_800_000_000_000 })
    const harness = createMockWorkerHarness({
      settings: { statusBarMode: 'quota' },
      storage: { cachedSnapshotV1: { snapshot } },
    })
    activate(harness.orca)
    await harness.request('usage.getState')
    const call = harness.hostCalls.find((c) => c.method === 'statusBar.update')
    assert.ok(call)
    const { text, tooltip } = call.params as { text: string; tooltip: string }
    assert.equal(text, 'AG 5h 100% · 周 100% | CX 5h 100% · 周 40%')
    assert.ok(text.length <= 64)
    assert.ok(tooltip.length <= 256)
    assert.doesNotMatch(tooltip, /[\uD800-\uDFFF\uFFFD]/u)
  })

  test('off stays hidden through a refresh, and mode changes immediately reuse cached data', async () => {
    let runs = 0
    const processRunner: ProcessRunner = {
      async run() {
        runs++
        return {
          stdout: sampleRawPayload(90), stderr: '', exitCode: 0, signal: null,
          timedOut: false, aborted: false,
        }
      },
    }
    __setWorkerRuntimeOptionsForTest({
      fetcherDeps: { processRunner },
      skipInitialRefresh: true,
      now: () => 1_800_000_000_000,
    })
    const harness = createMockWorkerHarness({
      settings: { statusBarMode: 'off', refreshIntervalMinutes: 0 },
    })
    const updates = () => harness.hostCalls.filter((c) => c.method === 'statusBar.update')
    const hidden = { id: 'quota-summary', visible: false }
    activate(harness.orca)
    const initial = await harness.request<PluginStateResponse>('usage.getState')
    assert.equal(initial.settings.statusBarMode, 'off')
    assert.deepEqual(updates()[0].params, hidden)
    await harness.command('usage-quota.refresh')
    for (const call of updates()) assert.deepEqual(call.params, hidden)

    for (const [mode, text, tone] of [
      ['quota', 'AG 5h 10% · 周 71% | CX 5h 95%', 'danger'],
      ['today', '今日 103.2K · $0.06', 'neutral'],
      ['off', '', ''],
      ['invalid', '今日 103.2K · $0.06', 'neutral'],
    ]) {
      const before = updates().length
      harness.changeSetting('statusBarMode', mode)
      await setImmediate()
      assert.equal(updates().length, before + 1)
      const state = await harness.request<PluginStateResponse>('usage.getState')
      assert.equal(state.settings.statusBarMode, mode === 'invalid' ? 'today' : mode)
      const last = updates().at(-1)!.params
      if (mode === 'off') {
        assert.deepEqual(last, hidden)
      } else {
        assert.deepEqual(last, { id: 'quota-summary', visible: true, text, tone, tooltip: state.summary.tooltip })
        assert.equal(state.summary.text, text)
        assert.equal(state.summary.tone, tone)
        const event = harness.posts.at(-1)!.payload as UsageUpdatedEvent
        assert.equal(event.statusText, text)
        assert.equal(event.tone, tone)
      }
    }
    assert.equal(runs, 1)
    assert.deepEqual(harness.logs, [])
  })

  test('persists all eight ranges in uiPrefsV1 and restores the selection on startup', async () => {
    __setWorkerRuntimeOptionsForTest({ skipInitialRefresh: true })
    const harness = createMockWorkerHarness({ settings: { refreshIntervalMinutes: 0 } })
    activate(harness.orca)
    assert.equal((await harness.request<PluginStateResponse>('usage.getState')).prefs.range, '30')
    for (const range of RANGE_FILTERS) {
      const saved = await harness.request('usage.setPrefs', { range })
      assert.deepEqual(saved, { provider: 'all', range, metric: 'total', quotaMode: 'rem' })
      assert.deepEqual(harness.storage.get('uiPrefsV1'), saved)
      await deactivate()
      activate(harness.orca)
      assert.deepEqual((await harness.request<PluginStateResponse>('usage.getState')).prefs, saved)
      assert.deepEqual(await harness.request('usage.setPrefs', { range: 'invalid' }), saved)
    }
  })

  test('deduplicates concurrent refreshes, updates status bar, persists cache, and posts lightweight events', async () => {
    let runCount = 0
    const slowRunner: ProcessRunner = {
      async run() {
        runCount += 1
        await new Promise((r) => setTimeout(r, 30))
        return {
          stdout: sampleRawPayload(30, 29, 5),
          stderr: '',
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
        }
      },
    }

    __setWorkerRuntimeOptionsForTest({
      fetcherDeps: { processRunner: slowRunner },
      now: () => 1_800_000_000_000,
      skipInitialRefresh: true,
    })

    const harness = createMockWorkerHarness({
      settings: { sourceMode: 'ssh', sshTarget: 'my-orca-server', refreshIntervalMinutes: 0 },
    })
    activate(harness.orca)

    // Fire 3 concurrent refreshes — must invoke underlying runner ONLY ONCE
    const [r1, r2, r3] = await Promise.all([
      harness.request<PluginStateResponse>('usage.refresh', { reason: 'a' }),
      harness.request<PluginStateResponse>('usage.refresh', { reason: 'b' }),
      harness.command('usage-quota.refresh'),
    ])

    assert.equal(runCount, 1)
    assert.equal(r1.settings.statusBarMode, 'today')
    assert.equal(r1.summary.text, '今日 103.2K · $0.06')
    assert.equal(r2.summary.text, r1.summary.text)
    assert.equal(r3, '已刷新：今日 103.2K · $0.06')

    // Cached snapshot persisted in orca.storage
    assert.ok(harness.storage.has('cachedSnapshotV1'))

    // Status bar updated with exact text and neutral tone
    const sbCalls = harness.hostCalls.filter((c) => c.method === 'statusBar.update')
    assert.ok(sbCalls.length >= 2)
    const lastSb = sbCalls[sbCalls.length - 1].params as { id: string; text: string; tone: string }
    assert.equal(lastSb.id, 'quota-summary')
    assert.equal(lastSb.text, '今日 103.2K · $0.06')
    assert.equal(lastSb.tone, 'neutral')

    // Every panels.post event must be lightweight (< 2 KiB, never embedding full snapshot)
    assert.ok(harness.posts.length >= 2)
    for (const p of harness.posts) {
      assert.equal(p.event, 'usage.updated')
      const ev = p.payload as UsageUpdatedEvent
      assert.equal('snapshot' in (ev as unknown as Record<string, unknown>), false)
      assert.ok(utf8ByteLength(ev) < 2048, `post payload too big: ${utf8ByteLength(ev)}`)
    }
  })

  test('retains cached snapshot and shows warning + notification when refresh fails', async () => {
    let shouldFail = false
    const toggleRunner: ProcessRunner = {
      async run() {
        if (shouldFail) {
          return {
            stdout: '',
            stderr: 'Connection timed out',
            exitCode: 255,
            signal: null,
            timedOut: false,
            aborted: false,
          }
        }
        return {
          stdout: sampleRawPayload(20, 25, 10),
          stderr: '',
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
        }
      },
    }

    __setWorkerRuntimeOptionsForTest({
      fetcherDeps: { processRunner: toggleRunner },
      now: () => 1_800_000_000_000,
      skipInitialRefresh: true,
    })

    const harness = createMockWorkerHarness({
      settings: { sourceMode: 'ssh', sshTarget: 'my-orca-server', refreshIntervalMinutes: 0 },
    })
    activate(harness.orca)

    const initial = await harness.request<PluginStateResponse>('usage.refresh')
    assert.equal(initial.status.lastError, null)
    assert.equal(initial.snapshot?.geminiFiles, 10)

    // Now fail refresh via command -> must keep cached snapshot, mark stale, notify user
    shouldFail = true
    const cmdOutput = await harness.command('usage-quota.refresh')
    assert.match(String(cmdOutput), /刷新失败/)

    const afterFail = await harness.request<PluginStateResponse>('usage.getState')
    assert.equal(afterFail.status.stale, true)
    assert.ok(afterFail.status.lastError)
    assert.ok(afterFail.status.lastErrorHint)
    assert.equal(afterFail.snapshot?.geminiFiles, 10)
    assert.equal(afterFail.summary.tone, 'warning')
    assert.match(afterFail.summary.text, /!$/)

    const notifCalls = harness.hostCalls.filter((c) => c.method === 'notifications.show')
    assert.equal(notifCalls.length, 1)
  })

  test('persists UI prefs and stores HTTP Bearer token securely without ever exposing it', async () => {
    const secretVal = 'bearer_secret_never_leak_42'
    const okFetch = (async () =>
      new Response(sampleRawPayload(15, 20, 10), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof globalThis.fetch

    __setWorkerRuntimeOptionsForTest({
      fetcherDeps: { fetchFn: okFetch },
      now: () => 1_800_000_000_000,
      skipInitialRefresh: true,
    })

    const harness = createMockWorkerHarness({
      settings: {
        sourceMode: 'http',
        httpUrl: 'https://internal.example.test/usage.json',
        refreshIntervalMinutes: 0,
      },
    })
    activate(harness.orca)

    const prefs = await harness.request('usage.setPrefs', { provider: 'codex', range: '7', quotaMode: 'used' })
    assert.deepEqual(prefs, { provider: 'codex', range: '7', metric: 'total', quotaMode: 'used' })

    const tokenRes = await harness.request<{ configured: boolean }>('usage.setHttpToken', { token: secretVal })
    assert.equal(tokenRes.configured, true)
    assert.equal(harness.secrets.get('httpBearerToken'), secretVal)

    const state = await harness.request<PluginStateResponse>('usage.refresh')
    assert.equal(state.security.hasHttpToken, true)

    // Ensure token NEVER appears in getState, posts, statusBar, or logs
    const serialized = JSON.stringify({
      state,
      posts: harness.posts,
      hostCalls: harness.hostCalls,
      logs: harness.logs,
    })
    assert.equal(serialized.includes(secretVal), false)
  })
})
