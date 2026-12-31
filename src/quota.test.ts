import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import type { UsageSnapshot } from './protocol.ts'
import {
  buildQuotaSummary,
  computeBucket,
  getPanelBucketSeverity,
  getStatusBarTone,
} from './quota.ts'

function makeFixtureSnapshot(overrides: Partial<UsageSnapshot> = {}): UsageSnapshot {
  const futureMs = 1_900_000_000_000
  return {
    generatedAt: '2026/12/23 15:30:00',
    today: '2026-12-23',
    geminiFiles: 12,
    codexSessions: 8,
    hasUnpriced: false,
    unpricedModels: [],
    rows: [
      {
        s: 'gemini',
        d: '2026-12-23',
        m: 'Gemini 4 Neon (High)',
        b: 'Bot-Alpha',
        c: 10,
        i: 50000,
        k: 450000,
        o: 12000,
        t: 8000,
        p: 0.24,
      },
    ],
    sessions: [{ src: 'gemini', bot: 'Bot-Alpha', days: ['2026-12-23'] }],
    accounts: {
      antigravity: [
        {
          provider: 'gemini',
          email: 'ag-primary@example.test',
          active: true,
          plan: 'Antigravity',
          status: 'ok',
          error: null,
          updatedLabel: '12-23 15:28',
          buckets: [
            {
              id: 'gemini-5h',
              name: 'Gemini Models · Five Hour',
              usedPercent: 30,
              resetsAt: futureMs,
              resetsLabel: '12-23 19:41',
              expired: false,
            },
            {
              id: 'gemini-weekly',
              name: 'Gemini Models · Weekly',
              usedPercent: 29,
              resetsAt: futureMs + 86_400_000,
              resetsLabel: '12-26 20:44',
              expired: false,
            },
            {
              id: '3p-5h',
              name: 'Claude and GPT · Five Hour',
              usedPercent: 10,
              resetsAt: futureMs,
              resetsLabel: '12-23 19:41',
              expired: false,
            },
            {
              id: '3p-weekly',
              name: 'Claude and GPT · Weekly',
              usedPercent: 20,
              resetsAt: futureMs + 86_400_000,
              resetsLabel: '12-29 18:39',
              expired: false,
            },
          ],
        },
        {
          provider: 'gemini',
          email: 'ag-backup@example.test',
          active: false,
          plan: 'Antigravity',
          status: 'ok',
          error: null,
          updatedLabel: '12-23 15:20',
          buckets: [
            {
              id: 'gemini-5h',
              name: 'Gemini Models · Five Hour',
              usedPercent: 5,
              resetsAt: futureMs,
              resetsLabel: '12-23 20:00',
              expired: false,
            },
          ],
        },
      ],
      codex: [
        {
          provider: 'codex',
          email: 'codex-primary@example.test',
          active: true,
          plan: 'Team',
          status: 'ok',
          error: null,
          updatedLabel: '12-23 15:28',
          buckets: [
            {
              id: 'codex-5h',
              name: '5小时限额',
              usedPercent: 5,
              resetsAt: futureMs,
              resetsLabel: '12-23 17:37',
              expired: false,
            },
            {
              id: 'codex-weekly',
              name: '周限额',
              usedPercent: 23,
              resetsAt: futureMs + 86_400_000,
              resetsLabel: '12-27 06:11',
              expired: false,
            },
          ],
        },
      ],
    },
    ...overrides,
  }
}

