// Classic script so the sandboxed panel can load it without module imports.
const usageRanges = (() => {
  'use strict'

  const HOUR = 3_600_000
  const DAY = 24 * HOUR

  // Use UTC arithmetic on Shanghai calendar labels, independent of the host timezone.
  function addDays(iso, delta) {
    return new Date(Date.parse(iso) + delta * DAY).toISOString().slice(0, 10)
  }

  function shanghaiClock(snapshot) {
    const text = (snapshot.generatedAt || '').trim().replaceAll('/', '-').replace(' ', 'T')
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
    const timestamp = snapshot.generatedAtEpochMs ?? Date.parse(zoned ? text : text + '+08:00')
    return Math.floor(timestamp / HOUR) * HOUR + 8 * HOUR
  }

  function hourKey(clock) {
    return new Date(clock).toISOString().slice(0, 13).replace('T', ' ')
  }

  function selectUsage(snapshot, range, provider) {
    const matches = (src) => provider === 'all' || src === provider
    const { today } = snapshot
    const wantsHours = range === 'today' || range === '24h'
    const clock = wantsHours ? shanghaiClock(snapshot) : NaN
    const hourly = wantsHours && Array.isArray(snapshot.hourlyRows) && Number.isFinite(clock)
    let notice = ''
    let periods = []

    if (hourly) {
      const start = range === '24h' ? clock - 23 * HOUR : Date.parse(today)
      const end = range === '24h' ? clock : Math.min(clock, start + DAY - HOUR)
      for (let time = start; time <= end; time += HOUR) periods.push(hourKey(time))
      if (snapshot.truncatedHourlyRows) notice = '快照体积受限，部分逐时记录可能缺失。'
    } else if (range !== 'all') {
      let start = today
      let end = today
      if (wantsHours) {
        notice = range === '24h'
          ? '快照缺少逐时数据，无法统计近 24 小时。当前显示当天汇总。'
          : '快照缺少逐时数据，当前显示当天汇总。'
      } else if (range === 'this_month' || range === 'last_month') {
        start = today.slice(0, 7) + '-01'
        if (range === 'last_month') {
          end = addDays(start, -1)
          start = end.slice(0, 7) + '-01'
        }
      } else {
        start = addDays(today, 1 - Number(range))
      }
      for (let day = start; day <= end; day = addDays(day, 1)) periods.push(day)
    }

    // One set of buckets drives rows, unique sessions and zero-filled chart columns.
    const keys = new Set(periods)
    const sourceRows = hourly ? snapshot.hourlyRows : snapshot.rows
    const sourceSessions = hourly ? snapshot.hourlySessions : snapshot.sessions
    const hasSessions = Array.isArray(sourceSessions) && (hourly || !snapshot.truncatedSessions)
    const rows = sourceRows.filter((r) =>
      matches(r.s) && (range === 'all' || keys.has(hourly ? r.h : r.d))
    )
    const sessions = (sourceSessions || []).filter((s) =>
      matches(s.src) && (range === 'all' || (hourly ? s.hours : s.days).some((key) => keys.has(key)))
    )

    if (range === 'all') {
      periods = [...new Set(rows.map((r) => r.d).filter((d) => Number.isFinite(Date.parse(d))))].sort()
      if (periods.length && periods.length <= 45 && addDays(periods[0], 59) >= today) {
        const first = periods[0]
        periods = []
        for (let day = first; day <= today; day = addDays(day, 1)) periods.push(day)
      }
    }

    return { hourly, periods, rows, sessions, hasSessions, notice }
  }

  return { addDays, selectUsage }
})()

if (typeof module !== 'undefined') module.exports = usageRanges
