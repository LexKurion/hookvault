export function renderDashboardHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>HookVault — LexKurion Webhook Gateway</title>
  <style>
    :root {
      --bg: #0b0f17;
      --panel: #131a27;
      --border: #253147;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --accent: #38bdf8;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: var(--bg); color: var(--text); padding: 24px;
    }
    .wrap { max-width: 1120px; margin: 0 auto; }
    header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
    h1 { font-size: 20px; margin: 0; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
    .stats { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 20px; }
    .card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
    .card .label { font-size: 12px; color: var(--muted); }
    .card .val { font-size: 24px; font-weight: 700; margin-top: 6px; }
    .controls { display: flex; gap: 10px; align-items: center; margin-bottom: 14px; }
    button, select {
      background: var(--panel); color: var(--text); border: 1px solid var(--border);
      padding: 8px 12px; border-radius: 8px; cursor: pointer; font-size: 13px;
    }
    button.primary { background: var(--accent); color: #05101c; border: none; font-weight: 600; }
    button:hover { opacity: 0.9; }
    table { width: 100%; border-collapse: collapse; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
    th, td { padding: 10px 12px; border-bottom: 1px solid var(--border); text-align: left; font-size: 13px; }
    th { color: var(--muted); font-weight: 600; }
    .badge { padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; text-transform: uppercase; }
    .delivered { background: rgba(34,197,94,.18); color: var(--ok); }
    .dead_letter { background: rgba(239,68,68,.18); color: var(--err); }
    .retrying, .pending { background: rgba(245,158,11,.18); color: var(--warn); }
    pre {
      background: #080b12; border: 1px solid var(--border); padding: 12px; border-radius: 8px;
      overflow-x: auto; font-size: 12px; max-height: 260px;
    }
    .detail { margin-top: 16px; display: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>HookVault</h1>
        <div class="sub">Self-hosted webhook gateway &amp; replay queue by LexKurion</div>
      </div>
      <div class="controls" style="margin:0;">
        <input id="tokenInput" type="password" placeholder="Admin token" aria-label="Admin token" autocomplete="off">
        <button id="refreshBtn" type="button">Refresh</button>
        <button id="replayDlqBtn" class="primary" type="button">Replay All DLQ</button>
      </div>
    </header>

    <div class="sub" id="notice" role="alert"></div>

    <div class="stats" id="stats"></div>

    <div class="controls">
      <select id="statusFilter">
        <option value="">All statuses</option>
        <option value="delivered">Delivered</option>
        <option value="retrying">Retrying</option>
        <option value="pending">Pending</option>
        <option value="dead_letter">Dead Letter</option>
      </select>
    </div>

    <table>
      <thead>
        <tr><th>Event ID</th><th>Source</th><th>Status</th><th>Attempts</th><th>Last HTTP</th><th>Actions</th></tr>
      </thead>
      <tbody id="rows"></tbody>
    </table>

    <div class="card detail" id="detailPanel">
      <h3 style="margin-top:0;font-size:15px;">Event Detail</h3>
      <pre id="detailPre"></pre>
    </div>
  </div>

  <script>
    const statsEl = document.getElementById('stats');
    const rowsEl = document.getElementById('rows');
    const statusFilter = document.getElementById('statusFilter');
    const detailPanel = document.getElementById('detailPanel');
    const detailPre = document.getElementById('detailPre');

    const tokenInput = document.getElementById('tokenInput');
    const noticeEl = document.getElementById('notice');
    try { tokenInput.value = sessionStorage.getItem('hookvault-token') || ''; } catch {}

    async function api(path, options) {
      const headers = tokenInput.value ? { authorization: 'Bearer ' + tokenInput.value } : {};
      const res = await fetch(path, { ...options, headers });
      const data = await res.json();
      noticeEl.textContent = res.ok ? '' : String(data.error || 'Request failed')
        + (res.status === 401 ? '. Enter the adminToken from your config, then press Refresh.' : '');
      if (!res.ok) throw new Error(noticeEl.textContent);
      return data;
    }

    const ALLOWED_STATUS = new Set(['delivered', 'dead_letter', 'retrying', 'pending']);

    function renderStats(s) {
      statsEl.replaceChildren();
      const items = [
        ['Total', s.total],
        ['Delivered', s.delivered],
        ['Retrying', s.retrying],
        ['Pending', s.pending],
        ['Dead Letter', s.deadLetter],
      ];
      for (const [labelText, valText] of items) {
        const card = document.createElement('div');
        card.className = 'card';
        const label = document.createElement('div');
        label.className = 'label';
        label.textContent = String(labelText);
        const val = document.createElement('div');
        val.className = 'val';
        val.textContent = String(valText ?? 0);
        card.appendChild(label);
        card.appendChild(val);
        statsEl.appendChild(card);
      }
    }

    function renderRows(events) {
      rowsEl.replaceChildren();
      if (!events || events.length === 0) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.colSpan = 6;
        td.style.color = 'var(--muted)';
        td.textContent = 'No events recorded yet.';
        tr.appendChild(td);
        rowsEl.appendChild(tr);
        return;
      }

      for (const e of events) {
        const tr = document.createElement('tr');

        const tdId = document.createElement('td');
        const codeId = document.createElement('code');
        codeId.textContent = String(e.id ?? '').slice(0, 8);
        tdId.appendChild(codeId);

        const tdSource = document.createElement('td');
        tdSource.textContent = String(e.source ?? '');

        const tdStatus = document.createElement('td');
        const badge = document.createElement('span');
        const statusStr = String(e.status ?? '');
        badge.className = 'badge ' + (ALLOWED_STATUS.has(statusStr) ? statusStr : 'pending');
        badge.textContent = statusStr;
        tdStatus.appendChild(badge);

        const tdAttempts = document.createElement('td');
        tdAttempts.textContent = String(e.attempts ?? 0) + '/' + String(e.maxAttempts ?? 0);

        const tdHttp = document.createElement('td');
        tdHttp.textContent = e.lastStatusCode != null ? String(e.lastStatusCode) : '-';

        const tdActions = document.createElement('td');
        const inspectBtn = document.createElement('button');
        inspectBtn.type = 'button';
        inspectBtn.textContent = 'Inspect';
        inspectBtn.addEventListener('click', () => inspectEvent(String(e.id)));

        const replayBtn = document.createElement('button');
        replayBtn.type = 'button';
        replayBtn.textContent = 'Replay';
        replayBtn.addEventListener('click', () => replayOne(String(e.id)));

        tdActions.appendChild(inspectBtn);
        tdActions.appendChild(document.createTextNode(' '));
        tdActions.appendChild(replayBtn);

        tr.appendChild(tdId);
        tr.appendChild(tdSource);
        tr.appendChild(tdStatus);
        tr.appendChild(tdAttempts);
        tr.appendChild(tdHttp);
        tr.appendChild(tdActions);
        rowsEl.appendChild(tr);
      }
    }

    async function load() {
      const s = await api('/api/stats');
      renderStats(s);

      const q = statusFilter.value ? '?status=' + encodeURIComponent(statusFilter.value) : '';
      const data = await api('/api/events' + q);
      renderRows(data.events);
    }

    async function inspectEvent(id) {
      const d = await api('/api/events/' + encodeURIComponent(id));
      detailPanel.style.display = 'block';
      detailPre.textContent = JSON.stringify(d, null, 2);
    }

    async function replayOne(id) {
      await api('/api/events/' + encodeURIComponent(id) + '/replay', { method: 'POST' });
      await load();
      await inspectEvent(id);
    }

    tokenInput.addEventListener('change', () => {
      try { sessionStorage.setItem('hookvault-token', tokenInput.value); } catch {}
      load();
    });
    document.getElementById('refreshBtn').addEventListener('click', load);
    statusFilter.addEventListener('change', load);
    document.getElementById('replayDlqBtn').addEventListener('click', async () => {
      await api('/api/dlq/replay', { method: 'POST' });
      await load();
    });
    load();
  </script>
</body>
</html>`;
}
