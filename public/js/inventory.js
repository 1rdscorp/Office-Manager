/* Inventory pages: live search, keyboard moves, supplier websites, stock form. */
(function () {
  'use strict';

  // ---- Item list: filter as you type -------------------------------------

  var table = document.querySelector('[data-inv-table]');
  var search = document.querySelector('[data-inv-search]');
  var filterForm = document.querySelector('[data-inv-filters]');

  if (filterForm) {
    // Picking a category, location or status reloads the list straight away.
    filterForm.querySelectorAll('[data-inv-select]').forEach(function (select) {
      select.addEventListener('change', function () {
        filterForm.submit();
      });
    });
  }

  var rows = table ? Array.prototype.slice.call(table.querySelectorAll('tbody tr')) : [];
  var selected = null;

  function formatMoney(cents, symbol) {
    var abs = Math.abs(cents) / 100;
    return (cents < 0 ? '-' : '') + symbol + abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function formatNumber(n) {
    return String(Math.round(n * 10000) / 10000);
  }

  function visibleRows() {
    return rows.filter(function (r) {
      return !r.hidden;
    });
  }

  function select(row) {
    if (selected) selected.classList.remove('inv-selected');
    selected = row;
    if (row) {
      row.classList.add('inv-selected');
      row.scrollIntoView({ block: 'nearest' });
    }
  }

  // The server already filtered by the words in the address; typing narrows
  // the rows shown without reloading. Every word has to match.
  function applySearch() {
    if (!search || !table) return;
    var words = search.value.toLowerCase().trim().split(/\s+/).filter(Boolean);
    var count = 0;
    var units = 0;
    var value = 0;
    rows.forEach(function (row) {
      var text = row.getAttribute('data-search') || '';
      var show = words.every(function (w) {
        return text.indexOf(w) !== -1;
      });
      row.hidden = !show;
      if (show) {
        count += 1;
        units += Number(row.getAttribute('data-qty')) || 0;
        value += Number(row.getAttribute('data-value')) || 0;
      }
    });
    if (selected && selected.hidden) select(null);

    var none = document.querySelector('[data-inv-none]');
    var wrap = table.closest('.table-wrap');
    var totals = document.querySelector('.inv-totals');
    if (none) none.hidden = count > 0;
    if (wrap) wrap.hidden = count === 0;
    if (totals) totals.hidden = count === 0;
    var countEl = document.querySelector('[data-inv-count]');
    if (countEl) countEl.textContent = count + (count === 1 ? ' item' : ' items');
    var unitsEl = document.querySelector('[data-inv-units]');
    if (unitsEl) unitsEl.textContent = formatNumber(units);
    var valueEl = document.querySelector('[data-inv-value]');
    if (valueEl) valueEl.textContent = formatMoney(value, valueEl.getAttribute('data-symbol') || '$');

    // Keep the address in step so Back, refresh and sorting keep the search.
    try {
      var url = new URL(window.location.href);
      if (search.value.trim()) url.searchParams.set('q', search.value.trim());
      else url.searchParams.delete('q');
      window.history.replaceState(null, '', url.pathname + url.search);
      document.querySelectorAll('a.sort-link').forEach(function (a) {
        var link = new URL(a.href);
        if (search.value.trim()) link.searchParams.set('q', search.value.trim());
        else link.searchParams.delete('q');
        a.href = link.pathname + link.search;
      });
    } catch (err) {
      /* old browser: the address just isn't updated */
    }
  }

  if (search && table) {
    search.addEventListener('input', applySearch);
    // Enter in the search box opens the item when only one is left.
    search.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        var visible = visibleRows();
        if (visible.length === 1) {
          event.preventDefault();
          window.location.href = visible[0].getAttribute('data-href');
        } else if (visible.length) {
          event.preventDefault();
        }
      } else if (event.key === 'ArrowDown') {
        var first = visibleRows()[0];
        if (first) {
          event.preventDefault();
          search.blur();
          select(first);
        }
      } else if (event.key === 'Escape' && search.value) {
        search.value = '';
        applySearch();
      }
    });
    if (search.value) applySearch();
  }

  // "/" or Ctrl+F jumps to the search box; arrows move between items.
  document.addEventListener('keydown', function (event) {
    if (!search) return;
    var target = event.target;
    var typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
    if ((event.key === '/' && !typing) || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f')) {
      event.preventDefault();
      search.focus();
      search.select();
      return;
    }
    if (typing || !table) return;
    var visible = visibleRows();
    if (!visible.length) return;
    var index = selected ? visible.indexOf(selected) : -1;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      select(visible[Math.min(visible.length - 1, index + 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (index <= 0) {
        select(null);
        search.focus();
      } else {
        select(visible[index - 1]);
      }
    } else if (event.key === 'Enter' && selected) {
      event.preventDefault();
      window.location.href = selected.getAttribute('data-href');
    }
  });

  if (table) {
    table.addEventListener('click', function (event) {
      var row = event.target.closest('tbody tr');
      if (row) select(row);
    });
  }

  // ---- Item form: fill in a supplier's website ---------------------------

  var supplierInput = document.querySelector('[data-inv-supplier]');
  var siteInput = document.querySelector('[data-inv-site]');
  var sitesData = document.getElementById('inv-supplier-sites');
  if (supplierInput && siteInput && sitesData) {
    var sites = {};
    try {
      JSON.parse(sitesData.textContent).forEach(function (s) {
        sites[String(s.name).toLowerCase()] = s.website;
      });
    } catch (err) {
      sites = {};
    }
    var note = document.querySelector('[data-inv-site-note]');
    var autoFilled = false;
    var fill = function () {
      var site = sites[supplierInput.value.trim().toLowerCase()];
      if (site && (!siteInput.value.trim() || autoFilled)) {
        siteInput.value = site;
        autoFilled = true;
        if (note) note.hidden = false;
      } else if (!site && autoFilled) {
        siteInput.value = '';
        autoFilled = false;
        if (note) note.hidden = true;
      }
    };
    supplierInput.addEventListener('change', fill);
    supplierInput.addEventListener('input', fill);
    siteInput.addEventListener('input', function () {
      autoFilled = false;
      if (note) note.hidden = true;
    });
  }

  // ---- Adjust stock form --------------------------------------------------

  var adjust = document.querySelector('[data-inv-adjust]');
  if (adjust) {
    var labels = { add: 'Quantity received', remove: 'Quantity to remove', set: 'Counted quantity' };
    var label = adjust.querySelector('[data-inv-amount-label]');
    var expense = adjust.querySelector('[data-inv-expense]');
    var expenseCheck = adjust.querySelector('[data-inv-expense-check]');
    var expenseCost = adjust.querySelector('[data-inv-expense-cost]');
    var update = function () {
      var checked = adjust.querySelector('input[name="mode"]:checked');
      var mode = checked ? checked.value : 'add';
      if (label) label.textContent = labels[mode];
      if (expense) expense.hidden = mode !== 'add';
      if (expenseCost && expenseCheck) expenseCost.hidden = !(mode === 'add' && expenseCheck.checked);
    };
    adjust.addEventListener('change', update);
    update();
    if (window.location.hash === '#adjust') {
      var amount = adjust.querySelector('input[name="amount"]');
      if (amount) amount.focus();
    }
  }

  // ---- Datasheet upload: choose a file and send it ------------------------

  var uploadForm = document.querySelector('[data-inv-upload]');
  if (uploadForm) {
    var file = uploadForm.querySelector('[data-inv-upload-file]');
    var pick = uploadForm.querySelector('[data-inv-upload-pick]');
    pick.addEventListener('click', function () {
      file.click();
    });
    file.addEventListener('change', function () {
      if (!file.files || !file.files[0]) return;
      if (file.files[0].size > 25 * 1024 * 1024) {
        window.alert('That file is larger than 25 MB.');
        file.value = '';
        return;
      }
      pick.disabled = true;
      pick.textContent = 'Uploading…';
      uploadForm.submit();
    });
  }

  // ---- Export menu: close when clicking elsewhere -------------------------

  document.addEventListener('click', function (event) {
    document.querySelectorAll('details.inv-menu[open]').forEach(function (menu) {
      if (!menu.contains(event.target)) menu.removeAttribute('open');
    });
  });
})();
