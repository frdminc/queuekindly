// @ts-check
// Same-origin, high-contrast responsive web UI designed for Echo Show Silk, phones, Chromebooks, and desktops.
// Zero external CDN assets, zero inline scripts/styles, standard system fonts.
import { escapeXml } from './domain.mjs';

export const APP_CSS = `
:root {
  color-scheme: dark;
  --bg: #0f172a;
  --card: #1e293b;
  --border: #334155;
  --text: #f8fafc;
  --muted: #cbd5e1;
  --primary: #2563eb;
  --primary-hover: #1d4ed8;
  --warn: #b45309;
  --urgent: #a21caf;
  --ok: #15803d;
  --danger: #b91c1c;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.45;
  font-size: 18px;
}
main {
  max-width: 780px;
  margin: 0 auto;
  padding: 16px;
}
header.topbar {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--border);
}
h1 { margin: 0; font-size: 1.5rem; }
h2 { margin: 0 0 10px 0; font-size: 1.25rem; }
.meta { color: var(--muted); font-size: 0.95rem; }
.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 16px;
  margin-bottom: 16px;
}
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
.badge {
  display: inline-block;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 0.85rem;
  font-weight: 600;
  background: #334155;
  color: var(--text);
}
.badge-yellow { background: var(--warn); }
.badge-urgent { background: var(--urgent); }
.badge-off { background: #334155; }
.badge-ok { background: var(--ok); }
label { display: block; margin-bottom: 8px; font-weight: 600; }
input[type="text"], input[type="password"], input[type="number"], select, textarea {
  width: 100%;
  min-height: 48px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: #0b1220;
  color: var(--text);
  font-size: 1rem;
  font-family: inherit;
}
textarea { min-height: 96px; resize: vertical; }
button, .btn {
  min-height: 52px;
  padding: 12px 20px;
  border: 0;
  border-radius: 10px;
  font-size: 1rem;
  font-weight: 700;
  cursor: pointer;
  color: var(--text);
  background: var(--primary);
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
button:hover, .btn:hover { background: var(--primary-hover); }
button.secondary, .btn.secondary { background: #334155; }
button.danger { background: var(--danger); }
button.ok { background: var(--ok); }
button:disabled { opacity: 0.55; cursor: not-allowed; }
.status {
  padding: 12px;
  border-radius: 8px;
  background: #0b1220;
  border: 1px solid var(--border);
  margin-bottom: 12px;
}
.note-item {
  padding: 12px;
  border-radius: 8px;
  background: #0b1220;
  border: 1px solid var(--border);
  margin-bottom: 10px;
}
.note-body { margin: 8px 0; white-space: pre-wrap; word-break: break-word; font-size: 1.05rem; }
.checkbox-row { display: flex; align-items: center; gap: 10px; margin: 10px 0; }
.checkbox-row input[type="checkbox"] { width: 24px; height: 24px; }
details summary { cursor: pointer; font-weight: 700; padding: 6px 0; }
footer {
  margin-top: 24px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 0.9rem;
  color: var(--muted);
}
footer a { color: #93c5fd; }
.hidden { display: none; }
`.trim() + '\n';

