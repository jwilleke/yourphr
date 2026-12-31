/* global document, window */
/*
 * yourPHR health dashboard: sorting and filtering in place (addons/phr, yourphr#1173).
 *
 * A file, not an inline script, so it runs under ngdpbase's nonce-based
 * script policy: no inline handlers, nothing run from a string. The page
 * works without it: every sort, status chip and filter is a link or a plain
 * form the server answers. This only makes them instant when the page holds
 * every row of the list (the server marks that with data-phr-complete="true").
 * When it does not (a long list over several pages), it does nothing and the
 * links do the work, so "Showing X of Y" is never about only part of a list.
 */
(function () {
  'use strict';
  // Several phr widgets on one page each load this file; it runs once.
  var root = document.documentElement;
  if (root.hasAttribute('data-phr-dashboard-js')) return;
  root.setAttribute('data-phr-dashboard-js', '');

  function rows(table) {
    return Array.prototype.slice.call(table.querySelectorAll('tr.phr-row'));
  }

  function cellKey(row, index) {
    var cell = row.children[index];
    return cell ? (cell.getAttribute('data-sort') || '') : '';
  }

  /** Sort the rows inside each body, never across bodies: ruled-out and withdrawn records stay in their own. */
  function sortTable(table, index, key, ascending) {
    Array.prototype.forEach.call(table.querySelectorAll('tbody'), function (body) {
      var list = Array.prototype.slice.call(body.querySelectorAll('tr.phr-row'));
      var sign = ascending ? 1 : -1;
      var order = list.map(function (row, i) { return { row: row, i: i, k: cellKey(row, index), n: cellKey(row, 0) }; });
      order.sort(function (a, b) {
        var c = 0;
        if (key === 'date') {
          // Undated rows sort last, whichever way the dates run.
          if (a.k === '' || b.k === '') return a.k === b.k ? a.i - b.i : (a.k === '' ? 1 : -1);
          c = a.k < b.k ? -sign : (a.k > b.k ? sign : 0);
          return c || a.i - b.i;
        }
        if (key === 'status') c = (Number(a.k) - Number(b.k)) * sign;
        if (c === 0) c = a.n.localeCompare(b.n, 'en', { numeric: true, sensitivity: 'base' }) * (key === 'name' ? sign : 1);
        return c || a.i - b.i;
      });
      order.forEach(function (o) { body.appendChild(o.row); });
    });
  }

  function init(list) {
    var table = list.querySelector('table.phr-table');
    if (!table) return;
    var input = list.querySelector('.phr-filter-input');
    var chips = Array.prototype.slice.call(list.querySelectorAll('.phr-chip'));
    var counter = list.querySelector('[data-phr-count]');
    var form = list.querySelector('.phr-filter-form');
    var state = { status: 'all', words: '' };
    var sortNote = '';

    var empty = document.createElement('p');
    empty.className = 'phr-nomatch';
    empty.hidden = true;
    empty.textContent = 'Nothing in this list matches. Choose “All” or clear the words.';
    table.parentNode.insertBefore(empty, table);

    function apply() {
      var shown = 0;
      var all = rows(table);
      all.forEach(function (row) {
        var okStatus = state.status === 'all' || row.getAttribute('data-bucket') === state.status;
        var okWords = state.words === '' || row.textContent.toLowerCase().indexOf(state.words) !== -1;
        row.hidden = !(okStatus && okWords);
        if (!row.hidden) shown++;
      });
      // A sub-heading with nothing under it is hidden too.
      Array.prototype.forEach.call(table.querySelectorAll('tbody'), function (body) {
        var head = body.querySelector('tr.phr-group-head');
        if (head) head.hidden = !body.querySelector('tr.phr-row:not([hidden])');
      });
      empty.hidden = shown !== 0;
      if (counter) counter.textContent = 'Showing ' + shown + ' of ' + all.length + sortNote;
    }

    chips.forEach(function (chip) {
      chip.addEventListener('click', function (event) {
        event.preventDefault();
        state.status = chip.getAttribute('data-status') || 'all';
        chips.forEach(function (c) {
          var on = c === chip;
          c.classList.toggle('is-active', on);
          if (on) c.setAttribute('aria-current', 'true'); else c.removeAttribute('aria-current');
        });
        apply();
      });
    });

    if (input) {
      input.addEventListener('input', function () {
        state.words = input.value.trim().toLowerCase();
        apply();
      });
    }
    if (form) {
      form.addEventListener('submit', function (event) { event.preventDefault(); });
    }

    var heads = Array.prototype.slice.call(table.querySelectorAll('th[data-key]'));
    heads.forEach(function (th) {
      var link = th.querySelector('a.phr-sort');
      if (!link) return;
      link.addEventListener('click', function (event) {
        event.preventDefault();
        var key = th.getAttribute('data-key');
        var current = th.getAttribute('aria-sort');
        var ascending = current === 'ascending' ? false : (current === 'descending' ? true : key !== 'date');
        heads.forEach(function (h) { h.setAttribute('aria-sort', 'none'); });
        th.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
        sortTable(table, Array.prototype.indexOf.call(th.parentNode.children, th), key, ascending);
        sortNote = ', sorted by ' + link.textContent.toLowerCase() + (ascending ? ' (A to Z or oldest first)' : ' (Z to A or newest first)');
        apply();
      });
    });
  }

  /*
   * The body map (yourphr#1173 step 4, #352): choosing a place, on the
   * outline or in the list of places, shows that place's records in place and
   * moves focus to their heading. Without this the same links ask the server.
   */
  function initBodyMap(map) {
    var groups = Array.prototype.slice.call(map.querySelectorAll('[data-phr-group]'));
    var showAll = map.querySelector('.phr-bm-showall');
    function choose(region, link) {
      groups.forEach(function (g) { g.hidden = region !== '' && g.getAttribute('data-phr-group') !== region; });
      Array.prototype.forEach.call(map.querySelectorAll('[data-phr-shape]'), function (shape) {
        shape.classList.toggle('is-selected', region !== '' && shape.getAttribute('data-phr-shape') === region);
      });
      Array.prototype.forEach.call(map.querySelectorAll('.phr-bm-places a[data-phr-region]'), function (a) {
        var on = region !== '' && a.getAttribute('data-phr-region') === region;
        a.classList.toggle('is-active', on);
        if (on) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current');
      });
      if (showAll) showAll.hidden = region === '';
      if (link && window.history && window.history.replaceState) window.history.replaceState(null, '', link.getAttribute('href'));
      var head = null;
      groups.forEach(function (g) { if (!head && region !== '' && g.getAttribute('data-phr-group') === region) head = g.querySelector('.phr-bm-group-head'); });
      if (head) head.focus();
    }
    map.addEventListener('click', function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a[data-phr-region]') : null;
      if (!link || !map.contains(link)) return;
      var region = link.getAttribute('data-phr-region') || '';
      // Only a place that has records on this page is chosen in place; any other link asks the server.
      if (region !== '' && !map.querySelector('[data-phr-group="' + region + '"]')) return;
      event.preventDefault();
      choose(region, link);
    });
  }

  /** The visit summary's Print button: shown only when this script runs, since printing needs it. */
  function initPrint(button) {
    button.hidden = false;
    button.addEventListener('click', function () { window.print(); });
  }

  /**
   * The "Add a note" form on one record's page: sends the note about the record the form
   * is bound to (data-resource-type, data-record-id) to phr's notes API, with core's CSRF
   * token (csrfFetch), then reloads the page so the new note shows. The server checks the
   * record is the signed-in user's own, whatever the attributes say.
   */
  function initNoteForm(form) {
    var status = form.querySelector('[data-phr-note-status]');
    var button = form.querySelector('button[type="submit"]');
    function say(text, bad) {
      if (!status) return;
      status.textContent = text;
      status.classList.toggle('text-danger', !!bad);
    }
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      var box = form.querySelector('textarea[name="note"]');
      var text = box ? box.value.trim() : '';
      if (text === '') { say('Please write a note first.', true); return; }
      if (button) button.disabled = true;
      say('Saving your note\u2026', false);
      (window.csrfFetch || window.fetch)('/api/phr/notes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resourceType: form.getAttribute('data-resource-type'),
          id: form.getAttribute('data-record-id'),
          text: text
        })
      }).then(function (res) {
        return res.json().catch(function () { return {}; }).then(function (json) { return { ok: res.ok, json: json }; });
      }).then(function (answer) {
        if (answer.ok) {
          say('Saved.', false);
          window.location.reload();
          return;
        }
        if (button) button.disabled = false;
        say((answer.json && answer.json.error) || 'Your note could not be saved. What you wrote is still here; please try again.', true);
      }).catch(function () {
        if (button) button.disabled = false;
        say('Your note could not be saved. What you wrote is still here; please try again.', true);
      });
    });
  }

  /** "Copy raw data" (yourphr#1187): copies the record's JSON exactly as shown, and says so. */
  function initCopyRaw(button) {
    var block = button.closest('.phr-raw-block');
    var code = block && block.querySelector('pre.phr-raw-json');
    var status = block && block.querySelector('.phr-copy-status');
    if (!code) return;
    button.hidden = false;
    function say(text) { if (status) status.textContent = text; }
    function selectIt() {
      var range = document.createRange();
      range.selectNodeContents(code);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    button.addEventListener('click', function () {
      var text = code.textContent || '';
      if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
        window.navigator.clipboard.writeText(text).then(function () {
          say('Copied.');
        }).catch(function () {
          selectIt();
          say('Could not copy by itself. The text is selected: press Ctrl+C (or \u2318C on a Mac) to copy it.');
        });
      } else {
        selectIt();
        say('The text is selected: press Ctrl+C (or \u2318C on a Mac) to copy it.');
      }
    });
  }


  /** Removing and restoring documents (yourphr#1168). Core's csrfFetch adds the CSRF token. */
  function sendDocument(url, options, status, done) {
    var send = window.csrfFetch || window.fetch;
    status.textContent = '';
    return send(url, options).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (json) {
        if (!res.ok) throw new Error((json && json.error) || 'That did not work. Please try again.');
        done(json.data || {});
      });
    });
  }

  function initDocumentActions() {
    Array.prototype.forEach.call(document.querySelectorAll('button[data-phr-delete-open]'), function (open) {
      var dialog = document.getElementById(open.getAttribute('data-phr-delete-open'));
      if (!dialog || typeof dialog.showModal !== 'function') return;
      var cancel = dialog.querySelector('[data-phr-delete-cancel]');
      var confirm = dialog.querySelector('[data-phr-delete-confirm]');
      var status = dialog.querySelector('[data-phr-document-status]');
      open.hidden = false;
      open.addEventListener('click', function () { status.textContent = ''; dialog.showModal(); });
      cancel.addEventListener('click', function () { dialog.close(); });
      confirm.addEventListener('click', function () {
        confirm.disabled = true;
        cancel.disabled = true;
        status.textContent = 'Removing the document\u2026';
        sendDocument('/api/phr/documents/' + encodeURIComponent(dialog.getAttribute('data-phr-delete-id')) + '/delete', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        }, status, function () {
          window.location.assign(window.location.pathname);
        }).catch(function (err) {
          confirm.disabled = false;
          cancel.disabled = false;
          status.textContent = err && err.message ? err.message : 'The document could not be removed. Please try again.';
        });
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll('form[data-phr-restore-id]'), function (form) {
      var button = form.querySelector('button[type="submit"]');
      var status = form.querySelector('[data-phr-document-status]');
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var id = form.getAttribute('data-phr-restore-id');
        var options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
        if (form.hasAttribute('data-phr-restore-file')) {
          var input = form.querySelector('input[type="file"]');
          var file = input && input.files && input.files[0];
          if (!file) { status.textContent = 'Choose the original file first.'; return; }
          options = { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file };
        }
        button.disabled = true;
        sendDocument('/api/phr/documents/' + encodeURIComponent(id) + '/restore', options, status, function (data) {
          var target = window.location.pathname + '?record=' + encodeURIComponent('DocumentReference/' + id);
          if (!data.runId) { window.location.assign(target); return; }
          status.textContent = 'Restoring the document\u2026';
          var tries = 0;
          function poll() {
            tries++;
            window.fetch('/import/runs/' + encodeURIComponent(data.runId), { credentials: 'same-origin' })
              .then(function (res) { if (!res.ok) throw new Error('status'); return res.json(); })
              .then(function (json) {
                var run = json.run || {};
                if (run.state !== 'done' && run.state !== 'failed') {
                  if (tries < 20) { window.setTimeout(poll, 750); return; }
                  status.textContent = 'The restore is still running. Reload this page in a moment to see the result.';
                  return;
                }
                var files = run.files || [];
                var ok = files.some(function (f) { return f.status === 'imported'; });
                if (ok) { window.location.assign(target); return; }
                button.disabled = false;
                status.textContent = (files[0] && files[0].message) || 'The document could not be restored. Please try again.';
              }).catch(function () {
                button.disabled = false;
                status.textContent = 'The restore was started. Reload this page in a moment to see the result.';
              });
          }
          poll();
        }).catch(function (err) {
          button.disabled = false;
          status.textContent = err && err.message ? err.message : 'The document could not be restored. Please try again.';
        });
      });
    });
  }


  function start() {
    initDocumentActions();
    Array.prototype.forEach.call(document.querySelectorAll('button[data-phr-copy-raw]'), initCopyRaw);
    Array.prototype.forEach.call(document.querySelectorAll('form[data-phr-note-form]'), initNoteForm);
    Array.prototype.forEach.call(document.querySelectorAll('.phr-list[data-phr-complete="true"]'), init);
    Array.prototype.forEach.call(document.querySelectorAll('[data-phr-bodymap]'), initBodyMap);
    Array.prototype.forEach.call(document.querySelectorAll('button[data-phr-print]'), initPrint);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
