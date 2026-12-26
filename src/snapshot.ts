import type {
  AccountQuota,
  HourlyUsageRow,
  HourlyUsageSession,
  ProviderKind,
  QuotaBucket,
  UsageRow,
  UsageSession,
  UsageSnapshot,
} from './protocol.ts'

/**
 * Keep cached snapshot safely under both Orca's 900 KB storage target
 * and the 1 MiB `panels.handle` JSON response ceiling.
 */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 850 * 1024

export function utf8ByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

function asProvider(value: unknown, fallback: ProviderKind = 'gemini'): ProviderKind {
  return value === 'codex' ? 'codex' : value === 'gemini' ? 'gemini' : fallback
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

function asNonNegInt(value: unknown): number {
  return Math.max(0, Math.round(asFiniteNumber(value, 0)))
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : value == null ? fallback : String(value)
}

function normalizeBucket(raw: unknown): QuotaBucket | null {
  if (!raw || typeof raw !== 'object') return null
  const b = raw as Record<string, unknown>
  const usedRaw = b.usedPercent
  const usedPercent =
    usedRaw === null || usedRaw === undefined || usedRaw === ''
      ? null
      : Math.min(100, Math.max(0, asFiniteNumber(usedRaw, 0)))
  const resetsRaw = b.resetsAt
  const resetsAt =
    resetsRaw === null || resetsRaw === undefined || resetsRaw === ''
      ? null
      : asFiniteNumber(resetsRaw, 0) || null
  return {
    id: asString(b.id),
    name: asString(b.name),
    usedPercent,
    resetsAt,
    resetsLabel: asString(b.resetsLabel, '未触发'),
    expired: Boolean(b.expired),
  }
}

function normalizeAccount(raw: unknown, fallbackProvider: ProviderKind): AccountQuota | null {
  if (!raw || typeof raw !== 'object') return null
  const a = raw as Record<string, unknown>
  // agy-usage-stats.py returns [{"error": "..."}] when `orca account list` fails
  if (a.error && !a.email && !a.buckets) {
    return {
      provider: fallbackProvider,
      email: '',
      active: false,
      plan: fallbackProvider === 'codex' ? 'Codex' : 'Antigravity',
      status: 'error',
      error: asString(a.error),
      updatedLabel: '-',
      buckets: [],
    }
  }
  const bucketsRaw = Array.isArray(a.buckets) ? a.buckets : []
  const buckets: QuotaBucket[] = []
  for (const item of bucketsRaw) {
    const nb = normalizeBucket(item)
    if (nb) buckets.push(nb)
  }
  return {
    provider: asProvider(a.provider, fallbackProvider),
    email: asString(a.email, 'unknown'),
    active: Boolean(a.active),
    plan: asString(a.plan, fallbackProvider === 'codex' ? 'Codex' : 'Antigravity'),
    status: asString(a.status, 'unknown'),
    error: a.error == null ? null : asString(a.error),
    updatedLabel: asString(a.updatedLabel, '-'),
    buckets,
  }
}

function normalizeRow(raw: unknown): UsageRow | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  return {
    s: asProvider(r.s),
    d: asString(r.d, 'unknown'),
    m: asString(r.m, '未标注模型'),
    b: asString(r.b, '未归类'),
    c: asNonNegInt(r.c),
    i: asNonNegInt(r.i),
    k: asNonNegInt(r.k),
    o: asNonNegInt(r.o),
    t: asNonNegInt(r.t),
    p: Math.max(0, Number(asFiniteNumber(r.p, 0).toFixed(6))),
  }
}

function isHourKey(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3])$/.test(value)
}

function normalizeHourlyRow(raw: unknown): HourlyUsageRow | null {
  if (!raw || typeof raw !== 'object' || !('h' in raw) || !isHourKey(raw.h)) return null
  const row = normalizeRow(raw)
  if (!row) return null
  return { ...row, h: raw.h, d: raw.h.slice(0, 10), hr: Number(raw.h.slice(11)) }
}

function normalizeHourlySession(raw: unknown): HourlyUsageSession | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const hours = Array.isArray(s.hours) ? s.hours.filter(isHourKey) : []
  if (!hours.length) return null
  return { src: asProvider(s.src), bot: asString(s.bot, '未归类'), hours }
}

function normalizeSession(raw: unknown): UsageSession | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Record<string, unknown>
  const daysRaw = Array.isArray(s.days) ? s.days : []
  const days = daysRaw.map((d) => asString(d)).filter(Boolean)
  return {
    src: asProvider(s.src),
    bot: asString(s.bot, '未归类'),
    days: days.length > 0 ? days : ['unknown'],
  }
}

function isoTodayUtc8(): string {
  const now = new Date(Date.now() + 8 * 3600 * 1000)
  return now.toISOString().slice(0, 10)
}

function shiftIsoDate(iso: string, deltaDays: number): string {
  const parts = iso.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return isoTodayUtc8()
  }
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays))
  return dt.toISOString().slice(0, 10)
}

/**
 * Validates and normalizes raw JSON output from `agy-usage-stats.py --json`.
 * Throws an Error with a clear message if the payload shape is incompatible.
 */