export const APP_JS = `
(function () {
  var meta = document.querySelector('meta[name="csrf-token"]');
  var csrf = meta ? meta.getAttribute('content') : '';
  var statusEl = document.getElementById('status');
  var currentDraft = null;

  function setStatus(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('hidden', !msg);
  }

  function api(method, path, body, extraHeaders) {
    var headers = { 'X-CSRF-Token': csrf };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (extraHeaders) {
      Object.keys(extraHeaders).forEach(function (k) { headers[k] = extraHeaders[k]; });
    }
    return fetch(path, {
      method: method,
      credentials: 'same-origin',
      headers: headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || ('Request failed: ' + res.status));
        return data;
      });
    });
  }

  function makeIdemKey() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return String(Date.now()) + '-' + String(Math.random()).slice(2);
  }

  function clearEl(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function fmtTime(ms) {
    try { return new Date(ms).toLocaleString(); } catch (_) { return ''; }
  }

  function renderState(data) {
    document.getElementById('identity').textContent = 'Signed in as ' + data.principal.displayName;
    var ind = document.getElementById('indicator-badge');
    ind.textContent = 'Lamp: ' + data.indicator.desiredState;
    ind.className = 'badge badge-' + data.indicator.desiredState;

    var recSelect = document.getElementById('recipient');
    var prevVal = recSelect.value;
    clearEl(recSelect);
    data.contacts.forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.label + (c.urgentOptIn ? ' (urgent allowed)' : '');
      if (c.id === prevVal || (!prevVal && c.id === data.principal.defaultRecipientId)) {
        opt.selected = true;
      }
      recSelect.appendChild(opt);
    });

    currentDraft = data.draft;
    var reviewBox = document.getElementById('review-box');
    var composeBox = document.getElementById('compose-box');
    if (currentDraft && currentDraft.confirmedUntil > Date.now()) {
      document.getElementById('review-recipient').textContent = 'To ' + currentDraft.recipientLabel + (currentDraft.urgent ? ' (URGENT)' : '');
      document.getElementById('review-text').textContent = currentDraft.text;
      reviewBox.classList.remove('hidden');
      composeBox.classList.add('hidden');
    } else {
      if (currentDraft && !document.getElementById('note-text').value) {
        document.getElementById('note-text').value = currentDraft.text;
        document.getElementById('note-urgent').checked = Boolean(currentDraft.urgent);
      }
      reviewBox.classList.add('hidden');
      composeBox.classList.remove('hidden');
    }

    document.getElementById('waiting-count').textContent = data.pendingInbox.length + ' waiting';
    var inboxEl = document.getElementById('inbox-list');
    clearEl(inboxEl);
    if (data.pendingInbox.length === 0) {
      var empty = document.createElement('p');
      empty.className = 'meta';
      empty.textContent = 'No waiting messages.';
      inboxEl.appendChild(empty);
    } else {
      data.pendingInbox.forEach(function (m) {
        var item = document.createElement('div');
        item.className = 'note-item';
        var head = document.createElement('div');
        head.className = 'row';
        var from = document.createElement('strong');
        from.textContent = 'From ' + m.fromLabel;
        head.appendChild(from);
        if (m.urgent) {
          var ub = document.createElement('span');
          ub.className = 'badge badge-urgent';
          ub.textContent = 'Urgent';
          head.appendChild(ub);
        }
        var when = document.createElement('span');
        when.className = 'meta';
        when.textContent = fmtTime(m.queuedAt);
        head.appendChild(when);
        item.appendChild(head);

        var body = document.createElement('div');
        body.className = 'note-body';
        body.textContent = m.text;
        item.appendChild(body);

        var ackBtn = document.createElement('button');
        ackBtn.type = 'button';
        ackBtn.className = 'ok';
        ackBtn.textContent = 'Mark heard';
        ackBtn.addEventListener('click', function () {
          ackBtn.disabled = true;
          api('POST', '/api/messages/' + encodeURIComponent(m.id) + '/ack', {}, { 'Idempotency-Key': makeIdemKey() })
            .then(function () { setStatus('Marked heard.'); return refresh(); })
            .catch(function (err) { ackBtn.disabled = false; setStatus(err.message); });
        });
        item.appendChild(ackBtn);
        inboxEl.appendChild(item);
      });
    }

    var histEl = document.getElementById('history-list');
    clearEl(histEl);
    if (data.history.length === 0) {
      var he = document.createElement('p');
      he.className = 'meta';
      he.textContent = 'No acknowledged messages yet.';
      histEl.appendChild(he);
    } else {
      data.history.forEach(function (m) {
        var row = document.createElement('div');
        row.className = 'note-item';
        var title = document.createElement('div');
        title.className = 'meta';
        title.textContent = (m.direction === 'received' ? 'From ' + m.fromLabel : 'To ' + m.toLabel) + ' · ' + fmtTime(m.acknowledgedAt);
        var txt = document.createElement('div');
        txt.className = 'note-body';
        txt.textContent = m.text;
        row.appendChild(title);
        row.appendChild(txt);
        histEl.appendChild(row);
      });
    }

    document.getElementById('focus-mode').checked = Boolean(data.principal.focusMode);
    document.getElementById('urgent-opt-in').checked = Boolean(data.principal.urgentOptIn);
    document.getElementById('urgent-max').value = String(data.principal.urgentMaxPerHour);
    document.getElementById('touch-only').checked = Boolean(data.principal.requireTouchConfirm);
  }

  function refresh() {
    return api('GET', '/api/state').then(renderState).catch(function (err) { setStatus(err.message); });
  }

  document.getElementById('review-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    var text = document.getElementById('note-text').value;
    var recipientId = document.getElementById('recipient').value;
    var urgent = document.getElementById('note-urgent').checked;
    api('POST', '/api/drafts/review', { text: text, recipientId: recipientId, urgent: urgent })
      .then(function () { setStatus('Review the note carefully, then press Deliver.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('deliver-btn').addEventListener('click', function () {
    if (!currentDraft) return;
    api('POST', '/api/drafts/deliver', {
      draftId: currentDraft.id,
      revision: currentDraft.revision,
      nonce: currentDraft.nonce
    }, { 'Idempotency-Key': makeIdemKey() })
      .then(function (res) {
        if (res.status === 'sent') {
          document.getElementById('note-text').value = '';
          document.getElementById('note-urgent').checked = false;
          setStatus('Sent.');
        } else {
          setStatus('Review draft again before delivering.');
        }
        return refresh();
      })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('edit-btn').addEventListener('click', function () {
    if (!currentDraft) return;
    document.getElementById('note-text').value = currentDraft.text;
    document.getElementById('note-urgent').checked = Boolean(currentDraft.urgent);
    api('POST', '/api/drafts/disarm', {})
      .then(function () { setStatus('Editing draft. Confirmation disarmed; nothing was sent.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('cancel-btn').addEventListener('click', function () {
    api('POST', '/api/drafts/cancel', {})
      .then(function () { document.getElementById('note-text').value = ''; setStatus('Cancelled.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('settings-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    api('POST', '/api/settings', {
      focusMode: document.getElementById('focus-mode').checked,
      urgentOptIn: document.getElementById('urgent-opt-in').checked,
      urgentMaxPerHour: Number(document.getElementById('urgent-max').value),
      requireTouchConfirm: document.getElementById('touch-only').checked
    })
      .then(function () { setStatus('Settings saved.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('refresh-btn').addEventListener('click', refresh);
  refresh();
})();
`.trim() + '\n';

