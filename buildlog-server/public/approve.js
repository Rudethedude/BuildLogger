// The page someone outside the company sees. It can do three things: read one
// report, fetch the photos in it, and record an approval. There is no session
// here and nothing to sign in to.
(function () {
  var token = (location.pathname.match(/\/r\/([A-Za-z0-9_-]+)/) || [])[1] || '';
  var sheet = document.getElementById('sheet');
  var docWrap = document.getElementById('docWrap');
  var state = document.getElementById('state');
  var bar = document.getElementById('bar');
  var dlg = document.getElementById('dlg');

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }

  function when(iso) {
    if (!iso) return '';
    var d = new Date(iso);
    if (isNaN(d)) return iso;
    return d.toLocaleString(undefined,
      { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function showApproved(name, at, note) {
    state.hidden = false;
    state.innerHTML = '<span aria-hidden="true">✓</span><span><b>Approved by ' + esc(name) + '</b>' +
      esc(when(at)) + (note ? '<br>“' + esc(note) + '”' : '') + '</span>';
    document.getElementById('approveBtn').hidden = true;
    document.getElementById('who').textContent = 'Approved ' + when(at);
    document.getElementById('intro').textContent =
      'This report has been approved. It is kept here for your records.';
  }

  // Photos come through the link, which only serves the ones in this report.
  function hydrate(root) {
    var imgs = root.querySelectorAll('img[data-blob]');
    for (var i = 0; i < imgs.length; i++) {
      imgs[i].src = '/api/share/' + encodeURIComponent(token) + '/blob/' +
        encodeURIComponent(imgs[i].getAttribute('data-blob'));
      imgs[i].removeAttribute('data-blob');
    }
  }

  // The document is a fixed-width page. On a narrow screen it is scaled, not
  // rewrapped, so what the client reads is the page the office laid out.
  function fit() {
    var doc = docWrap.firstElementChild;
    if (!doc) return;
    doc.style.transform = '';
    docWrap.style.height = '';
    var room = docWrap.clientWidth;
    var wide = doc.offsetWidth;
    if (!room || !wide) return;
    var k = Math.min(1, room / wide);
    doc.style.transform = k < 1 ? 'scale(' + k + ')' : '';
    docWrap.style.height = Math.ceil(doc.offsetHeight * k) + 'px';
  }
  window.addEventListener('resize', fit);

  function load() {
    fetch('/api/share/' + encodeURIComponent(token))
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) {
          docWrap.textContent = res.j && res.j.error
            ? res.j.error : 'This link has expired or been turned off.';
          return;
        }
        var d = res.j;
        document.getElementById('company').textContent = d.company || 'BuildLogger';
        document.getElementById('heading').textContent = d.title || 'Report for approval';
        document.title = (d.title || 'Report') + (d.projectName ? ' — ' + d.projectName : '');
        document.getElementById('docCSS').textContent = d.css || '';
        docWrap.innerHTML = '<div class="bl-doc">' + (d.html || '') + '</div>';
        hydrate(docWrap);
        fit();
        bar.hidden = false;
        if (d.approvedAt) showApproved(d.approvedName, d.approvedAt, d.approvedNote);
      })
      .catch(function () { sheet.textContent = 'Could not load this report. Try again shortly.'; });
  }

  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
  document.getElementById('approveBtn').addEventListener('click', function () {
    document.getElementById('err').hidden = true;
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
    document.getElementById('nm').focus();
  });
  document.getElementById('cancelBtn').addEventListener('click', function () {
    if (dlg.close) dlg.close(); else dlg.removeAttribute('open');
  });
  document.getElementById('confirmBtn').addEventListener('click', function () {
    var btn = this;
    var name = document.getElementById('nm').value.trim();
    var err = document.getElementById('err');
    if (name.length < 2) {
      err.textContent = 'Please type your name.'; err.hidden = false; return;
    }
    btn.disabled = true;
    fetch('/api/share/' + encodeURIComponent(token) + '/approve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name, note: document.getElementById('nt').value.trim() }),
    })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        btn.disabled = false;
        if (!res.ok) {
          err.textContent = (res.j && res.j.error) || 'Could not record that.';
          err.hidden = false;
          return;
        }
        if (dlg.close) dlg.close(); else dlg.removeAttribute('open');
        showApproved(res.j.approvedName, res.j.approvedAt, res.j.approvedNote);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      })
      .catch(function () {
        btn.disabled = false;
        err.textContent = 'No connection. Try again.'; err.hidden = false;
      });
  });

  if (!token) docWrap.textContent = 'That link is not complete.';
  else load();
})();
