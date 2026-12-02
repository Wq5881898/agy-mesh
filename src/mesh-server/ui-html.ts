/**
 * Zero-dependency single-page HTML dashboard served ONLY on 127.0.0.1.
 * Shows live node cards, active tasks with one-click Cancel, audit log stream, and screenshot preview.
 */
export function renderLocalUiHtml(nodeId: string): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>agy-mesh 监控看板 — ${escapeHtml(nodeId)}</title>
  <style>
    :root {
      --bg: #0f172a; --card: #1e293b; --border: #334155; --text: #e2e8f0;
      --muted: #94a3b8; --green: #22c55e; --yellow: #eab308; --red: #ef4444; --blue: #38bdf8;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); }
    header { padding: 14px 20px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; align-items: center; }
    header h1 { margin: 0; font-size: 18px; }
    .meta { color: var(--muted); font-size: 13px; }
    main { padding: 18px 20px; display: grid; gap: 16px; max-width: 1320px; margin: 0 auto; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 12px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px; }
    .card h2 { margin: 0 0 10px; font-size: 15px; display: flex; justify-content: space-between; align-items: center; }
    .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; }
    .up { background: rgba(34,197,94,.18); color: var(--green); }
    .busy { background: rgba(234,179,8,.18); color: var(--yellow); }
    .down { background: rgba(239,68,68,.18); color: var(--red); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: var(--muted); font-weight: 600; }
    button { background: #dc2626; color: #fff; border: 0; border-radius: 6px; padding: 4px 10px; cursor: pointer; font-size: 12px; }
    button.sec { background: #334155; }
    button:hover { opacity: .9; }
    .shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
    .shot img { width: 100%; border-radius: 6px; border: 1px solid var(--border); cursor: pointer; }
    .shot .cap { font-size: 11px; color: var(--muted); margin-top: 4px; word-break: break-all; }
    .mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
    #modal { display: none; position: fixed; inset: 0; background: rgba(0,0,0,.85); z-index: 50; align-items: center; justify-content: center; padding: 20px; }
    #modal img { max-width: 95vw; max-height: 92vh; border-radius: 8px; }
  </style>
</head>
<body>
  <header>
    <h1>agy-mesh 本机监控看板 · <span class="mono">${escapeHtml(nodeId)}</span></h1>
    <div class="meta">仅监听 127.0.0.1 · <span id="updated">加载中...</span> · <button class="sec" onclick="refresh()">立即刷新</button></div>
  </header>
  <main>
    <section>
      <div class="grid" id="nodes"></div>
    </section>
    <section class="card">
      <h2>任务状态（含一键急停）</h2>
      <table>
        <thead><tr><th>Task ID</th><th>调用方 / 链</th><th>工作区</th><th>状态</th><th>摘要</th><th>操作</th></tr></thead>
        <tbody id="tasks"></tbody>
      </table>
    </section>
    <section class="card">
      <h2>最近本机操作审计流（host_ops）</h2>
      <table>
        <thead><tr><th>时间</th><th>调用方</th><th>工具</th><th>目标 / 命令</th><th>状态</th><th>耗时</th></tr></thead>
        <tbody id="audits"></tbody>
      </table>
    </section>
    <section class="card">
      <h2>最近桌面截图预览</h2>
      <div class="shots" id="shots"></div>
    </section>
  </main>
  <div id="modal" onclick="this.style.display='none'"><img id="modalImg" src="" alt="preview" /></div>
  <script>
    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }
    async function cancelTask(id) {
      if (!confirm('确认立即取消任务 ' + id + ' 并终止其子进程树？')) return;
      await fetch('/api/tasks/' + encodeURIComponent(id) + '/cancel', { method: 'POST' });
      await refresh();
    }
    function showShot(url) {
      document.getElementById('modalImg').src = url;
      document.getElementById('modal').style.display = 'flex';
    }
    async function refresh() {
      try {
        const res = await fetch('/api/mesh-status');
        const data = await res.json();
        document.getElementById('updated').textContent = '更新于 ' + new Date().toLocaleTimeString();

        const nodesEl = document.getElementById('nodes');
        nodesEl.innerHTML = (data.nodes || []).map(n => {
          const cls = !n.online ? 'down' : (n.activeTasks > 0 ? 'busy' : 'up');
          const txt = !n.online ? 'DOWN' : (n.activeTasks > 0 ? 'BUSY ' + n.activeTasks + '/' + n.maxSlots : 'IDLE 0/' + n.maxSlots);
          return '<div class="card"><h2><span>' + esc(n.nodeId) + (n.self ? ' (本机)' : '') + '</span><span class="pill ' + cls + '">' + txt + '</span></h2>'
            + '<div class="meta mono">' + esc(n.os || '') + ' · ' + esc(n.url || n.bindHost) + '</div>'
            + '<div class="meta" style="margin-top:6px">' + esc(n.detail || '') + '</div></div>';
        }).join('');

        const tasksEl = document.getElementById('tasks');
        const tasks = data.tasks || [];
        tasksEl.innerHTML = tasks.length === 0
          ? '<tr><td colspan="6" class="meta">暂无任务记录</td></tr>'
          : tasks.map(t => {
              const active = ['accepted','running','cancelling'].includes(t.status);
              const chain = (t.callChain && t.callChain.ancestors) ? t.callChain.ancestors.join(' → ') : t.callerNodeId;
              return '<tr><td class="mono">' + esc(t.taskId) + '</td><td class="mono">' + esc(chain) + '</td><td>' + esc(t.workspaceId) + '</td>'
                + '<td><span class="pill ' + (active ? 'busy' : (t.status === 'completed' ? 'up' : 'down')) + '">' + esc(t.status) + '</span></td>'
                + '<td>' + esc((t.summary || '').slice(0, 140)) + '</td>'
                + '<td>' + (active ? '<button onclick="cancelTask(\\'' + esc(t.taskId) + '\\')">Cancel</button>' : '-') + '</td></tr>';
            }).join('');

        const auditsEl = document.getElementById('audits');
        const audits = data.audits || [];
        auditsEl.innerHTML = audits.length === 0
          ? '<tr><td colspan="6" class="meta">暂无操作审计</td></tr>'
          : audits.slice(0, 30).map(a =>
              '<tr><td class="mono">' + esc((a.timestamp || '').slice(11, 19)) + '</td><td class="mono">' + esc(a.callerNodeId) + '</td>'
              + '<td class="mono">' + esc(a.tool) + '</td><td class="mono">' + esc(a.commandSummary || a.targetPath || a.workspaceId || '-') + '</td>'
              + '<td>' + esc(a.status) + '</td><td>' + esc(a.durationMs) + 'ms</td></tr>'
            ).join('');

        const shotsEl = document.getElementById('shots');
        const shots = data.screenshots || [];
        shotsEl.innerHTML = shots.length === 0
          ? '<div class="meta">暂无截图</div>'
          : shots.map(f => {
              const url = '/api/screenshots/' + encodeURIComponent(f);
              return '<div class="shot"><img src="' + url + '" onclick="showShot(\\'' + url + '\\')" /><div class="cap mono">' + esc(f) + '</div></div>';
            }).join('');
      } catch (e) {
        document.getElementById('updated').textContent = '刷新失败: ' + e;
      }
    }
    refresh();
    setInterval(refresh, 3000);
  </script>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}
