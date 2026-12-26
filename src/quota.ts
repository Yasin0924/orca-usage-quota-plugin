import type {
  AccountQuota,
  QuotaBucket,
  QuotaSummary,
  StatusTone,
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

export interface BuildSummaryOptions {
  nowMs?: number
  sourceLabel?: string
  lastError?: string | null
  loading?: boolean
}

export function buildQuotaSummary(
  snapshot: UsageSnapshot | null,
  options: BuildSummaryOptions = {}
): QuotaSummary {
  const nowMs = options.nowMs ?? Date.now()
  const sourceLabel = options.sourceLabel ?? ''
  const lastError = options.lastError ?? null
  const loading = Boolean(options.loading)

  if (!snapshot) {
    if (loading) {
      return {
        text: '额度刷新中…',
        tooltip: 'AI 用量与额度：正在拉取最新数据…',
        tone: 'neutral',
        minRemainingPercent: null,
        activeAgEmail: null,
        activeCxEmail: null,
        activeAg5hRem: null,
        activeAgWeeklyRem: null,
        activeCx5hRem: null,
        activeCxWeeklyRem: null,
      }
    }
    if (lastError) {
      return {
        text: '额度拉取失败',
        tooltip: statusTooltip(
          ['AI 用量与额度拉取失败', `错误：${shortLine(lastError, 160)}`, `来源：${sourceLabel || '未配置'}`],
          '点击重试，或在设置中检查数据源配置'
        ),
        tone: 'danger',
        minRemainingPercent: null,
        activeAgEmail: null,
        activeCxEmail: null,
        activeAg5hRem: null,
        activeAgWeeklyRem: null,
        activeCx5hRem: null,
        activeCxWeeklyRem: null,
      }
    }
    return {
      text: '额度未配置',
      tooltip: 'AI 用量与额度：尚未获取数据，点击刷新或在设置中配置 SSH / HTTP / 本机命令',
      tone: 'neutral',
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
  const ag3p5h = findBucket(activeAg, '3p-5h', nowMs)
  const ag3pWk = findBucket(activeAg, '3p-weekly', nowMs)
  const cx5h = findBucket(activeCx, 'codex-5h', nowMs)
  const cxWk = findBucket(activeCx, 'codex-weekly', nowMs)

  // Compute minimum active remaining % for status bar alert tone
  const activeRems: number[] = []
  for (const b of [ag5h, agWk, ag3p5h, ag3pWk, cx5h, cxWk]) {
    if (b && !b.expired) activeRems.push(b.remainingPercent)
  }
  const minRemainingPercent = activeRems.length > 0 ? Math.min(...activeRems) : null

  // Compact status bar capsule text: e.g. "AG 5h 70% · 周 71% | CX 5h 95%"
  const segments: string[] = []
  const agParts = [formatShortBucket('5h', ag5h), formatShortBucket('周', agWk)].filter(
    (s): s is string => Boolean(s)
  )
  if (agParts.length > 0) {
    segments.push(`AG ${agParts.join(' · ')}`)
  }

  const cxParts: string[] = []
  const cx5hStr = formatShortBucket('5h', cx5h)
  const cxWkStr = formatShortBucket('周', cxWk)
  if (cx5hStr) cxParts.push(cx5hStr)
  // Include Codex weekly in capsule when 5h is absent OR weekly is tighter/noteworthy (<= 40%)
  if (cxWkStr && (!cx5hStr || (cxWk && !cxWk.expired && cxWk.remainingPercent <= 40))) {
    cxParts.push(cxWkStr)
  }
  if (cxParts.length > 0) {
    segments.push(`CX ${cxParts.join(' · ')}`)
  }

  let text = segments.length > 0 ? segments.join(' | ') : '额度 --'
  if (lastError) {
    text = `${text} !`
  }

  // Tone: critical remaining % takes priority; otherwise stale error raises to warning
  let tone = getStatusBarTone(minRemainingPercent)
  if (lastError && tone === 'neutral') {
    tone = 'warning'
  }

  // Keep both primary accounts ahead of source details and inactive accounts.
  const lines = [
    `更新于 ${shortLine(snapshot.generatedAt, 24)} · AGY ${agList.length} / CX ${cxList.length}`,
  ]
  if (activeAg) lines.push(accountLine(activeAg, nowMs))
  if (activeCx) lines.push(accountLine(activeCx, nowMs))
  if (lastError) lines.push(`错误：${shortLine(lastError, 160)}`)
  if (sourceLabel) lines.push(`来源：${sourceLabel}`)
  for (const acc of [...agList, ...cxList]) {
    if (acc !== activeAg && acc !== activeCx) lines.push(accountLine(acc, nowMs))
  }
  const action = loading ? '正在刷新…' : lastError ? '刷新失败，显示缓存 · 点击重试' : '点击立即刷新'

  return {
    text,
    tooltip: statusTooltip(lines, action),
    tone,
    minRemainingPercent,
    activeAgEmail: activeAg?.email ?? null,
    activeCxEmail: activeCx?.email ?? null,
    activeAg5hRem: ag5h && !ag5h.expired ? ag5h.remainingPercent : null,
    activeAgWeeklyRem: agWk && !agWk.expired ? agWk.remainingPercent : null,
    activeCx5hRem: cx5h && !cx5h.expired ? cx5h.remainingPercent : null,
    activeCxWeeklyRem: cxWk && !cxWk.expired ? cxWk.remainingPercent : null,
  }
}
