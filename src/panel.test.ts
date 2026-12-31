import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { RANGE_FILTERS } from './protocol.ts'
import { parseUsageSnapshot } from './snapshot.ts'

const { selectUsage } = createRequire(import.meta.url)('../panel/ranges.js')
const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

function readRepoFile(relPath: string): string {
  return readFileSync(join(ROOT_DIR, relPath), 'utf8')
}

describe('manifest, layout order, responsive CSS, and sanitization', () => {
  test('panel and README match the manifest version and no private IP remains in repo docs/config/source', () => {
    const manifestRaw = readRepoFile('orca-plugin.json')
    const manifest = JSON.parse(manifestRaw) as { version: string; id: string }
    assert.equal(manifest.id, 'usage-quota-monitor')
    assert.equal(manifest.version, '0.3.3')
    assert.ok(readRepoFile('panel/index.html').includes(`>v${manifest.version}</span>`))
    assert.ok(readRepoFile('README.md').includes(`v${manifest.version}`))

    const filesToCheck = [
      'orca-plugin.json',
      'src/fetcher.ts',
      'README.md',
      'panel/index.html',
      'panel/app.js',
      'panel/ranges.js',
      'panel/styles.css',
    ]
    const privateHostRe = /\b100\.112\.\d+\.\d+\b/
    for (const rel of filesToCheck) {
      const content = readRepoFile(rel)
      assert.equal(
        privateHostRe.test(content),
        false,
        `${rel} must not contain hardcoded private server IP`
      )
    }

    assert.ok(manifestRaw.includes('<your-server-ip>'))
    assert.ok(readRepoFile('src/fetcher.ts').includes('<your-server-ip>'))
    assert.ok(readRepoFile('README.md').includes('<your-server-ip>'))
  })

  test('status bar modes reuse the existing capabilities, command, panel and item', () => {
    const { capabilities, contributes } = JSON.parse(readRepoFile('orca-plugin.json'))
    assert.deepEqual(capabilities.map((c: { kind: string }) => c.kind), [
      'storage:own', 'settings:own', 'secrets:own', 'notifications:show',
    ])
    assert.deepEqual(contributes.commands.map((c: { id: string }) => c.id), ['usage-quota.refresh'])
    assert.deepEqual(contributes.panels.map((p: { id: string }) => p.id), ['dashboard'])
    assert.equal(contributes.statusBarItems.length, 1)
    const [item] = contributes.statusBarItems
    assert.equal(item.id, 'quota-summary')
    assert.equal(item.command, 'usage-quota.refresh')
    assert.equal(item.text, '今日 --')
    const mode = contributes.settings.find((s: { key: string }) => s.key === 'statusBarMode')
    assert.equal(mode.title, '底部状态栏展示内容')
    assert.equal(mode.default, 'today')
    assert.deepEqual(mode.enum, ['today', 'quota', 'off'])
    assert.deepEqual(mode.enumLabels, ['今日实际用量（推荐，与官方互补）', '账号剩余额度', '隐藏状态栏胶囊'])
  })

  test('panel/index.html places account quotas last before the HTTP token card', () => {
    const html = readRepoFile('panel/index.html')

    const orderedIds = [
      'id="kpiSection"',
      'id="trendSection"',
      'id="activitySection"',
      'id="rankingSection"',
      'id="historySection"',
      'id="quotaSection"',
      'id="httpTokenCard"',
    ]

    let prevIndex = -1
    for (const marker of orderedIds) {
      const idx = html.indexOf(marker)
      assert.ok(idx > -1, `Expected ${marker} in panel/index.html`)
      assert.ok(idx > prevIndex, `Expected ${marker} to appear after previous section`)
      prevIndex = idx
    }

    // Account quotas must remain inside <main id="dashboardMain"> and before </main>
    const mainEnd = html.indexOf('</main>')
    assert.ok(html.indexOf('id="quotaSection"') < mainEnd, 'quotaSection must be inside <main>')
    assert.ok(html.indexOf('id="httpTokenCard"') > mainEnd, 'httpTokenCard must follow </main>')

    const ranges = Array.from(html.matchAll(/data-range="([^"]+)"[^>]*>([^<]+)/g))
    assert.deepEqual(ranges.map((m) => m[1]), RANGE_FILTERS)
    assert.deepEqual(ranges.map((m) => m[2]), ['当天', '24小时', '7D', '14D', '30D', '本月', '上月', '全部'])
    assert.match(html, /data-range="30"\s+class="active"/)

    // Default quota mode remains remaining ("rem")
    assert.match(html, /data-qmode="rem"\s+class="active"/)
    assert.ok(html.includes('class="uqm-shell"'))
    assert.ok(html.includes('id="historyList"'))
    assert.ok(html.includes('id="historyTableWrap"'))
  })

  test('panel/styles.css uses CSS @container queries on .uqm-shell with @media fallbacks and zero-overflow history switch', () => {
    const css = readRepoFile('panel/styles.css')
    assert.match(css, /\.uqm-shell\s*\{[^}]*container-type:\s*inline-size/s)
    assert.match(css, /@container\s+uqm-shell\s*\(min-width:\s*560px\)/)
    assert.match(css, /@container\s+acc-box\s*\(min-width:\s*360px\)/)
    assert.match(css, /@media\s*\(min-width:\s*560px\)/)

    // Ensure reset time label never gets ellipsized
    const resetBlockMatch = css.match(/\.uqm-q-reset\s*\{([^}]*)\}/)
    assert.ok(resetBlockMatch, '.uqm-q-reset rule must exist')
    assert.equal(/text-overflow:\s*ellipsis/.test(resetBlockMatch[1]), false)
  })

  test('panel/app.js populates compact history list & table and omits redundant plan prefix on inactive accounts', () => {
    const js = readRepoFile('panel/app.js')
    assert.ok(js.includes("getElementById('historyList')"))
    assert.ok(js.includes("getElementById('historyBody')"))
    assert.ok(js.includes('uqm-hist-item'))
    assert.ok(js.includes('uqm-q-reset'))
    assert.equal(
      js.includes("${esc(acc.plan || '')} · ${esc(acc.updatedLabel || '-')}"),
      false,
      'Inactive account header should not repeat plan prefix next to timestamp'
    )
  })
})

