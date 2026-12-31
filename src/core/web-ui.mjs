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
audio { width: 100%; margin: 8px 0; }
.voice-box { margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--border); }
.file-input { display: block; width: 100%; margin: 8px 0; color: var(--muted); }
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
.row-between { justify-content: space-between; }
.mt-8 { margin-top: 8px; }
.mt-10 { margin-top: 10px; }
.mt-12 { margin-top: 12px; }
.mt-16 { margin-top: 16px; }
.m-0 { margin: 0; }
.hidden { display: none; }
`.trim() + '\n';

export const APP_JS = `
(function () {
  var meta = document.querySelector('meta[name="csrf-token"]');
  var csrf = meta ? meta.getAttribute('content') : '';
  var statusEl = document.getElementById('status');
  var currentDraft = null;
  var recorder = null;
  var recordPending = false;
  var recordChunks = [];
  var recordStartedAt = 0;
  var pendingAudioBlob = null;
  var pendingAudioDurationMs = 0;
  var previewObjectUrl = null;

  function setStatus(msg) {
    if (!statusEl) return;
    statusEl.textContent = msg || '';
    statusEl.classList.toggle('hidden', !msg);
  }

  function clearPreviewUrl() {
    if (previewObjectUrl) {
      URL.revokeObjectURL(previewObjectUrl);
      previewObjectUrl = null;
    }
  }

  function chooseMimeType() {
    if (!window.MediaRecorder || !window.MediaRecorder.isTypeSupported) return '';
    var prefs = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg'];
    for (var i = 0; i < prefs.length; i++) {
      if (window.MediaRecorder.isTypeSupported(prefs[i])) return prefs[i];
    }
    return '';
  }

  function renderFormatBadge(container, echoPlayable) {
    var fb = document.createElement('span');
    fb.className = echoPlayable ? 'badge badge-ok' : 'badge';
    fb.textContent = echoPlayable ? 'Echo & Web' : 'Web playback';
    container.appendChild(fb);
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
    if (data.contacts.length === 0) {
      var noOpt = document.createElement('option');
      noOpt.value = '';
      noOpt.textContent = 'No contacts linked yet';
      noOpt.disabled = true;
      noOpt.selected = true;
      recSelect.appendChild(noOpt);
    } else if (data.contacts.length > 1) {
      var allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = 'All household contacts (Queued Announce — ' + data.contacts.length + ')';
      if (prevVal === 'all') allOpt.selected = true;
      recSelect.appendChild(allOpt);
    }
    data.contacts.forEach(function (c) {
      var opt = document.createElement('option');
      opt.value = c.id;
      opt.textContent = c.label + (c.urgentOptIn ? ' (urgent allowed)' : '');
      if (c.id === prevVal || (!prevVal && c.id === data.principal.defaultRecipientId)) {
        opt.selected = true;
      }
      recSelect.appendChild(opt);
    });

    var defSelect = document.getElementById('default-recipient');
    clearEl(defSelect);
    var noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = '(None)';
    if (!data.principal.defaultRecipientId) noneOpt.selected = true;
    defSelect.appendChild(noneOpt);
    data.contacts.forEach(function (c) {
      var dOpt = document.createElement('option');
      dOpt.value = c.id;
      dOpt.textContent = c.label;
      if (c.id === data.principal.defaultRecipientId) dOpt.selected = true;
      defSelect.appendChild(dOpt);
    });

    currentDraft = data.draft;
    var reviewBox = document.getElementById('review-box');
    var composeBox = document.getElementById('compose-box');
    var pausedVoiceBox = document.getElementById('paused-voice-box');
    var pausedVoiceAudio = document.getElementById('paused-voice-audio');
    var pausedVoiceFormat = document.getElementById('paused-voice-format');
    var pausedVoiceCaption = document.getElementById('paused-voice-caption');
    var reviewAudio = document.getElementById('review-audio');
    var reviewFormat = document.getElementById('review-format');
    var editBtn = document.getElementById('edit-btn');
    var isConfirmed = Boolean(
      currentDraft &&
        (currentDraft.confirmationActive !== undefined
          ? currentDraft.confirmationActive
          : currentDraft.confirmedUntil > Date.now())
    );
    if (isConfirmed) {
      pausedVoiceAudio.removeAttribute('src');
      pausedVoiceBox.classList.add('hidden');
      var labelPrefix = currentDraft.kind === 'voice_memo' ? 'Voice memo to ' : 'To ';
      document.getElementById('review-recipient').textContent = labelPrefix + currentDraft.recipientLabel + (currentDraft.urgent ? ' (URGENT)' : '');
      document.getElementById('review-text').textContent = currentDraft.text || (currentDraft.kind === 'voice_memo' ? '(No caption)' : '');
      clearEl(reviewFormat);
      if (currentDraft.kind === 'voice_memo') {
        renderFormatBadge(reviewFormat, Boolean(currentDraft.echoPlayable));
        reviewAudio.src = '/api/drafts/audio?rev=' + encodeURIComponent(String(currentDraft.revision));
        reviewAudio.classList.remove('hidden');
        editBtn.classList.add('hidden');
      } else {
        reviewAudio.removeAttribute('src');
        reviewAudio.classList.add('hidden');
        editBtn.classList.remove('hidden');
      }
      reviewBox.classList.remove('hidden');
      composeBox.classList.add('hidden');
    } else {
      if (currentDraft && currentDraft.kind === 'voice_memo') {
        document.getElementById('paused-voice-recipient').textContent =
          'Voice memo to ' + currentDraft.recipientLabel + (currentDraft.urgent ? ' (URGENT)' : '');
        clearEl(pausedVoiceFormat);
        renderFormatBadge(pausedVoiceFormat, Boolean(currentDraft.echoPlayable));
        pausedVoiceAudio.src = '/api/drafts/audio?rev=' + encodeURIComponent(String(currentDraft.revision));
        if (currentDraft.text) {
          pausedVoiceCaption.textContent = currentDraft.text;
          pausedVoiceCaption.classList.remove('hidden');
        } else {
          pausedVoiceCaption.textContent = '';
          pausedVoiceCaption.classList.add('hidden');
        }
        pausedVoiceBox.classList.remove('hidden');
      } else {
        pausedVoiceAudio.removeAttribute('src');
        pausedVoiceBox.classList.add('hidden');
        if (currentDraft && currentDraft.kind !== 'voice_memo' && !document.getElementById('note-text').value) {
          document.getElementById('note-text').value = currentDraft.text;
          document.getElementById('note-urgent').checked = Boolean(currentDraft.urgent);
        }
      }
      reviewAudio.removeAttribute('src');
      reviewAudio.classList.add('hidden');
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
        if (m.kind === 'voice_memo') {
          renderFormatBadge(head, Boolean(m.echoPlayable));
        }
        var when = document.createElement('span');
        when.className = 'meta';
        when.textContent = fmtTime(m.queuedAt);
        head.appendChild(when);
        item.appendChild(head);

        if (m.kind === 'voice_memo') {
          var player = document.createElement('audio');
          player.controls = true;
          player.preload = 'none';
          player.src = '/api/messages/' + encodeURIComponent(m.id) + '/audio';
          item.appendChild(player);
        }
        if (m.transcript || m.text) {
          var body = document.createElement('div');
          body.className = 'note-body';
          body.textContent = m.transcript || m.text;
          item.appendChild(body);
        }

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
        title.className = 'row';
        var who = document.createElement('span');
        who.className = 'meta';
        who.textContent = (m.direction === 'received' ? 'From ' + m.fromLabel : 'To ' + m.toLabel) + ' · ' + fmtTime(m.acknowledgedAt);
        title.appendChild(who);
        if (m.kind === 'voice_memo') {
          renderFormatBadge(title, Boolean(m.echoPlayable));
        }
        row.appendChild(title);
        if (m.kind === 'voice_memo') {
          var hp = document.createElement('audio');
          hp.controls = true;
          hp.preload = 'none';
          hp.src = '/api/messages/' + encodeURIComponent(m.id) + '/audio';
          row.appendChild(hp);
        }
        if (m.transcript || m.text) {
          var txt = document.createElement('div');
          txt.className = 'note-body';
          txt.textContent = m.transcript || m.text;
          row.appendChild(txt);
        }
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

  document.getElementById('rereview-voice-btn').addEventListener('click', function () {
    api('POST', '/api/drafts/rereview', {})
      .then(function () { setStatus('Listen to your draft, then press Deliver.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('discard-paused-voice-btn').addEventListener('click', function () {
    api('POST', '/api/drafts/cancel', {})
      .then(function () { setStatus('Cancelled.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('settings-form').addEventListener('submit', function (ev) {
    ev.preventDefault();
    api('POST', '/api/settings', {
      focusMode: document.getElementById('focus-mode').checked,
      urgentOptIn: document.getElementById('urgent-opt-in').checked,
      urgentMaxPerHour: Number(document.getElementById('urgent-max').value),
      requireTouchConfirm: document.getElementById('touch-only').checked,
      defaultRecipientId: document.getElementById('default-recipient').value || null
    })
      .then(function () { setStatus('Settings saved.'); return refresh(); })
      .catch(function (err) { setStatus(err.message); });
  });

  document.getElementById('revoke-alexa-btn').addEventListener('click', function () {
    api('POST', '/api/alexa/revoke', {})
      .then(function (res) {
        setStatus('Unlinked Alexa access (' + res.revokedTokens + ' token(s), ' + res.revokedLinks + ' link(s) revoked).');
        return refresh();
      })
      .catch(function (err) { setStatus(err.message); });
  });

  var recordBtn = document.getElementById('record-btn');
  var stopBtn = document.getElementById('stop-btn');
  var voiceFile = document.getElementById('voice-file');
  var voiceReviewBtn = document.getElementById('voice-review-btn');
  var voicePreview = document.getElementById('voice-preview');
  var voiceSupport = document.getElementById('voice-support');

  var canRecord = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.MediaRecorder);
  if (!canRecord) {
    recordBtn.disabled = true;
    voiceSupport.textContent = 'Direct browser recording is unavailable on this device (for example, Echo Show Silk is unverified). You can attach an MP3 or M4A file or type a text note above.';
  } else {
    voiceSupport.textContent = 'Tap Record to capture a short clip (up to 2 MB). Nothing sends until you press Review voice memo and then Deliver.';
  }

  recordBtn.addEventListener('click', function () {
    if (!canRecord || recordPending || (recorder && recorder.state !== 'inactive')) return;
    recordPending = true;
    recordBtn.disabled = true;
    navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      recordPending = false;
      recordChunks = [];
      pendingAudioBlob = null;
      pendingAudioDurationMs = 0;
      clearPreviewUrl();
      var mime = chooseMimeType();
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recordStartedAt = Date.now();
      recorder.addEventListener('dataavailable', function (ev) {
        if (ev.data && ev.data.size > 0) recordChunks.push(ev.data);
      });
      recorder.addEventListener('stop', function () {
        stream.getTracks().forEach(function (t) { t.stop(); });
        var rawType = recorder.mimeType || mime || 'audio/webm';
        pendingAudioBlob = new Blob(recordChunks, { type: rawType });
        pendingAudioDurationMs = Math.max(200, Math.min(120000, Date.now() - recordStartedAt));
        previewObjectUrl = URL.createObjectURL(pendingAudioBlob);
        voicePreview.src = previewObjectUrl;
        voicePreview.classList.remove('hidden');
        voiceReviewBtn.disabled = false;
        recordBtn.disabled = false;
        recordBtn.classList.remove('hidden');
        stopBtn.classList.add('hidden');
        setStatus('Voice clip captured. Tap Review voice memo before delivering.');
      });
      recorder.start();
      recordBtn.classList.add('hidden');
      stopBtn.classList.remove('hidden');
      voiceReviewBtn.disabled = true;
      setStatus('Recording voice memo...');
    }).catch(function () {
      recordPending = false;
      recordBtn.disabled = false;
      setStatus('Microphone unavailable. Attach an MP3/M4A file or type a note above.');
    });
  });

  stopBtn.addEventListener('click', function () {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  });

  voiceFile.addEventListener('change', function () {
    var f = voiceFile.files && voiceFile.files[0];
    if (!f) {
      pendingAudioBlob = null;
      voiceReviewBtn.disabled = true;
      return;
    }
    clearPreviewUrl();
    pendingAudioBlob = f;
    pendingAudioDurationMs = 0;
    previewObjectUrl = URL.createObjectURL(f);
    voicePreview.src = previewObjectUrl;
    voicePreview.classList.remove('hidden');
    voiceReviewBtn.disabled = false;
    setStatus('Audio file selected. Tap Review voice memo before delivering.');
  });

  voiceReviewBtn.addEventListener('click', function () {
    if (!pendingAudioBlob) return;
    var headers = {
      'X-CSRF-Token': csrf,
      'X-QK-Recipient-Id': document.getElementById('recipient').value,
      'X-QK-Urgent': document.getElementById('note-urgent').checked ? '1' : '0',
      'X-QK-Caption': encodeURIComponent(document.getElementById('voice-caption').value || ''),
      'Content-Type': 'application/octet-stream'
    };
    if (pendingAudioDurationMs >= 200) {
      headers['X-QK-Duration-Ms'] = String(pendingAudioDurationMs);
    }
    voiceReviewBtn.disabled = true;
    fetch('/api/drafts/voice-memo', {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: pendingAudioBlob
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || ('Upload failed: ' + res.status));
        return data;
      });
    }).then(function () {
      pendingAudioBlob = null;
      pendingAudioDurationMs = 0;
      clearPreviewUrl();
      voiceFile.value = '';
      document.getElementById('voice-caption').value = '';
      voicePreview.removeAttribute('src');
      voicePreview.classList.add('hidden');
      setStatus('Listen to your draft, then press Deliver.');
      return refresh();
    }).catch(function (err) {
      voiceReviewBtn.disabled = false;
      setStatus(err.message);
    });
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
      <p>
        <a href="/privacy">Privacy</a> ·
        <a href="/terms">Terms</a> ·
        <a href="${escapeXml(opts.sourceUrl)}">Corresponding Source (AGPL-3.0-or-later)</a>
      </p>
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
          <label for="password" class="mt-12">Password</label>
          <input id="password" name="password" type="password" autocomplete="current-password" required>
          <div class="mt-16">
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
        <form method="post" action="/oauth/authorize" class="row mt-16">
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
 * Public Privacy Policy page (ASK Distribution / Validation prerequisite).
 * Reconciled directly against runtime data flows in src/core/.
 * @param {{ displayName: string, sourceUrl: string, operatorName?: string, privacyContact?: string }} opts
 */
export function renderPrivacyPage(opts) {
  const operatorName = opts.operatorName?.trim() || `the operator of this ${opts.displayName} instance`;
  const privacyContact = opts.privacyContact?.trim() || 'Contact the household operator who invited you.';
  return pageShell({
    title: `Privacy Policy — ${opts.displayName}`,
    sourceUrl: opts.sourceUrl,
    body: `
      <header class="topbar">
        <h1>${escapeXml(opts.displayName)} — Privacy Policy</h1>
      </header>
      <section class="card">
        <h2>Operator &amp; contact</h2>
        <p>${escapeXml(opts.displayName)} is operated by <strong>${escapeXml(operatorName)}</strong>. Privacy, export, unlinking, and deletion requests: ${escapeXml(privacyContact)}</p>
        <h2>Private, invite-only, no ads, not for children under 13</h2>
        <p>${escapeXml(opts.displayName)} is an open-source, invite-only asynchronous household communication service. There is no public directory, public feed, advertising, or third-party tracking/analytics. This service is intended for invited adults and is not directed to children under 13.</p>
        <h2>What data we store</h2>
        <p>Account handle, display name, salted <code>scrypt</code> password hash, linked contacts, invite-code SHA-256 hashes and optional invite notes, Alexa account identifier (<code>alexa_user_id</code>), OAuth and web session token SHA-256 hashes, strictly necessary auth cookie (<code>qk_session</code>, 7-day TTL; OAuth authorization codes 5 min, access tokens 1 hour, refresh tokens 30 days), active single- and multi-recipient drafts, queued and acknowledged text notes (1–500 characters), optional voice-memo audio files (up to 2 MB: MP3, M4A/MP4, WebM, Ogg, or WAV), optional captions/transcripts, playback cursors and offered/acknowledged timestamps, user preferences (<code>focus_mode</code>, <code>urgent_opt_in</code>, <code>urgent_max_per_hour</code>, <code>require_touch_confirm</code>, default recipient), 24-hour idempotency receipts (which may briefly cache request responses for deduplication), and 1-hour urgent rate-limit counters.</p>
        <h2>Voice-memo playback, infrastructure &amp; logs</h2>
        <p>When Alexa <code>AudioPlayer</code> playback is enabled, Amazon Alexa fetches compatible MP3/M4A voice memos from short-lived (5-minute) HMAC-SHA256-signed HTTPS URLs (<code>/media/audio/:id</code>, <code>Cache-Control: no-store</code>). Hosting infrastructure (such as Cloudflare Workers, Durable Objects, and R2, or a self-hosted server) processes standard network request metadata to deliver the service. Optional indicator relays (such as Voice Monkey or an operator webhook) receive only desired lamp state and target name (<code>off</code>, <code>yellow</code>, or <code>urgent</code>) — never message content, voice audio, or sender names. Server access logs record only redacted fields (<code>method</code>, <code>path</code>, <code>status</code>, <code>ms</code>) — never query strings, cookies, tokens, or message bodies.</p>
        <h2>Retention, encrypted backups, export &amp; deletion</h2>
        <p>Unacknowledged messages remain queued until you explicitly mark them heard. Acknowledged notes and unreferenced audio blobs are pruned after the configured retention window (default 90 days; shared household-announce audio blobs remain until every recipient copy is pruned). Encrypted <code>AES-256-GCM</code> snapshot backups may retain deleted records until backup rotation expires. You can export your data anytime at <code>/api/export</code>, revoke Alexa Account Linking, or request full account and audio deletion through the operator contact above.</p>
        <h2>Not an emergency service</h2>
        <p>${escapeXml(opts.displayName)} is not a medical device or emergency service. Do not rely on it for urgent safety communications.</p>
        <p><a class="btn secondary" href="/login">Back to sign in</a></p>
      </section>
    `,
  });
}

/**
 * Public Terms of Use page (ASK Distribution / Validation prerequisite).
 * @param {{ displayName: string, sourceUrl: string, operatorName?: string, privacyContact?: string }} opts
 */
export function renderTermsPage(opts) {
  const operatorName = opts.operatorName?.trim() || `the operator of this ${opts.displayName} instance`;
  const privacyContact = opts.privacyContact?.trim() || 'Contact the household operator who invited you.';
  return pageShell({
    title: `Terms of Use — ${opts.displayName}`,
    sourceUrl: opts.sourceUrl,
    body: `
      <header class="topbar">
        <h1>${escapeXml(opts.displayName)} — Terms of Use</h1>
      </header>
      <section class="card">
        <h2>Operator &amp; invite-only household use</h2>
        <p>This instance is operated by <strong>${escapeXml(operatorName)}</strong>. Access requires an explicit invitation and mutually linked contacts. Only send notes or voice memos to people who have agreed to receive them. Support/contact: ${escapeXml(privacyContact)}</p>
        <h2>Not for emergencies</h2>
        <p>${escapeXml(opts.displayName)} delays delivery and minimizes interruptions by design. It is not an emergency, medical, or alarm service.</p>
        <h2>User content &amp; safety</h2>
        <p>You are responsible for the text notes and voice memos you send. Recipients may disable urgent alerts, require touch confirmation, enable Focus Mode, revoke Alexa Account Linking, or ask the operator to block contacts and delete data.</p>
        <h2>Open-source license</h2>
        <p>The software is provided AS IS under the GNU Affero General Public License v3.0 or later (<code>AGPL-3.0-or-later</code>). See the Corresponding Source link below.</p>
        <p><a class="btn secondary" href="/login">Back to sign in</a></p>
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
          <div id="paused-voice-box" class="note-item hidden">
            <div class="row">
              <strong id="paused-voice-recipient"></strong>
              <span id="paused-voice-format"></span>
            </div>
            <p class="meta">Saved voice memo draft (review window expired — nothing was sent).</p>
            <audio id="paused-voice-audio" controls preload="metadata"></audio>
            <div id="paused-voice-caption" class="note-body hidden"></div>
            <div class="row">
              <button id="rereview-voice-btn" type="button">Review saved voice memo</button>
              <button id="discard-paused-voice-btn" type="button" class="danger">Discard</button>
            </div>
          </div>
          <form id="review-form">
            <label for="recipient">To</label>
            <select id="recipient" required></select>
            <label for="note-text" class="mt-12">Message (1–500 characters)</label>
            <textarea id="note-text" maxlength="500" placeholder="Write a quiet note..." required></textarea>
            <div class="checkbox-row">
              <input id="note-urgent" type="checkbox">
              <label for="note-urgent" class="m-0">Mark urgent (only works if recipient opted in)</label>
            </div>
            <button type="submit">Review</button>
          </form>
          <div class="voice-box">
            <h2>Or send a voice memo</h2>
            <p id="voice-support" class="meta"></p>
            <div class="row">
              <button id="record-btn" type="button">Record voice memo</button>
              <button id="stop-btn" type="button" class="danger hidden">Stop recording</button>
            </div>
            <label for="voice-file" class="mt-12">Attach audio (.mp3, .m4a, .webm, .ogg, .wav — up to 2 MB)</label>
            <input id="voice-file" class="file-input" type="file" accept="audio/mpeg,audio/mp4,audio/webm,audio/ogg,audio/wav,.mp3,.m4a,.webm,.ogg,.wav">
            <label for="voice-caption" class="mt-8">Optional short caption</label>
            <input id="voice-caption" type="text" maxlength="500" placeholder="Optional caption for silent reading">
            <audio id="voice-preview" controls preload="metadata" class="hidden"></audio>
            <div class="mt-10">
              <button id="voice-review-btn" type="button" disabled>Review voice memo</button>
            </div>
          </div>
        </div>
        <div id="review-box" class="hidden">
          <div class="row">
            <strong id="review-recipient"></strong>
            <span id="review-format"></span>
          </div>
          <audio id="review-audio" controls preload="metadata" class="hidden"></audio>
          <div id="review-text" class="note-item note-body"></div>
          <div class="row">
            <button id="deliver-btn" type="button" class="ok">Deliver</button>
            <button id="edit-btn" type="button" class="secondary">Edit</button>
            <button id="cancel-btn" type="button" class="danger">Cancel</button>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="row row-between">
          <h2>2. Waiting messages</h2>
          <span id="waiting-count" class="badge">0 waiting</span>
        </div>
        <p class="meta">Reading here never clears a message. Tap Mark heard when finished.</p>
        <div id="inbox-list"></div>
      </section>

      <section class="card">
        <details>
          <summary>History (acknowledged notes)</summary>
          <div id="history-list" class="mt-10"></div>
        </details>
      </section>

      <section class="card">
        <details>
          <summary>Settings &amp; Export</summary>
          <form id="settings-form" class="mt-10">
            <div class="checkbox-row">
              <input id="focus-mode" type="checkbox">
              <label for="focus-mode" class="m-0">Focus mode (keep indicator lamp off while preserving messages)</label>
            </div>
            <div class="checkbox-row">
              <input id="urgent-opt-in" type="checkbox">
              <label for="urgent-opt-in" class="m-0">Allow opted-in urgent alerts to light magenta</label>
            </div>
            <label for="urgent-max">Urgent limit per sender per hour</label>
            <input id="urgent-max" type="number" min="1" max="20" value="2">
            <div class="checkbox-row">
              <input id="touch-only" type="checkbox">
              <label for="touch-only" class="m-0">Require touch or web confirmation to Deliver (blocks voice Deliver)</label>
            </div>
            <label for="default-recipient" class="mt-12">Default recipient (for voice &amp; Echo Show)</label>
            <select id="default-recipient"></select>
            <div class="row mt-12">
              <button type="submit">Save settings</button>
              <a class="btn secondary" href="/api/export">Export JSON</a>
              <button id="revoke-alexa-btn" type="button" class="danger">Unlink Alexa devices</button>
            </div>
          </form>
        </details>
      </section>
    `,
  });
}
