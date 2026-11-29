var assert = require('node:assert/strict');
var test = require('node:test');
var app = require('../server');
var orderRoutes = require('../routes/orders');
var store = require('../lib/store');
var pricing = require('../lib/pricing');
var invoice = require('../lib/invoice');

function response() {
  return {
    statusCode: 200,
    status: function (code) { this.statusCode = code; return this; },
    json: function (body) { this.body = body; },
    send: function (body) { this.body = body; }
  };
}

test('printed invoice matches the billed total and GST for mixed HSN slabs with SAVE10', function (t) {
  var db = {
    nextOrderId: 1001,
    orders: [],
    customers: [{ id: 1, name: 'Test Customer', creditLimit: 2000 }],
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 250, stock: 10 },
      { id: 2, name: 'Ghee', hsn: '0405', price: 500, stock: 10 }
    ]
  };
  t.mock.method(store, 'read', function () { return db; });
  t.mock.method(store, 'write', function (saved) { assert.equal(saved, db); });

  var checkout = orderRoutes.stack.find(function (layer) {
    return layer.route.path === '/orders' && layer.route.methods.post;
  }).route.stack[0].handle;
  var billed = response();
  checkout({
    body: {
      items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }],
      coupon: ' save10 ',
      paymentMode: 'khata',
      customerId: 1
    }
  }, billed);

  assert.equal(billed.statusCode, 201);
  var order = billed.body;
  assert.deepEqual([order.coupon, order.subtotal, order.discount, order.tax, order.total],
    ['SAVE10', 1000, 100, 76.5, 976.5]);
  assert.equal(db.orders[0].total, 976.5);
  assert.equal(db.customers[0].totalBilled, 976.5);

  var bill = pricing.computeTotals(order.items, order.coupon);
  assert.deepEqual(bill.lines.map(function (line) {
    return [line.gstPercent, line.discount, line.taxable, line.tax];
  }), [[5, 50, 450, 22.5], [12, 50, 450, 54]]);
  assert.deepEqual([bill.cgst, bill.sgst], [38.25, 38.25]);

  var printed = invoice.computeInvoiceFigures(order);
  assert.equal(printed.total, order.total);
  assert.equal(printed.tax, order.tax);
  assert.deepEqual(printed.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 22.5], [12, 54]]);
  assert.deepEqual([printed.subtotal, printed.discount, printed.tax, printed.cgst, printed.sgst, printed.total],
    [1000, 100, 76.5, 38.25, 38.25, 976.5]);

  var printInvoice = app._router.stack.find(function (layer) {
    return layer.route && layer.route.path === '/orders/:id/invoice';
  }).route.stack[0].handle;
  var page = response();
  printInvoice({ params: { id: String(order.id) } }, page);
  assert.equal(page.statusCode, 200);
  var html = page.body;
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹76\.50/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹976\.50/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);

  var missing = response();
  printInvoice({ params: { id: '9999' } }, missing);
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.body, 'Order not found');
});

test('invoice agrees with checkout for an undiscounted default-rate item', function () {
  var items = [{ name: 'Tea', price: 100, qty: 2 }];
  var bill = pricing.computeTotals(items);
  var order = { items: items, total: bill.total };
  var printed = invoice.computeInvoiceFigures(order);
  assert.deepEqual([bill.total, bill.tax, bill.cgst, bill.sgst], [236, 36, 18, 18]);
  assert.deepEqual([printed.total, printed.tax, printed.cgst, printed.sgst], [236, 36, 18, 18]);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice accepts percentage, decimal and zero GST rates like checkout', function () {
  var items = [
    { price: 100, qty: 1, gstRate: 5 },
    { price: 100, qty: 1, gstRate: 0.05 },
    { price: 100, qty: 1, gstRate: 0 }
  ];
  var bill = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(bill.lines.map(function (line) { return line.tax; }), [5, 5, 0]);
  assert.deepEqual(printed.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 5], [5, 5], [0, 0]]);
  assert.deepEqual([bill.total, printed.total], [310, 310]);
});

test('invoice applies checkout coupon normalization, caps, minimums and expiry', function () {
  var cases = [
    ['save10', 1000, 100],
    ['SAVE10', 2000, 150],
    ['FLAT50', 100, 0],
    ['DIWALI20', 1000, 0]
  ];
  cases.forEach(function ([coupon, price, discount]) {
    var items = [{ price: price, qty: 1 }];
    assert.equal(pricing.computeTotals(items, coupon).discount, discount, coupon);
    assert.equal(invoice.computeInvoiceFigures({ items: items, coupon: coupon }).discount, discount, coupon);
  });
});

test('invoice rounds GST per billed line before summing and splitting', function () {
  var items = [{ price: 0.03, qty: 1 }, { price: 0.03, qty: 1 }];
  var bill = pricing.computeTotals(items);
  var printed = invoice.computeInvoiceFigures({ items: items });
  assert.deepEqual(printed.rows.map(function (row) { return row.lineTax; }), [0.01, 0.01]);
  assert.deepEqual([bill.tax, bill.cgst, bill.sgst, bill.total], [0.02, 0.01, 0.01, 0.08]);
  assert.deepEqual([printed.tax, printed.cgst, printed.sgst, printed.total], [0.02, 0.01, 0.01, 0.08]);
});
