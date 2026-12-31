import usageRanges from '../panel/ranges.js'
import type {
  AccountQuota,
  QuotaBucket,
  QuotaSummary,
  StatusBarMode,
  StatusTone,
  UsageRow,
  UsageSnapshot,
} from './protocol.ts'

export type BucketSeverity = 'expired' | 'danger' | 'warning' | 'ok'

export interface ComputedBucket {
  id: string
  name: string
  usedPercent: number
  remainingPercent: number
  resetsAt: number | null
  resetsLabel: string
  expired: boolean
  severity: BucketSeverity
}

export function isBucketExpired(bucket: QuotaBucket, nowMs: number = Date.now()): boolean {
  if (bucket.expired) return true
  if (typeof bucket.resetsAt === 'number' && bucket.resetsAt > 0 && bucket.resetsAt < nowMs) {
    return true
  }
  return false
}

export function clampPercent(value: number | null | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

/**
 * Panel alert color thresholds:
 * - expired -> 'expired' (gray)
 * - remaining <= 15% -> 'danger' (red)
 * - remaining <= 40% -> 'warning' (orange)
 * - remaining > 40% -> 'ok' (green)
 */
export function getPanelBucketSeverity(remainingPercent: number, expired: boolean): BucketSeverity {
  if (expired) return 'expired'
  if (remainingPercent <= 15) return 'danger'
  if (remainingPercent <= 40) return 'warning'
  return 'ok'
}

/**
 * Status bar tone thresholds:
 * - minRemaining <= 15% -> 'danger'
 * - minRemaining <= 35% -> 'warning'
 * - normal -> 'neutral'
 */
export function getStatusBarTone(minRemainingPercent: number | null): StatusTone {
  if (minRemainingPercent === null) return 'neutral'
  if (minRemainingPercent <= 15) return 'danger'
  if (minRemainingPercent <= 35) return 'warning'
  return 'neutral'
}

export function computeBucket(bucket: QuotaBucket, nowMs: number = Date.now()): ComputedBucket {
  const used = clampPercent(bucket.usedPercent)
  const rem = 100 - used
  const expired = isBucketExpired(bucket, nowMs)
  return {
    id: bucket.id,
    name: bucket.name,
    usedPercent: used,
    remainingPercent: rem,
    resetsAt: bucket.resetsAt,
    resetsLabel: bucket.resetsLabel,
    expired,
    severity: getPanelBucketSeverity(rem, expired),
  }
}

function findBucket(acc: AccountQuota | undefined, id: string, nowMs: number): ComputedBucket | null {
  if (!acc) return null
  const raw = acc.buckets.find((b) => b.id === id)
  if (!raw || raw.usedPercent === null) return null
  return computeBucket(raw, nowMs)
}

function validAccounts(list: readonly AccountQuota[] | undefined): AccountQuota[] {
  if (!Array.isArray(list)) return []
  return list.filter((a) => !a.error || a.buckets.length > 0)
}

function pickPrimaryAccount(list: readonly AccountQuota[]): AccountQuota | undefined {
  return list.find((a) => a.active) ?? list[0]
}

function formatShortBucket(label: string, bucket: ComputedBucket | null): string | null {
  if (!bucket) return null
  if (bucket.expired) return `${label} 重置`
  return `${label} ${bucket.remainingPercent}%`
}

function formatTooltipBucket(label: string, bucket: ComputedBucket | null): string | null {
  if (!bucket) return null
  if (bucket.expired) return `${label} 已重置(旧用${bucket.usedPercent}%)`
  return `${label} 剩${bucket.remainingPercent}%`
}

// Orca measures statusBar.update strings in UTF-16 code units.
const TEXT_LIMIT = 64
const TOOLTIP_LIMIT = 256

function shortLine(value: string, limit: number): string {
  const line = value.replace(/[\r\n]+/g, ' ')
  if (line.length <= limit) return line
  return line.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function statusTooltip(lines: string[], action: string): string {
  const full = [...lines, action].join('\n')
  if (full.length <= TOOLTIP_LIMIT) return full
  const tail = `\n…详情见看板 · ${action}`
  const end = full.lastIndexOf('\n', TOOLTIP_LIMIT - tail.length)
  return full.slice(0, Math.max(0, end)) + tail
}

function accountLine(acc: AccountQuota, nowMs: number): string {
  const ag = acc.provider === 'gemini'
  const parts = ag
    ? [
        formatTooltipBucket('G-5h', findBucket(acc, 'gemini-5h', nowMs)),
        formatTooltipBucket('G-周', findBucket(acc, 'gemini-weekly', nowMs)),
        formatTooltipBucket('3P-5h', findBucket(acc, '3p-5h', nowMs)),
        formatTooltipBucket('3P-周', findBucket(acc, '3p-weekly', nowMs)),
      ]
    : [
        formatTooltipBucket('5h', findBucket(acc, 'codex-5h', nowMs)),
        formatTooltipBucket('周', findBucket(acc, 'codex-weekly', nowMs)),
      ]
  const detail = parts.filter(Boolean).join(' / ') || shortLine(acc.status, 16)
  return `${ag ? 'AGY' : 'CX'} ${acc.active ? '★ ' : ''}${shortLine(acc.email, 28)}: ${detail}`
}

function hiddenQuotaAlerts(
  account: AccountQuota | undefined,
  visible: ReadonlyMap<string, number>,
  nowMs: number
): string[] {
  if (!account) return []
  const alerts: string[] = []
  const provider = account.provider === 'gemini' ? 'AG' : 'CX'
  for (const raw of account.buckets) {
    if (visible.has(raw.id) || raw.usedPercent === null) continue
    const b = computeBucket(raw, nowMs)
    if (b.expired || getStatusBarTone(b.remainingPercent) !== 'danger') continue
    const name = b.id === '3p-5h' ? '3P-5h' : b.id === '3p-weekly' ? '3P-周' : shortLine(b.id, 16)
    alerts.push(`${provider} ${name} 剩${b.remainingPercent}%`)
  }
  return alerts
}

const compact = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
})

