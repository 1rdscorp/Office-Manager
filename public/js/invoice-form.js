/* Invoice editor: add/remove lines and keep the totals up to date as you type.
   The sums mirror computeTotals() in src/money.js; the server always
   recalculates when the invoice is saved. */
(function () {
  'use strict';

  var form = document.querySelector('[data-invoice-form]');
  if (!form) return;

  var currency = form.getAttribute('data-currency') || '$';
  var list = form.querySelector('[data-items]');
  var template = form.querySelector('[data-item-template]');

  function number(value) {
    var n = parseFloat(String(value).replace(/[^0-9.-]/g, ''));
    return isFinite(n) ? n : 0;
  }

  function cents(value) {
    var n = number(value);
    return n > 0 ? Math.round(n * 100) : 0;
  }

  function money(amount) {
    return (
      (amount < 0 ? '-' : '') +
      currency +
      (Math.abs(amount) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    );
  }

  function rows() {
    return Array.prototype.slice.call(list.querySelectorAll('[data-item]'));
  }

  // Number the fields in screen order so the server keeps the same order.
  function renumber() {
    rows().forEach(function (row, index) {
      row.querySelectorAll('[name]').forEach(function (field) {
        var name = field.name.replace(/^items\[\d+\]\[(\w+)\]$/, '$1');
        field.name = 'items[' + index + '][' + name + ']';
      });
    });
  }

  function recalc() {
    var taxLabor = form.elements.tax_labor.checked;
    var subtotal = 0;
    var taxable = 0;

    rows().forEach(function (row) {
      var qtyText = row.querySelector('.qty').value.trim();
      var qty = qtyText === '' ? 1 : Math.max(0, number(qtyText));
      qty = Math.round(qty * 1000) / 1000;
      var line = Math.round(qty * cents(row.querySelector('.price').value));
      row.querySelector('[data-line-total]').textContent = money(line);
      subtotal += line;
      if (taxLabor || row.querySelector('.kind').value !== 'labor') taxable += line;
    });

    var discountValue = Math.max(0, number(form.elements.discount_value.value));
    var discount =
      form.elements.discount_type.value === 'percent'
        ? Math.round((subtotal * Math.min(discountValue, 100)) / 100)
        : Math.round(discountValue * 100);
    discount = Math.max(0, Math.min(discount, subtotal));

    var taxRate = Math.min(Math.max(0, number(form.elements.tax_rate.value)), 100);
    var taxableAfterDiscount = subtotal > 0 ? (taxable * (subtotal - discount)) / subtotal : 0;
    var tax = Math.round((taxableAfterDiscount * taxRate) / 100);

    var show = function (name, text) {
      form.querySelector('[data-total="' + name + '"]').textContent = text;
    };
    show('subtotal', money(subtotal));
    show('discount', discount ? '-' + money(discount) : money(0));
    show('tax', money(tax));
    show('total', money(subtotal - discount + tax));
  }

  function addRow(kind) {
    var row = template.content.firstElementChild.cloneNode(true);
    row.querySelector('.kind').value = kind;
    if (kind === 'part') row.querySelector('.desc').placeholder = 'Description, or type to find a stock item';
    list.appendChild(row);
    renumber();
    recalc();
    row.querySelector('.desc').focus();
  }

  form.addEventListener('click', function (event) {
    var adder = event.target.closest('[data-add]');
    if (adder) {
      addRow(adder.getAttribute('data-add'));
      return;
    }
    var remover = event.target.closest('[data-remove]');
    if (remover) {
      remover.closest('[data-item]').remove();
      renumber();
      recalc();
    }
  });

  form.addEventListener('input', recalc);
  form.addEventListener('change', recalc);
  form.addEventListener('submit', renumber);

  // Enter in a line moves on instead of saving the half-finished invoice.
  list.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter' || event.target.tagName !== 'INPUT') return;
    event.preventDefault();
    var row = event.target.closest('[data-item]');
    var all = rows();
    if (row === all[all.length - 1]) addRow(row.querySelector('.kind').value);
    else all[all.indexOf(row) + 1].querySelector('.desc').focus();
  });

  // ---- Picking parts from inventory --------------------------------------
  // Typing in a part line's description searches the stock list. Choosing an
  // item fills in the description and price and links the line to the item,
  // so the part is taken out of stock when the invoice is sent.

  var results = form.querySelector('[data-stock-results]');
  var found = [];
  var active = -1;
  var openFor = null;
  var timer = null;
  var requestNo = 0;

  function closeResults() {
    if (!results) return;
    results.hidden = true;
    results.textContent = '';
    found = [];
    active = -1;
    openFor = null;
  }

  function setActive(index) {
    active = index;
    Array.prototype.forEach.call(results.children, function (li, i) {
      li.classList.toggle('active', i === index);
      li.setAttribute('aria-selected', i === index ? 'true' : 'false');
    });
  }

  function link(row, item) {
    row.querySelector('.item-id').value = item ? item.id : '';
    var tag = row.querySelector('[data-stock-tag]');
    tag.hidden = !item;
    tag.querySelector('[data-stock-sku]').textContent = item ? item.sku : '';
    tag.title = item ? item.sku + ' · ' + item.name : '';
  }

  function choose(row, item) {
    row.querySelector('.desc').value = item.name;
    row.querySelector('.price').value = (item.unit_price / 100).toFixed(2);
    var qty = row.querySelector('.qty');
    if (!qty.value.trim()) qty.value = '1';
    link(row, item);
    closeResults();
    recalc();
    qty.focus();
    qty.select();
  }

  function show(row, items) {
    found = items;
    active = -1;
    results.textContent = '';
    if (!items.length) {
      closeResults();
      return;
    }
    items.forEach(function (item, index) {
      var li = document.createElement('li');
      li.setAttribute('role', 'option');
      var left = document.createElement('span');
      var name = document.createElement('strong');
      name.textContent = item.name;
      var sku = document.createElement('span');
      sku.className = 'sku';
      sku.textContent = ' ' + item.sku;
      left.appendChild(name);
      left.appendChild(sku);
      var right = document.createElement('span');
      right.className = 'num' + (item.quantity <= 0 ? ' low' : '');
      right.textContent = money(item.unit_price) + ' · ' + item.quantity + ' in stock';
      li.appendChild(left);
      li.appendChild(right);
      li.addEventListener('mousedown', function (event) {
        event.preventDefault(); // keep focus in the field
        choose(row, items[index]);
      });
      results.appendChild(li);
    });
    var input = row.querySelector('.desc');
    var box = input.getBoundingClientRect();
    var parent = form.getBoundingClientRect();
    results.style.left = box.left - parent.left + 'px';
    results.style.top = box.bottom - parent.top + 4 + 'px';
    results.style.width = Math.max(box.width, 320) + 'px';
    results.hidden = false;
    openFor = row;
  }

  function search(row) {
    var q = row.querySelector('.desc').value.trim();
    if (q.length < 2 || row.querySelector('.kind').value !== 'part') {
      closeResults();
      return;
    }
    var mine = ++requestNo;
    fetch('/api/inventory/search?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' } })
      .then(function (res) {
        return res.ok ? res.json() : [];
      })
      .then(function (items) {
        if (mine === requestNo && document.activeElement === row.querySelector('.desc')) show(row, items || []);
      })
      .catch(function () {
        closeResults();
      });
  }

  if (results) {
    form.style.position = 'relative';

    list.addEventListener('input', function (event) {
      if (!event.target.classList.contains('desc')) return;
      var row = event.target.closest('[data-item]');
      clearTimeout(timer);
      timer = setTimeout(function () {
        search(row);
      }, 180);
    });

    list.addEventListener(
      'keydown',
      function (event) {
        if (!openFor || !event.target.classList.contains('desc')) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          var n = found.length;
          setActive(event.key === 'ArrowDown' ? (active + 1) % n : (active - 1 + n) % n);
        } else if (event.key === 'Enter' && active >= 0) {
          event.preventDefault();
          event.stopImmediatePropagation();
          choose(openFor, found[active]);
        } else if (event.key === 'Escape') {
          closeResults();
        }
      },
      true
    );

    list.addEventListener('focusout', function () {
      setTimeout(function () {
        if (openFor && document.activeElement !== openFor.querySelector('.desc')) closeResults();
      }, 120);
    });

    list.addEventListener('click', function (event) {
      var unlink = event.target.closest('[data-unlink]');
      if (unlink) link(unlink.closest('[data-item]'), null);
    });

    // Labor never comes from stock.
    list.addEventListener('change', function (event) {
      if (!event.target.classList.contains('kind')) return;
      var row = event.target.closest('[data-item]');
      if (event.target.value === 'labor') link(row, null);
      row.querySelector('.desc').placeholder =
        event.target.value === 'labor' ? 'Description' : 'Description, or type to find a stock item';
    });
  }

  renumber();
  recalc();
})();
