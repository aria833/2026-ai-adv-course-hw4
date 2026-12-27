const request = require('supertest');
const app = require('../setup/testServer');
const {
  ECPAY_CONFIG,
  generateCheckMacValue,
  verifyCheckMacValue
} = require('../../src/utils/ecpay');
const {
  db,
  resetDatabase,
  createProduct,
  getMainDatabaseInfo
} = require('./helpers');

const ORDER_PAYLOAD = {
  recipientName: '整合測試收件人',
  recipientEmail: 'recipient.integration@example.com',
  recipientAddress: '台北市信義區測試路 100 號',
  shippingMethod: 'convenience_store',
  isRemoteArea: true,
  isExpress: true
};

function expectEnvelope(response, status) {
  expect(response.status).toBe(status);
  expect(response.body).toHaveProperty('data');
  expect(response.body).toHaveProperty('error');
  expect(response.body).toHaveProperty('message');
}

async function registerMember(email = 'integration-member@example.com') {
  const response = await request(app)
    .post('/api/auth/register')
    .send({
      email,
      password: 'password123',
      name: '整合測試會員'
    });

  expectEnvelope(response, 201);
  expect(response.body.error).toBeNull();
  return response.body.data;
}

async function addProductToCart(token, productId, quantity) {
  const response = await request(app)
    .post('/api/cart')
    .set('Authorization', `Bearer ${token}`)
    .send({ productId, quantity });

  expectEnvelope(response, 200);
  expect(response.body.error).toBeNull();
  return response.body.data;
}

