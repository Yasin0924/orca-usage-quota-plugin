(() => {
  'use strict'

  const { addDays, selectUsage } = usageRanges
  const orcaApi = window.orca
  const tipEl = document.getElementById('tip')

  let state = null
  let currentProvider = 'all'
  let currentRange = '30'
  let currentMetric = 'total'
  let currentQuotaMode = 'rem'
  let historyLimit = 12
  let historyQuery = ''
  let fetchingState = false
  let lastBarContext = null

  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function fmtTok(n) {
    const num = Number(n) || 0
    if (num >= 1e9) return (num / 1e9).toFixed(2) + 'B'
    if (num >= 1e6) return (num / 1e6).toFixed(1) + 'M'
    if (num >= 1e3) return (num / 1e3).toFixed(1) + 'k'
    return String(Math.round(num))
  }

  function fmtCnDate(iso) {
    if (!iso || iso === 'unknown') return '-'
    const parts = iso.split('-')
    if (parts.length !== 3) return iso
    return `${parseInt(parts[1], 10)}月${parseInt(parts[2], 10)}日`
  }

  function fmtShortDate(iso) {
    if (!iso || iso === 'unknown') return '-'
    const parts = iso.split('-')
    if (parts.length !== 3) return iso
    return `${parts[1]}/${parts[2]}`
  }

  function fmtHour(key, includeDate) {
    return (includeDate ? key.slice(5) : key.slice(11)) + ':00'
  }

  function fmtRelativeClock(ts) {
    if (!ts) return '未同步'
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
    if (diffSec < 10) return '刚刚更新'
    if (diffSec < 60) return `${diffSec} 秒前`
    const diffMin = Math.floor(diffSec / 60)
    if (diffMin < 60) return `${diffMin} 分钟前`
    const diffHr = Math.floor(diffMin / 60)
    if (diffHr < 24) return `${diffHr} 小时前`
    return `${Math.floor(diffHr / 24)} 天前`
  }

  function cssVar(names, fallback) {
    const rootStyle = getComputedStyle(document.documentElement)
    const appEl = document.getElementById('app')
    const appStyle = appEl ? getComputedStyle(appEl) : rootStyle
    for (const name of names) {
      const v1 = appStyle.getPropertyValue(name).trim()
      if (v1) return v1
      const v2 = rootStyle.getPropertyValue(name).trim()
      if (v2) return v2
    }
    return fallback
  }

  function chartColor(idx) {
    const isDark = document.documentElement.classList.contains('dark')
    const fallbacks = isDark
      ? ['#60a5fa', '#4ade80', '#fbbf24', '#a78bfa', '#fb7185']
      : ['#2563eb', '#16a34a', '#d97706', '#7c3aed', '#e11d48']
    return cssVar([`--chart-${(idx % 5) + 1}`, `--orca-chart-${(idx % 5) + 1}`], fallbacks[idx % 5])
  }

  function showTip(ev, html) {
    tipEl.innerHTML = html
    tipEl.style.display = 'block'
    const pad = 10
    const rect = tipEl.getBoundingClientRect()
    let x = ev.clientX + 12
    let y = ev.clientY + 12
    if (x + rect.width + pad > window.innerWidth) {
      x = Math.max(pad, ev.clientX - rect.width - 12)
    }
    if (y + rect.height + pad > window.innerHeight) {
      y = Math.max(pad, ev.clientY - rect.height - 12)
    }
    tipEl.style.left = `${x}px`
    tipEl.style.top = `${y}px`
  }

  function hideTip() {
    tipEl.style.display = 'none'
  }

  function syncSegActive(containerId, attr, value) {
    const el = document.getElementById(containerId)
    if (!el) return
    el.querySelectorAll('button').forEach((btn) => {
      const selected = btn.getAttribute(attr) === value
      btn.classList.toggle('active', selected)
      btn.setAttribute('aria-pressed', String(selected))
    })
  }

  function setLoadingVisual(isLoading) {
    const btn = document.getElementById('refreshBtn')
    const txt = document.getElementById('refreshBtnText')
    const setupBtn = document.getElementById('setupRefreshBtn')
    btn.disabled = isLoading
    btn.classList.toggle('loading', isLoading)
    txt.textContent = isLoading ? '刷新中' : '刷新'
    if (setupBtn) setupBtn.disabled = isLoading
  }

  function matchProv(src) {
    return currentProvider === 'all' || src === currentProvider
  }

  function applyPrefsFromState(nextState) {
    if (!nextState || !nextState.prefs) return
    currentProvider = nextState.prefs.provider || 'all'
    currentRange = nextState.prefs.range || '30'
    currentMetric = nextState.prefs.metric || 'total'
    currentQuotaMode = nextState.prefs.quotaMode || 'rem'
    syncSegActive('providerSeg', 'data-provider', currentProvider)
    syncSegActive('rangeSeg', 'data-range', currentRange)
    syncSegActive('metricSeg', 'data-metric', currentMetric)
    syncSegActive('quotaModeSeg', 'data-qmode', currentQuotaMode)
  }

  function renderHeaderAndStatus() {
    if (!state) return
    const { status, snapshot, settings, security } = state
    document.getElementById('sourceBadge').textContent = status.sourceLabel || status.sourceMode.toUpperCase()
    setLoadingVisual(Boolean(status.loading))

    const updatedEl = document.getElementById('updatedLabel')
    if (snapshot) {
      const rel = status.lastSuccessAt ? fmtRelativeClock(status.lastSuccessAt) : ''
      updatedEl.textContent = `${snapshot.generatedAt}${rel ? ` · ${rel}` : ''}`
    } else if (status.loading) {
      updatedEl.textContent = '正在拉取首次数据…'
    } else {
      updatedEl.textContent = '暂无缓存数据'
    }

    const banner = document.getElementById('errorBanner')
    if (status.lastError) {
      banner.classList.remove('uqm-hidden')
      banner.classList.toggle('is-danger', !snapshot)
      document.getElementById('errorTitle').textContent = snapshot
        ? '最近一次刷新失败（当前展示缓存数据）'
        : '数据拉取失败'
      document.getElementById('errorMsg').textContent = status.lastError
      document.getElementById('errorHint').textContent = status.lastErrorHint || ''
    } else {
      banner.classList.add('uqm-hidden')
    }

    // HTTP Bearer Token keyring section (only shown when sourceMode === 'http')
    const tokenCard = document.getElementById('httpTokenCard')
    if (settings && settings.sourceMode === 'http') {
      tokenCard.classList.remove('uqm-hidden')
      const prot = security && security.secretProtection === 'os-keyring'
        ? '系统密钥链可用'
        : '当前环境密钥链不可用'
      const cfg = security && security.hasHttpToken ? '已配置 Bearer Token' : '未配置 Bearer Token（公开接口可留空）'
      document.getElementById('httpTokenStatus').textContent = `${cfg} · ${prot}`
    } else {
      tokenCard.classList.add('uqm-hidden')
    }
  }

  function renderAccounts(snapshot) {
    const accounts = snapshot.accounts || { antigravity: [], codex: [] }
    const agAll = accounts.antigravity || []
    const cxAll = accounts.codex || []
    const agAccs = agAll.filter((a) => !a.error || (a.buckets && a.buckets.length > 0))
    const cxAccs = cxAll.filter((a) => !a.error || (a.buckets && a.buckets.length > 0))
    const agErrors = agAll.filter((a) => a.error && (!a.buckets || a.buckets.length === 0))

    const container = document.getElementById('accContainer')
    container.innerHTML = ''

    const showAg = currentProvider === 'all' || currentProvider === 'gemini'
    const showCx = currentProvider === 'all' || currentProvider === 'codex'
    const totalCnt = (showAg ? agAccs.length : 0) + (showCx ? cxAccs.length : 0)
    document.getElementById('accCountPill').textContent = `${totalCnt} 个账号`

    const nowMs = Date.now()

    function buildGroup(title, list, order, shortLabels) {
      const heading = document.createElement('div')
      heading.className = 'uqm-acc-group-title'
      heading.innerHTML = `<span>${esc(title)}</span><span>${list.length} 账号</span>`
      container.appendChild(heading)

      const grid = document.createElement('div')
      grid.className = 'uqm-acc-grid'

      for (const acc of list) {
        const box = document.createElement('div')
        box.className = 'uqm-acc-box' + (acc.active ? ' active-acc' : '')
        const bucketMap = Object.fromEntries((acc.buckets || []).map((b) => [b.id, b]))
        let rowsHtml = ''

        for (const bid of order) {
          const b = bucketMap[bid]
          if (!b) continue
          const used =
            typeof b.usedPercent === 'number'
              ? Math.min(100, Math.max(0, Math.round(b.usedPercent)))
              : 0
          const rem = 100 - used
          const expired = Boolean(b.expired || (typeof b.resetsAt === 'number' && b.resetsAt > 0 && b.resetsAt < nowMs))
          const isRemMode = currentQuotaMode === 'rem'
          const barPct = expired ? (isRemMode ? 100 : 0) : isRemMode ? rem : used
          const fillCls = expired ? 'q-exp' : rem <= 15 ? 'q-high' : rem <= 40 ? 'q-mid' : 'q-low'
          const txtCls = expired ? 'q-txt-exp' : rem <= 15 ? 'q-txt-danger' : rem <= 40 ? 'q-txt-warn' : ''
          const label = shortLabels[bid] || b.name
          const resetTxt = b.resetsLabel || '-'
          const rowTitle = expired
            ? `${label}：已过重置时间（缓存旧用 ${used}%）`
            : `${label}：剩余 ${rem}% · 已用 ${used}% · 重置 ${resetTxt}`

          let rightTxt
          if (expired) {
            rightTxt = `<span class="uqm-q-primary q-txt-exp">已重置</span><span class="uqm-q-reset">旧用 ${used}%</span>`
          } else if (isRemMode) {
            rightTxt = `<strong class="uqm-q-primary ${txtCls}">剩 ${rem}%</strong><span class="uqm-q-secondary">· 用 ${used}%</span><span class="uqm-q-reset">${esc(resetTxt)}</span>`
          } else {
            rightTxt = `<strong class="uqm-q-primary ${txtCls}">用 ${used}%</strong><span class="uqm-q-secondary">· 剩 ${rem}%</span><span class="uqm-q-reset">${esc(resetTxt)}</span>`
          }

          rowsHtml += `
            <div class="uqm-q-row" title="${esc(rowTitle)}">
              <div class="uqm-q-top">
                <span class="uqm-q-label">${esc(label)}</span>
                <span class="uqm-q-val">${rightTxt}</span>
              </div>
              <div class="uqm-q-track"><div class="uqm-q-fill ${fillCls}" style="width:${barPct}%"></div></div>
            </div>
          `
        }

        if (!rowsHtml) {
          rowsHtml = `<div class="uqm-empty-inline">状态: ${esc(acc.status || '暂无限额数据')}</div>`
        }

        const timeTitle = acc.plan
          ? `${acc.plan} · 更新于 ${acc.updatedLabel || '-'}`
          : `更新于 ${acc.updatedLabel || '-'}`

        box.innerHTML = `
          <div class="uqm-acc-head">
            <span class="uqm-acc-email" title="${esc(acc.email)}">${esc(acc.email)}</span>
            ${
              acc.active
                ? '<span class="uqm-acc-badge">当前激活</span>'
                : `<span class="uqm-acc-time" title="${esc(timeTitle)}">${esc(acc.updatedLabel || '-')}</span>`
            }
          </div>
          ${rowsHtml}
        `
        grid.appendChild(box)
      }
      container.appendChild(grid)
    }

    if (showAg && agAccs.length > 0) {
      buildGroup(
        'Antigravity / Gemini 托管账号',
        agAccs,
        ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly'],
        {
          'gemini-5h': 'Gemini · 5h',
          'gemini-weekly': 'Gemini · 周',
          '3p-5h': 'Claude/GPT · 5h',
          '3p-weekly': 'Claude/GPT · 周',
        }
      )
    }

    if (showCx && cxAccs.length > 0) {
      buildGroup(
        'Codex 托管账号',
        cxAccs,
        ['codex-5h', 'codex-weekly'],
        {
          'codex-5h': 'Codex · 5h',
          'codex-weekly': 'Codex · 周',
        }
      )
    }

    if (totalCnt === 0) {
      const msg = agErrors.length > 0
        ? `限额查询返回异常：${agErrors[0].error}`
        : '当前筛选下暂无限额数据'
      container.innerHTML = `<div class="uqm-empty-inline">${esc(msg)}</div>`
    }
  }

  function renderBars(context) {
    lastBarContext = context
    const { byPeriod, periods, hourly } = context
    const crossDay = hourly && currentRange === '24h'
    const title = hourly
      ? (crossDay ? '近 24 小时逐时趋势' : '今日逐时趋势')
      : '每日用量趋势'
    document.getElementById('trendTitle').textContent = title
    document.getElementById('trendDesc').textContent = hourly
      ? '北京时间，含当前小时'
      : '北京时间，按自然日统计'

    const svg = document.getElementById('barSvg')
    const wrap = document.getElementById('barWrap') || svg.parentElement
    const legendEl = document.getElementById('barLegend')
    const cGem = chartColor(0)
    const cCdx = chartColor(1)

    if (currentProvider === 'all') {
      legendEl.style.display = 'flex'
      legendEl.innerHTML = `
        <span class="uqm-dot-item"><span class="uqm-dot" style="background:${cGem}"></span>Gemini / AGY</span>
        <span class="uqm-dot-item"><span class="uqm-dot" style="background:${cCdx}"></span>Codex</span>
      `
    } else {
      legendEl.style.display = 'none'
    }

    const measuredW = wrap ? Math.round(wrap.clientWidth) : 0
    const W = Math.max(260, measuredW || 340)

    if (!periods.length || !byPeriod.size) {
      const emptyH = 120
      svg.style.height = `${emptyH}px`
      svg.setAttribute('viewBox', `0 0 ${W} ${emptyH}`)
      svg.innerHTML = `<text x="${(W / 2).toFixed(1)}" y="64" text-anchor="middle" fill="${cssVar(['--uqm-muted-fg'], '#71717a')}" font-size="12">所选时间范围内暂无用量记录</text>`
      return
    }

    const H = (W < 380 ? 154 : 168) + (crossDay ? 14 : 0)
    const padL = W < 380 ? 36 : 42
    const padR = 6
    const padT = 10
    const padB = crossDay ? 36 : 22
    const plotW = Math.max(80, W - padL - padR)
    const plotH = H - padT - padB
    svg.style.height = `${H}px`
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`)

    function getParts(v) {
      if (!v) return [0, 0]
      if (currentMetric === 'total') return [v.gTot, v.cTot]
      if (currentMetric === 'io') return [v.gIO, v.cIO]
      return [v.gCalls, v.cCalls]
    }

    const parts = periods.map((d) => getParts(byPeriod.get(d)))
    const totals = parts.map(([g, c]) => g + c)
    const maxVal = Math.max(1, ...totals)
    const step = plotW / Math.max(1, periods.length)
    const barW = Math.max(2.5, Math.min(22, step * 0.64))
    const fgMuted = cssVar(['--uqm-muted-fg', '--orca-muted-foreground', '--muted-foreground'], '#71717a')
    const borderCol = cssVar(['--uqm-border', '--orca-border', '--border'], '#e4e4e7')

    let html = ''
    for (let i = 0; i <= 3; i++) {
      const y = padT + plotH * (1 - i / 3)
      const gv = maxVal * (i / 3)
      const label = currentMetric === 'calls' ? Math.round(gv) : fmtTok(gv)
      html += `<line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${borderCol}" stroke-dasharray="${i === 0 ? '0' : '3 3'}" />`
      html += `<text x="${padL - 5}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="${fgMuted}" font-size="9.5">${label}</text>`
    }

    const maxTicks = W < 360 ? 5 : W < 500 ? 6 : 8
    const tickCount = Math.min(maxTicks, periods.length)
    const midnight = crossDay ? periods.findIndex((d) => d.endsWith(' 00')) : -1
    const ticks = new Set()
    for (let i = 0; i < tickCount; i++) {
      const idx = Math.round((i * (periods.length - 1)) / Math.max(1, tickCount - 1))
      const interior = i > 0 && i < tickCount - 1
      ticks.add(interior && Math.abs(idx - midnight) <= 1 ? midnight : idx)
    }
    periods.forEach((d, idx) => {
      const [gv, cv] = parts[idx]
      const tot = gv + cv
      const x = padL + idx * step + (step - barW) / 2
      if (idx === midnight && idx > 0) {
        const boundary = padL + idx * step
        html += `<line x1="${boundary}" x2="${boundary}" y1="${padT}" y2="${H - padB}" stroke="${fgMuted}" stroke-dasharray="3 3" />`
      }
      let rects = ''
      if (tot > 0) {
        const gh = gv > 0 ? Math.max(2, (gv / maxVal) * plotH) : 0
        const ch = cv > 0 ? Math.max(2, (cv / maxVal) * plotH) : 0
        const scale = gh + ch > plotH ? plotH / (gh + ch) : 1
        const ghS = gh * scale
        const chS = ch * scale
        const yBase = padT + plotH
        const rx = barW >= 5 ? 2 : 1
        if (ghS > 0) {
          rects += `<rect x="${x.toFixed(1)}" y="${(yBase - ghS).toFixed(1)}" width="${barW.toFixed(1)}" height="${ghS.toFixed(1)}" rx="${rx}" fill="${cGem}" />`
        }
        if (chS > 0) {
          rects += `<rect x="${x.toFixed(1)}" y="${(yBase - ghS - chS).toFixed(1)}" width="${barW.toFixed(1)}" height="${chS.toFixed(1)}" rx="${rx}" fill="${cCdx}" />`
        }
      }
      html += `<g class="uqm-bar-grp" data-period="${esc(d)}">
        <rect x="${(padL + idx * step).toFixed(1)}" y="${padT}" width="${step.toFixed(1)}" height="${plotH}" fill="transparent" />
        ${rects}
      </g>`
      if (ticks.has(idx)) {
        const tx = Math.min(W - 17, x + barW / 2).toFixed(1)
        const label = hourly ? fmtHour(d, false) : fmtShortDate(d)
        html += `<text x="${tx}" y="${H - padB + 16}" text-anchor="middle" fill="${fgMuted}" font-size="9.5">${esc(label)}</text>`
        if (crossDay) {
          html += `<text x="${tx}" y="${H - 6}" text-anchor="middle" fill="${fgMuted}" font-size="9.5">${esc(d.slice(5, 10))}</text>`
        }
      }
    })

    svg.innerHTML = html

    svg.querySelectorAll('.uqm-bar-grp').forEach((el) => {
      el.addEventListener('mousemove', (ev) => {
        const d = el.getAttribute('data-period')
        const v = byPeriod.get(d)
        const label = hourly ? d + ':00' : d
        if (!v) {
          showTip(ev, `<strong>${esc(label)}</strong><br>无活动`)
          return
        }
        const tot = v.i + v.k + v.o
        let htmlTip = `<strong>${esc(label)}</strong><br>总吞吐：${fmtTok(tot)}（${v.calls.toLocaleString()} 次）`
        if (currentProvider === 'all') {
          htmlTip += `<br>Gemini：${fmtTok(v.gTot)} · Codex：${fmtTok(v.cTot)}`
        }
        htmlTip += `<br>新输入：${fmtTok(v.i)} · 输出：${fmtTok(v.o)}<br>缓存：${fmtTok(v.k)} · 参考价 $${v.p.toFixed(2)}`
        showTip(ev, htmlTip)
      })
      el.addEventListener('mouseleave', hideTip)
    })
  }

  function renderRankList(listId, pillId, mapObj, unit, showSessions, showTag) {
    const arr = Array.from(mapObj.values())
      .map((v) => ({ ...v, tot: v.i + v.k + v.o }))
      .sort((a, b) => b.tot - a.tot)

    document.getElementById(pillId).textContent = `${arr.length} ${unit}`
    const el = document.getElementById(listId)
    el.innerHTML = ''
    if (arr.length === 0) {
      el.innerHTML = '<div class="uqm-empty-inline">暂无数据</div>'
      return
    }

    const grand = arr.reduce((s, x) => s + x.tot, 0) || 1
    const maxItem = arr[0].tot || 1
    const cGem = chartColor(0)
    const cCdx = chartColor(1)

    arr.slice(0, 8).forEach((item, idx) => {
      const pct = ((item.tot / grand) * 100).toFixed(1)
      const barW = Math.max(2, (item.tot / maxItem) * 100)
      let tagHtml = ''
      if (showTag) {
        if (item.srcs && item.srcs.size > 1) tagHtml = '<span class="uqm-src-tag">双端</span>'
        else tagHtml = item.src === 'gemini' ? '<span class="uqm-src-tag">AGY</span>' : '<span class="uqm-src-tag">CX</span>'
      }
      const color = showTag
        ? item.srcs && item.srcs.size > 1
          ? chartColor(3)
          : item.src === 'gemini'
            ? cGem
            : cCdx
        : chartColor(idx)

      const div = document.createElement('div')
      div.className = 'uqm-rank-item'
      const extra = showSessions && item.sess > 0 ? `${item.sess}会话·` : ''
      div.innerHTML = `
        <div class="uqm-rank-top">
          <span class="uqm-rank-name" title="${esc(item.name)}">${tagHtml}<span class="uqm-rank-label">${esc(item.name)}</span></span>
          <span class="uqm-rank-meta"><strong>${fmtTok(item.tot)}</strong> (${pct}%) · ${extra}${item.calls}次</span>
        </div>
        <div class="uqm-rank-track"><div class="uqm-rank-fill" style="width:${barW.toFixed(1)}%;background:${color}"></div></div>
      `
      div.addEventListener('mousemove', (ev) => {
        showTip(
          ev,
          `<strong>${esc(item.name)}</strong><br>总吞吐：${fmtTok(item.tot)} (${pct}%)<br>新输入：${fmtTok(item.i)} · 输出：${fmtTok(item.o)}<br>缓存：${fmtTok(item.k)}<br>调用：${item.calls.toLocaleString()} 次 · 参考价 $${item.p.toFixed(2)}`
        )
      })
      div.addEventListener('mouseleave', hideTip)
      el.appendChild(div)
    })
  }

  function renderHistory(rows, hourly) {
    const crossDay = hourly && currentRange === '24h'
    const timeLabel = hourly ? '时段' : '日期'
    document.getElementById('historyTimeLabel').textContent = timeLabel
    document.getElementById('historySearch').placeholder = `筛选 Bot / 模型 / ${timeLabel}`
    document.getElementById('historyTableWrap').classList.toggle('uqm-cross-day', crossDay)
    const q = historyQuery.trim().toLowerCase()
    const filtered = rows
      .filter((r) => {
        if (!q) return true
        return (
          (hourly ? r.h + ':00' : r.d).toLowerCase().includes(q) ||
          r.b.toLowerCase().includes(q) ||
          r.m.toLowerCase().includes(q) ||
          r.s.toLowerCase().includes(q)
        )
      })
      .sort((a, b) => {
        const timeOrder = hourly ? b.h.localeCompare(a.h) : b.d.localeCompare(a.d)
        if (timeOrder) return timeOrder
        return b.i + b.k + b.o - (a.i + a.k + a.o)
      })

    document.getElementById('historyMeta').textContent = `共 ${filtered.length} 条记录（按${timeLabel}倒序）`
    const listEl = document.getElementById('historyList')
    const tbody = document.getElementById('historyBody')
    listEl.innerHTML = ''
    tbody.innerHTML = ''

    const slice = filtered.slice(0, historyLimit)
    if (slice.length === 0) {
      listEl.innerHTML = '<div class="uqm-empty-inline">无匹配的历史明细</div>'
      tbody.innerHTML = '<tr><td colspan="5" class="uqm-empty-inline">无匹配的历史明细</td></tr>'
    } else {
      for (const r of slice) {
        const tot = r.i + r.k + r.o
        const tag = r.s === 'gemini' ? 'AGY' : 'CX'
        const cachePct = r.i + r.k > 0 ? Math.round((r.k / (r.i + r.k)) * 100) : 0
        const dateStr = hourly ? fmtHour(r.h, crossDay) : fmtShortDate(r.d)
        const costStr = `$${r.p.toFixed(2)}`
        const breakdownTitle = `新入 ${fmtTok(r.i)} · 缓存 ${fmtTok(r.k)} (${cachePct}%) · 输出 ${fmtTok(r.o)} · ${r.c} 次调用`

        // Narrow sidebar view: compact 2-row item
        const item = document.createElement('div')
        item.className = 'uqm-hist-item'
        item.setAttribute('role', 'listitem')
        item.innerHTML = `
          <div class="uqm-hist-row1">
            <div class="uqm-hist-left">
              <span class="uqm-hist-date">${esc(dateStr)}</span>
              <span class="uqm-src-tag">${tag}</span>
              <span class="uqm-hist-bot" title="${esc(r.b)}">${esc(r.b)}</span>
            </div>
            <div class="uqm-hist-right">
              <strong class="uqm-hist-tot">${fmtTok(tot)}</strong>
              <span class="uqm-hist-cost">${costStr}</span>
            </div>
          </div>
          <div class="uqm-hist-row2">
            <span class="uqm-hist-model-compact" title="${esc(r.m)}">${esc(r.m)}</span>
            <span class="uqm-hist-breakdown" title="${esc(breakdownTitle)}">入 ${fmtTok(r.i)} · 出 ${fmtTok(r.o)} · 缓 ${cachePct}% · ${r.c}次</span>
          </div>
        `
        listEl.appendChild(item)

        // Wide view: full multi-column table row
        const tr = document.createElement('tr')
        tr.innerHTML = `
          <td class="uqm-td-date">${esc(dateStr)}</td>
          <td class="uqm-td-owner">
            <div class="uqm-hist-owner" title="${esc(r.b)}"><span class="uqm-src-tag">${tag}</span><span class="uqm-hist-owner-name">${esc(r.b)}</span></div>
            <div class="uqm-hist-model" title="${esc(r.m)}">${esc(r.m)} · ${r.c}次</div>
          </td>
          <td class="num"><strong>${fmtTok(tot)}</strong></td>
          <td class="num" title="${esc(breakdownTitle)}">
            <div>${fmtTok(r.i)} / ${fmtTok(r.o)}</div>
            <div class="uqm-td-sub">缓 ${cachePct}%</div>
          </td>
          <td class="num">${costStr}</td>
        `
        tbody.appendChild(tr)
      }
    }

    const moreWrap = document.getElementById('historyMoreWrap')
    const moreBtn = document.getElementById('historyMoreBtn')
    if (filtered.length > slice.length) {
      moreWrap.classList.remove('uqm-hidden')
      moreBtn.textContent = `展开更多（剩余 ${filtered.length - slice.length} 条）`
    } else {
      moreWrap.classList.add('uqm-hidden')
    }
  }

  function renderDashboard() {
    renderHeaderAndStatus()

    const setupCard = document.getElementById('setupCard')
    const mainEl = document.getElementById('dashboardMain')

    if (!state || !state.snapshot) {
      setupCard.classList.remove('uqm-hidden')
      mainEl.classList.add('uqm-hidden')
      document.getElementById('footerStats').textContent = '等待数据源返回 JSON 快照'
      document.getElementById('footerCacheInfo').textContent = ''
      return
    }

    setupCard.classList.add('uqm-hidden')
    mainEl.classList.remove('uqm-hidden')

    const snapshot = state.snapshot
    const { rows, sessions, periods, hourly, hasSessions, notice } =
      selectUsage(snapshot, currentRange, currentProvider)
    const rangeNotice = document.getElementById('rangeNotice')
    rangeNotice.textContent = notice
    rangeNotice.classList.toggle('uqm-hidden', !notice)

    // 1. Aggregations & Core KPIs
    let sumIn = 0
    let sumCache = 0
    let sumOut = 0
    let sumThink = 0
    let sumCalls = 0
    let sumCost = 0
    let gemTot = 0
    let cdxTot = 0
    let gemCost = 0
    let cdxCost = 0

    const byPeriod = new Map()
    const byModel = new Map()
    const byBot = new Map()

    for (const r of rows) {
      sumIn += r.i
      sumCache += r.k
      sumOut += r.o
      sumThink += r.t
      sumCalls += r.c
      sumCost += r.p
      const rtot = r.i + r.k + r.o
      if (r.s === 'gemini') {
        gemTot += rtot
        gemCost += r.p
      } else {
        cdxTot += rtot
        cdxCost += r.p
      }

      const key = hourly ? r.h : r.d
      if (!byPeriod.has(key)) {
        byPeriod.set(key, {
          calls: 0,
          i: 0,
          k: 0,
          o: 0,
          p: 0,
          gTot: 0,
          cTot: 0,
          gIO: 0,
          cIO: 0,
          gCalls: 0,
          cCalls: 0,
        })
      }
      const bd = byPeriod.get(key)
      bd.calls += r.c
      bd.i += r.i
      bd.k += r.k
      bd.o += r.o
      bd.p += r.p
      if (r.s === 'gemini') {
        bd.gTot += rtot
        bd.gIO += r.i + r.o
        bd.gCalls += r.c
      } else {
        bd.cTot += rtot
        bd.cIO += r.i + r.o
        bd.cCalls += r.c
      }

      const mKey = currentProvider === 'all' ? `${r.s}||${r.m}` : r.m
      if (!byModel.has(mKey)) {
        byModel.set(mKey, { name: r.m, src: r.s, calls: 0, i: 0, k: 0, o: 0, p: 0, sess: 0 })
      }
      const bm = byModel.get(mKey)
      bm.calls += r.c
      bm.i += r.i
      bm.k += r.k
      bm.o += r.o
      bm.p += r.p

      if (!byBot.has(r.b)) {
        byBot.set(r.b, {
          name: r.b,
          src: r.s,
          srcs: new Set(),
          calls: 0,
          i: 0,
          k: 0,
          o: 0,
          p: 0,
          sess: 0,
        })
      }
      const bb = byBot.get(r.b)
      bb.srcs.add(r.s)
      bb.calls += r.c
      bb.i += r.i
      bb.k += r.k
      bb.o += r.o
      bb.p += r.p
    }

    for (const s of sessions) {
      if (byBot.has(s.bot)) byBot.get(s.bot).sess += 1
    }

    const totalTok = sumIn + sumCache + sumOut
    const activeCount = byPeriod.size - Number(byPeriod.has('unknown'))
    const dailyFallback = !hourly && (currentRange === 'today' || currentRange === '24h')
    const activity = dailyFallback ? '' : hourly ? `活跃 ${activeCount} 小时` : `${activeCount} 天活跃`
    const cacheShare = sumIn + sumCache > 0 ? (sumCache / (sumIn + sumCache)) * 100 : 0

    // Core KPIs: Total, Uncached Input, Cache Hit Rate, Reference Cost
    document.getElementById('kpiTotal').textContent = fmtTok(totalTok)
    document.getElementById('kpiTotalSub').textContent =
      `${sumCalls.toLocaleString()} 次调用` + (hasSessions ? ` · ${sessions.length} 会话` : '')

    document.getElementById('kpiUncached').textContent = fmtTok(sumIn)
    document.getElementById('kpiUncachedSub').textContent =
      [`输出 ${fmtTok(sumOut)}`, activity].filter(Boolean).join(' · ')

    document.getElementById('kpiCache').textContent = `${Math.round(cacheShare)}%`
    document.getElementById('kpiCacheSub').textContent = `命中 ${fmtTok(sumCache)} / ${fmtTok(sumIn + sumCache)}`

    document.getElementById('kpiCost').textContent = `$${sumCost.toFixed(2)}`
    document.getElementById('kpiCostSub').textContent =
      currentProvider === 'all'
        ? `AGY $${gemCost.toFixed(2)} · CX $${cdxCost.toFixed(2)}`
        : '订阅制扣额度 · 参考价'

    // Provider split bar
    const splitEl = document.getElementById('splitStrip')
    const cGem = chartColor(0)
    const cCdx = chartColor(1)
    if (currentProvider === 'all') {
      splitEl.classList.remove('uqm-hidden')
      const gPct = totalTok > 0 ? (gemTot / totalTok) * 100 : 0
      const cPct = totalTok > 0 ? (cdxTot / totalTok) * 100 : 0
      document.getElementById('dotGem').style.background = cGem
      document.getElementById('dotCdx').style.background = cCdx
      document.getElementById('splitGemBar').style.background = cGem
      document.getElementById('splitCdxBar').style.background = cCdx
      document.getElementById('splitGemBar').style.width = `${gPct.toFixed(1)}%`
      document.getElementById('splitCdxBar').style.width = `${cPct.toFixed(1)}%`
      document.getElementById('splitGemTxt').textContent = `Gemini ${fmtTok(gemTot)} (${gPct.toFixed(1)}%)`
      document.getElementById('splitCdxTxt').textContent = `Codex ${fmtTok(cdxTot)} (${cPct.toFixed(1)}%)`
    } else {
      splitEl.classList.add('uqm-hidden')
    }

    // 3. Hourly or daily trend
    renderBars({ byPeriod, periods, hourly })

    // 4. Heatmap (42 days)
    const hmMap = new Map()
    for (const r of snapshot.rows || []) {
      if (!matchProv(r.s) || r.d === 'unknown') continue
      if (!hmMap.has(r.d)) hmMap.set(r.d, { calls: 0, i: 0, k: 0, o: 0, gTot: 0, cTot: 0 })
      const b = hmMap.get(r.d)
      const rt = r.i + r.k + r.o
      b.calls += r.c
      b.i += r.i
      b.k += r.k
      b.o += r.o
      if (r.s === 'gemini') b.gTot += rt
      else b.cTot += rt
    }
    const hmDays = []
    for (let offset = -41; offset <= 0; offset++) hmDays.push(addDays(snapshot.today, offset))
    let maxHm = 0
    let bestDay = null
    for (const d of hmDays) {
      const v = hmMap.get(d)
      const tot = v ? v.i + v.k + v.o : 0
      if (tot > maxHm) {
        maxHm = tot
        bestDay = d
      }
    }
    document.getElementById('bestDayPill').textContent = bestDay ? `峰值: ${fmtCnDate(bestDay)}` : '峰值: -'
    document.getElementById('hmStart').textContent = fmtCnDate(hmDays[0])
    document.getElementById('hmEnd').textContent = fmtCnDate(hmDays[hmDays.length - 1])
    const hmGrid = document.getElementById('hmGrid')
    hmGrid.innerHTML = ''
    for (const d of hmDays) {
      const v = hmMap.get(d)
      const tot = v ? v.i + v.k + v.o : 0
      let lvl = 0
      if (tot > 0 && maxHm > 0) {
        const ratio = tot / maxHm
        lvl = ratio > 0.72 ? 4 : ratio > 0.42 ? 3 : ratio > 0.16 ? 2 : 1
      }
      const cell = document.createElement('div')
      cell.className = `uqm-hm-cell hm-${lvl}`
      cell.addEventListener('mousemove', (ev) => {
        if (!v) {
          showTip(ev, `<strong>${esc(d)}</strong><br>无活动`)
        } else {
          showTip(
            ev,
            `<strong>${esc(d)}</strong><br>总吞吐：${fmtTok(tot)}（${v.calls} 次）<br>Gemini：${fmtTok(v.gTot)} · Codex：${fmtTok(v.cTot)}<br>新输入：${fmtTok(v.i)} · 输出：${fmtTok(v.o)}`
          )
        }
      })
      cell.addEventListener('mouseleave', hideTip)
      hmGrid.appendChild(cell)
    }

    // Token Distribution
    document.getElementById('thinkPill').textContent =
      currentProvider === 'codex' ? `${fmtTok(sumThink)} 推理` : `约 ${fmtTok(sumThink)} 推理`
    const pIn = totalTok > 0 ? Math.max((sumIn / totalTok) * 100, sumIn > 0 ? 1.5 : 0) : 0
    const pOut = totalTok > 0 ? Math.max((sumOut / totalTok) * 100, sumOut > 0 ? 1.2 : 0) : 0
    const pCache = totalTok > 0 ? Math.max(0, 100 - pIn - pOut) : 0
    document.getElementById('segIn').style.width = `${pIn}%`
    document.getElementById('segOut').style.width = `${pOut}%`
    document.getElementById('segCache').style.width = `${pCache}%`
    document.getElementById('legIn').textContent = `新输入: ${fmtTok(sumIn)}`
    document.getElementById('legOut').textContent = `输出: ${fmtTok(sumOut)}`
    document.getElementById('legCache').textContent = `缓存: ${fmtTok(sumCache)}`

    // 5. Rankings
    renderRankList('botList', 'botCountPill', byBot, '来源', hasSessions, currentProvider === 'all')
    renderRankList('modelList', 'modelCountPill', byModel, '模型', false, currentProvider === 'all')

    // 5. History Details
    renderHistory(rows, hourly)

    // 6. Account Remaining Quotas (End of Main Content)
    renderAccounts(snapshot)

    // Footer
    const truncNotes = []
    if (snapshot.truncatedSessions) truncNotes.push('会话已精简')
    if (snapshot.truncatedRows) truncNotes.push('历史记录已精简')
    const kb = state.status && state.status.snapshotBytes
      ? `${(state.status.snapshotBytes / 1024).toFixed(1)} KB`
      : ''
    document.getElementById('footerStats').textContent =
      `已统计 ${snapshot.geminiFiles} 个 AGY 日志 + ${snapshot.codexSessions} 个 Codex 会话`
    document.getElementById('footerCacheInfo').textContent =
      [kb ? `快照 ${kb}` : '', ...truncNotes].filter(Boolean).join(' · ')
  }

  async function persistPrefs(patch) {
    if (!orcaApi || !orcaApi.plugin) return
    try {
      const updated = await orcaApi.plugin.request('usage.setPrefs', patch)
      if (state && updated) state.prefs = updated
    } catch {
      // ignore pref save failure
    }
  }

  async function loadState() {
    if (!orcaApi || !orcaApi.plugin || fetchingState) return
    fetchingState = true
    try {
      const next = await orcaApi.plugin.request('usage.getState', {})
      const firstLoad = state === null
      state = next
      if (firstLoad) {
        applyPrefsFromState(next)
      }
      renderDashboard()
    } catch (err) {
      document.getElementById('errorBanner').classList.remove('uqm-hidden')
      document.getElementById('errorTitle').textContent = '无法连接插件后台 Worker'
      document.getElementById('errorMsg').textContent = err && err.message ? err.message : String(err)
      document.getElementById('errorHint').textContent = '请尝试重启插件或点击重试。'
    } finally {
      fetchingState = false
    }
  }

  async function triggerRefresh() {
    if (!orcaApi || !orcaApi.plugin) return
    setLoadingVisual(true)
    try {
      const next = await orcaApi.plugin.request('usage.refresh', { reason: 'panel-button' }, { timeoutMs: 35000 })
      state = next
      renderDashboard()
    } catch (err) {
      setLoadingVisual(false)
      document.getElementById('errorBanner').classList.remove('uqm-hidden')
      document.getElementById('errorTitle').textContent = '刷新请求失败'
      document.getElementById('errorMsg').textContent = err && err.message ? err.message : String(err)
      document.getElementById('errorHint').textContent = '请检查网络连接或 Orca Settings 中的数据源配置。'
    }
  }

  // Bind Controls
  document.getElementById('refreshBtn').addEventListener('click', () => void triggerRefresh())
  document.getElementById('retryBtn').addEventListener('click', () => void triggerRefresh())
  document.getElementById('setupRefreshBtn').addEventListener('click', () => void triggerRefresh())

  document.querySelectorAll('#providerSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentProvider = btn.getAttribute('data-provider') || 'all'
      historyLimit = 12
      syncSegActive('providerSeg', 'data-provider', currentProvider)
      renderDashboard()
      void persistPrefs({ provider: currentProvider })
    })
  })

  document.querySelectorAll('#rangeSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentRange = btn.getAttribute('data-range') || '30'
      historyLimit = 12
      syncSegActive('rangeSeg', 'data-range', currentRange)
      renderDashboard()
      void persistPrefs({ range: currentRange })
    })
  })

  document.querySelectorAll('#metricSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentMetric = btn.getAttribute('data-metric') || 'total'
      syncSegActive('metricSeg', 'data-metric', currentMetric)
      renderDashboard()
      void persistPrefs({ metric: currentMetric })
    })
  })

  document.querySelectorAll('#quotaModeSeg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      currentQuotaMode = btn.getAttribute('data-qmode') || 'rem'
      syncSegActive('quotaModeSeg', 'data-qmode', currentQuotaMode)
      if (state && state.snapshot) renderAccounts(state.snapshot)
      void persistPrefs({ quotaMode: currentQuotaMode })
    })
  })

  document.getElementById('historySearch').addEventListener('input', (ev) => {
    historyQuery = ev.target.value || ''
    historyLimit = 12
    renderDashboard()
  })

  document.getElementById('historyMoreBtn').addEventListener('click', () => {
    historyLimit += 24
    renderDashboard()
  })

  document.getElementById('httpTokenForm').addEventListener('submit', async (ev) => {
    ev.preventDefault()
    const input = document.getElementById('httpTokenInput')
    const fb = document.getElementById('httpTokenFeedback')
    const token = input.value.trim()
    if (!token) {
      fb.textContent = '请输入 Bearer Token，或点击「清除」移除现有密钥。'
      return
    }
    try {
      const res = await orcaApi.plugin.request('usage.setHttpToken', { token })
      input.value = ''
      if (res.error) {
        fb.textContent = `保存失败：${res.error}`
      } else {
        fb.textContent = '已加密存入系统密钥链，不会在日志或界面中回显。'
        await loadState()
      }
    } catch (err) {
      fb.textContent = `保存失败：${err && err.message ? err.message : String(err)}`
    }
  })

  document.getElementById('httpTokenClearBtn').addEventListener('click', async () => {
    const input = document.getElementById('httpTokenInput')
    const fb = document.getElementById('httpTokenFeedback')
    input.value = ''
    try {
      await orcaApi.plugin.request('usage.setHttpToken', { token: '' })
      fb.textContent = '已从系统密钥链移除 HTTP Bearer Token。'
      await loadState()
    } catch (err) {
      fb.textContent = `清除失败：${err && err.message ? err.message : String(err)}`
    }
  })

  // Listen to lightweight worker notifications & theme changes
  if (orcaApi && orcaApi.plugin && typeof orcaApi.plugin.on === 'function') {
    orcaApi.plugin.on('usage.updated', (event) => {
      if (!event) return
      setLoadingVisual(Boolean(event.loading))
      if (state && state.status) {
        state.status.loading = Boolean(event.loading)
        state.status.sourceLabel = event.sourceLabel || state.status.sourceLabel
        state.status.lastError = event.lastError
        state.status.lastErrorHint = event.lastErrorHint
      }
      if (event.needsRefetch) {
        void loadState()
      } else {
        renderHeaderAndStatus()
      }
    })
  }

  if (orcaApi && typeof orcaApi.on === 'function') {
    orcaApi.on('theme', () => {
      // Re-render SVG colors using the newly injected theme tokens
      renderDashboard()
    })
  }

  // Re-render inline SVG bar chart cleanly on sidebar resize
  if (typeof ResizeObserver === 'function') {
    const barWrap = document.getElementById('barWrap')
    let resizeRaf = 0
    if (barWrap) {
      const ro = new ResizeObserver(() => {
        if (!lastBarContext) return
        if (resizeRaf) cancelAnimationFrame(resizeRaf)
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0
          if (lastBarContext) {
            renderBars(lastBarContext)
          }
        })
      })
      ro.observe(barWrap)
    }
  }

  // Initial instant paint from persisted cache
  void loadState()
})()
