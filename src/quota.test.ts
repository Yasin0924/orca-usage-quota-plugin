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
      nowMs: 1_800_000_000_000,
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
    const { tooltip, text } = buildQuotaSummary(snap, { nowMs: 1_800_000_000_000 })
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
    const options = { nowMs: 1_800_000_000_000, sourceLabel: long, lastError: long }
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

  test('switches status bar tone to warning and danger based on lowest active remaining %', () => {
    const warnSnap = makeFixtureSnapshot()
    warnSnap.accounts.antigravity[0].buckets[0].usedPercent = 70 // 30% remaining
    const warnSummary = buildQuotaSummary(warnSnap, { nowMs: 1_800_000_000_000 })
    assert.equal(warnSummary.tone, 'warning')
    assert.equal(warnSummary.minRemainingPercent, 30)

    const dangerSnap = makeFixtureSnapshot()
    dangerSnap.accounts.codex[0].buckets[1].usedPercent = 88 // 12% remaining weekly
    const dangerSummary = buildQuotaSummary(dangerSnap, { nowMs: 1_800_000_000_000 })
    assert.equal(dangerSummary.tone, 'danger')
    assert.equal(dangerSummary.minRemainingPercent, 12)
    assert.equal(dangerSummary.text, 'AG 5h 70% · 周 71% | CX 5h 95% · 周 12%')
  })

  test('handles null snapshot states and stale errors gracefully', () => {
    const loading = buildQuotaSummary(null, { loading: true })
    assert.equal(loading.text, '额度刷新中…')
    assert.equal(loading.tone, 'neutral')

    const failed = buildQuotaSummary(null, { lastError: 'SSH timeout', sourceLabel: 'SSH · my-orca-server' })
    assert.equal(failed.text, '额度拉取失败')
    assert.equal(failed.tone, 'danger')
    assert.match(failed.tooltip, /SSH timeout/)

    const staleSnap = makeFixtureSnapshot()
    const stale = buildQuotaSummary(staleSnap, {
      nowMs: 1_800_000_000_000,
      lastError: 'Network down',
    })
    assert.equal(stale.text, 'AG 5h 70% · 周 71% | CX 5h 95% !')
    assert.equal(stale.tone, 'warning')
    assert.match(stale.tooltip, /Network down/)
  })
})