async function createPendingOrder(product, email = 'payment-member@example.com') {
  const member = await registerMember(email);
  await addProductToCart(member.token, product.id, 2);

  const response = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${member.token}`)
    .send(ORDER_PAYLOAD);

  expectEnvelope(response, 201);
  return {
    token: member.token,
    user: member.user,
    order: response.body.data
  };
}

// Build a QueryTradeInfo response body signed like ECPay does
function signedTradeInfo(params) {
  const signed = {
    ...params,
    CheckMacValue: generateCheckMacValue(params, ECPAY_CONFIG.hashKey, ECPAY_CONFIG.hashIV)
  };
  return new URLSearchParams(signed).toString();
}

function decodeHtmlAttribute(value) {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseHiddenInputs(html) {
  const params = {};
  const pattern = /<input type="hidden" name="([^"]+)" value="([^"]*)">/g;
  for (const match of html.matchAll(pattern)) {
    params[match[1]] = decodeHtmlAttribute(match[2]);
  }
  return params;
}

describe('Order checkout integration flow', () => {
  let primaryProduct;

  beforeEach(() => {
    resetDatabase();
    primaryProduct = createProduct();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetDatabase();
  });

  afterAll(() => {
    db.close();
  });

  it('uses an isolated in-memory SQLite database', () => {
    const mainDatabase = getMainDatabaseInfo();

    expect(mainDatabase).toBeDefined();
    expect(mainDatabase.file).toBe('');
  });

  it('renders the cart and checkout entry points used by the frontend', async () => {
    const cartPage = await request(app).get('/cart');
    expect(cartPage.status).toBe(200);
    expect(cartPage.type).toBe('text/html');
    expect(cartPage.text).toContain('購物車');

    const checkoutPage = await request(app).get('/checkout');
    expect(checkoutPage.status).toBe(200);
    expect(checkoutPage.type).toBe('text/html');
    expect(checkoutPage.text).toContain('value="home_delivery"');
    expect(checkoutPage.text).toContain('value="convenience_store"');
    expect(checkoutPage.text).toContain('form.isRemoteArea');
    expect(checkoutPage.text).toContain('form.isExpress');

    const checkoutScript = await request(app).get('/js/pages/checkout.js');
    expect(checkoutScript.status).toBe(200);
    expect(checkoutScript.type).toMatch(/javascript/);
    expect(checkoutScript.text).toContain("apiFetch('/api/orders'");
    expect(checkoutScript.text).toContain('shippingMethod');
  });

  it('creates a member, cart, shipping order and persists every expected state change', async () => {
    const registerResponse = await request(app)
      .post('/api/auth/register')
      .send({
        email: 'complete-flow@example.com',
        password: 'password123',
        name: '完整流程會員'
      });

    expectEnvelope(registerResponse, 201);
    expect(registerResponse.body.error).toBeNull();
    expect(registerResponse.body.data.token).toEqual(expect.any(String));
    const { token, user } = registerResponse.body.data;

    const productResponse = await request(app).get('/api/products?page=1&limit=100');
    expectEnvelope(productResponse, 200);
    expect(productResponse.body.error).toBeNull();
    expect(productResponse.body.data.products).toHaveLength(1);
    expect(productResponse.body.data.products[0]).toMatchObject({
      id: primaryProduct.id,
      price: 700,
      stock: 10
    });

    const cartResponse = await request(app)
      .post('/api/cart')
      .set('Authorization', `Bearer ${token}`)
      .send({ productId: primaryProduct.id, quantity: 2 });

    expectEnvelope(cartResponse, 200);
    expect(cartResponse.body.error).toBeNull();
    expect(cartResponse.body.data).toMatchObject({
      product_id: primaryProduct.id,
      quantity: 2
    });

    const orderResponse = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(orderResponse, 201);
    expect(orderResponse.body.error).toBeNull();
    expect(orderResponse.body.data).toMatchObject({
      subtotal: 1400,
      shipping_fee: 510,
      shipping_method: 'convenience_store',
      is_remote_area: true,
      is_express: true,
      total_amount: 1910,
      status: 'pending'
    });
    expect(orderResponse.body.data.items).toEqual([
      {
        product_name: primaryProduct.name,
        product_price: 700,
        quantity: 2
      }
    ]);

    const orderId = orderResponse.body.data.id;
    const storedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    expect(storedOrder).toMatchObject({
      user_id: user.id,
      recipient_name: ORDER_PAYLOAD.recipientName,
      recipient_email: ORDER_PAYLOAD.recipientEmail,
      recipient_address: ORDER_PAYLOAD.recipientAddress,
      subtotal: 1400,
      shipping_fee: 510,
      shipping_method: 'convenience_store',
      is_remote_area: 1,
      is_express: 1,
      total_amount: 1910,
      status: 'pending'
    });
    expect(storedOrder.merchant_trade_no).toMatch(/^ORD\d{8}[A-F0-9]{5}$/);

    const storedItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(orderId);
    expect(storedItems).toHaveLength(1);
    expect(storedItems[0]).toMatchObject({
      product_id: primaryProduct.id,
      product_name: primaryProduct.name,
      product_price: 700,
      quantity: 2
    });

    const storedProduct = db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id);
    expect(storedProduct.stock).toBe(8);

    const cartCount = db.prepare(
      'SELECT COUNT(*) AS count FROM cart_items WHERE user_id = ?'
    ).get(user.id);
    expect(cartCount.count).toBe(0);

    const detailResponse = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);
    expectEnvelope(detailResponse, 200);
    expect(detailResponse.body.data).toMatchObject({
      id: orderId,
      subtotal: 1400,
      shipping_fee: 510,
      total_amount: 1910
    });
    expect(detailResponse.body.data.items).toHaveLength(1);
  });

  it('does not create an order or deduct stock when current stock is insufficient', async () => {
    const member = await registerMember('insufficient-stock@example.com');
    await addProductToCart(member.token, primaryProduct.id, 3);

    db.prepare('UPDATE products SET stock = 1 WHERE id = ?').run(primaryProduct.id);

    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${member.token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(response, 400);
    expect(response.body.data).toBeNull();
    expect(response.body.error).toBe('STOCK_INSUFFICIENT');
    expect(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM order_items').get().count).toBe(0);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id).stock).toBe(1);

    const cartItem = db.prepare(
      'SELECT quantity FROM cart_items WHERE user_id = ? AND product_id = ?'
    ).get(member.user.id, primaryProduct.id);
    expect(cartItem.quantity).toBe(3);
  });

  it('rolls back the entire transaction when an order item insert fails midway', async () => {
    const secondProduct = createProduct({
      name: '回滾測試花束',
      price: 300,
      stock: 6
    });
    const member = await registerMember('rollback@example.com');
    await addProductToCart(member.token, primaryProduct.id, 2);
    await addProductToCart(member.token, secondProduct.id, 1);

    db.exec(`
      CREATE TRIGGER integration_fail_second_order_item
      BEFORE INSERT ON order_items
      WHEN (SELECT COUNT(*) FROM order_items WHERE order_id = NEW.order_id) >= 1
      BEGIN
        SELECT RAISE(ABORT, 'forced integration rollback');
      END;
    `);

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${member.token}`)
      .send(ORDER_PAYLOAD);

    expectEnvelope(response, 500);
    expect(response.body).toEqual({
      data: null,
      error: 'INTERNAL_ERROR',
      message: '伺服器內部錯誤'
    });
    expect(db.prepare('SELECT COUNT(*) AS count FROM orders').get().count).toBe(0);
    expect(db.prepare('SELECT COUNT(*) AS count FROM order_items').get().count).toBe(0);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(primaryProduct.id).stock).toBe(10);
    expect(db.prepare('SELECT stock FROM products WHERE id = ?').get(secondProduct.id).stock).toBe(6);
    expect(db.prepare(
      'SELECT COUNT(*) AS count FROM cart_items WHERE user_id = ?'
    ).get(member.user.id).count).toBe(2);
  });

  it('builds a valid ECPay staging form with the persisted order total', async () => {
    const { order } = await createPendingOrder(primaryProduct, 'ecpay-form@example.com');
    const response = await request(app).get(`/ecpay/payment/${order.id}`);

    expect(response.status).toBe(200);
    expect(response.type).toBe('text/html');
    expect(response.text).toContain(`action="${ECPAY_CONFIG.aioCheckOutUrl}"`);

    const params = parseHiddenInputs(response.text);
    expect(params).toMatchObject({
      MerchantID: ECPAY_CONFIG.merchantId,
      MerchantTradeNo: order.order_no.replace(/-/g, ''),
      TotalAmount: '1910',
      ItemName: `${primaryProduct.name} x2`,
      ReturnURL: 'http://localhost:3001/ecpay/notify',
      ClientBackURL: `http://localhost:3001/orders/${order.id}?payment=pending`,
      ChoosePayment: 'ALL',
      EncryptType: '1'
    });
    expect(params.CheckMacValue).toMatch(/^[A-F0-9]{64}$/);
    expect(verifyCheckMacValue(
      params,
      ECPAY_CONFIG.hashKey,
      ECPAY_CONFIG.hashIV
    )).toBe(true);
  });

  it('marks the order paid after a successful mocked QueryTradeInfo response', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-paid@example.com');
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: order.order_no.replace(/-/g, ''),
        TradeAmt: String(order.total_amount),
        TradeStatus: '1'
      })
    });
    vi.stubGlobal('fetch', fetchMock);

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 200);
    expect(response.body.error).toBeNull();
    expect(response.body.data.status).toBe('paid');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('paid');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(ECPAY_CONFIG.queryTradeInfoUrl);
    expect(options.method).toBe('POST');
    const requestParams = Object.fromEntries(new URLSearchParams(options.body));
    expect(requestParams).toMatchObject({
      MerchantID: ECPAY_CONFIG.merchantId,
      MerchantTradeNo: order.order_no.replace(/-/g, '')
    });
    expect(Number(requestParams.TimeStamp)).toBeGreaterThan(0);
    expect(verifyCheckMacValue(
      requestParams,
      ECPAY_CONFIG.hashKey,
      ECPAY_CONFIG.hashIV
    )).toBe(true);
  });

  it('keeps the order pending when mocked ECPay reports unpaid', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-pending@example.com');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => `MerchantID=${ECPAY_CONFIG.merchantId}&TradeStatus=0&RtnCode=0`
    }));

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 200);
    expect(response.body.data.status).toBe('pending');
    expect(response.body.data.ecpay_trade_status).toBe('0');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
  });

  it('keeps the order pending when the mocked ECPay query fails', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-error@example.com');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => ''
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await request(app)
      .post(`/api/orders/${order.id}/check-payment`)
      .set('Authorization', `Bearer ${token}`);

    expectEnvelope(response, 500);
    expect(response.body.data).toBeNull();
    expect(response.body.error).toBe('ECPAY_QUERY_ERROR');
    expect(response.body.message).not.toContain('503');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
  });

  it('keeps the order pending when a paid response fails verification', async () => {
    const { token, order } = await createPendingOrder(primaryProduct, 'ecpay-forged@example.com');
    const merchantTradeNo = order.order_no.replace(/-/g, '');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const paid = {
      MerchantID: ECPAY_CONFIG.merchantId,
      MerchantTradeNo: merchantTradeNo,
      TradeAmt: String(order.total_amount),
      TradeStatus: '1'
    };
    const forgedResponses = [
      new URLSearchParams(paid).toString(),
      new URLSearchParams({ ...paid, CheckMacValue: '' }).toString(),
      signedTradeInfo({ ...paid, MerchantTradeNo: 'OTHER' }),
      // Tampered signature
      `MerchantID=${ECPAY_CONFIG.merchantId}&MerchantTradeNo=${merchantTradeNo}&TradeAmt=${order.total_amount}&TradeStatus=1&CheckMacValue=${'0'.repeat(64)}`,
      // Valid signature but a different amount
      signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: merchantTradeNo,
        TradeAmt: '1',
        TradeStatus: '1'
      })
    ];

    for (const body of forgedResponses) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: async () => body
      }));

      const response = await request(app)
        .post(`/api/orders/${order.id}/check-payment`)
        .set('Authorization', `Bearer ${token}`);

      expectEnvelope(response, 500);
      expect(response.body.data).toBeNull();
      expect(response.body.error).toBe('ECPAY_QUERY_ERROR');
      expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('pending');
    }
  });

  it('rejects invalid cart updates without changing the quantity', async () => {
    const { token } = await registerMember();
    const item = await addProductToCart(token, primaryProduct.id, 3);
    for (const quantity of [0, -1, 1.5, true, [2], null]) {
      const response = await request(app).patch('/api/cart/' + item.id)
        .set('Authorization', 'Bearer ' + token).send({ quantity });
      expectEnvelope(response, 400);
      expect(response.body).toMatchObject({ data: null, error: 'VALIDATION_ERROR' });
      expect(db.prepare('SELECT quantity FROM cart_items WHERE id = ?').get(item.id).quantity).toBe(3);
    }
  });

  it.each([0, 2])('caps existing member items when stock drops to %i before login', async stock => {
    const email = 'merge@example.com';
    const { token } = await registerMember(email);
    await addProductToCart(token, primaryProduct.id, 5);
    await request(app).post('/api/cart').set('X-Session-Id', 'guest-merge')
      .send({ productId: primaryProduct.id, quantity: 1 }).expect(200);
    db.prepare('UPDATE products SET stock = ? WHERE id = ?').run(stock, primaryProduct.id);
    await request(app).post('/api/auth/login').set('X-Session-Id', 'guest-merge')
      .send({ email, password: 'password123' }).expect(200);
    const rows = db.prepare('SELECT quantity, session_id FROM cart_items').all();
    expect(rows).toEqual(stock ? [{ quantity: stock, session_id: null }] : []);
  });

  it.each([
    ['home_delivery', 1499, 120], ['home_delivery', 1500, 0], ['home_delivery', 1501, 0],
    ['convenience_store', 1499, 60], ['convenience_store', 1500, 0], ['convenience_store', 1501, 0]
  ])('charges the correct base fee plus surcharges for %s at %i', async (shippingMethod, price, base) => {
    const { token } = await registerMember();
    await addProductToCart(token, createProduct({ price }).id, 1);
    const response = await request(app).post('/api/orders').set('Authorization', 'Bearer ' + token)
      .send({ ...ORDER_PAYLOAD, shippingMethod });
    expectEnvelope(response, 201);
    expect(response.body.data).toMatchObject({ shipping_fee: base + 450, total_amount: price + base + 450 });
  });

  it('rejects another member before querying the payment provider', async () => {
    const { order } = await createPendingOrder(primaryProduct);
    const { token } = await registerMember('other@example.com');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const path = '/api/orders/' + order.id;
    for (const req of [request(app).get(path), request(app).post(path + '/check-payment')]) {
      const response = await req.set('Authorization', 'Bearer ' + token);
      expectEnvelope(response, 404);
      expect(response.body).toMatchObject({ data: null, error: 'NOT_FOUND' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns the latest paid status when an older unpaid query finishes last', async () => {
    const { token, order } = await createPendingOrder(primaryProduct);
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    const fetchMock = vi.fn().mockReturnValueOnce(delayed).mockResolvedValueOnce({
      ok: true, status: 200,
      text: async () => signedTradeInfo({
        MerchantID: ECPAY_CONFIG.merchantId,
        MerchantTradeNo: order.order_no.replace(/-/g, ''),
        TradeAmt: String(order.total_amount),
        TradeStatus: '1'
      })
    });
    vi.stubGlobal('fetch', fetchMock);
    const check = async () => request(app).post('/api/orders/' + order.id + '/check-payment')
      .set('Authorization', 'Bearer ' + token);
    const first = check();
    try {
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect((await check()).body.data.status).toBe('paid');
    } finally {
      release({ ok: true, status: 200, text: async () => 'TradeStatus=0' });
    }
    const late = await first;
    expect(late.body).toMatchObject({ data: { status: 'paid' }, message: '付款成功' });
    expect(late.body.data).not.toHaveProperty('ecpay_trade_status');
    expect(db.prepare('SELECT status FROM orders WHERE id = ?').get(order.id).status).toBe('paid');
  });
});