/**
 * Shared HTML page wrapper.
 * @param {{ title: string, body: string, csrfToken?: string, script?: boolean, sourceUrl: string }} opts
 */
function pageShell(opts) {
  const csrfMeta = opts.csrfToken
    ? `<meta name="csrf-token" content="${escapeXml(opts.csrfToken)}">`
    : '';
  const scriptTag = opts.script ? `<script src="/app.js"></script>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${csrfMeta}
  <title>${escapeXml(opts.title)}</title>
  <link rel="stylesheet" href="/app.css">
</head>
<body>
  <main>
    ${opts.body}
    <footer>
      <p>If it can wait, queue it. Not an emergency or medical service.</p>
      <p><a href="${escapeXml(opts.sourceUrl)}">Corresponding Source (AGPL-3.0-or-later)</a></p>
    </footer>
  </main>
  ${scriptTag}
</body>
</html>
`;
}

/**
 * @param {{ displayName: string, error?: string, nextPath?: string, sourceUrl: string }} opts
 */
export function renderLoginPage(opts) {
  const errHtml = opts.error
    ? `<div class="status" role="alert">${escapeXml(opts.error)}</div>`
    : '';
  return pageShell({
    title: `Sign in — ${opts.displayName}`,
    sourceUrl: opts.sourceUrl,
    body: `
      <header class="topbar">
        <h1>${escapeXml(opts.displayName)}</h1>
      </header>
      <section class="card">
        <h2>Sign in</h2>
        <p class="meta">Each household member signs in with their own account.</p>
        ${errHtml}
        <form method="post" action="/login">
          <input type="hidden" name="next" value="${escapeXml(opts.nextPath || '/')}">
          <label for="handle">Account handle</label>
          <input id="handle" name="handle" type="text" autocomplete="username" required>
          <label for="password" style="margin-top:12px">Password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required>
          <div style="margin-top:16px">
            <button type="submit">Sign in</button>
          </div>
        </form>
      </section>
    `,
  });
}

/**
 * @param {{ displayName: string, principalDisplayName: string, clientId: string, redirectUri: string, state: string, scope: string, codeChallenge: string, codeChallengeMethod: string, csrfToken: string, sourceUrl: string }} opts
 */
export function renderOAuthConsentPage(opts) {
  return pageShell({
    title: `Link account — ${opts.displayName}`,
    csrfToken: opts.csrfToken,
    sourceUrl: opts.sourceUrl,
    body: `
      <header class="topbar">
        <h1>${escapeXml(opts.displayName)}</h1>
      </header>
      <section class="card">
        <h2>Link Alexa account</h2>
        <p>Allow <strong>${escapeXml(opts.clientId)}</strong> to access ${escapeXml(opts.displayName)} as <strong>${escapeXml(opts.principalDisplayName)}</strong>.</p>
        <p class="meta">Amazon Household tip: verify this matches the active adult account in your Alexa app before linking.</p>
        <form method="post" action="/oauth/authorize" class="row" style="margin-top:16px">
          <input type="hidden" name="csrf" value="${escapeXml(opts.csrfToken)}">
          <input type="hidden" name="response_type" value="code">
          <input type="hidden" name="client_id" value="${escapeXml(opts.clientId)}">
          <input type="hidden" name="redirect_uri" value="${escapeXml(opts.redirectUri)}">
          <input type="hidden" name="state" value="${escapeXml(opts.state)}">
          <input type="hidden" name="scope" value="${escapeXml(opts.scope)}">
          <input type="hidden" name="code_challenge" value="${escapeXml(opts.codeChallenge)}">
          <input type="hidden" name="code_challenge_method" value="${escapeXml(opts.codeChallengeMethod)}">
          <button type="submit" name="decision" value="allow">Allow &amp; Link</button>
          <button type="submit" name="decision" value="deny" class="secondary">Cancel</button>
        </form>
      </section>
    `,
  });
}

