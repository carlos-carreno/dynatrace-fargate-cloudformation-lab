const express = require('express');
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 8080;
const INVENTORY_URL = process.env.INVENTORY_URL || 'http://inventory-service:8081';

function log(level, message, extra = {}) {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: 'orders-api',
    message,
    ...extra
  }));
}

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'orders-api' });
});

app.get('/orders', async (req, res) => {
  const item = req.query.item || 'laptop';
  const qty = Number(req.query.qty || 1);
  const orderId = `ORD-${Math.floor(1000 + Math.random() * 9000)}`;

  log('INFO', 'Processing order request', { orderId, item, qty, inventoryUrl: INVENTORY_URL });

  try {
    const response = await fetch(`${INVENTORY_URL}/reserve?item=${encodeURIComponent(item)}&qty=${qty}`);
    const body = await response.json();

    if (!response.ok) {
      log('WARN', 'Inventory reservation rejected', { orderId, status: response.status, body });
      return res.status(response.status).json({ orderId, status: 'rejected', inventory: body });
    }

    log('INFO', 'Order confirmed', { orderId, item, qty });
    res.json({ orderId, status: 'confirmed', item, qty, inventory: body });
  } catch (err) {
    log('ERROR', 'Failed calling inventory-service', { orderId, error: err.message });
    res.status(502).json({ orderId, status: 'error', error: err.message });
  }
});

app.get('/slow', async (req, res) => {
  const delayMs = Number(req.query.ms || 1500);
  log('WARN', 'Simulating high latency endpoint', { delayMs });
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  res.json({ status: 'slow-ok', delayMs });
});

app.get('/error', (req, res) => {
  log('ERROR', 'Simulated unhandled application error in orders-api', { code: 'ERR_LAB_500' });
  res.status(500).json({ status: 'error', message: 'Simulated internal error for Davis AI' });
});

app.listen(PORT, () => {
  log('INFO', `orders-api listening on port ${PORT}`);
});