function formatCompact(value: number): string {
  return value >= 1e15 ? value.toExponential(1) : compact.format(value)
}

function throughput(row: UsageRow): number {
  return row.i + row.k + row.o
}

function formatPrice(price: number, digits: number): string {
  if (price > 0 && price < 0.01) return '<$0.01'
  return '$' + (price >= 1e9 ? formatCompact(price) : price.toFixed(digits))
}

function todayUsage(snapshot: UsageSnapshot) {
  let rows = snapshot.rows.filter((r) => r.d === snapshot.today)
  // Use the same 24 Shanghai hour buckets as the panel, anchored at snapshot generation.
  const recent = snapshot.hourlyRows && usageRanges.selectUsage(snapshot, '24h', 'all')
  let last24h: number | null = null
  if (recent?.hourly) {
    const hours: UsageRow[] = recent.rows
    last24h = hours.reduce((sum, row) => sum + throughput(row), 0)
    // Storage trimming prioritizes hourly data. Never add it to the daily totals.
    if (!rows.length || (snapshot.truncatedRows && !snapshot.truncatedHourlyRows)) {
      const todayHours = hours.filter((r) => r.d === snapshot.today)
      if (todayHours.length) rows = todayHours
    }
  }

  let ag = 0
  let cx = 0
  let calls = 0
  let price = 0
  const unpricedModels = new Set(snapshot.unpricedModels)
  let unpriced = snapshot.hasUnpriced && !unpricedModels.size
  for (const row of rows) {
    if (row.s === 'gemini') ag += throughput(row)
    else cx += throughput(row)
    calls += row.c
    price += row.p
    if (unpricedModels.has(row.m)) unpriced = true
  }

  const total = formatCompact(ag + cx)
  const showPrice = ag + cx > 0 && price > 0
  let text = `今日 ${total}`
  if (showPrice) text += ` · ${formatPrice(price, price < 1 ? 2 : 1)}${unpriced ? '+' : ''}`
  const reference = unpriced && price <= 0
    ? '参考价不完整（含未定价模型）'
    : `参考价 ${formatPrice(price, 2)}${unpriced ? '+（含未定价模型）' : ''}`
  const lines = [
    `今日总吞吐 ${total} Token · ${calls} 次调用 · ${reference}`,
    `AG ${formatCompact(ag)} / CX ${formatCompact(cx)}`,
  ]
  if (last24h !== null) {
    lines.push(`近 24h 总吞吐 ${formatCompact(last24h)} Token${snapshot.truncatedHourlyRows ? '（部分记录）' : ''}`)
  }
  return { text, lines }
}

export interface BuildSummaryOptions {
  nowMs?: number
  statusBarMode?: StatusBarMode
  sourceLabel?: string
  lastError?: string | null
  loading?: boolean
}