describe('Shanghai usage windows', () => {
  const today = '2025-01-01'
  const hours = ['2024-12-31 02', '2024-12-31 03', '2024-12-31 23', '2025-01-01 00', '2025-01-01 02', '2025-01-01 03']
  const snapshot = parseUsageSnapshot({
    today,
    generatedAt: '2025/01/01 02:44:59',
    rows: [{ d: '2024-12-31' }, { d: today }, { d: '2025-01-02' }, { d: 'unknown' }],
    sessions: [{ days: ['2024-12-31', today] }, { days: ['2024-12-31'] }, { days: [today] }],
    hourlyRows: hours.map((h, i) => ({ h, s: i === 3 ? 'codex' : 'gemini', c: i + 1 })),
    hourlySessions: [
      { src: 'gemini', hours: [hours[1], hours[2], hours[4]] },
      { src: 'codex', hours: [hours[3]] },
      { src: 'gemini', hours: [hours[0], hours[5]] },
    ],
  })

  test('today starts at midnight, fills idle hours and excludes future data', () => {
    const view = selectUsage(snapshot, 'today', 'all')
    assert.equal(view.hourly, true)
    assert.deepEqual(view.periods, ['2025-01-01 00', '2025-01-01 01', '2025-01-01 02'])
    assert.deepEqual(view.rows, snapshot.hourlyRows!.slice(3, 5))
    assert.deepEqual(view.sessions, snapshot.hourlySessions!.slice(0, 2))
  })

  test('24h includes exactly 24 Shanghai buckets across midnight, with one count per matching session', () => {
    const epoch = Date.parse('2024-12-31T18:44:59Z')
    for (const clock of [
      { generatedAt: '2025/01/01 02:44:59' },
      { generatedAt: '2024-12-31T18:44:59.000Z' },
      { generatedAt: '2024/12/31 18:44:59', generatedAtEpochMs: epoch },
    ]) {
      const view = selectUsage({ ...snapshot, ...clock }, '24h', 'all')
      assert.equal(view.periods.length, 24)
      assert.equal(view.periods[0], hours[1])
      assert.equal(view.periods[20], hours[2])
      assert.equal(view.periods[21], hours[3])
      assert.equal(view.periods[23], hours[4])
      assert.deepEqual(view.rows, snapshot.hourlyRows!.slice(1, 5))
      assert.deepEqual(view.sessions, snapshot.hourlySessions!.slice(0, 2))
    }
    const cx = selectUsage(snapshot, '24h', 'codex')
    assert.deepEqual(cx.rows, [snapshot.hourlyRows![3]])
    assert.deepEqual(cx.sessions, [snapshot.hourlySessions![1]])
  })

  test('this_month uses the first day through today and daily sessions only', () => {
    const view = selectUsage({ ...snapshot, today: '2025-01-02' }, 'this_month', 'all')
    assert.equal(view.hourly, false)
    assert.deepEqual(view.periods, [today, '2025-01-02'])
    assert.deepEqual(view.rows, snapshot.rows.slice(1, 3))
    assert.deepEqual(view.sessions, [snapshot.sessions[0], snapshot.sessions[2]])
    assert.deepEqual(selectUsage(snapshot, 'this_month', 'all').rows, [snapshot.rows[1]])
  })

  for (const [date, first, last] of [
    ['2025-01-02', '2024-12-01', '2024-12-31'],
    ['2024-03-31', '2024-02-01', '2024-02-29'],
    ['2025-03-01', '2025-02-01', '2025-02-28'],
    ['2025-05-12', '2025-04-01', '2025-04-30'],
  ]) {
    test(`last_month at ${date} selects the complete calendar month ending ${last}`, () => {
      const before = new Date(Date.parse(first) - 86_400_000).toISOString().slice(0, 10)
      const data = parseUsageSnapshot({
        today: date,
        rows: [first, last, before, date, 'unknown'].map((d) => ({ d })),
        sessions: [{ days: [first, date] }, { days: [date] }, { days: [last] }],
      })
      const view = selectUsage(data, 'last_month', 'all')
      assert.equal(view.periods[0], first)
      assert.equal(view.periods.at(-1), last)
      assert.equal(view.periods.length, Number(last.slice(-2)))
      assert.deepEqual(view.rows, data.rows.slice(0, 2))
      assert.deepEqual(view.sessions, [data.sessions[0], data.sessions[2]])
    })
  }

  test('empty hourly series stays empty, missing hourly series reports a daily fallback', () => {
    for (const range of ['today', '24h']) {
      const empty = selectUsage({ ...snapshot, hourlyRows: [], hourlySessions: undefined }, range, 'all')
      assert.equal(empty.hourly, true)
      assert.deepEqual(empty.rows, [])
      assert.equal(empty.notice, '')
      assert.equal(empty.hasSessions, false)
      const legacy = selectUsage({ ...snapshot, hourlyRows: undefined }, range, 'all')
      assert.equal(legacy.hourly, false)
      assert.match(legacy.notice, /当天汇总/)
      assert.deepEqual(legacy.rows, [snapshot.rows[1]])
      assert.deepEqual(legacy.sessions, [snapshot.sessions[0], snapshot.sessions[2]])
    }
    const empty = parseUsageSnapshot({ today, rows: [] })
    for (const range of RANGE_FILTERS) {
      const view = selectUsage(empty, range, 'all')
      assert.deepEqual(view.rows, [])
      assert.deepEqual(view.sessions, [])
    }
  })

  test('rolling days include today and all keeps undated rows', () => {
    for (const range of ['7', '14', '30']) {
      const view = selectUsage(snapshot, range, 'all')
      assert.equal(view.periods.length, Number(range))
      assert.equal(view.periods.at(-1), today)
      assert.deepEqual(view.rows, snapshot.rows.slice(0, 2))
    }
    assert.deepEqual(selectUsage(snapshot, 'all', 'all').rows, snapshot.rows)
  })
})
