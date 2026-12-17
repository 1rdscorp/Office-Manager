/* Income & expenses pages: small helpers for the forms and lists. No build step. */
(function () {
  'use strict';

  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };

  function localToday() {
    var d = new Date();
    var pad = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  // Filters that apply as soon as they change.
  $$('select[data-autosubmit]').forEach(function (select) {
    select.addEventListener('change', function () {
      if (select.form) select.form.submit();
    });
  });

  // ---- Type (income / expense) switches the category list and some labels.
  $$('form[data-money-form]').forEach(function (form) {
    var radios = $$('[data-type-radio]', form);
    var select = $('[data-category-select]', form);
    var vendorLabel = $('[data-vendor-label]', form);
    var description = $('#description', form);
    var budget = $('[data-budget-field]', form);

    function currentType() {
      var checked = radios.filter(function (r) { return r.checked; })[0];
      return checked ? checked.value : null;
    }

    function applyType() {
      var type = currentType();
      if (!type) return;
      if (select) {
        var groups = $$('optgroup[data-type]', select);
        groups.forEach(function (g) {
          var on = g.getAttribute('data-type') === type;
          g.hidden = !on;
          g.disabled = !on;
        });
        var chosen = select.options[select.selectedIndex];
        if (!chosen || chosen.parentNode.getAttribute('data-type') !== type) {
          var group = groups.filter(function (g) { return g.getAttribute('data-type') === type; })[0];
          var pick = group && (group.querySelector('option[data-fallback]') || group.querySelector('option'));
          if (pick) pick.selected = true;
        }
      }
      if (vendorLabel) vendorLabel.textContent = vendorLabel.getAttribute('data-label-' + type);
      if (description && description.getAttribute('data-placeholder-' + type)) {
        description.placeholder = description.getAttribute('data-placeholder-' + type);
      }
      if (budget) budget.hidden = type === 'income';
    }
    radios.forEach(function (r) { r.addEventListener('change', applyType); });

    // "Repeat this transaction" options.
    var repeat = $('[data-repeat-toggle]', form);
    var options = $('[data-repeat-options]', form);
    var missed = $('[data-missed]', form);
    var date = $('#date', form);
    function applyRepeat() {
      if (options) options.hidden = !repeat.checked;
      if (missed && date) missed.hidden = !(date.value && date.value < localToday());
    }
    if (repeat) {
      repeat.addEventListener('change', applyRepeat);
      if (date) date.addEventListener('change', applyRepeat);
    }

    // Recurring form: past start date hint, and "Ends: on a date".
    var start = $('[data-start-date]', form);
    var pastHint = $('[data-past-hint]', form);
    function applyStart() {
      if (pastHint) pastHint.hidden = !(start.value && start.value < localToday());
    }
    if (start) {
      start.addEventListener('change', applyStart);
      applyStart();
    }
    var endDate = $('[data-end-date]', form);
    $$('[data-ends]', form).forEach(function (r) {
      r.addEventListener('change', function () {
        if (!endDate) return;
        endDate.disabled = r.value !== 'date' || !r.checked;
        if (!endDate.disabled && !endDate.value) endDate.focus();
      });
    });
  });

  // ---- CSV columns: one amount column, or money in / money out.
  var columnsForm = $('form[data-columns-form]');
  if (columnsForm) {
    $$('[data-amount-mode]', columnsForm).forEach(function (r) {
      r.addEventListener('change', function () {
        var split = r.value === 'split' && r.checked;
        $('[data-amount-single]', columnsForm).hidden = split;
        $('[data-amount-split]', columnsForm).hidden = !split;
      });
    });
  }

  // ---- Tick boxes: select all, selection count, bulk delete bar.
  var selectAll = $('[data-select-all]');
  if (selectAll) {
    var picks = $$('input[data-pick]');
    var bar = $('[data-bulk-bar]');
    var countLabel = $('[data-bulk-count]') || $('[data-review-count]');
    var submit = $('[data-review-submit]');

    var update = function () {
      var n = picks.filter(function (p) { return p.checked; }).length;
      selectAll.checked = n > 0 && n === picks.length;
      selectAll.indeterminate = n > 0 && n < picks.length;
      if (bar) bar.hidden = n === 0;
      if (countLabel) {
        countLabel.textContent = bar ? n + ' selected' : n + ' of ' + picks.length + ' ticked';
      }
      if (submit) submit.textContent = n ? 'Import ' + n + ' line' + (n === 1 ? '' : 's') : 'Import ticked lines';
      picks.forEach(function (p) {
        var row = p.closest('tr[data-review-row]');
        if (row) row.classList.toggle('dim', !p.checked);
      });
    };
    selectAll.addEventListener('change', function () {
      picks.forEach(function (p) { p.checked = selectAll.checked; });
      update();
    });
    picks.forEach(function (p) { p.addEventListener('change', update); });
    update();

    var bulkForm = $('[data-bulk-form]');
    if (bulkForm) {
      bulkForm.addEventListener('submit', function (event) {
        var chosen = picks.filter(function (p) { return p.checked; });
        var owned = chosen.filter(function (p) { return p.hasAttribute('data-owned'); }).length;
        var n = chosen.length - owned;
        var question = n
          ? 'Delete ' + n + ' transaction' + (n === 1 ? '' : 's') + '? This cannot be undone.'
          : 'Invoice payments can only be removed on the invoice.';
        if (owned && n) question += '\n\n' + owned + ' invoice payment' + (owned === 1 ? ' is' : 's are') + ' kept.';
        if (!n) {
          window.alert(question);
          event.preventDefault();
          event.stopImmediatePropagation();
          return;
        }
        if (!window.confirm(question)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      });
    }
  }

  // ---- Receipts: make big photos smaller before they are sent (like the logo upload).
  var MAX_BYTES = 10 * 1024 * 1024;
  var SHRINK_OVER = 1.5 * 1024 * 1024;
  var MAX_SIDE = 2200;

  $$('input[data-receipt-input]').forEach(function (input) {
    var form = input.form;
    var hint = form && form.parentNode ? $('[data-receipt-hint]', form.parentNode) || $('[data-receipt-hint]', form) : null;
    var original = hint ? hint.textContent : '';
    var busy = false;

    var say = function (text, bad) {
      if (!hint) return;
      hint.textContent = text || original;
      hint.style.color = bad ? 'var(--danger)' : '';
    };

    form.addEventListener('submit', function (event) {
      if (busy) event.preventDefault();
    });

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      say('');
      if (!file) return;
      var shrinkable = /^image\/(jpeg|png|webp)$/.test(file.type);
      if (!shrinkable || file.size <= SHRINK_OVER || typeof DataTransfer === 'undefined') {
        if (file.size > MAX_BYTES) say('That file is larger than 10 MB. Choose a smaller one.', true);
        return;
      }
      busy = true;
      say('Making the photo smaller…');
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function () {
        var scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
        var canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        URL.revokeObjectURL(url);
        canvas.toBlob(
          function (blob) {
            busy = false;
            if (!blob || blob.size >= file.size) {
              say(file.size > MAX_BYTES ? 'That file is larger than 10 MB. Choose a smaller one.' : '', file.size > MAX_BYTES);
              return;
            }
            var name = file.name.replace(/\.[^.]+$/, '') + '.jpg';
            var transfer = new DataTransfer();
            transfer.items.add(new File([blob], name, { type: 'image/jpeg' }));
            input.files = transfer.files;
            say('Photo made smaller: ' + Math.round(file.size / 1024) + ' KB → ' + Math.round(blob.size / 1024) + ' KB.');
          },
          'image/jpeg',
          0.85
        );
      };
      image.onerror = function () {
        busy = false;
        URL.revokeObjectURL(url);
        say(file.size > MAX_BYTES ? 'That file is larger than 10 MB. Choose a smaller one.' : '', file.size > MAX_BYTES);
      };
      image.src = url;
    });
  });
})();