describe('quota thresholds and formatting', () => {
  const quota = { statusBarMode: 'quota', nowMs: 1_800_000_000_000 } as const

  test('panel alert severity thresholds match <=15 red, <=40 orange, >40 green, expired gray', () => {
    assert.equal(getPanelBucketSeverity(0, false), 'danger')
    assert.equal(getPanelBucketSeverity(15, false), 'danger')
    assert.equal(getPanelBucketSeverity(16, false), 'warning')
    assert.equal(getPanelBucketSeverity(40, false), 'warning')
    assert.equal(getPanelBucketSeverity(41, false), 'ok')
    assert.equal(getPanelBucketSeverity(100, false), 'ok')
    assert.equal(getPanelBucketSeverity(5, true), 'expired')
  })

  test('status bar tone thresholds match <=15 danger, <=35 warning, >35 neutral', () => {
    assert.equal(getStatusBarTone(null), 'neutral')
    assert.equal(getStatusBarTone(15), 'danger')
    assert.equal(getStatusBarTone(16), 'warning')
    assert.equal(getStatusBarTone(35), 'warning')
    assert.equal(getStatusBarTone(36), 'neutral')
    assert.equal(getStatusBarTone(95), 'neutral')
  })

  test('computeBucket marks bucket expired dynamically when resetsAt is in the past', () => {
    const bucket = computeBucket(
      {
        id: 'gemini-5h',
        name: 'Gemini 5h',
        usedPercent: 92,
        resetsAt: 1_700_000_000_000,
        resetsLabel: '11-15 06:13',
        expired: false,
      },
      1_800_000_000_000
    )
    assert.equal(bucket.remainingPercent, 8)
    assert.equal(bucket.expired, true)
    assert.equal(bucket.severity, 'expired')
  })

  test('formats compact status bar summary and detailed tooltip for active accounts', () => {
    const snap = makeFixtureSnapshot()
    const summary = buildQuotaSummary(snap, {
      ...quota,
      sourceLabel: 'SSH · my-orca-server',
    })

    assert.equal(summary.text, 'AG 5h 70% · 周 71% | CX 5h 95%')
    assert.equal(summary.tone, 'neutral')
    assert.equal(summary.minRemainingPercent, 70)
    assert.equal(summary.activeAg5hRem, 70)
    assert.equal(summary.activeAgWeeklyRem, 71)
    assert.equal(summary.activeCx5hRem, 95)
    assert.equal(summary.activeCxWeeklyRem, 77)
    assert.match(summary.tooltip, /★ ag-primary@example\.test/)
    assert.match(summary.tooltip, /ag-backup@example\.test/)
    assert.match(summary.tooltip, /★ codex-primary@example\.test/)
    assert.match(summary.tooltip, /SSH · my-orca-server/)
  })

  test('fits both primary quotas before truncating 6 AGY and 4 Codex accounts at line boundaries', () => {
    const snap = makeFixtureSnapshot()
    const { antigravity, codex } = snap.accounts
    const backups = (count: number) => Array.from({ length: count }, (_, i) => ({
      ...antigravity[1], email: `backup-${i}@example.test`,
    }))
    snap.accounts.antigravity = [...backups(5), antigravity[0]]
    snap.accounts.codex = [
      ...Array.from({ length: 3 }, (_, i) => ({ ...codex[0], active: false, email: `cx-${i}@example.test` })),
      codex[0],
    ]
    const { tooltip, text } = buildQuotaSummary(snap, quota)
    assert.ok(tooltip.length <= 256)
    assert.ok(text.length <= 64)
    assert.ok(tooltip.includes(snap.generatedAt))
    assert.match(tooltip, /AGY 6 \/ CX 4/)
    assert.match(tooltip, /★ ag-primary@example\.test: G-5h 剩70% \/ G-周 剩71%/)
    assert.match(tooltip, /★ codex-primary@example\.test: 5h 剩95% \/ 周 剩77%/)
    assert.match(tooltip, /%\n…详情见看板 · 点击立即刷新$/)
  })

  test('long Unicode emails, source labels and refresh errors stay within host limits', () => {
    const snap = makeFixtureSnapshot()
    const long = '🧭'.repeat(200)
    for (const list of [snap.accounts.antigravity, snap.accounts.codex]) {
      list[0].email = long + '@example.test'
      for (let i = 0; i < 50; i++) list.push({ ...list[0], active: false })
    }
    const options = { ...quota, sourceLabel: long, lastError: long }
    const stale = buildQuotaSummary(snap, options)
    assert.match(stale.tooltip, /G-5h 剩70%/)
    assert.match(stale.tooltip, /CX ★ .*5h 剩95%/)
    assert.match(stale.tooltip, /显示缓存/)
    for (const summary of [stale, buildQuotaSummary(null, options), buildQuotaSummary(snap, { ...options, loading: true })]) {
      assert.ok(summary.tooltip.length <= 256)
      assert.ok(summary.text.length <= 64)
      assert.ok(summary.tooltip.includes('🧭'))
      assert.doesNotMatch(summary.tooltip, /[\uD800-\uDFFF\uFFFD]/u)
    }
  })

  test('hidden 3P buckets only warn in the tooltip, even with a long error and many accounts', () => {
    const snap = makeFixtureSnapshot()
    const ag = snap.accounts.antigravity[0].buckets
    ag[0].usedPercent = 52
    ag[1].usedPercent = 26
    ag[2].usedPercent = 100
    ag[3].usedPercent = 85
    snap.accounts.codex[0].buckets[0].usedPercent = 45
    for (let i = 0; i < 20; i++) snap.accounts.antigravity.push(snap.accounts.antigravity[1])

    const summary = buildQuotaSummary(snap, quota)
    assert.equal(summary.text, 'AG 5h 48% · 周 74% | CX 5h 55%')
    assert.equal(summary.minRemainingPercent, 48)
    assert.equal(summary.tone, 'neutral')
    assert.match(summary.tooltip, /未展示的低额度：AG 3P-5h 剩0% \/ AG 3P-周 剩15%/)
    const stale = buildQuotaSummary(snap, { ...quota, lastError: '⚠️'.repeat(200) })
    assert.equal(stale.tone, 'warning')
    assert.match(stale.tooltip, /未展示的低额度：AG 3P-5h 剩0%/)
    assert.ok(stale.tooltip.length <= 256)
  })

  test('ignores expired and unknown percentages, and a hidden weekly value above 40%', () => {
    const snap = makeFixtureSnapshot()
    const ag = snap.accounts.antigravity[0].buckets
    ag[0].usedPercent = 100
    ag[0].expired = true
    ag[1].usedPercent = null
    ag[2].usedPercent = 100
    ag[2].resetsAt = quota.nowMs - 1
    snap.accounts.codex[0].buckets[1].usedPercent = 59
    const summary = buildQuotaSummary(snap, quota)
    assert.equal(summary.text, 'AG 5h 重置 | CX 5h 95%')
    assert.equal(summary.minRemainingPercent, 95)
    assert.equal(summary.tone, 'neutral')
    assert.doesNotMatch(summary.tooltip, /未展示的低额度/)
  })

  test('switches status bar tone to warning and danger based on lowest visible remaining %', () => {
    const warnSnap = makeFixtureSnapshot()
    warnSnap.accounts.antigravity[0].buckets[0].usedPercent = 70 // 30% remaining
    const warnSummary = buildQuotaSummary(warnSnap, quota)
    assert.equal(warnSummary.tone, 'warning')
    assert.equal(warnSummary.minRemainingPercent, 30)

    const dangerSnap = makeFixtureSnapshot()
    dangerSnap.accounts.codex[0].buckets[1].usedPercent = 88 // 12% remaining weekly
    const dangerSummary = buildQuotaSummary(dangerSnap, quota)
    assert.equal(dangerSummary.tone, 'danger')
    assert.equal(dangerSummary.minRemainingPercent, 12)
    assert.equal(dangerSummary.text, 'AG 5h 70% · 周 71% | CX 5h 95% · 周 12%')
  })

  test('handles null snapshot states and stale errors gracefully', () => {
    const loading = buildQuotaSummary(null, { ...quota, loading: true })
    assert.equal(loading.text, '额度刷新中…')
    assert.equal(loading.tone, 'neutral')

    const failed = buildQuotaSummary(null, { ...quota, lastError: 'SSH timeout', sourceLabel: 'SSH · my-orca-server' })
    assert.equal(failed.text, '额度拉取失败')
    assert.equal(failed.tone, 'danger')
    assert.match(failed.tooltip, /SSH timeout/)

    const staleSnap = makeFixtureSnapshot()
    const stale = buildQuotaSummary(staleSnap, {
      ...quota,
      lastError: 'Network down',
    })
    assert.equal(stale.text, 'AG 5h 70% · 周 71% | CX 5h 95% !')
    assert.equal(stale.tone, 'warning')
    assert.match(stale.tooltip, /Network down/)
  })
})