export function parseUsageSnapshot(rawInput: unknown): UsageSnapshot {
  let parsed: unknown = rawInput
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed) {
      throw new Error('数据源返回内容为空')
    }
    try {
      parsed = JSON.parse(trimmed)
    } catch (err) {
      const snippet = trimmed.slice(0, 120).replace(/\s+/g, ' ')
      throw new Error(
        `数据源输出的不是合法 JSON（${err instanceof Error ? err.message : 'parse error'}）：${snippet}`
      )
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 根节点必须是对象')
  }

  const obj = parsed as Record<string, unknown>
  const hasRows = Array.isArray(obj.rows)
  const hasAccounts = obj.accounts && typeof obj.accounts === 'object'
  if (!hasRows && !hasAccounts) {
    throw new Error('JSON 缺少核心字段 rows 或 accounts，请确认命令输出与 agy-usage-stats.py --json 一致')
  }

  const rows: UsageRow[] = []
  if (Array.isArray(obj.rows)) {
    for (const item of obj.rows) {
      const nr = normalizeRow(item)
      if (nr) rows.push(nr)
    }
  }

  const sessions: UsageSession[] = []
  if (Array.isArray(obj.sessions)) {
    for (const item of obj.sessions) {
      const ns = normalizeSession(item)
      if (ns) sessions.push(ns)
    }
  }

  // An empty array means the source supports hourly data but saw no activity.
  const hourlyRows = Array.isArray(obj.hourlyRows)
    ? obj.hourlyRows.map(normalizeHourlyRow).filter((row) => row !== null)
    : undefined
  const hourlySessions = Array.isArray(obj.hourlySessions)
    ? obj.hourlySessions.map(normalizeHourlySession).filter((session) => session !== null)
    : undefined
  const epoch = obj.generatedAtEpochMs
  const generatedAtEpochMs = typeof epoch === 'number' && Number.isFinite(new Date(epoch).getTime())
    ? epoch
    : undefined

  const accountsObj = (obj.accounts && typeof obj.accounts === 'object'
    ? obj.accounts
    : {}) as Record<string, unknown>

  const antigravity: AccountQuota[] = []
  if (Array.isArray(accountsObj.antigravity)) {
    for (const item of accountsObj.antigravity) {
      const na = normalizeAccount(item, 'gemini')
      if (na) antigravity.push(na)
    }
  }

  const codex: AccountQuota[] = []
  if (Array.isArray(accountsObj.codex)) {
    for (const item of accountsObj.codex) {
      const na = normalizeAccount(item, 'codex')
      if (na) codex.push(na)
    }
  }

  const unpricedModels = Array.isArray(obj.unpricedModels)
    ? obj.unpricedModels.map((m) => asString(m)).filter(Boolean)
    : []

  const today =
    typeof obj.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.today) && Number.isFinite(Date.parse(obj.today))
      ? obj.today
      : isoTodayUtc8()

  return {
    generatedAt: asString(obj.generatedAt, new Date(generatedAtEpochMs ?? Date.now()).toISOString()),
    ...(generatedAtEpochMs !== undefined ? { generatedAtEpochMs } : {}),
    today,
    geminiFiles: asNonNegInt(obj.geminiFiles),
    codexSessions: asNonNegInt(obj.codexSessions),
    hasUnpriced: Boolean(obj.hasUnpriced || unpricedModels.length > 0),
    unpricedModels,
    rows,
    sessions,
    ...(hourlyRows ? { hourlyRows } : {}),
    ...(hourlySessions ? { hourlySessions } : {}),
    ...(obj.truncatedHourlyRows ? { truncatedHourlyRows: true } : {}),
    accounts: {
      antigravity,
      codex,
    },
    ...(obj.truncatedSessions ? { truncatedSessions: true } : {}),
    ...(typeof obj.originalSessionCount === 'number'
      ? { originalSessionCount: obj.originalSessionCount }
      : {}),
    ...(obj.truncatedRows ? { truncatedRows: true } : {}),
    ...(typeof obj.originalRowCount === 'number'
      ? { originalRowCount: obj.originalRowCount }
      : {}),
  }
}

function latestKey(keys: readonly string[]): string {
  let best = ''
  for (const key of keys) {
    if (key !== 'unknown' && key > best) best = key
  }
  return best || 'unknown'
}

// Keep a date in the previous month for sessions that continued into this one.
function compactSessions(
  sessions: readonly UsageSession[],
  monthStart: string,
  lastMonthStart: string
): UsageSession[] {
  return sessions.map(({ src, bot, days }) => {
    const latest = latestKey(days)
    const previous = latest >= monthStart && days.find((d) => d >= lastMonthStart && d < monthStart)
    return { src, bot, days: previous ? [latest, previous] : [latest] }
  })
}

/**
 * Roll up rows older than `cutoffDay` into monthly buckets to shrink payload
 * while preserving total tokens, calls, provider, model, and workspace rankings.
 */
