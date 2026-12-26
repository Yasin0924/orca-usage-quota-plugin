import type { OrcaWorkerApi } from 'orca/worker'
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  FetchSourceError,
  describeSource,
  fetchUsageSnapshot,
  scrubSecret,
  type FetcherDeps,
} from './fetcher.ts'
import { RANGE_FILTERS } from './protocol.ts'
import type {
  MetricKind,
  PluginStateResponse,
  ProviderFilter,
  PublicPluginSettings,
  QuotaMode,
  RangeFilter,
  SecretProtection,
  SetHttpTokenResult,
  SourceMode,
  UiPrefs,
  UsageSnapshot,
  UsageUpdatedEvent,
} from './protocol.ts'
import { buildQuotaSummary } from './quota.ts'
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  fitSnapshotToBudget,
  parseUsageSnapshot,
} from './snapshot.ts'

const STORAGE_CACHE_KEY = 'cachedSnapshotV1'
const STORAGE_PREFS_KEY = 'uiPrefsV1'
const SECRET_HTTP_TOKEN_KEY = 'httpBearerToken'
const STATUS_BAR_ITEM_ID = 'quota-summary'
const REFRESH_COMMAND_ID = 'usage-quota.refresh'

const DEFAULT_SETTINGS: PublicPluginSettings = {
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

interface StoredCachePayload {
  snapshot: UsageSnapshot
  lastFetchedAt: number | null
  lastSuccessAt: number | null
  sourceMode: SourceMode
  sourceLabel: string
  snapshotBytes: number
}

export interface WorkerRuntimeOptions {
  fetcherDeps?: FetcherDeps
  now?: () => number
  skipInitialRefresh?: boolean
}

interface ActiveWorkerHandle {
  dispose(): Promise<void>
}

let activeHandle: ActiveWorkerHandle | null = null
let runtimeOverrides: WorkerRuntimeOptions = {}

/**
 * Test-only hook to inject deterministic fetcher/clock before `activate(orca)`.
 */
export function __setWorkerRuntimeOptionsForTest(options: WorkerRuntimeOptions): void {
  runtimeOverrides = options
}

function asSourceMode(value: unknown): SourceMode {
  return value === 'http' || value === 'local' ? value : 'ssh'
}

function asQuotaMode(value: unknown, fallback: QuotaMode = 'rem'): QuotaMode {
  return value === 'used' ? 'used' : value === 'rem' ? 'rem' : fallback
}

function asProviderFilter(value: unknown, fallback: ProviderFilter = 'all'): ProviderFilter {
  return value === 'gemini' || value === 'codex' || value === 'all' ? value : fallback
}

function asRangeFilter(value: unknown, fallback: RangeFilter = '30'): RangeFilter {
  return RANGE_FILTERS.find((range) => range === value) ?? fallback
}

function asMetricKind(value: unknown, fallback: MetricKind = 'total'): MetricKind {
  return value === 'total' || value === 'io' || value === 'calls' ? value : fallback
}

function asIntInRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function asStringSetting(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function sanitizeDisposable(disposable: unknown): () => void {
  if (typeof disposable === 'function') {
    return () => {
      try {
        ;(disposable as () => void)()
      } catch {
        // ignore
      }
    }
  }
  if (disposable && typeof disposable === 'object' && 'dispose' in disposable) {
    const fn = (disposable as { dispose?: () => void }).dispose
    if (typeof fn === 'function') {
      return () => {
        try {
          fn.call(disposable)
        } catch {
          // ignore
        }
      }
    }
  }
  return () => {}
}

async function readSettings(orca: OrcaWorkerApi): Promise<PublicPluginSettings> {
  const [
    sourceMode,
    sshTarget,
    sshPort,
    sshIdentityFile,
    remoteCommand,
    httpUrl,
    localCommand,
    refreshIntervalMinutes,
    statusBarMode,
    defaultQuotaMode,
  ] = await Promise.all([
    orca.settings.get('sourceMode'),
    orca.settings.get('sshTarget'),
    orca.settings.get('sshPort'),
    orca.settings.get('sshIdentityFile'),
    orca.settings.get('remoteCommand'),
    orca.settings.get('httpUrl'),
    orca.settings.get('localCommand'),
    orca.settings.get('refreshIntervalMinutes'),
    orca.settings.get('statusBarMode'),
    orca.settings.get('defaultQuotaMode'),
  ])

  return {
    sourceMode: asSourceMode(sourceMode ?? DEFAULT_SETTINGS.sourceMode),
    sshTarget: asStringSetting(sshTarget, DEFAULT_SETTINGS.sshTarget),
    sshPort: asIntInRange(sshPort, 0, 65535, DEFAULT_SETTINGS.sshPort),
    sshIdentityFile: asStringSetting(sshIdentityFile, DEFAULT_SETTINGS.sshIdentityFile),
    remoteCommand: asStringSetting(remoteCommand, DEFAULT_SETTINGS.remoteCommand),
    httpUrl: asStringSetting(httpUrl, DEFAULT_SETTINGS.httpUrl),
    localCommand: asStringSetting(localCommand, DEFAULT_SETTINGS.localCommand),
    refreshIntervalMinutes: asIntInRange(
      refreshIntervalMinutes,
      0,
      120,
      DEFAULT_SETTINGS.refreshIntervalMinutes
    ),
    statusBarMode: statusBarMode === 'quota' || statusBarMode === 'off'
      ? statusBarMode
      : DEFAULT_SETTINGS.statusBarMode,
    defaultQuotaMode: asQuotaMode(defaultQuotaMode, DEFAULT_SETTINGS.defaultQuotaMode),
  }
}

async function readSecretProtection(orca: OrcaWorkerApi): Promise<SecretProtection> {
  try {
    if (orca.host.has('secrets.protection')) {
      const res = await orca.host.call('secrets.protection', {})
      if (res && typeof res === 'object' && 'status' in res) {
        return res.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
      }
    }
  } catch {
    // ignore
  }
  return 'unavailable'
}

async function readHttpToken(orca: OrcaWorkerApi): Promise<string | null> {
  try {
    const val = await orca.secrets.get(SECRET_HTTP_TOKEN_KEY)
    return typeof val === 'string' && val.trim() ? val.trim() : null
  } catch {
    return null
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const opts = runtimeOverrides
  const now = opts.now ?? (() => Date.now())
  const fetcherDeps: FetcherDeps = {
    timeoutMs: DEFAULT_FETCH_TIMEOUT_MS,
    maxSnapshotBytes: DEFAULT_MAX_SNAPSHOT_BYTES,
    ...opts.fetcherDeps,
  }

  let disposed = false
  let version = 0
  let settings: PublicPluginSettings = { ...DEFAULT_SETTINGS }
  let prefs: UiPrefs = {
    provider: 'all',
    range: '30',
    metric: 'total',
    quotaMode: DEFAULT_SETTINGS.defaultQuotaMode,
  }
  let hasStoredPrefs = false

  let snapshot: UsageSnapshot | null = null
  let snapshotBytes = 0
  let loading = false
  let lastFetchedAt: number | null = null
  let lastSuccessAt: number | null = null
  let lastError: string | null = null
  let lastErrorHint: string | null = null
  let stale = false
  let hasHttpToken = false
  let secretProtection: SecretProtection = 'unavailable'

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let activeAbort: AbortController | null = null
  let inFlightRefresh: Promise<PluginStateResponse> | null = null
  const cleanups: Array<() => void> = []

  function currentSourceLabel(): string {
    return describeSource(settings)
  }

  function currentSummary(sourceLabel = currentSourceLabel()) {
    return buildQuotaSummary(snapshot, {
      nowMs: now(),
      statusBarMode: settings.statusBarMode,
      sourceLabel,
      lastError,
      loading,
    })
  }

  function buildState(): PluginStateResponse {
    const sourceLabel = currentSourceLabel()
    return {
      version,
      snapshot,
      summary: currentSummary(sourceLabel),
      prefs: { ...prefs },
      settings: { ...settings },
      status: {
        loading,
        lastFetchedAt,
        lastSuccessAt,
        lastError,
        lastErrorHint,
        sourceMode: settings.sourceMode,
        sourceLabel,
        stale,
        snapshotBytes,
      },
      security: {
        hasHttpToken,
        secretProtection,
      },
    }
  }

  function buildLightEvent(needsRefetch: boolean): UsageUpdatedEvent {
    const sourceLabel = currentSourceLabel()
    const summary = currentSummary(sourceLabel)
    return {
      version,
      loading,
      lastFetchedAt,
      lastSuccessAt,
      lastError,
      lastErrorHint,
      sourceMode: settings.sourceMode,
      sourceLabel,
      tone: summary.tone,
      statusText: summary.text,
      hasData: snapshot !== null,
      needsRefetch,
    }
  }

  async function syncStatusBar(): Promise<void> {
    if (disposed) return
    if (!orca.host.has('statusBar.update')) return
    const summary = settings.statusBarMode === 'off' ? null : currentSummary()
    try {
      if (!summary) {
        await orca.host.call('statusBar.update', { id: STATUS_BAR_ITEM_ID, visible: false })
        return
      }
      await orca.host.call('statusBar.update', {
        id: STATUS_BAR_ITEM_ID,
        text: summary.text,
        tone: summary.tone,
        tooltip: summary.tooltip,
        visible: true,
      })
    } catch (err) {
      orca.log(
        `statusBar.update skipped: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  function postUpdate(needsRefetch: boolean): void {
    if (disposed) return
    try {
      orca.panels.post('usage.updated', buildLightEvent(needsRefetch))
    } catch {
      // ignore if no panel listener is attached
    }
  }

  async function notifyFailure(title: string, body: string): Promise<void> {
    if (disposed) return
    if (!orca.host.has('notifications.show')) return
    try {
      await orca.host.call('notifications.show', { title, body })
    } catch {
      // notification permission may be declined or headless
    }
  }

  function rescheduleTimer(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
    if (disposed) return
    const mins = settings.refreshIntervalMinutes
    if (mins <= 0) return
    const intervalMs = Math.max(1, Math.min(120, mins)) * 60_000
    pollTimer = setInterval(() => {
      if (disposed || inFlightRefresh) return
      void triggerRefresh({ reason: 'interval', notifyOnError: false })
    }, intervalMs)
    pollTimer.unref?.()
  }

  async function loadInitialState(): Promise<void> {
    try {
      settings = await readSettings(orca)
    } catch (err) {
      orca.log(`Failed to read settings, using defaults: ${err instanceof Error ? err.message : String(err)}`)
    }

    secretProtection = await readSecretProtection(orca)
    hasHttpToken = (await readHttpToken(orca)) !== null

    try {
      const storedPrefs = await orca.storage.get(STORAGE_PREFS_KEY)
      if (storedPrefs && typeof storedPrefs === 'object' && !Array.isArray(storedPrefs)) {
        const p = storedPrefs as Record<string, unknown>
        prefs = {
          provider: asProviderFilter(p.provider, 'all'),
          range: asRangeFilter(p.range, '30'),
          metric: asMetricKind(p.metric, 'total'),
          quotaMode: asQuotaMode(p.quotaMode, settings.defaultQuotaMode),
        }
        hasStoredPrefs = true
      } else {
        prefs.quotaMode = settings.defaultQuotaMode
      }
    } catch {
      prefs.quotaMode = settings.defaultQuotaMode
    }

    try {
      const cached = await orca.storage.get(STORAGE_CACHE_KEY)
      if (cached && typeof cached === 'object' && !Array.isArray(cached)) {
        const c = cached as Partial<StoredCachePayload>
        if (c.snapshot) {
          const parsed = parseUsageSnapshot(c.snapshot)
          const fitted = fitSnapshotToBudget(parsed, fetcherDeps.maxSnapshotBytes)
          snapshot = fitted.snapshot
          snapshotBytes = fitted.bytes
          lastFetchedAt = typeof c.lastFetchedAt === 'number' ? c.lastFetchedAt : null
          lastSuccessAt = typeof c.lastSuccessAt === 'number' ? c.lastSuccessAt : null
        }
      }
    } catch (err) {
      orca.log(`Ignored corrupted cached snapshot: ${err instanceof Error ? err.message : String(err)}`)
    }

    version += 1
    await syncStatusBar()
    rescheduleTimer()
  }

  async function triggerRefresh(options: {
    reason: string
    notifyOnError: boolean
  }): Promise<PluginStateResponse> {
    if (inFlightRefresh) {
      return inFlightRefresh
    }

    const run = (async (): Promise<PluginStateResponse> => {
      if (disposed) return buildState()

      loading = true
      version += 1
      postUpdate(false)
      await syncStatusBar()

      const controller = new AbortController()
      activeAbort = controller
      let token: string | null = null

      try {
        settings = await readSettings(orca)
        if (settings.sourceMode === 'http') {
          token = await readHttpToken(orca)
          hasHttpToken = token !== null
        }

        const fetched = await fetchUsageSnapshot(settings, token, controller.signal, fetcherDeps)
        if (disposed) return buildState()

        const ts = now()
        snapshot = fetched.snapshot
        snapshotBytes = fetched.snapshotBytes
        lastFetchedAt = ts
        lastSuccessAt = ts
        lastError = null
        lastErrorHint = null
        stale = false

        const cachePayload: StoredCachePayload = {
          snapshot,
          lastFetchedAt,
          lastSuccessAt,
          sourceMode: settings.sourceMode,
          sourceLabel: currentSourceLabel(),
          snapshotBytes,
        }
        try {
          await orca.storage.set(STORAGE_CACHE_KEY, cachePayload)
        } catch (storageErr) {
          orca.log(
            `Failed to persist snapshot cache: ${storageErr instanceof Error ? storageErr.message : String(storageErr)}`
          )
        }
      } catch (err) {
        if (disposed) return buildState()
        const ts = now()
        lastFetchedAt = ts
        stale = snapshot !== null
        if (err instanceof FetchSourceError) {
          lastError = scrubSecret(err.message, token)
          lastErrorHint = scrubSecret(err.hint, token)
        } else {
          const msg = err instanceof Error ? err.message : String(err)
          lastError = scrubSecret(msg, token)
          lastErrorHint = '请检查 Orca Settings 中的数据源配置，或点击刷新重试。'
        }
        orca.log(`Refresh (${options.reason}) failed [${settings.sourceMode}]: ${lastError}`)
        if (options.notifyOnError) {
          await notifyFailure('AI 用量与额度刷新失败', `${lastError}${lastErrorHint ? `\n${lastErrorHint}` : ''}`)
        }
      } finally {
        if (activeAbort === controller) {
          activeAbort = null
        }
        loading = false
        version += 1
        await syncStatusBar()
        postUpdate(true)
      }

      return buildState()
    })()

    inFlightRefresh = run
    try {
      return await run
    } finally {
      if (inFlightRefresh === run) {
        inFlightRefresh = null
      }
    }
  }

  const readyPromise = loadInitialState()

  // Register panel RPC handlers synchronously so opening panels never hit unknown_method
  orca.panels.handle('usage.getState', async () => {
    await readyPromise
    return buildState()
  })

  orca.panels.handle('usage.refresh', async (input) => {
    await readyPromise
    const reason =
      input && typeof input === 'object' && typeof input.reason === 'string'
        ? input.reason
        : 'panel'
    return triggerRefresh({ reason, notifyOnError: false })
  })

  orca.panels.handle('usage.setPrefs', async (input) => {
    await readyPromise
    if (input && typeof input === 'object') {
      prefs = {
        provider: asProviderFilter(input.provider, prefs.provider),
        range: asRangeFilter(input.range, prefs.range),
        metric: asMetricKind(input.metric, prefs.metric),
        quotaMode: asQuotaMode(input.quotaMode, prefs.quotaMode),
      }
      hasStoredPrefs = true
      try {
        await orca.storage.set(STORAGE_PREFS_KEY, prefs)
      } catch (err) {
        orca.log(`Failed to persist UI prefs: ${err instanceof Error ? err.message : String(err)}`)
      }
      version += 1
      postUpdate(true)
    }
    return { ...prefs }
  })

  orca.panels.handle('usage.setHttpToken', async (input): Promise<SetHttpTokenResult> => {
    await readyPromise
    const rawToken =
      input && typeof input === 'object' && typeof input.token === 'string'
        ? input.token.trim()
        : ''
    secretProtection = await readSecretProtection(orca)
    try {
      if (!rawToken) {
        await orca.secrets.delete(SECRET_HTTP_TOKEN_KEY)
        hasHttpToken = false
      } else {
        await orca.secrets.set(SECRET_HTTP_TOKEN_KEY, rawToken)
        hasHttpToken = true
      }
      version += 1
      postUpdate(true)
      return {
        configured: hasHttpToken,
        protection: secretProtection,
      }
    } catch (err) {
      return {
        configured: hasHttpToken,
        protection: secretProtection,
        error: err instanceof Error ? err.message : '无法写入系统密钥链',
      }
    }
  })

  // Register palette & status-bar click command
  orca.commands.register(REFRESH_COMMAND_ID, async () => {
    await readyPromise
    const state = await triggerRefresh({ reason: 'command', notifyOnError: true })
    if (state.status.lastError) {
      return `刷新失败：${state.status.lastError}`
    }
    return `已刷新：${state.summary.text}`
  })

  // React to settings edits in Orca Settings
  if (typeof orca.settings.onDidChange === 'function') {
    const sub = orca.settings.onDidChange((event) => {
      if (disposed) return
      void (async () => {
        await readyPromise
        const prev = settings
        settings = await readSettings(orca)
        if (!hasStoredPrefs || event?.key === 'defaultQuotaMode') {
          prefs.quotaMode = settings.defaultQuotaMode
        }
        rescheduleTimer()
        version += 1
        await syncStatusBar()
        postUpdate(true)

        const sourceChanged =
          prev.sourceMode !== settings.sourceMode ||
          prev.sshTarget !== settings.sshTarget ||
          prev.sshPort !== settings.sshPort ||
          prev.sshIdentityFile !== settings.sshIdentityFile ||
          prev.remoteCommand !== settings.remoteCommand ||
          prev.httpUrl !== settings.httpUrl ||
          prev.localCommand !== settings.localCommand

        if (sourceChanged && !disposed) {
          void triggerRefresh({ reason: 'settings-changed', notifyOnError: false })
        }
      })()
    })
    cleanups.push(sanitizeDisposable(sub))
  }

  // Trigger initial live refresh after cached snapshot is loaded
  if (!opts.skipInitialRefresh) {
    void readyPromise.then(() => {
      if (!disposed) {
        void triggerRefresh({ reason: 'startup', notifyOnError: false })
      }
    })
  }

  activeHandle = {
    async dispose(): Promise<void> {
      disposed = true
      if (pollTimer !== null) {
        clearInterval(pollTimer)
        pollTimer = null
      }
      if (activeAbort) {
        activeAbort.abort()
        activeAbort = null
      }
      for (const cleanup of cleanups) {
        cleanup()
      }
      cleanups.length = 0
      if (inFlightRefresh) {
        try {
          await inFlightRefresh
        } catch {
          // ignore
        }
      }
    },
  }
}

export async function deactivate(): Promise<void> {
  if (activeHandle) {
    const handle = activeHandle
    activeHandle = null
    await handle.dispose()
  }
}