describe('today status bar', () => {
  const nowMs = 1_800_000_000_000

  test('defaults to snapshot.today across providers, counting cached input and excluding reasoning', () => {
    const snap = makeFixtureSnapshot()
    const row = snap.rows[0]
    snap.rows = [
      { ...row, i: 6_000_000, k: 60_000_000, o: 200_000, t: 200_000, p: 20 },
      { ...row, s: 'codex', i: 600_000, k: 9_000_000, o: 1_000_000, c: 7, p: 3.5 },
      { ...row, d: '2026-12-22' },
      { ...row, d: '2026-12-24' },
      { ...row, d: 'unknown' },
    ]
    snap.accounts.antigravity[0].buckets[0].usedPercent = 100
    snap.accounts.antigravity[0].buckets[2].usedPercent = 100
    snap.accounts.codex[0].buckets[1].usedPercent = 99
    const summary = buildQuotaSummary(snap, { nowMs })

    assert.equal(summary.text, '今日 76.8M · $23.5')
    assert.doesNotMatch(summary.tooltip, /\+|未定价/)
    assert.equal(summary.tone, 'neutral')
    assert.equal(summary.minRemainingPercent, null)
    assert.match(summary.tooltip, /今日总吞吐 76.8M Token · 17 次调用 · 参考价 \$23\.50/)
    assert.match(summary.tooltip, /AG 66.2M \/ CX 10.6M/)
    assert.match(summary.tooltip, /主账号周剩余 AG 71% \/ CX 1%/)
    assert.doesNotMatch(summary.tooltip, /近 24h/)
    assert.ok(summary.tooltip.includes(snap.generatedAt))
    assert.match(summary.tooltip, /点击立即刷新$/)
  })

  test('keeps the known subtotal and marks mixed pricing for today only', () => {
    const model = '上下文压缩 (Checkpoint)'
    const snap = makeFixtureSnapshot({ hasUnpriced: true, unpricedModels: [model] })
    const row = snap.rows[0]
    snap.rows.push({ ...row, s: 'codex', m: model, p: 0 })
    for (const [price, compact, detailed] of [
      [16.41, '$16.4+', '$16.41+'],
      [0.45, '$0.45+', '$0.45+'],
      [0.001, '<$0.01+', '<$0.01+'],
    ] as const) {
      row.p = price
      const { text, tooltip } = buildQuotaSummary(snap, { nowMs })
      assert.equal(text, `今日 1M · ${compact}`)
      assert.ok(tooltip.includes(`参考价 ${detailed}（含未定价模型）`))
      assert.ok(text.length <= 64)
      assert.ok(tooltip.length <= 256)
    }

    snap.rows[1].d = '2026-12-22'
    const priced = buildQuotaSummary(snap, { nowMs })
    assert.equal(priced.text, '今日 512K · <$0.01')
    assert.doesNotMatch(priced.tooltip, /\+|未定价/)
  })

  test('hides zero prices and distinguishes an unpriced model from a priced zero', () => {
    const snap = makeFixtureSnapshot()
    snap.accounts.codex = []
    snap.rows[0].p = 0
    const ag = buildQuotaSummary(snap, { statusBarMode: 'today', nowMs })
    assert.equal(ag.text, '今日 512K')
    assert.match(ag.tooltip, /参考价 \$0\.00\n/)
    assert.match(ag.tooltip, /AG 512K \/ CX 0/)
    assert.match(ag.tooltip, /主账号周剩余 AG 71%\n/)
    snap.rows[0] = { ...snap.rows[0], s: 'codex' }
    snap.accounts.antigravity = []
    snap.hasUnpriced = true
    snap.unpricedModels = [snap.rows[0].m]
    const cx = buildQuotaSummary(snap, { nowMs })
    assert.equal(cx.text, '今日 512K')
    assert.match(cx.tooltip, /AG 0 \/ CX 512K/)
    assert.match(cx.tooltip, /参考价不完整（含未定价模型）/)
    assert.doesNotMatch(cx.tooltip, /周剩余/)
  })

  test('marks a positive subtotal when the source reports unpriced usage without model names', () => {
    const snap = makeFixtureSnapshot({ hasUnpriced: true })
    const summary = buildQuotaSummary(snap, { nowMs })
    assert.equal(summary.text, '今日 512K · $0.24+')
    assert.match(summary.tooltip, /参考价 \$0\.24\+（含未定价模型）/)
  })

  test('distinguishes an idle day with zero usage from no snapshot and no hourly support', () => {
    const snap = makeFixtureSnapshot({ today: '2026-12-24', hourlyRows: [] })
    const idle = buildQuotaSummary(snap)
    assert.equal(idle.text, '今日 0')
    assert.equal(idle.tone, 'neutral')
    assert.match(idle.tooltip, /0 次调用/)
    assert.match(idle.tooltip, /近 24h 总吞吐 0 Token/)
    assert.equal(buildQuotaSummary(null).text, '今日 --')
    assert.equal(buildQuotaSummary(null, { loading: true }).tone, 'neutral')
  })

  test('24h crosses midnight and includes only the snapshot hour plus 23 previous Shanghai hours', () => {
    const snap = makeFixtureSnapshot({ generatedAtEpochMs: Date.parse('2026-12-22T18:17:00Z') })
    const hours = ['2026-12-22 02', '2026-12-22 03', '2026-12-22 23', '2026-12-23 00', '2026-12-23 02', '2026-12-23 03']
    snap.hourlyRows = hours.map((h, index) => ({
      ...snap.rows[0], h, hr: Number(h.slice(-2)), d: h.slice(0, 10),
      i: 2 ** index, k: 1, o: 2, t: 999, p: 0,
    }))
    const summary = buildQuotaSummary(snap, { nowMs })
    assert.equal(summary.text, '今日 512K · $0.24')
    assert.match(summary.tooltip, /近 24h 总吞吐 42 Token/)
    snap.rows = []
    assert.equal(buildQuotaSummary(snap).text, '今日 30')
    snap.truncatedHourlyRows = true
    assert.match(buildQuotaSummary(snap).tooltip, /近 24h 总吞吐 42 Token（部分记录）/)
  })

  test('only a failed fetch changes tone, retaining the refresh action and bounded UTF-16 strings', () => {
    const long = '🚀'.repeat(300)
    const options = { nowMs, lastError: long, sourceLabel: long }
    const failed = buildQuotaSummary(null, options)
    assert.equal(failed.tone, 'danger')
    assert.match(failed.text, /拉取失败/)
    assert.match(failed.tooltip, /错误/)
    const snap = makeFixtureSnapshot({ generatedAt: long, hourlyRows: [], generatedAtEpochMs: nowMs })
    snap.accounts.antigravity[0].buckets[1].usedPercent = 100
    const stale = buildQuotaSummary(snap, options)
    assert.equal(stale.text, '今日 512K · $0.24 !')
    assert.equal(stale.tone, 'warning')
    assert.match(stale.tooltip, /主账号周剩余 AG 0%/)
    assert.match(stale.tooltip, /显示缓存/)
    snap.rows[0].i = 1e100
    snap.rows[0].p = 1e100
    snap.hasUnpriced = true
    for (const summary of [failed, stale, buildQuotaSummary(snap, options)]) {
      assert.ok(summary.text.length <= 64)
      assert.ok(summary.tooltip.length <= 256)
      assert.match(summary.tooltip, /点击立即刷新$/)
      assert.doesNotMatch(summary.tooltip, /[\uD800-\uDFFF\uFFFD]/u)
    }
  })
})
