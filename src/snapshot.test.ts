import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { DEFAULT_MAX_SNAPSHOT_BYTES, fitSnapshotToBudget, parseUsageSnapshot, utf8ByteLength } from './snapshot.ts'

describe('snapshot parsing and budget trimming', () => {
  test('parses valid agy-usage-stats JSON and normalizes fields', () => {
    const raw = JSON.stringify({
      generatedAt: '2026/12/23 15:00:00',
      today: '2026-12-23',
      geminiFiles: 5,
      codexSessions: 3,
      hasUnpriced: false,
      unpricedModels: [],
      rows: [
        { s: 'gemini', d: '2026-12-23', m: 'Gemini 4 Neon (High)', b: 'Bot-1', c: 4, i: 1000, k: 9000, o: 500, t: 200, p: 0.01 },
      ],
      sessions: [
        { src: 'gemini', bot: 'Bot-1', days: ['2026-12-21', '2026-12-23'] },
      ],
      accounts: {
        antigravity: [
          {
            provider: 'gemini',
            email: 'user1@example.test',
            active: true,
            plan: 'Antigravity',
            status: 'ok',
            updatedLabel: '12-23 15:00',
            buckets: [
              { id: 'gemini-5h', name: '5h', usedPercent: 25, resetsAt: 1900000000000, resetsLabel: '12-23 19:00', expired: false },
            ],
          },
        ],
        codex: [],
      },
    })

    const snap = parseUsageSnapshot(raw)
    assert.equal(snap.today, '2026-12-23')
    assert.equal(snap.rows.length, 1)
    assert.equal(snap.sessions.length, 1)
    assert.equal(snap.hourlyRows, undefined)
    assert.equal(snap.hourlySessions, undefined)
    assert.equal(snap.generatedAtEpochMs, undefined)
    assert.equal(snap.accounts.antigravity.length, 1)
    assert.equal(snap.accounts.antigravity[0].buckets[0].usedPercent, 25)
  })

  test('rejects empty string, invalid JSON, and incompatible schema', () => {
    assert.throws(() => parseUsageSnapshot(''), /为空/)
    assert.throws(() => parseUsageSnapshot('not-json'), /不是合法 JSON/)
    assert.throws(() => parseUsageSnapshot('{"hello":"world"}'), /缺少核心字段/)
  })

  test('trims oversized sessions and old rows strictly under budget while preserving accounts', () => {
    const sessions = Array.from({ length: 4000 }, (_, idx) => ({
      src: idx % 2 === 0 ? 'gemini' : 'codex',
      bot: `Bot-Workspace-${idx % 20}`,
      days: ['2026-06-01', '2026-06-02', '2026-06-03', `2026-12-${String((idx % 23) + 1).padStart(2, '0')}`],
    }))
    const rows = Array.from({ length: 1200 }, (_, idx) => ({
      s: idx % 2 === 0 ? 'gemini' : 'codex',
      d: idx < 800
        ? `2026-${String((idx % 8) + 1).padStart(2, '0')}-${String((idx % 28) + 1).padStart(2, '0')}`
        : `2026-12-${String((idx % 23) + 1).padStart(2, '0')}`,
      m: `Model-${idx % 6}`,
      b: `Bot-${idx % 12}`,
      c: 10,
      i: 1000,
      k: 5000,
      o: 300,
      t: 100,
      p: 0.05,
    }))
    const snap = parseUsageSnapshot({
      generatedAt: '2026/12/23 15:00:00',
      today: '2026-12-23',
      geminiFiles: 200,
      codexSessions: 500,
      hasUnpriced: false,
      unpricedModels: [],
      rows,
      sessions,
      accounts: {
        antigravity: [
          {
            provider: 'gemini',
            email: 'keep-me@example.test',
            active: true,
            plan: 'Antigravity',
            status: 'ok',
            updatedLabel: '12-23 15:00',
            buckets: [{ id: 'gemini-5h', name: '5h', usedPercent: 40, resetsAt: null, resetsLabel: '未触发', expired: false }],
          },
        ],
        codex: [
          {
            provider: 'codex',
            email: 'keep-cx@example.test',
            active: true,
            plan: 'Team',
            status: 'ok',
            updatedLabel: '12-23 15:00',
            buckets: [{ id: 'codex-5h', name: '5h', usedPercent: 10, resetsAt: null, resetsLabel: '未触发', expired: false }],
          },
        ],
      },
    })

    const rawBytes = utf8ByteLength(snap)
    assert.ok(rawBytes > 40_000)

    // Test strict 40 KB cap to exercise all compaction stages (sessions + row rollup + row cap)
    const fitted = fitSnapshotToBudget(snap, 40 * 1024)
    assert.equal(fitted.trimmed, true)
    assert.ok(fitted.bytes <= 40 * 1024, `expected <= 40960 bytes, got ${fitted.bytes}`)
    assert.equal(fitted.snapshot.truncatedSessions, true)
    assert.equal(fitted.snapshot.originalSessionCount, 4000)
    // Accounts MUST stay completely intact
    assert.equal(fitted.snapshot.accounts.antigravity.length, 1)
    assert.equal(fitted.snapshot.accounts.codex.length, 1)
    assert.equal(fitted.snapshot.accounts.antigravity[0].email, 'keep-me@example.test')
  })
})

