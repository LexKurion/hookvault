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
        <button id="refreshBtn">Refresh</button>
        <button id="replayDlqBtn" class="primary">Replay All DLQ</button>
      </div>
    </header>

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

    async function load() {
      const s = await fetch('/api/stats').then(r => r.json());
      statsEl.innerHTML = [
        ['Total', s.total], ['Delivered', s.delivered], ['Retrying', s.retrying],
        ['Pending', s.pending], ['Dead Letter', s.deadLetter]
      ].map(([l,v]) => '<div class="card"><div class="label">' + l + '</div><div class="val">' + v + '</div></div>').join('');

      const q = statusFilter.value ? '?status=' + encodeURIComponent(statusFilter.value) : '';
      const data = await fetch('/api/events' + q).then(r => r.json());
      rowsEl.innerHTML = data.events.map(e =>
        '<tr>' +
          '<td><code>' + e.id.slice(0, 8) + '</code></td>' +
          '<td>' + e.source + '</td>' +
          '<td><span class="badge ' + e.status + '">' + e.status + '</span></td>' +
          '<td>' + e.attempts + '/' + e.maxAttempts + '</td>' +
          '<td>' + (e.lastStatusCode ?? '-') + '</td>' +
          '<td>' +
            '<button onclick="inspectEvent(\\'' + e.id + '\\')">Inspect</button> ' +
            '<button onclick="replayOne(\\'' + e.id + '\\')">Replay</button>' +
          '</td>' +
        '</tr>'
      ).join('') || '<tr><td colspan="6" style="color:var(--muted)">No events recorded yet.</td></tr>';
    }

    async function inspectEvent(id) {
      const d = await fetch('/api/events/' + id).then(r => r.json());
      detailPanel.style.display = 'block';
      detailPre.textContent = JSON.stringify(d, null, 2);
    }

    async function replayOne(id) {
      await fetch('/api/events/' + id + '/replay', { method: 'POST' });
      await load();
      await inspectEvent(id);
    }

    document.getElementById('refreshBtn').onclick = load;
    statusFilter.onchange = load;
    document.getElementById('replayDlqBtn').onclick = async () => {
      await fetch('/api/dlq/replay', { method: 'POST' });
      await load();
    };
    load();
  </script>
</body>
</html>`;
}
