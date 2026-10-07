// Dashboard. Money arrives in ticks ($1 = 10000); probabilities as 0..1.
(function () {
  'use strict';

  const CSRF = document.querySelector('meta[name="csrf"]')?.content || '';
  const TICKS = 10000;
  const $ = (sel, root = document) => root.querySelector(sel);

  // --- helpers ---------------------------------------------------------------------------------

  async function api(path) {
    const res = await fetch('/api' + path, { headers: { 'X-CSRF-Token': CSRF } });
    if (res.status === 401) {
      location.replace('/');
      throw new Error('login required');
    }
    if (!res.ok) throw new Error(path + ': HTTP ' + res.status);
    return res.json();
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function money(ticks, signed) {
    if (ticks === null || ticks === undefined) return '–';
    const sign = ticks < 0 ? '−' : signed && ticks > 0 ? '+' : '';
    const abs = Math.abs(ticks);
    return sign + '$' + (abs / TICKS).toFixed(abs % 100 === 0 ? 2 : 4);
  }

  function pct(p, digits = 0) {
    return p === null || p === undefined ? '–' : (p * 100).toFixed(digits) + '%';
  }

  function pts(n) {
    return n === null || n === undefined ? '–' : (n >= 0 ? '+' : '−') + Math.abs(n).toFixed(1) + ' pts';
  }

  function when(iso) {
    if (!iso) return '–';
    const d = new Date(iso);
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function cls(n) {
    return n > 0 ? 'good' : n < 0 ? 'bad' : '';
  }

  function tile(label, value, extraClass = '') {
    return '<div class="tile"><div class="label">' + esc(label) + '</div><div class="value ' + extraClass + '">' + value + '</div></div>';
  }

  function kv(k, v) {
    return '<div class="kv"><div class="k">' + esc(k) + '</div><div class="v">' + v + '</div></div>';
  }

  // --- tabs ------------------------------------------------------------------------------------

  const loaded = {};
  function showTab(name) {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.tab-panel').forEach((p) => (p.hidden = p.id !== 'tab-' + name));
    if (!loaded[name]) {
      loaded[name] = true;
      if (name === 'analytics') loadAnalytics().catch(showError);
      if (name === 'runs') loadRuns().catch(showError);
    }
  }
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));

  function showError(err) {
    $('#run-status').innerHTML = '<span class="bad">' + esc(err.message || err) + '</span>';
  }

  // --- summary, bankroll, position ---------------------------------------------------------------

  async function loadSummary() {
    const s = await api('/summary');
    const exp = s.experiment;
    const badge = $('#mode-badge');
    badge.textContent = s.mode === 'LIVE' ? s.modeLabel : 'PAPER · fake money';
    badge.className = 'badge ' + (s.modeLabel === 'LIVE · REAL MONEY' ? 'live' : s.mode === 'LIVE' ? 'demo' : 'paper');
    const banner = $('#pause-banner');
    banner.hidden = !s.pause.paused;
    if (s.pause.paused) banner.textContent = 'TRADING PAUSED since ' + when(s.pause.at) + ': ' + s.pause.reason;
    const tiles = [
      tile('Current bankroll', money(s.balance)),
      tile('Starting bankroll', money(s.startingBankroll)),
      tile('Total P/L', money(s.pnl, true), cls(s.pnl)),
      tile('Bet tier', money(s.tier.tierBet)),
      tile('Next tier at', money(s.tier.nextThreshold)),
      tile('Experiment', exp ? 'Day ' + exp.day : 'Not started'),
    ];
    if (s.mode === 'LIVE') {
      const r = s.reconcile;
      tiles.push(tile('Kalshi cash', r ? money(r.kalshiBalance) : '–'));
      tiles.push(tile('Last reconciliation', r ? (r.ok ? 'OK' : 'MISMATCH') + '<div class="small muted">' + when(r.at) + '</div>' : 'never', r && !r.ok ? 'bad' : ''));
    }
    $('#bankroll-tiles').innerHTML = tiles.join('');
    if (exp?.stopped_at) {
      $('#bankroll-tiles').insertAdjacentHTML('afterend', '<p class="warn">Not trading: ' + esc(exp.stop_reason) + '. News, markets and predictions still run every day.</p>');
    }

    const r = s.lastRun;
    $('#run-status').innerHTML = s.runInProgress
      ? '<span class="warn">Daily run in progress…</span>'
      : r
        ? 'Last run ' + esc(r.run_id) + (r.dry_run ? ' (dry)' : '') + ': <strong>' + esc(r.decision || r.status) + '</strong>' +
          (r.decision_reason ? ' — ' + esc(r.decision_reason) : '')
        : 'No runs yet';

    if (!s.positions.length) {
      $('#position-body').innerHTML = '<div class="empty">NO POSITION</div>';
    } else {
      $('#position-body').innerHTML = s.positions.map((p) => {
        const snap = p.latestSnapshot;
        const current = snap ? (p.direction === 'YES' ? snap.yes_bid : snap.no_bid) : null;
        return '<div class="position"><p><a href="#" data-ticker="' + esc(p.ticker) + '">' + esc(p.market_question) + '</a> <span class="ticker">' + esc(p.ticker) + '</span></p>' +
          '<div class="position-grid">' +
          kv('Direction', '<strong>' + esc(p.direction) + '</strong>') +
          kv('Entry price', money(p.contract_price)) +
          kv('Contracts', p.contracts) +
          kv('Bet amount', money(p.cost + p.estimated_fees) + ' <span class="muted small">(fee ' + money(p.estimated_fees) + ')</span>') +
          kv('Model probability', pct(p.model_probability, 1)) +
          kv('Market probability', pct(p.market_probability, 1)) +
          kv('Expected edge', pts(p.probability_edge_pts) + ' · EV ' + money(p.expected_value, true)) +
          kv('Resolution time', when(p.expected_resolution_at || p.close_time)) +
          kv('Current status', esc(p.status) + (p.stale ? ' <span class="warn">(stale)</span>' : '') +
            (current ? ' · bid now ' + money(current) : '')) +
          '</div></div>';
      }).join('');
    }
  }

  async function loadBankrollChart() {
    const h = await api('/bankroll/history');
    const tx = h.transactions;
    const el = $('#bankroll-chart');
    if (!tx.length) {
      el.innerHTML = '<p class="muted">No bankroll history yet. It starts with the first daily run.</p>';
      return;
    }
    const pts = tx.map((t) => ({ t: Date.parse(t.at), v: t.balance_after }));
    pts.push({ t: Date.now(), v: pts[pts.length - 1].v });
    const W = 900, H = 260, L = 56, R = 12, T = 12, B = 28;
    const t0 = pts[0].t, t1 = Math.max(pts[pts.length - 1].t, t0 + 3600000);
    const start = tx[0].balance_after;
    const vmax = Math.max(...pts.map((p) => p.v), start) * 1.1;
    const x = (t) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
    const y = (v) => T + (1 - v / vmax) * (H - T - B);
    // Step line: the balance holds until the next transaction.
    let d = 'M' + x(pts[0].t) + ',' + y(pts[0].v);
    for (let i = 1; i < pts.length; i++) d += 'H' + x(pts[i].t) + 'V' + y(pts[i].v);
    const area = d + 'V' + y(0) + 'H' + x(pts[0].t) + 'Z';
    const ticks = [0, vmax / 2, vmax].map((v) =>
      '<line class="gridline" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v) + '" y2="' + y(v) + '"/>' +
      '<text x="' + (L - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end">' + money(Math.round(v / 100) * 100) + '</text>');
    const dates = [t0, (t0 + t1) / 2, t1].map((t, i) =>
      '<text x="' + x(t) + '" y="' + (H - 8) + '" text-anchor="' + ['start', 'middle', 'end'][i] + '">' +
      new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + '</text>');
    const balanceAt = (t) => {
      let v = pts[0].v;
      for (const p of pts) if (p.t <= t) v = p.v;
      return v;
    };
    const markers = h.trades.map((tr) => {
      const t = Date.parse(tr.opened_at);
      return '<circle class="marker ' + esc(tr.status) + '" r="4" cx="' + x(t) + '" cy="' + y(balanceAt(t)) + '">' +
        '<title>#' + tr.id + ' ' + esc(tr.direction + ' ' + tr.ticker) + ' (' + esc(tr.status) + ')</title></circle>';
    });
    el.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Fake bankroll over time">' +
      ticks.join('') + dates.join('') +
      '<line class="start" x1="' + L + '" x2="' + (W - R) + '" y1="' + y(start) + '" y2="' + y(start) + '"/>' +
      '<path class="area" d="' + area + '"/><path class="line" d="' + d + '"/>' + markers.join('') + '</svg>';
  }

  // --- markets ------------------------------------------------------------------------------------

  let marketRows = [];
  let sortKey = 'rank';
  let sortAsc = true;
  let showAll = false;
  const MAX_ROWS = 50;

  async function loadMarkets() {
    const c = await api('/candidates?run=latest');
    marketRows = c.candidates;
    $('#markets-run').textContent = c.run ? 'Run ' + c.run.run_id + (c.run.dry_run ? ' (dry run)' : '') : '';
    const ineligible = c.ineligible.reduce((s, r) => s + r.n, 0);
    const unanalyzed = c.unanalyzed.reduce((s, r) => s + r.n, 0);
    $('#markets-summary').textContent = c.run
      ? marketRows.length + ' analyzed · ' + ineligible + ' ineligible (' +
        c.ineligible.slice(0, 3).map((r) => r.n + ' ' + r.reason).join(', ') + ')' +
        (unanalyzed ? ' · ' + unanalyzed + ' not analyzed' : '') + '. Green bar = passes the trade thresholds.'
      : 'No runs yet.';
    renderMarkets();
  }

  function renderMarkets() {
    const rows = [...marketRows].sort((a, b) => {
      let va = a[sortKey], vb = b[sortKey];
      if (va === null || va === undefined) return 1;
      if (vb === null || vb === undefined) return -1;
      if (sortKey === 'edge_pts') { va = Math.abs(va); vb = Math.abs(vb); }
      const r = typeof va === 'string' ? va.localeCompare(vb) : va - vb;
      return sortAsc ? r : -r;
    });
    const shown = showAll ? rows : rows.slice(0, MAX_ROWS);
    $('#markets-table tbody').innerHTML = shown.map((m) =>
      '<tr class="clickable' + (m.qualifies ? ' qualifies' : '') + '" data-ticker="' + esc(m.ticker) + '">' +
      '<td class="num">' + (m.rank ?? '–') + '</td>' +
      '<td class="market-cell">' + esc(m.title) + (m.yes_sub_title && !String(m.title).includes(m.yes_sub_title) ? ' <span class="muted">— ' + esc(m.yes_sub_title) + '</span>' : '') +
        '<div class="ticker">' + esc(m.ticker) + (m.qualify_reason ? ' · ' + esc(m.qualify_reason) : '') + (m.ineligible_reason ? ' · ' + esc(m.ineligible_reason) : '') + '</div></td>' +
      '<td>' + when(m.close_time) + '</td>' +
      '<td class="num">' + pct(m.market_probability) + '</td>' +
      '<td class="num">' + pct(m.model_probability) + '</td>' +
      '<td class="num ' + cls(m.edge_pts) + '">' + pts(m.edge_pts) + '</td>' +
      '<td class="num ' + cls(m.ev) + '">' + money(m.ev, true) + (m.ev_per_dollar !== null ? '<div class="small muted">' + (m.ev_per_dollar * 100).toFixed(0) + '% /$</div>' : '') + '</td>' +
      '<td class="num">' + money(m.entry_price) + '</td>' +
      '<td>' + esc(m.direction ?? '–') + '</td></tr>').join('') ||
      '<tr><td colspan="9" class="muted">No analyzed markets.</td></tr>';
    const more = $('#markets-more');
    more.hidden = rows.length <= MAX_ROWS;
    more.textContent = showAll ? 'Show top ' + MAX_ROWS : 'Show all ' + rows.length;
    document.querySelectorAll('#markets-table th[data-sort]').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.sort === sortKey);
      th.classList.toggle('asc', th.dataset.sort === sortKey && sortAsc);
    });
  }

  document.querySelectorAll('#markets-table th[data-sort]').forEach((th) => th.addEventListener('click', () => {
    const k = th.dataset.sort;
    if (k === sortKey) sortAsc = !sortAsc;
    else { sortKey = k; sortAsc = k === 'rank' || k === 'title' || k === 'close_time'; }
    renderMarkets();
  }));
  $('#markets-more').addEventListener('click', () => { showAll = !showAll; renderMarkets(); });

  // --- market detail dialog ----------------------------------------------------------------------

  async function openMarket(ticker) {
    const d = await api('/markets/' + encodeURIComponent(ticker));
    const m = d.market;
    const p = d.predictions[0];
    const c = d.candidates[0];
    const snaps = d.snapshots;
    const last = snaps[snaps.length - 1];
    $('#detail-body').innerHTML =
      '<h2>' + esc(m.title) + '</h2>' +
      '<div class="ticker">' + esc(m.ticker) + ' · ' + esc(m.category || '') + ' · ' + esc(m.event_title || '') + '</div>' +
      (m.yes_sub_title ? '<p>YES means: ' + esc(m.yes_sub_title) + '</p>' : '') +
      '<div class="detail-section position-grid">' +
      kv('Closes', when(m.close_time)) +
      kv('Expected resolution', when(m.expected_expiration_time)) +
      kv('Current pricing', last ? 'YES ' + money(last.yes_bid) + ' / ' + money(last.yes_ask) + ' · NO ask ' + money(last.no_ask) : '–') +
      kv('Market probability', pct(c?.market_probability, 1)) +
      kv('AI probability', pct(p?.model_probability, 1) + (p ? ' (confidence ' + pct(p.confidence) + ')' : '')) +
      kv('Difference', pts(c?.edge_pts)) +
      kv('Best position', c?.direction ? esc(c.direction) + ' ' + c.contracts + ' @ ' + money(c.entry_price) + ' + fee ' + money(c.fee) : '–') +
      kv('Expected value', c ? money(c.ev, true) : '–') +
      kv('Result', d.result ? esc(d.result.result) : 'unresolved') +
      '</div>' +
      (p ? '<div class="detail-section"><h3>Model reasoning (' + esc(p.provider + '/' + p.model + ', ' + p.prompt_version) + ')</h3><div class="reasoning">' + esc(p.reasoning) + '</div></div>' : '') +
      '<div class="detail-section"><h3>Relevant articles</h3>' +
      (d.articles.length ? '<ul class="news">' + d.articles.map((a) =>
        '<li><a class="title" href="' + esc(a.url) + '" target="_blank" rel="noopener">' + esc(a.title) + '</a>' +
        '<div class="meta">' + esc(a.source) + ' · ' + when(a.published_at) + '</div><div class="summary">' + esc(a.summary || '') + '</div></li>').join('') + '</ul>'
        : '<p class="muted">None cited.</p>') + '</div>' +
      '<div class="detail-section"><h3>Rules</h3><p class="small">' + esc(m.rules_primary || '') + '</p></div>' +
      '<div class="detail-section"><h3>Snapshots</h3><div class="table-wrap"><table class="data"><thead><tr><th>Time</th><th class="num">YES bid</th><th class="num">YES ask</th><th class="num">Last</th><th class="num">24h vol</th></tr></thead><tbody>' +
      snaps.slice(-30).reverse().map((s) => '<tr><td>' + when(s.taken_at) + '</td><td class="num">' + money(s.yes_bid) + '</td><td class="num">' + money(s.yes_ask) +
        '</td><td class="num">' + money(s.last_price) + '</td><td class="num">' + Math.round(s.volume_24h ?? 0) + '</td></tr>').join('') +
      '</tbody></table></div></div>';
    $('#detail').showModal();
  }

  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-ticker]');
    if (!el) return;
    e.preventDefault();
    openMarket(el.dataset.ticker).catch(showError);
  });

  // --- news ---------------------------------------------------------------------------------------

  async function loadNews() {
    const items = await api('/news');
    $('#news-count').textContent = items.length + ' articles in the last 24h';
    $('#news-list').innerHTML = items.map((a) =>
      '<li><a class="title" href="' + esc(a.url) + '" target="_blank" rel="noopener">' + esc(a.title) + '</a>' +
      '<div class="meta">' + when(a.published_at || a.ingested_at) + ' · ' + esc(a.source) +
      (a.provider ? ' · ' + esc(a.provider + '/' + a.model) : '') + '</div>' +
      '<div><span class="status-chip good">✓ ingested</span>' +
      (a.summary ? '<span class="status-chip good">✓ summarized</span>' : '<span class="status-chip warn">… not summarized</span>') + '</div>' +
      (a.summary ? '<div class="summary">' + esc(a.summary) + '</div>' : '') + '</li>').join('') ||
      '<li class="muted">No articles yet.</li>';
  }

  // --- trades -------------------------------------------------------------------------------------

  async function loadTrades() {
    const trades = await api('/trades');
    $('#trades-table tbody').innerHTML = trades.map((t) =>
      '<tr class="clickable" id="trade-' + t.id + '" data-ticker="' + esc(t.ticker) + '">' +
      '<td>' + when(t.opened_at) + '</td>' +
      '<td class="market-cell">' + esc(t.market_question) + '<div class="ticker">' + esc(t.ticker) + '</div></td>' +
      '<td>' + esc(t.direction) + '</td>' +
      '<td class="num">' + money(t.contract_price) + ' × ' + t.contracts + '</td>' +
      '<td class="num">' + pct(t.model_probability) + '</td>' +
      '<td class="num">' + pct(t.market_probability) + '</td>' +
      '<td class="num">' + pts(t.probability_edge_pts) + '</td>' +
      '<td class="num">' + money(t.cost + t.estimated_fees) + '</td>' +
      '<td>' + esc(t.status) + (t.stale ? ' <span class="warn">stale</span>' : '') + '</td>' +
      '<td class="num ' + cls(t.actual_pnl) + '">' + (t.actual_pnl === null ? '–' : money(t.actual_pnl, true)) + '</td></tr>').join('') ||
      '<tr><td colspan="10" class="muted">No trades yet.</td></tr>';
  }

  // --- analytics ------------------------------------------------------------------------------------

  function groupTable(title, rows) {
    return '<div><h3>' + esc(title) + '</h3><div class="table-wrap"><table class="data"><thead><tr><th></th><th class="num">Trades</th>' +
      '<th class="num">Win rate</th><th class="num">P/L</th><th class="num">ROI</th></tr></thead><tbody>' +
      (rows.map((g) => '<tr><td>' + esc(g.key) + '</td><td class="num">' + g.trades + '</td><td class="num">' + pct(g.wins / g.trades) +
        '</td><td class="num ' + cls(g.pnl) + '">' + money(g.pnl, true) + '</td><td class="num">' + (g.staked ? pct(g.pnl / g.staked, 1) : '–') + '</td></tr>').join('') ||
        '<tr><td colspan="5" class="muted">No settled trades.</td></tr>') + '</tbody></table></div></div>';
  }

  async function loadAnalytics() {
    const a = await api('/analytics');
    const t = a.trades;
    $('#analytics-tiles').innerHTML = [
      tile('Total trades', t.total + (t.open ? ' (' + t.open + ' open)' : '')),
      tile('No-trade days', a.noTradeDays + ' / ' + a.runDays),
      tile('Wins / losses', t.wins + ' / ' + t.losses),
      tile('Win rate', pct(t.winRate)),
      tile('Total P/L', money(t.totalPnl, true), cls(t.totalPnl)),
      tile('ROI', t.roi === null ? '–' : pct(t.roi, 1), cls(t.roi)),
      tile('Avg probability edge', t.avgEdgePts === null ? '–' : t.avgEdgePts.toFixed(1) + ' pts'),
      tile('Avg realized P/L', t.avgPnl === null ? '–' : money(Math.round(t.avgPnl), true)),
    ].join('');

    const c = a.calibration;
    $('#calibration-note').textContent = c.n
      ? c.n + ' resolved predictions (every analyzed market, not just trades). Brier score (lower is better): AI ' +
        c.aiBrier.toFixed(4) + ' vs market ' + c.marketBrier.toFixed(4) + '. A win rate alone does not show an edge; calibration and Brier do.'
      : 'No resolved predictions yet. Results are recorded as markets settle.';
    const buckets = new Map();
    for (const b of c.ai) buckets.set(b.bucket, { ai: b });
    for (const b of c.market) buckets.set(b.bucket, { ...(buckets.get(b.bucket) || {}), market: b });
    $('#calibration-table').innerHTML = '<thead><tr><th>Predicted</th><th class="num">AI n</th><th class="num">AI avg</th><th class="num">Actual YES</th>' +
      '<th class="num">Market n</th><th class="num">Market avg</th><th class="num">Actual YES</th></tr></thead><tbody>' +
      [...buckets.entries()].sort((x, y) => parseInt(x[0]) - parseInt(y[0])).map(([k, v]) =>
        '<tr><td>' + esc(k) + '</td><td class="num">' + (v.ai?.n ?? 0) + '</td><td class="num">' + pct(v.ai?.avgPredicted, 1) + '</td><td class="num">' + pct(v.ai?.actualRate, 1) +
        '</td><td class="num">' + (v.market?.n ?? 0) + '</td><td class="num">' + pct(v.market?.avgPredicted, 1) + '</td><td class="num">' + pct(v.market?.actualRate, 1) + '</td></tr>').join('') +
      '</tbody>';
    const brierRows = (label, rows) => rows.map((r) => '<tr><td>' + esc(label) + '</td><td>' + esc(r.key) + '</td><td class="num">' + r.n +
      '</td><td class="num">' + (r.aiBrier?.toFixed(4) ?? '–') + '</td><td class="num">' + (r.marketBrier?.toFixed(4) ?? '–') + '</td></tr>').join('');
    $('#brier-table').innerHTML = '<thead><tr><th>By</th><th></th><th class="num">n</th><th class="num">AI Brier</th><th class="num">Market Brier</th></tr></thead><tbody>' +
      brierRows('Model', c.byModel) + brierRows('Category', c.byCategory) + brierRows('Horizon', c.byHorizon) + '</tbody>';

    $('#breakdowns').innerHTML =
      groupTable('By market probability', a.pnlByMarketProbability) +
      groupTable('By resolution horizon', a.pnlByHorizon) +
      groupTable('By category', a.pnlByCategory) +
      groupTable('By model/provider', a.pnlByModel) +
      groupTable('By news source cited', a.pnlBySource);
  }

  // --- runs -----------------------------------------------------------------------------------------

  async function loadRuns() {
    const runs = await api('/runs');
    $('#runs-table tbody').innerHTML = runs.map((r) =>
      '<tr class="clickable" data-run="' + esc(r.run_id) + '"><td class="mono">' + esc(r.run_id) + (r.dry_run ? ' <span class="muted">dry</span>' : '') +
      '<div class="small muted">' + when(r.started_at) + '</div></td><td class="' + (r.status === 'failed' ? 'bad' : '') + '">' + esc(r.status) +
      '</td><td>' + esc(r.decision || '') + '</td><td>' + esc(r.decision_reason || '') + '</td><td class="num">' +
      (r.estimated_cost_usd === null ? '–' : '$' + r.estimated_cost_usd.toFixed(4)) + '</td></tr>').join('') ||
      '<tr><td colspan="5" class="muted">No runs yet.</td></tr>';
  }

  $('#runs-table').addEventListener('click', async (e) => {
    const tr = e.target.closest('[data-run]');
    if (!tr) return;
    e.stopPropagation();
    const r = await api('/runs/' + encodeURIComponent(tr.dataset.run));
    $('#run-log-title').textContent = 'Run log ' + r.run_id;
    $('#run-log').textContent = r.log || '(no log)';
    $('#run-log-card').hidden = false;
    $('#run-log-card').scrollIntoView({ behavior: 'smooth' });
  });

  // --- AI cost --------------------------------------------------------------------------------------

  const ROLE_NAMES = { summary: 'Summaries', prediction: 'Predictions', explanation: 'Explanations', prewarm: 'Cache prewarm' };

  function usd(n) {
    return n === null || n === undefined ? '–' : '$' + n.toFixed(n < 1 ? 4 : 2);
  }

  async function loadAiCost() {
    const c = await api('/ai-cost');
    $('#ai-cost-tiles').innerHTML = [
      tile('Total', usd(c.total.usd) + '<div class="small muted">' + c.total.calls.toLocaleString() + ' calls</div>'),
      tile('Last run', c.lastRun ? usd(c.lastRun.usd) + '<div class="small muted">' + esc(c.lastRun.runId) + '</div>' : '–'),
      tile('Last 7 days', usd(c.last7Days.usd)),
      tile('Average per run', usd(c.perRun)),
      ...c.byRole.map((r) => tile(ROLE_NAMES[r.role] || r.role, usd(r.usd) + '<div class="small muted">' + r.calls.toLocaleString() + ' calls</div>')),
    ].join('');
    $('#ai-cost-note').textContent = 'Estimated from token counts and the pricing in config.json.' +
      (c.total.unpriced ? ' ' + c.total.unpriced + ' call(s) have no cost (failed before usage came back, or the model has no pricing entry).' : '');
  }

  // --- boot -----------------------------------------------------------------------------------------

  async function refresh() {
    await Promise.all([loadSummary(), loadAiCost(), loadBankrollChart(), loadMarkets(), loadNews(), loadTrades()]);
    if (location.hash.startsWith('#trade-')) document.getElementById(location.hash.slice(1))?.scrollIntoView();
  }
  refresh().catch(showError);
  setInterval(() => loadSummary().catch(showError), 60000);
})();