export function buildQuotaSummary(
  snapshot: UsageSnapshot | null,
  options: BuildSummaryOptions = {}
): QuotaSummary {
  const nowMs = options.nowMs ?? Date.now()
  const { sourceLabel, lastError, loading } = options
  // Hidden items still have a useful summary for the refresh command and panel.
  const showQuota = options.statusBarMode === 'quota'
  const action = loading ? '正在刷新…' : '点击立即刷新'

  if (!snapshot) {
    const label = showQuota ? '额度' : '用量'
    const error = loading ? null : lastError
    const placeholder = showQuota ? '额度 --' : '今日 --'
    return {
      text: error ? `${label}拉取失败` : loading ? `${label}刷新中…` : placeholder,
      tooltip: error
        ? statusTooltip(
            ['AI 用量与额度拉取失败', `错误：${shortLine(error, 160)}`, `来源：${sourceLabel || '未配置'}`],
            action
          )
        : loading ? 'AI 用量与额度：正在拉取最新数据…' : `尚未获取数据，${action}或在设置中配置数据源`,
      tone: error ? 'danger' : 'neutral',
      minRemainingPercent: null,
      activeAgEmail: null,
      activeCxEmail: null,
      activeAg5hRem: null,
      activeAgWeeklyRem: null,
      activeCx5hRem: null,
      activeCxWeeklyRem: null,
    }
  }

  const agList = validAccounts(snapshot.accounts?.antigravity)
  const cxList = validAccounts(snapshot.accounts?.codex)
  const activeAg = pickPrimaryAccount(agList)
  const activeCx = pickPrimaryAccount(cxList)
  const ag5h = findBucket(activeAg, 'gemini-5h', nowMs)
  const agWk = findBucket(activeAg, 'gemini-weekly', nowMs)
  const cx5h = findBucket(activeCx, 'codex-5h', nowMs)
  const cxWk = findBucket(activeCx, 'codex-weekly', nowMs)
  const updated = `更新于 ${shortLine(snapshot.generatedAt, 32)}`
  let text: string
  let lines: string[]
  let minRemainingPercent: number | null = null

  if (showQuota) {
    const visible = new Map<string, number>()
    const segments: string[] = []
    function addSegment(provider: string, buckets: [string, ComputedBucket | null][]) {
      const parts = []
      for (const [name, bucket] of buckets) {
        if (!bucket) continue
        parts.push(formatShortBucket(name, bucket))
        if (!bucket.expired) visible.set(bucket.id, bucket.remainingPercent)
      }
      if (parts.length) segments.push(`${provider} ${parts.join(' · ')}`)
    }

    addSegment('AG', [['5h', ag5h], ['周', agWk]])
    const showCxWeek = !cx5h || (cxWk && !cxWk.expired && cxWk.remainingPercent <= 40)
    addSegment('CX', [['5h', cx5h], ['周', showCxWeek ? cxWk : null]])
    text = segments.join(' | ') || '额度 --'
    if (visible.size) minRemainingPercent = Math.min(...visible.values())

    lines = [`${updated} · AGY ${agList.length} / CX ${cxList.length}`]
    const hiddenLow = [
      ...hiddenQuotaAlerts(activeAg, visible, nowMs),
      ...hiddenQuotaAlerts(activeCx, visible, nowMs),
    ]
    if (hiddenLow.length) lines.push(`未展示的低额度：${shortLine(hiddenLow.join(' / '), 80)}`)
    if (activeAg) lines.push(accountLine(activeAg, nowMs))
    if (activeCx) lines.push(accountLine(activeCx, nowMs))
  } else {
    const usage = todayUsage(snapshot)
    text = usage.text
    lines = usage.lines
    const weekly = [formatShortBucket('AG', agWk), formatShortBucket('CX', cxWk)].filter(Boolean)
    if (weekly.length) lines.push(`主账号周剩余 ${weekly.join(' / ')}`)
    lines.push(updated)
  }

  if (lastError) lines.push(`错误：${shortLine(lastError, 160)}`)
  if (showQuota) {
    if (sourceLabel) lines.push(`来源：${sourceLabel}`)
    for (const acc of [...agList, ...cxList]) {
      if (acc !== activeAg && acc !== activeCx) lines.push(accountLine(acc, nowMs))
    }
  }
  const tone = getStatusBarTone(minRemainingPercent)
  const suffix = lastError ? ' !' : ''
  return {
    text: shortLine(text, TEXT_LIMIT - suffix.length) + suffix,
    tooltip: statusTooltip(lines, lastError ? `刷新失败，显示缓存 · ${action}` : action),
    tone: lastError && tone === 'neutral' ? 'warning' : tone,
    minRemainingPercent,
    activeAgEmail: activeAg?.email ?? null,
    activeCxEmail: activeCx?.email ?? null,
    activeAg5hRem: ag5h && !ag5h.expired ? ag5h.remainingPercent : null,
    activeAgWeeklyRem: agWk && !agWk.expired ? agWk.remainingPercent : null,
    activeCx5hRem: cx5h && !cx5h.expired ? cx5h.remainingPercent : null,
    activeCxWeeklyRem: cxWk && !cxWk.expired ? cxWk.remainingPercent : null,
  }
}