function rollupOldRows(rows: readonly UsageRow[], cutoffDay: string): UsageRow[] {
  const recent: UsageRow[] = []
  const rolled = new Map<string, UsageRow>()

  for (const r of rows) {
    if (r.d !== 'unknown' && r.d >= cutoffDay) {
      recent.push(r)
      continue
    }
    const monthDay = r.d !== 'unknown' && r.d.length >= 7 ? `${r.d.slice(0, 7)}-01` : 'unknown'
    const key = `${r.s}||${monthDay}||${r.m}||${r.b}`
    const existing = rolled.get(key)
    if (existing) {
      existing.c += r.c
      existing.i += r.i
      existing.k += r.k
      existing.o += r.o
      existing.t += r.t
      existing.p = Number((existing.p + r.p).toFixed(6))
    } else {
      rolled.set(key, {
        ...r,
        d: monthDay,
      })
    }
  }

  return [...rolled.values(), ...recent].sort((a, b) =>
    a.d === b.d ? (a.s < b.s ? -1 : a.s > b.s ? 1 : 0) : a.d < b.d ? -1 : 1
  )
}

// The empty array brackets are already included in baseBytes. Each entry
// costs its serialized size plus a comma, except the first entry.
function fittingPrefix<T>(items: T[], baseBytes: number, maxBytes: number): T[] {
  let bytes = baseBytes
  for (let i = 0; i < items.length; i++) {
    bytes += utf8ByteLength(items[i]) + (i === 0 ? 0 : 1)
    if (bytes >= maxBytes) return items.slice(0, i)
  }
  return items
}

/**
 * Keep the UTF-8 JSON strictly below the storage budget. Prioritize account
 * quotas and the 48-hour series over daily sessions and older daily rows.
 */
export function fitSnapshotToBudget(
  snapshot: UsageSnapshot,
  maxBytes: number = DEFAULT_MAX_SNAPSHOT_BYTES
): { snapshot: UsageSnapshot; bytes: number; trimmed: boolean } {
  const initialBytes = utf8ByteLength(snapshot)
  if (initialBytes < maxBytes) {
    return { snapshot, bytes: initialBytes, trimmed: false }
  }

  const monthStart = snapshot.today.slice(0, 7) + '-01'
  const lastMonthStart = shiftIsoDate(monthStart, -1).slice(0, 7) + '-01'
  const sessions = compactSessions(snapshot.sessions, monthStart, lastMonthStart)
  const current: UsageSnapshot = { ...snapshot, sessions }
  let bytes = utf8ByteLength(current)
  if (bytes < maxBytes) return { snapshot: current, bytes, trimmed: true }

  if (sessions.length) {
    current.sessions = []
    current.truncatedSessions = true
    current.originalSessionCount = snapshot.originalSessionCount ?? sessions.length
    bytes = utf8ByteLength(current)
    if (bytes < maxBytes) {
      sessions.sort((a, b) => {
        const da = a.days[0] === 'unknown' ? '' : a.days[0]
        const db = b.days[0] === 'unknown' ? '' : b.days[0]
        return db.localeCompare(da)
      })
      current.sessions = fittingPrefix(sessions, bytes, maxBytes)
      return { snapshot: current, bytes: utf8ByteLength(current), trimmed: true }
    }
  }

  // Keep both the previous month and the 42-day heatmap at day resolution.
  if (snapshot.rows.length) {
    current.truncatedRows = true
    current.originalRowCount = snapshot.originalRowCount ?? snapshot.rows.length
    const heatmapStart = shiftIsoDate(snapshot.today, -41)
    const dailyStart = lastMonthStart < heatmapStart ? lastMonthStart : heatmapStart
    for (const cutoff of [shiftIsoDate(snapshot.today, -90), dailyStart]) {
      current.rows = rollupOldRows(current.rows, cutoff)
      bytes = utf8ByteLength(current)
      if (bytes < maxBytes) return { snapshot: current, bytes, trimmed: true }
    }
  }

  const rows = current.rows
  current.rows = []
  if (utf8ByteLength(current) >= maxBytes && current.hourlySessions) {
    // Both hourly filters end at the snapshot hour, so the last active hour suffices.
    current.hourlySessions = current.hourlySessions.map(({ src, bot, hours }) => ({
      src, bot, hours: [latestKey(hours)],
    }))
    if (utf8ByteLength(current) >= maxBytes) delete current.hourlySessions
  }
  if (utf8ByteLength(current) >= maxBytes && current.hourlyRows?.length) {
    const newest = [...current.hourlyRows].sort((a, b) => b.h.localeCompare(a.h))
    current.hourlyRows = []
    current.truncatedHourlyRows = true
    current.hourlyRows = fittingPrefix(newest, utf8ByteLength(current), maxBytes)
  }
  bytes = utf8ByteLength(current)
  if (bytes >= maxBytes) throw new Error('账号额度与快照元数据超出存储上限')

  rows.sort((a, b) => {
    const da = a.d === 'unknown' ? '' : a.d
    const db = b.d === 'unknown' ? '' : b.d
    if (da !== db) return db.localeCompare(da)
    return b.i + b.k + b.o - (a.i + a.k + a.o)
  })
  current.rows = fittingPrefix(rows, bytes, maxBytes)
  return { snapshot: current, bytes: utf8ByteLength(current), trimmed: true }
}
