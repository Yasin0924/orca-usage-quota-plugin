export type ProviderKind = 'gemini' | 'codex'
export type ProviderFilter = 'all' | ProviderKind
export const RANGE_FILTERS = ['today', '24h', '7', '14', '30', 'this_month', 'last_month', 'all'] as const
export type RangeFilter = (typeof RANGE_FILTERS)[number]
export type MetricKind = 'total' | 'io' | 'calls'
export type QuotaMode = 'rem' | 'used'
export type StatusBarMode = 'today' | 'quota' | 'off'
export type SourceMode = 'ssh' | 'http' | 'local'
export type StatusTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
export type SecretProtection = 'os-keyring' | 'unavailable'

export interface UsageRow {
  /** Provider: 'gemini' | 'codex' */
  s: ProviderKind
  /** Date YYYY-MM-DD or 'unknown' */
  d: string
  /** Display model name */
  m: string
  /** Owner Bot / project workspace */
  b: string
  /** Call count */
  c: number
  /** Uncached input tokens */
  i: number
  /** Cached read tokens */
  k: number
  /** Output tokens */
  o: number
  /** Thinking / reasoning tokens */
  t: number
  /** Reference USD cost */
  p: number
}

export interface HourlyUsageRow extends UsageRow {
  /** Asia/Shanghai hour, YYYY-MM-DD HH */
  h: string
  hr: number
}

export interface UsageSession {
  src: ProviderKind
  bot: string
  days: string[]
}

export interface HourlyUsageSession {
  src: ProviderKind
  bot: string
  hours: string[]
}

export interface QuotaBucket {
  id: string
  name: string
  usedPercent: number | null
  resetsAt: number | null
  resetsLabel: string
  expired: boolean
}

export interface AccountQuota {
  provider: ProviderKind
  email: string
  active: boolean
  plan: string
  status: string
  error?: string | null
  updatedLabel: string
  buckets: QuotaBucket[]
}

export interface UsageSnapshot {
  generatedAt: string
  generatedAtEpochMs?: number
  today: string
  geminiFiles: number
  codexSessions: number
  hasUnpriced: boolean
  unpricedModels: string[]
  rows: UsageRow[]
  sessions: UsageSession[]
  hourlyRows?: HourlyUsageRow[]
  hourlySessions?: HourlyUsageSession[]
  truncatedHourlyRows?: boolean
  accounts: {
    antigravity: AccountQuota[]
    codex: AccountQuota[]
  }
  truncatedSessions?: boolean
  originalSessionCount?: number
  truncatedRows?: boolean
  originalRowCount?: number
}

export interface UiPrefs {
  provider: ProviderFilter
  range: RangeFilter
  metric: MetricKind
  quotaMode: QuotaMode
}

export interface PublicPluginSettings {
  sourceMode: SourceMode
  sshTarget: string
  sshPort: number
  sshIdentityFile: string
  remoteCommand: string
  httpUrl: string
  localCommand: string
  refreshIntervalMinutes: number
  statusBarMode: StatusBarMode
  defaultQuotaMode: QuotaMode
}

export interface QuotaSummary {
  text: string
  tooltip: string
  tone: StatusTone
  minRemainingPercent: number | null
  activeAgEmail: string | null
  activeCxEmail: string | null
  activeAg5hRem: number | null
  activeAgWeeklyRem: number | null
  activeCx5hRem: number | null
  activeCxWeeklyRem: number | null
}

export interface SyncStatus {
  loading: boolean
  lastFetchedAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  lastErrorHint: string | null
  sourceMode: SourceMode
  sourceLabel: string
  stale: boolean
  snapshotBytes: number
}

export interface PluginStateResponse {
  version: number
  snapshot: UsageSnapshot | null
  summary: QuotaSummary
  prefs: UiPrefs
  settings: PublicPluginSettings
  status: SyncStatus
  security: {
    hasHttpToken: boolean
    secretProtection: SecretProtection
  }
}

export interface UsageUpdatedEvent {
  version: number
  loading: boolean
  lastFetchedAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  lastErrorHint: string | null
  sourceMode: SourceMode
  sourceLabel: string
  tone: StatusTone
  statusText: string
  hasData: boolean
  needsRefetch: boolean
}

export interface SetHttpTokenResult {
  configured: boolean
  protection: SecretProtection
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    /** Returns the full cached snapshot, summary, prefs, settings and sync status. */
    'usage.getState': {
      input?: Record<string, never>
      output: PluginStateResponse
    }
    /** Triggers a live data refresh (deduplicated if already running) and returns updated state. */
    'usage.refresh': {
      input?: { reason?: string }
      output: PluginStateResponse
    }
    /** Persists UI filter preferences in plugin storage. */
    'usage.setPrefs': {
      input: Partial<UiPrefs>
      output: UiPrefs
    }
    /** Saves or clears the optional HTTP Bearer token in Orca's encrypted secrets store. */
    'usage.setHttpToken': {
      input: { token: string }
      output: SetHttpTokenResult
    }
  }

  interface PluginPanelEvents {
    /** Lightweight notification (< 2 KiB); panels re-fetch full state via usage.getState when needsRefetch is true. */
    'usage.updated': UsageUpdatedEvent
  }
}
