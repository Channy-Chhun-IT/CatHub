(function () {
  'use strict';

  const TAB_STORAGE_KEY = 'cathub_active_tab_v1';
  let activeTab = localStorage.getItem(TAB_STORAGE_KEY) || 'wayback';
  if (!['wayback', 'exporter'].includes(activeTab)) {
    activeTab = 'wayback';
  }

  // Wayback URL Exporter state
  const expState = {
    items: [],
    domain: '',
    timestamp: '',
    mode: 'id_',
    filterQuery: '',
  };

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function triggerBlobDownload(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  function showToast(message, type = 'info') {
    let container = document.getElementById('cathub-toast-box');
    if (!container) {
      container = document.createElement('div');
      container.id = 'cathub-toast-box';
      document.body.appendChild(container);
    }
    const toast = document.createElement('div');
    toast.className = `ch-toast ch-toast-${type}`;
    toast.textContent = message;
    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('ch-toast-hide');
      setTimeout(() => toast.remove(), 300);
    }, 3200);
  }

  function injectStyles() {
    if (document.getElementById('cathub-tabs-style')) return;
    const style = document.createElement('style');
    style.id = 'cathub-tabs-style';
    style.textContent = `
      #cathub-tab-bar {
        background: rgba(18, 18, 18, 0.96);
        border-bottom: 1px solid #262626;
        backdrop-filter: blur(10px);
        position: sticky;
        top: 0;
        z-index: 25;
      }
      .ch-tabs-inner {
        max-width: 80rem;
        margin: 0 auto;
        padding: 0.65rem 1rem;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.75rem;
        flex-wrap: wrap;
      }
      @media (min-width: 640px) {
        .ch-tabs-inner { padding: 0.65rem 1.5rem; }
      }
      .ch-tab-group {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        flex-wrap: wrap;
      }
      .ch-tab-btn {
        display: inline-flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.5rem 0.95rem;
        border-radius: 0.6rem;
        font-size: 0.85rem;
        font-weight: 600;
        color: #a3a3a3;
        background: #141414;
        border: 1px solid #262626;
        cursor: pointer;
        transition: all 0.15s ease;
        font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
      }
      .ch-tab-btn:hover {
        color: #ffffff;
        border-color: #404040;
        background: #1c1c1c;
      }
      .ch-tab-btn.active {
        color: #000000;
        background: #ff9000;
        border-color: #ffa31a;
        box-shadow: 0 0 18px rgba(255, 144, 0, 0.25);
      }
      .ch-tab-tag {
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.65rem;
        font-weight: 700;
        padding: 0.12rem 0.4rem;
        border-radius: 0.35rem;
        background: rgba(255, 255, 255, 0.08);
        color: #d4d4d4;
      }
      .ch-tab-btn.active .ch-tab-tag {
        background: rgba(0, 0, 0, 0.18);
        color: #000000;
      }
      .ch-panel {
        max-width: 80rem;
        margin: 0 auto;
        padding: 1.5rem 1rem 3.5rem;
      }
      @media (min-width: 640px) {
        .ch-panel { padding: 1.75rem 1.5rem 4rem; }
      }
      .ch-hidden { display: none !important; }
      .ch-banner {
        background: linear-gradient(135deg, rgba(255, 144, 0, 0.12), rgba(20, 20, 20, 0.95));
        border: 1px solid rgba(255, 144, 0, 0.3);
        border-radius: 0.85rem;
        padding: 1rem 1.25rem;
        margin-bottom: 1.25rem;
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 1rem;
        flex-wrap: wrap;
      }
      .ch-banner-title {
        font-size: 1rem;
        font-weight: 700;
        color: #ffffff;
        margin: 0 0 0.25rem 0;
      }
      .ch-banner-desc {
        font-size: 0.82rem;
        color: #cbd5e1;
        margin: 0;
        line-height: 1.5;
      }
      .ch-grid-2 {
        display: grid;
        grid-template-columns: 1fr;
        gap: 1.25rem;
      }
      @media (min-width: 1024px) {
        .ch-grid-2 { grid-template-columns: 5fr 7fr; align-items: start; }
      }
      .ch-card {
        background: #141414;
        border: 1px solid #262626;
        border-radius: 0.9rem;
        padding: 1.25rem;
        box-shadow: 0 10px 30px rgba(0, 0, 0, 0.45);
      }
      .ch-card-title {
        font-size: 0.95rem;
        font-weight: 700;
        color: #ffffff;
        margin: 0 0 1rem 0;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
      }
      .ch-label {
        display: block;
        font-size: 0.75rem;
        font-weight: 600;
        color: #a3a3a3;
        margin-bottom: 0.35rem;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .ch-input, .ch-select, .ch-textarea {
        width: 100%;
        background: #0c0c0c;
        border: 1px solid #2e2e2e;
        border-radius: 0.55rem;
        padding: 0.58rem 0.75rem;
        color: #ffffff;
        font-size: 0.85rem;
        font-family: 'JetBrains Mono', monospace;
        outline: none;
        transition: border-color 0.15s ease;
        box-sizing: border-box;
      }
      .ch-input:focus, .ch-select:focus, .ch-textarea:focus {
        border-color: #ff9000;
      }
      .ch-textarea {
        min-height: 150px;
        resize: vertical;
        line-height: 1.5;
        font-size: 0.78rem;
      }
      .ch-field { margin-bottom: 0.9rem; }
      .ch-row {
        display: flex;
        gap: 0.6rem;
        align-items: center;
        flex-wrap: wrap;
      }
      .ch-row-2 {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 0.75rem;
      }
      @media (max-width: 639px) {
        .ch-row-2 { grid-template-columns: 1fr; }
      }
      .ch-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 0.45rem;
        padding: 0.58rem 0.95rem;
        border-radius: 0.55rem;
        font-size: 0.82rem;
        font-weight: 700;
        cursor: pointer;
        border: 1px solid transparent;
        transition: all 0.15s ease;
        font-family: 'Plus Jakarta Sans', system-ui, sans-serif;
        text-decoration: none;
        white-space: nowrap;
      }
      .ch-btn:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .ch-btn-primary {
        background: #ff9000;
        color: #000000;
      }
      .ch-btn-primary:hover:not(:disabled) {
        background: #ffa31a;
      }
      .ch-btn-secondary {
        background: #1e1e1e;
        color: #e5e5e5;
        border-color: #333333;
      }
      .ch-btn-secondary:hover:not(:disabled) {
        background: #292929;
        border-color: #4a4a4a;
      }
      .ch-btn-danger {
        background: rgba(220, 38, 38, 0.15);
        color: #f87171;
        border-color: rgba(220, 38, 38, 0.35);
      }
      .ch-btn-danger:hover:not(:disabled) {
        background: rgba(220, 38, 38, 0.28);
      }
      .ch-btn-sm {
        padding: 0.35rem 0.65rem;
        font-size: 0.75rem;
      }
      .ch-checkbox-row {
        display: flex;
        align-items: center;
        gap: 1rem;
        flex-wrap: wrap;
        margin-bottom: 0.9rem;
      }
      .ch-checkbox {
        display: inline-flex;
        align-items: center;
        gap: 0.45rem;
        font-size: 0.8rem;
        color: #d4d4d4;
        cursor: pointer;
        user-select: none;
      }
      .ch-checkbox input {
        accent-color: #ff9000;
        width: 15px;
        height: 15px;
      }
      .ch-stats {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 0.6rem;
        margin-bottom: 1rem;
      }
      @media (min-width: 640px) {
        .ch-stats { grid-template-columns: repeat(5, 1fr); }
      }
      .ch-stat {
        background: #0d0d0d;
        border: 1px solid #242424;
        border-radius: 0.6rem;
        padding: 0.6rem 0.75rem;
      }
      .ch-stat-lbl {
        font-size: 0.68rem;
        color: #888888;
        text-transform: uppercase;
        font-weight: 600;
      }
      .ch-stat-val {
        font-size: 1.05rem;
        font-weight: 700;
        font-family: 'JetBrains Mono', monospace;
        color: #ffffff;
        margin-top: 0.15rem;
      }
      .ch-progress-track {
        width: 100%;
        height: 8px;
        background: #1f1f1f;
        border-radius: 999px;
        overflow: hidden;
        margin-bottom: 1rem;
      }
      .ch-progress-fill {
        height: 100%;
        background: linear-gradient(90deg, #ff9000, #ffb84d);
        transition: width 0.25s ease;
      }
      .ch-table-wrap {
        max-height: 430px;
        overflow: auto;
        border: 1px solid #242424;
        border-radius: 0.65rem;
        background: #0b0b0b;
      }
      .ch-table {
        width: 100%;
        border-collapse: collapse;
        font-size: 0.78rem;
      }
      .ch-table th {
        position: sticky;
        top: 0;
        background: #181818;
        color: #cbd5e1;
        text-align: left;
        padding: 0.55rem 0.75rem;
        font-weight: 600;
        border-bottom: 1px solid #2a2a2a;
        z-index: 2;
      }
      .ch-table td {
        padding: 0.52rem 0.75rem;
        border-bottom: 1px solid #1c1c1c;
        color: #e5e5e5;
        vertical-align: middle;
      }
      .ch-table tr:hover td {
        background: rgba(255, 144, 0, 0.04);
      }
      .ch-mono {
        font-family: 'JetBrains Mono', monospace;
      }
      .ch-truncate {
        max-width: 320px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        display: block;
      }
      .ch-badge {
        display: inline-flex;
        align-items: center;
        padding: 0.16rem 0.48rem;
        border-radius: 0.35rem;
        font-size: 0.7rem;
        font-weight: 700;
        font-family: 'JetBrains Mono', monospace;
      }
      .ch-badge-ok { background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3); }
      .ch-badge-run { background: rgba(255, 144, 0, 0.16); color: #ffa31a; border: 1px solid rgba(255, 144, 0, 0.35); }
      .ch-badge-miss { background: rgba(148, 163, 184, 0.15); color: #94a3b8; border: 1px solid rgba(148, 163, 184, 0.25); }
      .ch-badge-err { background: rgba(239, 68, 68, 0.15); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.35); }
      .ch-log-box {
        margin-top: 0.9rem;
        background: #0a0a0a;
        border: 1px solid #222222;
        border-radius: 0.6rem;
        padding: 0.65rem 0.8rem;
        max-height: 130px;
        overflow: auto;
        font-family: 'JetBrains Mono', monospace;
        font-size: 0.72rem;
        color: #a3a3a3;
        line-height: 1.5;
      }
      .ch-alert {
        padding: 0.65rem 0.85rem;
        border-radius: 0.55rem;
        font-size: 0.8rem;
        margin-bottom: 0.9rem;
      }
      .ch-alert-err { background: rgba(239, 68, 68, 0.12); border: 1px solid rgba(239, 68, 68, 0.35); color: #fca5a5; }
      .ch-alert-ok { background: rgba(34, 197, 94, 0.12); border: 1px solid rgba(34, 197, 94, 0.35); color: #86efac; }
      .ch-alert-info { background: rgba(255, 144, 0, 0.1); border: 1px solid rgba(255, 144, 0, 0.3); color: #fed7aa; }
      .ch-empty {
        text-align: center;
        padding: 2.5rem 1rem;
        color: #737373;
        font-size: 0.85rem;
      }
      #cathub-toast-box {
        position: fixed;
        bottom: 1.25rem;
        right: 1.25rem;
        z-index: 9999;
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
      }
      .ch-toast {
        background: #181818;
        color: #ffffff;
        border: 1px solid #333333;
        border-left: 4px solid #ff9000;
        padding: 0.65rem 1rem;
        border-radius: 0.55rem;
        font-size: 0.82rem;
        font-weight: 600;
        box-shadow: 0 10px 25px rgba(0, 0, 0, 0.6);
        transition: opacity 0.25s ease, transform 0.25s ease;
      }
      .ch-toast-ok { border-left-color: #22c55e; }
      .ch-toast-err { border-left-color: #ef4444; }
      .ch-toast-hide { opacity: 0; transform: translateY(8px); }
    `;
    document.head.appendChild(style);
  }

  function createTabBar() {
    const nav = document.createElement('nav');
    nav.id = 'cathub-tab-bar';
    nav.setAttribute('aria-label', 'CatHub Tools');
    nav.innerHTML = `
      <div class="ch-tabs-inner">
        <div class="ch-tab-group" role="tablist">
          <button type="button" class="ch-tab-btn" data-tab="wayback" role="tab">
            <span>Wayback Downloader</span>
            <span class="ch-tab-tag">ARCHIVE</span>
          </button>
          <button type="button" class="ch-tab-btn" data-tab="exporter" role="tab">
            <span>Wayback URL Exporter</span>
            <span class="ch-tab-tag">1-CLICK</span>
          </button>
        </div>
        <span style="font-size:0.75rem;color:#888;font-family:'JetBrains Mono',monospace;">
          Wayback Asset Recovery &amp; Folder Rebuilder
        </span>
      </div>
    `;
    nav.querySelectorAll('.ch-tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });
    return nav;
  }

  function createExporterPanel() {
    const panel = document.createElement('section');
    panel.id = 'cathub-panel-export';
    panel.className = 'ch-panel ch-hidden';
    panel.innerHTML = `
      <div class="ch-grid-2">
        <div class="ch-card">
          <h3 class="ch-card-title">
            <span>1. Source Domain &amp; URLs</span>
            <div class="ch-row" style="gap:0.45rem;">
              <button id="exp-sync-tab1-btn" type="button" class="ch-btn ch-btn-secondary ch-btn-sm">Sync Tab 1</button>
              <span id="exp-input-lines" class="ch-badge ch-badge-miss">0 lines</span>
            </div>
          </h3>

          <div id="exp-status-alert" class="ch-alert ch-alert-info ch-hidden"></div>

          <div class="ch-field">
            <label class="ch-label" for="exp-domain-input">Target Domain</label>
            <div class="ch-row">
              <input id="exp-domain-input" class="ch-input" style="flex:1;min-width:180px;" placeholder="e.g. patharabangbuathongclinic.com" />
              <button id="exp-discover-btn" type="button" class="ch-btn ch-btn-secondary">Auto-Discover</button>
            </div>
          </div>

          <div class="ch-field">
            <label class="ch-label" for="exp-timestamp-input">Timestamp (YYYYMMDDhhmmss)</label>
            <input id="exp-timestamp-input" class="ch-input" placeholder="e.g. 20250712174717" />
          </div>

          <div class="ch-checkbox-row">
            <label class="ch-checkbox">
              <input type="checkbox" id="exp-exclude-html" checked />
              <span>Exclude <code class="ch-mono">.html</code> pages</span>
            </label>
            <label class="ch-checkbox">
              <input type="checkbox" id="exp-strict-assets" />
              <span>Strict static assets only</span>
            </label>
          </div>

          <div class="ch-field">
            <div class="ch-row" style="justify-content:space-between;margin-bottom:0.35rem;">
              <label class="ch-label" for="exp-urls-textarea" style="margin:0;">Paste URLs, Paths, or JSON Array</label>
              <button id="exp-clear-btn" type="button" class="ch-btn ch-btn-secondary ch-btn-sm">Clear</button>
            </div>
            <textarea id="exp-urls-textarea" class="ch-textarea" placeholder="Paste full URLs, relative paths, or JSON arrays...&#10;https://www.patharabangbuathongclinic.com/assets/images/logohome-128x57.png"></textarea>
          </div>

          <button id="exp-generate-btn" type="button" class="ch-btn ch-btn-primary" style="width:100%;">
            Generate Clean Wayback URLs
          </button>
        </div>

        <div class="ch-card">
          <h3 class="ch-card-title">
            <span>2. One-Click Export Ready</span>
            <span id="exp-out-count" class="ch-badge ch-badge-ok">0 URLs</span>
          </h3>

          <div class="ch-row" style="margin-bottom:0.9rem;">
            <button id="exp-copy-all-btn" type="button" class="ch-btn ch-btn-primary ch-btn-sm" disabled>Copy All URLs</button>
            <button id="exp-dl-html-btn" type="button" class="ch-btn ch-btn-secondary ch-btn-sm" disabled>Download Clickable .HTML</button>
          </div>

          <div class="ch-field">
            <input id="exp-filter-input" class="ch-input" placeholder="Filter exported URLs (e.g. .png, .css, logo)..." />
          </div>

          <div class="ch-table-wrap">
            <table class="ch-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Wayback Clean URL</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="exp-table-tbody">
                <tr><td colspan="3" class="ch-empty">Paste URLs or click Auto-Discover on the left, then click Generate Clean Wayback URLs.</td></tr>
              </tbody>
            </table>
          </div>

          <div style="margin-top:1rem;padding-top:0.9rem;border-top:1px solid #262626;">
            <div class="ch-row" style="justify-content:space-between;margin-bottom:0.45rem;">
              <strong style="font-size:0.86rem;color:#fff;">3. Restore Original Wayback Folders (from Chrono flat folder)</strong>
              <button id="exp-copy-mask-btn" type="button" class="ch-btn ch-btn-secondary ch-btn-sm" title="Paste into Chrono Naming Mask for 100% exact duplicate filename matching">
                Copy Chrono Mask
              </button>
            </div>
            <p style="font-size:0.78rem;color:#a3a3a3;margin:0 0 0.55rem 0;line-height:1.45;">
              After Chrono saves files into one folder, select that folder below to pack them into a clean ZIP with their exact original paths &amp; extensions. <strong>Stop Chrome "Keep/Cancel" popups on <code class="ch-mono">.js</code> files:</strong> click <strong>Copy Chrono Mask</strong> and paste <code class="ch-mono" style="color:#ffa31a;">*name*.*ext*.txt</code> into Chrono's Naming Mask box — CatHub strips the temporary <code class="ch-mono">.txt</code> automatically when rebuilding your ZIP.
            </p>
            <div id="exp-dup-notice" class="ch-alert ch-alert-info ch-hidden" style="margin-bottom:0.65rem;font-size:0.76rem;"></div>
            <input id="exp-folder-input" type="file" webkitdirectory multiple class="ch-hidden" />
            <div class="ch-row">
              <button id="exp-rebuild-zip-btn" type="button" class="ch-btn ch-btn-primary ch-btn-sm" disabled>
                Select Downloaded Folder &amp; Rebuild ZIP
              </button>
              <a id="exp-download-rebuilt-zip" href="#" download="" class="ch-btn ch-btn-primary ch-btn-sm ch-hidden" style="background:#16a34a;color:#fff;">
                Download Organized ZIP
              </a>
              <span id="exp-rebuild-status" style="font-size:0.78rem;color:#a3a3a3;"></span>
            </div>
          </div>
        </div>
      </div>
    `;
    return panel;
  }

  // ========================================================================
  // Wayback URL Exporter Tab Logic
  // ========================================================================
  function setExpAlert(msg, type = 'info') {
    const el = document.getElementById('exp-status-alert');
    if (!el) return;
    if (!msg) {
      el.classList.add('ch-hidden');
      return;
    }
    el.className = `ch-alert ch-alert-${type}`;
    el.textContent = msg;
  }

  function updateExpLineCount() {
    const ta = document.getElementById('exp-urls-textarea');
    const badge = document.getElementById('exp-input-lines');
    if (!ta || !badge) return;
    const count = ta.value.split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean).length;
    badge.textContent = `${count} line${count === 1 ? '' : 's'}`;
  }

  function getFilteredExportItems() {
    const q = (expState.filterQuery || '').trim().toLowerCase();
    if (!q) return expState.items;
    return expState.items.filter(
      (it) =>
        it.waybackUrl.toLowerCase().includes(q) ||
        it.originalUrl.toLowerCase().includes(q) ||
        it.relativePath.toLowerCase().includes(q)
    );
  }

  function renderExportTable() {
    const filtered = getFilteredExportItems();
    const tbody = document.getElementById('exp-table-tbody');
    const outBadge = document.getElementById('exp-out-count');
    const hasItems = filtered.length > 0;

    outBadge.textContent = `${filtered.length} URL${filtered.length === 1 ? '' : 's'}`;
    document.getElementById('exp-copy-all-btn').disabled = !hasItems;
    document.getElementById('exp-dl-html-btn').disabled = !hasItems;
    const rebuildBtn = document.getElementById('exp-rebuild-zip-btn');
    if (rebuildBtn) rebuildBtn.disabled = expState.items.length === 0;

    // Detect duplicate filenames in different folders and inform user clearly
    const dupNotice = document.getElementById('exp-dup-notice');
    if (dupNotice) {
      const counts = new Map();
      for (const it of expState.items) {
        const base = (String(it.relativePath || '').split('/').pop() || '').toLowerCase();
        if (base) counts.set(base, (counts.get(base) || 0) + 1);
      }
      const dupNames = Array.from(counts.entries()).filter(([, c]) => c > 1).map(([name]) => name);
      if (dupNames.length > 0) {
        const preview = dupNames.slice(0, 3).join(', ') + (dupNames.length > 3 ? ` (+${dupNames.length - 3} more)` : '');
        dupNotice.textContent = `Detected ${dupNames.length} duplicate filename(s) across different folders (${preview}). CatHub automatically splits "name (1).ext" back into each folder — set Chrono Max Concurrent Downloads = 1 (or use mask *num*__*name*.*ext* / Sniffer *text*) so same-name files never finish out of order.`;
        dupNotice.classList.remove('ch-hidden');
      } else {
        dupNotice.classList.add('ch-hidden');
      }
    }

    if (!hasItems) {
      tbody.innerHTML = `<tr><td colspan="3" class="ch-empty">${
        expState.items.length > 0
          ? 'No exported URLs match your filter.'
          : 'Paste URLs or click Auto-Discover on the left, then click Generate Clean Wayback URLs.'
      }</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered
      .map(
        (it, idx) => `
      <tr>
        <td class="ch-mono" style="color:#737373;">${idx + 1}</td>
        <td>
          <span class="ch-mono ch-truncate" style="max-width:440px;color:#ffa31a;" title="${escapeHtml(it.waybackUrl)}">${escapeHtml(it.waybackUrl)}</span>
          <span class="ch-mono ch-truncate" style="max-width:440px;font-size:0.7rem;color:#737373;" title="${escapeHtml(it.relativePath)}">${escapeHtml(it.relativePath)}</span>
        </td>
        <td>
          <div class="ch-row" style="gap:0.35rem;">
            <button type="button" class="ch-btn ch-btn-secondary ch-btn-sm exp-copy-one" data-url="${escapeHtml(it.waybackUrl)}">Copy</button>
            <a class="ch-btn ch-btn-primary ch-btn-sm" href="${escapeHtml(it.waybackUrl)}" target="_blank" rel="noreferrer">Open</a>
          </div>
        </td>
      </tr>`
      )
      .join('');

    tbody.querySelectorAll('.exp-copy-one').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const u = btn.getAttribute('data-url') || '';
        try {
          await navigator.clipboard.writeText(u);
          showToast('Copied Wayback URL to clipboard', 'ok');
        } catch {
          showToast('Clipboard blocked by browser permissions', 'err');
        }
      });
    });
  }

  function wireExporterEvents() {
    const domainInput = document.getElementById('exp-domain-input');
    const tsInput = document.getElementById('exp-timestamp-input');
    const excludeHtmlCb = document.getElementById('exp-exclude-html');
    const strictAssetsCb = document.getElementById('exp-strict-assets');
    const urlsTa = document.getElementById('exp-urls-textarea');
    const filterInput = document.getElementById('exp-filter-input');
    const discoverBtn = document.getElementById('exp-discover-btn');
    const syncBtn = document.getElementById('exp-sync-tab1-btn');
    const clearBtn = document.getElementById('exp-clear-btn');
    const generateBtn = document.getElementById('exp-generate-btn');

    urlsTa.addEventListener('input', updateExpLineCount);
    filterInput.addEventListener('input', () => {
      expState.filterQuery = filterInput.value;
      renderExportTable();
    });

    clearBtn.addEventListener('click', () => {
      urlsTa.value = '';
      expState.items = [];
      updateExpLineCount();
      renderExportTable();
    });

    syncBtn.addEventListener('click', () => {
      const root = document.getElementById('root');
      if (!root) return;
      const inputs = Array.from(root.querySelectorAll('main input[type="text"], main input:not([type])'));
      const ta = root.querySelector('main textarea');
      if (inputs[0] && inputs[0].value) domainInput.value = inputs[0].value;
      if (inputs[1] && inputs[1].value) tsInput.value = inputs[1].value;
      if (ta && ta.value) {
        urlsTa.value = ta.value;
        updateExpLineCount();
      }
      showToast('Synced domain, timestamp & URLs from Tab 1', 'ok');
      if (urlsTa.value.trim()) generateBtn.click();
    });

    discoverBtn.addEventListener('click', async () => {
      const domain = domainInput.value.trim();
      if (!domain) {
        setExpAlert('Please enter a target domain first.', 'err');
        return;
      }
      discoverBtn.disabled = true;
      discoverBtn.textContent = 'Discovering...';
      setExpAlert(`Querying Wayback CDX for ${domain}...`, 'info');
      try {
        const qs = new URLSearchParams({
          domain,
          excludeHtml: String(excludeHtmlCb.checked),
        });
        const resp = await fetch(`/api/wayback/discover?${qs.toString()}`);
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'Discovery failed');
        if (data.latestSnapshot && data.latestSnapshot.timestamp && !tsInput.value.trim()) {
          tsInput.value = data.latestSnapshot.timestamp;
        }
        const discovered = (data.discoveredUrls || []).map((u) => u.originalUrl);
        urlsTa.value = discovered.join('\n');
        updateExpLineCount();
        setExpAlert(`Discovered ${discovered.length} URL(s) @ ${tsInput.value || data.latestSnapshot?.timestamp || 'latest'}.`, 'ok');
        if (discovered.length > 0) {
          generateBtn.click();
        }
      } catch (err) {
        setExpAlert(err.message || 'Discovery failed', 'err');
      } finally {
        discoverBtn.disabled = false;
        discoverBtn.textContent = 'Auto-Discover';
      }
    });

    generateBtn.addEventListener('click', async () => {
      const rawUrlsText = urlsTa.value.trim();
      if (!rawUrlsText) {
        setExpAlert('Please paste URLs or click Auto-Discover first.', 'err');
        return;
      }
      generateBtn.disabled = true;
      setExpAlert('', 'info');
      try {
        const resp = await fetch('/api/wayback/export-urls', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            domain: domainInput.value.trim(),
            timestamp: tsInput.value.trim(),
            rawUrlsText,
            mode: 'id_',
            protocolMode: 'keep',
            excludeHtml: excludeHtmlCb.checked,
            strictAssetsOnly: strictAssetsCb.checked,
          }),
        });
        const data = await resp.json();
        if (!resp.ok) throw new Error(data.error || 'Failed to generate URLs');
        expState.items = data.items || [];
        expState.domain = data.domain || 'wayback';
        expState.timestamp = data.timestamp || 'latest';
        expState.mode = data.mode || 'id_';
        renderExportTable();
        showToast(`Generated ${expState.items.length} clean Wayback URLs`, 'ok');
      } catch (err) {
        setExpAlert(err.message || 'Failed to generate export list', 'err');
      } finally {
        generateBtn.disabled = false;
      }
    });

    document.getElementById('exp-copy-all-btn').addEventListener('click', async () => {
      const list = getFilteredExportItems();
      if (list.length === 0) return;
      const text = list.map((it) => it.waybackUrl).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        showToast(`Copied ${list.length} Wayback URL(s) to clipboard!`, 'ok');
      } catch {
        showToast('Clipboard copy failed — try Download Clickable .HTML', 'err');
      }
    });

    document.getElementById('exp-dl-html-btn').addEventListener('click', () => {
      const list = getFilteredExportItems();
      if (list.length === 0) return;
      const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>CatHub Wayback Links — ${escapeHtml(expState.domain)} @ ${escapeHtml(expState.timestamp)}</title>
<style>
  body { background:#090909; color:#f5f5f5; font-family:system-ui,sans-serif; max-width:960px; margin:2rem auto; padding:0 1rem; }
  h1 { color:#ff9000; font-size:1.35rem; margin-bottom:0.4rem; }
  p { color:#a3a3a3; font-size:0.88rem; margin-top:0; }
  ol { line-height:1.8; font-family:monospace; font-size:0.85rem; padding-left:1.5rem; }
  a { color:#ffa31a; text-decoration:none; word-break:break-all; }
  a:hover { text-decoration:underline; }
</style>
</head>
<body>
  <h1>CatHub Exported Wayback Links (${list.length} files)</h1>
  <p>Domain: ${escapeHtml(expState.domain)} &middot; Timestamp: ${escapeHtml(expState.timestamp)} &middot; Open this file in Chrome/Edge and use Chrono Sniffer with Naming Mask <code>*text*</code> (saves each file with its exact folder path, avoiding duplicate-name collisions).</p>
  <ol>
    ${list.map((it) => {
      const cleanRel = String(it.relativePath || 'asset').replace(/\\/g, '/').replace(/^\/+/, '');
      const safeDownloadName = cleanRel.replace(/\//g, '__');
      return `<li><a href="${escapeHtml(it.waybackUrl)}" download="${escapeHtml(safeDownloadName)}" target="_blank" rel="noreferrer">${escapeHtml(cleanRel)}</a></li>`;
    }).join('\n    ')}
  </ol>
</body>
</html>`;
      triggerBlobDownload(`${expState.domain || 'cathub'}-${expState.timestamp}-wayback-links.html`, html, 'text/html;charset=utf-8');
      showToast(`Exported clickable .HTML link sheet (${list.length} links)`, 'ok');
    });

    // Copy Chrono Naming Mask helper (adds .txt so Chrome never shows "Confirm download" popups for .js/.svg)
    const copyMaskBtn = document.getElementById('exp-copy-mask-btn');
    if (copyMaskBtn) {
      copyMaskBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText('*name*.*ext*.txt');
          showToast('Copied Chrono mask: *name*.*ext*.txt', 'ok');
        } catch {
          showToast('Mask: *name*.*ext*.txt', 'info');
        }
      });
    }

    // Restore Original Wayback Folder Structure (Client-Side ZIP Rebuilder)
    const rebuildBtn = document.getElementById('exp-rebuild-zip-btn');
    const folderInput = document.getElementById('exp-folder-input');
    const rebuildStatus = document.getElementById('exp-rebuild-status');
    const downloadZipLink = document.getElementById('exp-download-rebuilt-zip');
    let lastRebuiltZipUrl = null;

    if (rebuildBtn && folderInput) {
      rebuildBtn.addEventListener('click', () => {
        if (!expState.items.length) {
          showToast('Generate your Wayback URL list first.', 'err');
          return;
        }
        folderInput.value = '';
        folderInput.click();
      });

      folderInput.addEventListener('change', async () => {
        const pickedFiles = Array.from(folderInput.files || []);
        if (!pickedFiles.length) return;
        const items = expState.items;
        if (!items.length) {
          showToast('Generate your Wayback URL list first.', 'err');
          return;
        }

        rebuildBtn.disabled = true;
        rebuildBtn.textContent = 'Rebuilding ZIP...';
        if (downloadZipLink) downloadZipLink.classList.add('ch-hidden');
        if (rebuildStatus) rebuildStatus.textContent = `Scanning ${pickedFiles.length} file(s)...`;

        try {
          const { entries, matchedCount, unmatchedCount } = await buildOrganizedZipEntries(pickedFiles, items);
          if (entries.length === 0) {
            throw new Error('No downloadable asset files found in the selected folder.');
          }
          const zipBlob = buildStoreZipBlob(entries);
          const zipName = `${expState.domain || 'cathub'}-${expState.timestamp || 'wayback'}-folders.zip`;

          // Stage ZIP on backend so download managers like Chrono receive a real HTTPS URL (Chrono fails on blob: URLs)
          if (rebuildStatus) rebuildStatus.textContent = `Preparing download link (${formatBytes(zipBlob.size)})...`;
          let finalDownloadUrl = '';
          try {
            const stageResp = await fetch(`/api/wayback/rebuilt-zip?filename=${encodeURIComponent(zipName)}`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/octet-stream' },
              body: zipBlob,
            });
            const stageData = await stageResp.json();
            if (stageResp.ok && stageData?.downloadUrl) {
              finalDownloadUrl = stageData.downloadUrl;
            }
          } catch {}

          if (!finalDownloadUrl) {
            if (lastRebuiltZipUrl) URL.revokeObjectURL(lastRebuiltZipUrl);
            finalDownloadUrl = URL.createObjectURL(zipBlob);
            lastRebuiltZipUrl = finalDownloadUrl;
          }

          if (downloadZipLink) {
            downloadZipLink.href = finalDownloadUrl;
            downloadZipLink.download = zipName;
            downloadZipLink.textContent = `Download Organized ZIP (${formatBytes(zipBlob.size)})`;
            downloadZipLink.classList.remove('ch-hidden');
          }

          const summary = unmatchedCount > 0
            ? `Organized ${matchedCount} file(s) into original folders (${unmatchedCount} in _unmatched/) — click the green button to save.`
            : `Organized ${matchedCount} file(s) into exact original Wayback folders! Click the green button to save.`;
          if (rebuildStatus) rebuildStatus.textContent = summary;
          showToast(`ZIP ready (${matchedCount} files organized)! Click Download Organized ZIP.`, 'ok');
        } catch (err) {
          const msg = err?.message || 'Failed to rebuild folder ZIP';
          if (rebuildStatus) rebuildStatus.textContent = msg;
          showToast(msg, 'err');
        } finally {
          rebuildBtn.disabled = expState.items.length === 0;
          rebuildBtn.textContent = 'Select Downloaded Folder & Rebuild ZIP';
        }
      });
    }
  }

  // Pure-JS standard ZIP (STORE mode, UTF-8 paths, IEEE CRC-32) for instant local folder restoration
  const ZIP_CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
      table[i] = c >>> 0;
    }
    return table;
  })();

  function computeCrc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c = ZIP_CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function buildStoreZipBlob(entries) {
    const encoder = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
      const cleanPath = String(entry.path || 'file').replace(/\\/g, '/').replace(/^\/+/, '');
      const nameBytes = encoder.encode(cleanPath);
      const dataBytes = entry.bytes;
      const crc = computeCrc32(dataBytes);
      const size = dataBytes.length;

      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint16(6, 0x0800, true);
      lv.setUint16(8, 0, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, size, true);
      lv.setUint32(22, size, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, dataBytes);

      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true);
      cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, size, true);
      cv.setUint32(24, size, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + size;
    }

    let cdSize = 0;
    for (const part of centralParts) cdSize += part.length;

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
  }

  function stripDuplicateSuffix(filename) {
    // Matches Chrome/Chrono duplicate naming like "display-structure (1).css", "display-structure(1).css", or "display-structure_1.css"
    const paren = filename.match(/^(.+?)\s*\((\d+)\)(\.[^.]+)?$/);
    if (paren) {
      return {
        baseName: `${paren[1]}${paren[3] || ''}`,
        copyIndex: Math.max(0, parseInt(paren[2], 10) || 0),
      };
    }
    return { baseName: filename, copyIndex: 0 };
  }

  function normalizePathToken(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/^\/+/, '')
      .replace(/[\\/_\s-]+/g, '_');
  }

  async function buildOrganizedZipEntries(pickedFiles, exportItems) {
    // Build lookup maps from exportItems
    const byBasename = new Map();
    const byNormalizedPath = new Map();
    const allCleanRel = [];

    exportItems.forEach((it, idx) => {
      const cleanRel = String(it.relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!cleanRel) return;
      allCleanRel.push({ idx, relPath: cleanRel, lowerRel: cleanRel.toLowerCase() });
      const base = (cleanRel.split('/').pop() || '').toLowerCase();
      if (!byBasename.has(base)) byBasename.set(base, []);
      byBasename.get(base).push({ idx, relPath: cleanRel });
      byNormalizedPath.set(normalizePathToken(cleanRel), { idx, relPath: cleanRel });
    });

    const claimedItemIdx = new Set();
    const usedZipPaths = new Set();
    const entries = [];
    let matchedCount = 0;
    let unmatchedCount = 0;

    // Sort files so non-suffixed ("display-structure.css") are processed before "display-structure (1).css"
    const usableFiles = pickedFiles
      .filter((f) => {
        const lower = (f.name || '').toLowerCase();
        if (!lower || lower.startsWith('.')) return false;
        if (lower.endsWith('.crdownload') || lower.endsWith('.part') || lower.endsWith('.tmp')) return false;
        if (lower === 'desktop.ini' || lower === 'thumbs.db') return false;
        if (lower.endsWith('-wayback-links.html') || lower.endsWith('-wayback-urls.txt') || lower.endsWith('-wayback-urls.csv')) return false;
        return true;
      })
      .sort((a, b) => {
        const sa = stripDuplicateSuffix(a.name);
        const sb = stripDuplicateSuffix(b.name);
        if (sa.copyIndex !== sb.copyIndex) return sa.copyIndex - sb.copyIndex;
        return a.name.localeCompare(b.name);
      });

    for (const file of usableFiles) {
      let targetPath = '';

      // 1. Exact nested folder path match (if browser/Chrono already saved subfolders via *text* or *subdirs*)
      const wkPath = String(file.webkitRelativePath || '').replace(/\\/g, '/').toLowerCase();
      if (wkPath.includes('/')) {
        const suffixHit = allCleanRel.find(
          (item) => !claimedItemIdx.has(item.idx) && (wkPath === item.lowerRel || wkPath.endsWith('/' + item.lowerRel))
        );
        if (suffixHit) {
          claimedItemIdx.add(suffixHit.idx);
          targetPath = suffixHit.relPath;
        }
      }

      // 2. Check Chrono indexed naming mask: "1__filename.ext" or "1_filename.ext.txt"
      if (!targetPath) {
        const idxMatch = file.name.match(/^(\d{1,5})_{1,2}(.+)$/);
        if (idxMatch) {
          const oneBased = parseInt(idxMatch[1], 10);
          const item = exportItems[oneBased - 1];
          if (item && !claimedItemIdx.has(oneBased - 1)) {
            const rel = String(item.relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
            const expectedBase = (rel.split('/').pop() || '').toLowerCase();
            const restClean = idxMatch[2].replace(/\.(txt|cathub)$/i, '').toLowerCase();
            if (file.name.includes('__') || restClean === expectedBase) {
              claimedItemIdx.add(oneBased - 1);
              targetPath = rel;
            }
          }
        }
      }

      // 3. Check full relative path flattened into filename (e.g. Chrono Sniffer *text* replacing / with _ or -)
      if (!targetPath) {
        const nameVariants = [file.name];
        if (/\.(txt|cathub)$/i.test(file.name)) {
          nameVariants.push(file.name.replace(/\.(txt|cathub)$/i, ''));
        }
        for (const variant of nameVariants) {
          const hit = byNormalizedPath.get(normalizePathToken(variant));
          if (hit && !claimedItemIdx.has(hit.idx)) {
            claimedItemIdx.add(hit.idx);
            targetPath = hit.relPath;
            break;
          }
        }
      }

      // 4. Match by basename + Chrome/Chrono duplicate copy index (also strips temporary .txt/.cathub safe-download suffix)
      if (!targetPath) {
        const candidateNames = [file.name];
        if (/\.(txt|cathub)$/i.test(file.name)) {
          candidateNames.push(file.name.replace(/\.(txt|cathub)$/i, ''));
        }
        for (const rawName of candidateNames) {
          const { baseName, copyIndex } = stripDuplicateSuffix(rawName);
          const cleanBase = baseName.replace(/\.(txt|cathub)$/i, '');
          const candidates =
            byBasename.get(baseName.toLowerCase()) ||
            (cleanBase !== baseName ? byBasename.get(cleanBase.toLowerCase()) : null) ||
            [];
          if (candidates.length > 0) {
            let chosen = candidates[copyIndex];
            if (!chosen || claimedItemIdx.has(chosen.idx)) {
              chosen = candidates.find((c) => !claimedItemIdx.has(c.idx));
            }
            if (chosen) {
              claimedItemIdx.add(chosen.idx);
              targetPath = chosen.relPath;
              break;
            }
          }
        }
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      if (targetPath) {
        matchedCount++;
      } else {
        unmatchedCount++;
        targetPath = `_unmatched/${file.name}`;
      }

      // Guarantee unique ZIP entry path
      let finalPath = targetPath;
      let dupCounter = 1;
      while (usedZipPaths.has(finalPath.toLowerCase())) {
        const dot = targetPath.lastIndexOf('.');
        finalPath = dot > targetPath.lastIndexOf('/')
          ? `${targetPath.slice(0, dot)}_${dupCounter}${targetPath.slice(dot)}`
          : `${targetPath}_${dupCounter}`;
        dupCounter++;
      }
      usedZipPaths.add(finalPath.toLowerCase());
      entries.push({ path: finalPath, bytes });
    }

    return { entries, matchedCount, unmatchedCount };
  }

  // ========================================================================
  // Tab Switching & Mounting
  // ========================================================================
  function switchTab(tabId) {
    if (!['wayback', 'exporter'].includes(tabId)) return;
    activeTab = tabId;
    localStorage.setItem(TAB_STORAGE_KEY, tabId);

    const tabBar = document.getElementById('cathub-tab-bar');
    if (tabBar) {
      tabBar.querySelectorAll('.ch-tab-btn').forEach((btn) => {
        const isCurrent = btn.getAttribute('data-tab') === tabId;
        btn.classList.toggle('active', isCurrent);
        btn.setAttribute('aria-selected', String(isCurrent));
      });
    }

    const root = document.getElementById('root');
    const mainEl = root ? root.querySelector('main') : null;
    const footerEl = root ? root.querySelector('footer') : null;
    const expPanel = document.getElementById('cathub-panel-export');

    if (mainEl) mainEl.classList.toggle('ch-hidden', tabId !== 'wayback');
    if (footerEl) footerEl.classList.toggle('ch-hidden', tabId !== 'wayback');
    if (expPanel) expPanel.classList.toggle('ch-hidden', tabId !== 'exporter');
  }

  function mountTabsIfReady() {
    if (document.getElementById('cathub-tab-bar')) return true;
    const header = document.getElementById('main-header');
    if (!header || !header.parentElement) return false;

    injectStyles();

    const tabBar = createTabBar();
    const expPanel = createExporterPanel();

    header.insertAdjacentElement('afterend', tabBar);
    tabBar.insertAdjacentElement('afterend', expPanel);

    wireExporterEvents();
    switchTab(activeTab);
    return true;
  }

  function boot() {
    if (mountTabsIfReady()) return;
    const observer = new MutationObserver(() => {
      if (mountTabsIfReady()) {
        observer.disconnect();
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