/**
 * Send-first responsive inbox page (optimized for Echo Show Silk & mobile touch).
 * @param {{ displayName: string, principalDisplayName: string, csrfToken: string, sourceUrl: string }} opts
 */
export function renderAppPage(opts) {
  return pageShell({
    title: opts.displayName,
    csrfToken: opts.csrfToken,
    sourceUrl: opts.sourceUrl,
    script: true,
    body: `
      <header class="topbar">
        <div>
          <h1>${escapeXml(opts.displayName)}</h1>
          <div id="identity" class="meta">Signed in as ${escapeXml(opts.principalDisplayName)}</div>
        </div>
        <div class="row">
          <span id="indicator-badge" class="badge badge-off">Lamp: off</span>
          <button id="refresh-btn" type="button" class="secondary">Refresh</button>
          <form method="post" action="/logout">
            <input type="hidden" name="csrf" value="${escapeXml(opts.csrfToken)}">
            <button type="submit" class="secondary">Sign out</button>
          </form>
        </div>
      </header>

      <div id="status" class="status hidden" role="status" aria-live="polite"></div>

      <section class="card">
        <h2>1. Send a note</h2>
        <p class="meta">Type a short note, press Review, then press Deliver. Nothing sends until you press Deliver.</p>
        <div id="compose-box">
          <form id="review-form">
            <label for="recipient">To</label>
            <select id="recipient" required></select>
            <label for="note-text" style="margin-top:12px">Message (1–500 characters)</label>
            <textarea id="note-text" maxlength="500" placeholder="Write a quiet note..." required></textarea>
            <div class="checkbox-row">
              <input id="note-urgent" type="checkbox">
              <label for="note-urgent" style="margin:0">Mark urgent (only works if recipient opted in)</label>
            </div>
            <button type="submit">Review</button>
          </form>
        </div>
        <div id="review-box" class="hidden">
          <p><strong id="review-recipient"></strong></p>
          <div id="review-text" class="note-item note-body"></div>
          <div class="row">
            <button id="deliver-btn" type="button" class="ok">Deliver</button>
            <button id="edit-btn" type="button" class="secondary">Edit</button>
            <button id="cancel-btn" type="button" class="danger">Cancel</button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="row" style="justify-content:space-between">
          <h2>2. Waiting messages</h2>
          <span id="waiting-count" class="badge">0 waiting</span>
        </div>
        <p class="meta">Reading here never clears a message. Tap Mark heard when finished.</p>
        <div id="inbox-list"></div>
      </section>

      <section class="card">
        <details>
          <summary>History (acknowledged notes)</summary>
          <div id="history-list" style="margin-top:10px"></div>
        </details>
      </section>

      <section class="card">
        <details>
          <summary>Settings &amp; Export</summary>
          <form id="settings-form" style="margin-top:10px">
            <div class="checkbox-row">
              <input id="focus-mode" type="checkbox">
              <label for="focus-mode" style="margin:0">Focus mode (keep indicator lamp off while preserving messages)</label>
            </div>
            <div class="checkbox-row">
              <input id="urgent-opt-in" type="checkbox">
              <label for="urgent-opt-in" style="margin:0">Allow opted-in urgent alerts to light magenta</label>
            </div>
            <label for="urgent-max">Urgent limit per sender per hour</label>
            <input id="urgent-max" type="number" min="1" max="20" value="2">
            <div class="checkbox-row">
              <input id="touch-only" type="checkbox">
              <label for="touch-only" style="margin:0">Require touch or web confirmation to Deliver (blocks voice Deliver)</label>
            </div>
            <div class="row" style="margin-top:12px">
              <button type="submit">Save settings</button>
              <a class="btn secondary" href="/api/export">Export JSON</a>
            </div>
          </form>
        </details>
      </section>
    `,
  });
}