describe('hourly snapshot compatibility and storage limits', () => {
  const today = '2025-01-01'
  const generatedAtEpochMs = Date.parse('2025-01-01T23:10:00+08:00')
  const hours = Array.from({ length: 48 }, (_, index) =>
    (index < 24 ? '2024-12-31 ' : '2025-01-01 ') + String(index % 24).padStart(2, '0')
  )
  const hourlyRows = hours.map((h) => ({
    h, hr: Number(h.slice(11)), d: h.slice(0, 10), s: 'codex', m: 'Model', b: '工作区',
    c: 1, i: 20, k: 30, o: 4, t: 2, p: 0.123456,
  }))
  const hourlySessions = [{ src: 'codex', bot: '工作区', hours }]

  test('preserves hourly records on cache reload and distinguishes empty arrays from old snapshots', () => {
    const raw = { today, generatedAtEpochMs, rows: [], hourlyRows, hourlySessions }
    const snapshot = parseUsageSnapshot(JSON.stringify(raw))
    assert.deepEqual(snapshot.hourlyRows, hourlyRows)
    assert.deepEqual(snapshot.hourlySessions, hourlySessions)
    assert.equal(snapshot.generatedAtEpochMs, generatedAtEpochMs)
    assert.deepEqual(parseUsageSnapshot(snapshot), snapshot)
    assert.deepEqual(parseUsageSnapshot({ rows: [], hourlyRows: [] }).hourlyRows, [])
    const malformed = parseUsageSnapshot({
      rows: [], generatedAtEpochMs: Infinity,
      hourlyRows: [null, { h: '2025-01-01 24' }, { h: hours[1], hr: 17, d: 'unknown', c: -1 }],
      hourlySessions: [{ hours: [hours[0], 'unknown', null] }, { hours: [] }],
    })
    assert.equal(malformed.generatedAtEpochMs, undefined)
    assert.equal(malformed.hourlyRows!.length, 1)
    assert.equal(malformed.hourlyRows![0].d, '2024-12-31')
    assert.equal(malformed.hourlyRows![0].hr, 1)
    assert.equal(malformed.hourlyRows![0].c, 0)
    assert.deepEqual(malformed.hourlySessions, [{ src: 'gemini', bot: '未归类', hours: [hours[0]] }])
  })

  test('compaction preserves sessions active both last month and this month', () => {
    const data = parseUsageSnapshot({
      today, rows: [], sessions: [{ days: ['2024-11-30', '2024-12-25', '2024-12-31', today] }],
    })
    const fitted = fitSnapshotToBudget(data, utf8ByteLength(data))
    assert.ok(fitted.bytes < utf8ByteLength(data))
    assert.equal(fitted.snapshot.sessions[0].days[0], today)
    assert.ok(fitted.snapshot.sessions[0].days.some((d) => d.startsWith('2024-12')))
  })

  test('keeps all 48 hours and sessions ahead of oversized daily history under the default cap', () => {
    const snapshot = parseUsageSnapshot({
      today, hourlyRows, hourlySessions, generatedAtEpochMs,
      rows: Array.from({ length: 8500 }, (_, i) => ({ d: '2024-12-20', b: '工作区' + i })),
    })
    assert.ok(utf8ByteLength(snapshot) > DEFAULT_MAX_SNAPSHOT_BYTES)
    const fitted = fitSnapshotToBudget(snapshot)
    assert.ok(fitted.bytes < 850 * 1024)
    assert.equal(fitted.bytes, utf8ByteLength(fitted.snapshot))
    assert.equal(fitted.snapshot.truncatedRows, true)
    assert.ok(fitted.snapshot.rows.length > 0)
    assert.deepEqual(fitted.snapshot.hourlyRows, hourlyRows)
    assert.deepEqual(fitted.snapshot.hourlySessions, hourlySessions)
  })

  test('retains the newest hours and signals truncation when the hourly series alone exceeds the cap', () => {
    const snapshot = parseUsageSnapshot({ today, rows: [], hourlyRows, hourlySessions })
    const fitted = fitSnapshotToBudget(snapshot, 2500)
    assert.ok(fitted.bytes < 2500)
    assert.equal(fitted.bytes, utf8ByteLength(fitted.snapshot))
    assert.equal(fitted.snapshot.truncatedHourlyRows, true)
    assert.equal(fitted.snapshot.hourlyRows![0].h, hours.at(-1))
    assert.equal(fitted.snapshot.hourlySessions, undefined)
    assert.equal(parseUsageSnapshot(fitted.snapshot).truncatedHourlyRows, true)
    assert.deepEqual(snapshot.hourlyRows, hourlyRows)
  })
})
