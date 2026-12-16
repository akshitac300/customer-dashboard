const XLSX = require('xlsx');
const csv = require('csv-parser');
const { Readable } = require('stream');
const crypto = require('crypto');
const dns = require('dns').promises;
const { dbRun, dbGet, dbAll, withTransaction } = require('../database');
const { calculateCycle } = require('./milestoneService');

/**
 * Parses an Excel or CSV buffer into an array of objects
 */
function parseFileBuffer(buffer, originalFilename = '') {
  const isCsv = originalFilename.toLowerCase().endsWith('.csv');

  if (isCsv) {
    return new Promise((resolve, reject) => {
      const results = [];
      let text = buffer.toString('utf8');
      // Strip UTF-8 Byte Order Mark (BOM) if present to prevent corrupting header keys
      if (text.charCodeAt(0) === 0xFEFF) {
        text = text.slice(1);
      }
      const stream = Readable.from(text);
      stream
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', () => resolve(results))
        .on('error', (err) => reject(new Error('Invalid or corrupted CSV file: ' + err.message)));
    });
  } else {
    try {
      // Excel file (.xlsx, .xls)
      const workbook = XLSX.read(buffer, { type: 'buffer' });
      if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
        return Promise.reject(new Error('Excel workbook contains no sheets.'));
      }
      const sheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '' });
      return Promise.resolve(rows);
    } catch (err) {
      return Promise.reject(new Error('Unable to parse Excel spreadsheet. The file is corrupted or not a valid Excel format.'));
    }
  }
}

/**
 * Robust order count parser: handles integer values, strings with thousand commas, and negative bounds
 */
function parseOrderCount(val) {
  if (val === undefined || val === null || val === '') return 0;
  if (typeof val === 'number') return Math.max(0, Math.floor(val));
  let str = String(val).trim().replace(/,/g, '');
  const num = parseInt(str, 10);
  return isNaN(num) || num < 0 ? 0 : num;
}

/**
 * Robust spend parser: handles currency symbols, European notation (1.234,50), and US notation (1,234.50)
 */
function parseSpendAmount(val) {
  if (val === undefined || val === null || val === '') return 0.0;
  if (typeof val === 'number') return Math.max(0, val);
  let str = String(val).trim().replace(/[$€£¥\s]/g, '');
  
  // European format: 1.234,50 or 1234,50 (comma used as decimal separator)
  if (/^\d{1,3}(\.\d{3})*,\d+$/.test(str) || /^\d+,\d{1,2}$/.test(str)) {
    str = str.replace(/\./g, '').replace(',', '.');
  } else {
    // US/Standard format: 1,234.50
    str = str.replace(/,/g, '');
  }
  
  const num = parseFloat(str);
  return isNaN(num) || num < 0 ? 0.0 : Math.round(num * 100) / 100;
}

/**
 * Standardize column keys to handle various Shopify, Google Sheets, & Dashboard export variations
 */
function normalizeRow(row) {
  const normalized = {};
  for (const [key, val] of Object.entries(row)) {
    if (val === undefined || val === null) continue;
    // Strip spaces, underscores, hyphens, parentheses, hashes, dollar signs, and BOM
    const cleanKey = key.trim().toLowerCase().replace(/^\ufeff/, '').replace(/[\s_\-()#$]+/g, '');
    normalized[cleanKey] = val;
  }

  const email = (
    normalized['email'] ||
    normalized['customeremail'] ||
    normalized['emailaddress'] ||
    normalized['emailid'] ||
    normalized['e-mail'] ||
    ''
  ).toString().trim().toLowerCase();

  let firstName = normalized['firstname'] || normalized['first'] || '';
  let lastName = normalized['lastname'] || normalized['last'] || '';
  
  if (!firstName && (normalized['customer'] || normalized['name'] || normalized['customername'] || normalized['fullname'])) {
    const fullName = (normalized['customer'] || normalized['name'] || normalized['customername'] || normalized['fullname']).toString().trim();
    const parts = fullName.split(' ');
    firstName = parts[0] || '';
    lastName = parts.slice(1).join(' ') || '';
  }

  const phone = (normalized['phone'] || normalized['phonenumber'] || normalized['cellphone'] || normalized['mobile'] || '').toString().trim();
  
  // Find orders from multiple potential column headers
  let rawOrders = (
    normalized['lifetimepurchases'] ||
    normalized['lifetimeorders'] ||
    normalized['totalorders'] ||
    normalized['orderscount'] ||
    normalized['orders'] ||
    normalized['purchases'] ||
    normalized['numberofpurchases'] ||
    normalized['ordercount'] ||
    normalized['purchasecount']
  );

  if (rawOrders === undefined) {
    for (const [k, v] of Object.entries(normalized)) {
      if ((k.includes('purchase') || k.includes('order')) && !k.includes('date') && !k.includes('id') && !k.includes('cycle') && !k.includes('price')) {
        rawOrders = v;
        break;
      }
    }
  }
  const totalOrders = parseOrderCount(rawOrders);

  // Find total spend
  let rawSpent = (
    normalized['totalspent'] ||
    normalized['totalspend'] ||
    normalized['spent'] ||
    normalized['totalamount'] ||
    normalized['lifetimeamount'] ||
    normalized['spend'] ||
    normalized['amount']
  );

  if (rawSpent === undefined) {
    for (const [k, v] of Object.entries(normalized)) {
      if ((k.includes('spent') || k.includes('spend') || k.includes('amount') || k.includes('price')) && !k.includes('date') && !k.includes('id')) {
        rawSpent = v;
        break;
      }
    }
  }
  const totalSpent = parseSpendAmount(rawSpent);

  const shopifyId = (normalized['shopifycustomerid'] || normalized['customerid'] || normalized['shopifyid'] || normalized['id'] || '').toString().trim();

  return {
    shopifyId,
    firstName: firstName.toString().trim(),
    lastName: lastName.toString().trim(),
    email,
    phone,
    totalOrders,
    totalSpent,
    notes: (normalized['note'] || normalized['notes'] || '').toString().trim()
  };
}

/**
 * Validates whether the dataset contains customer-specific columns
 */
function validateCustomerColumns(sampleRow) {
  if (!sampleRow || typeof sampleRow !== 'object') return false;
  
  const rawKeys = Object.keys(sampleRow);
  if (rawKeys.length === 0) return false;

  const normalizedKeys = rawKeys.map(k => k.trim().toLowerCase().replace(/^\ufeff/, '').replace(/[\s_\-()#$]+/g, ''));
  
  const hasEmail = normalizedKeys.some(k => k.includes('email') || k === 'e-mail');
  const hasShopifyId = normalizedKeys.some(k => k.includes('customerid') || k.includes('shopifyid') || (k.includes('id') && k.includes('customer')));
  const hasCustomerName = normalizedKeys.some(k => k === 'firstname' || k === 'lastname' || k === 'customername' || k === 'customer' || k === 'name');
  const hasOrderStats = normalizedKeys.some(k => k.includes('order') || k.includes('purchase') || k.includes('spend') || k.includes('spent') || k.includes('amount'));
  const hasPhone = normalizedKeys.some(k => k.includes('phone') || k.includes('mobile'));

  return hasEmail || hasShopifyId || ((hasCustomerName || hasPhone) && hasOrderStats);
}

/**
 * Ingest customer list into SQLite DB with transaction atomicity
 */
async function importCustomerRows(rows) {
  if (!rows || rows.length === 0) {
    throw new Error('The uploaded file contains no data rows or is empty.');
  }

  // Validate headers on the first non-empty row
  const firstRow = rows.find(r => r && typeof r === 'object' && Object.keys(r).length > 0);
  if (!firstRow || !validateCustomerColumns(firstRow)) {
    const foundColumns = firstRow ? Object.keys(firstRow).slice(0, 6).join(', ') : 'None';
    throw new Error(
      `Unrelated file detected. The uploaded sheet does not contain recognized customer columns (such as Email, Customer ID, First Name, Orders). Detected columns: [${foundColumns}]. No data was imported.`
    );
  }

  return withTransaction(async () => {
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    for (const raw of rows) {
      const data = normalizeRow(raw);
      if (raw && raw.giftSent) data.giftSent = raw.giftSent;
      
      // Ignore rows that don't have an email, shopifyId, or name
      if (!data.email && !data.shopifyId && !data.firstName) {
        skippedCount++;
        continue;
      }

      // Basic email format check
      if (data.email && !data.email.includes('@')) {
        data.email = '';
      }

      if (!data.email && !data.shopifyId && !data.firstName) {
        skippedCount++;
        continue;
      }

      const { cycleNumber, cycleOrders } = calculateCycle(data.totalOrders);

      // Case-insensitive lookup by email or shopify_customer_id
      let existing = null;
      if (data.email) {
        existing = await dbGet('SELECT * FROM customers WHERE LOWER(email) = LOWER(?);', [data.email]);
      }
      if (!existing && data.shopifyId) {
        existing = await dbGet('SELECT * FROM customers WHERE shopify_customer_id = ?;', [data.shopifyId]);
      }

      if (existing) {
        // Update customer: retain claimed flags ONLY if current in-cycle order count meets the tier milestone
        let tier3Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_3_claimed : 0;
        let tier6Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_6_claimed : 0;
        let tier9Claimed = (existing.current_cycle_number === cycleNumber) ? existing.tier_9_claimed : 0;

        // Reset claimed flags if total orders / cycle orders were lowered below the tier requirement
        if (cycleOrders < 3) tier3Claimed = 0;
        if (cycleOrders < 6) tier6Claimed = 0;
        if (cycleOrders < 9) tier9Claimed = 0;

        // A gift marked "sent" in Shopify counts as claimed
        if (data.giftSent) {
          if (data.giftSent[3] && cycleOrders >= 3) tier3Claimed = 1;
          if (data.giftSent[6] && cycleOrders >= 6) tier6Claimed = 1;
          if (data.giftSent[9] && cycleOrders >= 9) tier9Claimed = 1;
        }

        await dbRun(`
          UPDATE customers 
          SET first_name = COALESCE(NULLIF(?, ''), first_name),
              last_name = COALESCE(NULLIF(?, ''), last_name),
              phone = COALESCE(NULLIF(?, ''), phone),
              total_orders = ?,
              total_spent = ?,
              current_cycle_orders = ?,
              current_cycle_number = ?,
              tier_3_claimed = ?,
              tier_6_claimed = ?,
              tier_9_claimed = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?;
        `, [
          data.firstName, data.lastName, data.phone,
          data.totalOrders, data.totalSpent,
          cycleOrders, cycleNumber,
          tier3Claimed, tier6Claimed, tier9Claimed,
          existing.id
        ]);
        updatedCount++;
      } else {
        // Create new customer with non-colliding unique email placeholder
        const placeholderEmail = `customer_${Date.now()}_${crypto.randomUUID()}@placeholder.com`;
        await dbRun(`
          INSERT INTO customers (
            shopify_customer_id, first_name, last_name, email, phone,
            total_orders, total_spent, current_cycle_orders, current_cycle_number,
            tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        `, [
          data.shopifyId || `local_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
          data.firstName || 'Customer',
          data.lastName || '',
          data.email || placeholderEmail,
          data.phone,
          data.totalOrders,
          data.totalSpent,
          cycleOrders,
          cycleNumber,
          data.giftSent && data.giftSent[3] && cycleOrders >= 3 ? 1 : 0,
          data.giftSent && data.giftSent[6] && cycleOrders >= 6 ? 1 : 0,
          data.giftSent && data.giftSent[9] && cycleOrders >= 9 ? 1 : 0,
          data.notes
        ]);
        createdCount++;
      }
    }

      if (createdCount === 0 && updatedCount === 0) {
        throw new Error('No valid customer records could be identified in the uploaded file. Please verify that your sheet contains customer information with Email or Name and Order counts.');
      }

      return { createdCount, updatedCount, skippedCount, totalProcessed: rows.length };
    });
}

/**
 * Check if an IP address belongs to loopback, private, or link-local ranges (SSRF defense)
 */
function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.')) return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) return true;
  if (ip.startsWith('169.254.')) return true; // link-local
  if (ip.startsWith('0.') || ip === '0.0.0.0') return true;
  return false;
}

/**
 * Fetch and import data from a published Google Sheets CSV URL with strict SSRF validation
 */
async function syncFromGoogleSheets(sheetUrl) {
  if (!sheetUrl || typeof sheetUrl !== 'string') {
    throw new Error('Google Sheets URL is required.');
  }

  let parsed;
  try {
    parsed = new URL(sheetUrl.trim());
  } catch (_) {
    throw new Error('Invalid Google Sheets URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only secure HTTPS Google Sheets URLs are permitted.');
  }

  const allowedHosts = [
    'docs.google.com',
    'spreadsheets.google.com',
    'drive.google.com',
    'sheets.googleapis.com'
  ];

  const host = parsed.hostname.toLowerCase();
  const isAllowed = allowedHosts.some(h => host === h || host.endsWith('.' + h));
  if (!isAllowed) {
    throw new Error(`Forbidden host "${host}". Only official Google Sheets domains are permitted.`);
  }

  // Resolve hostname via DNS and reject internal or loopback IP targets
  try {
    const addresses = await dns.lookup(host, { all: true });
    for (const addr of addresses) {
      if (isPrivateIp(addr.address)) {
        throw new Error(`Restricted IP target (${addr.address}). Connections to local/private network ranges are prohibited.`);
      }
    }
  } catch (dnsErr) {
    throw new Error(`Unable to verify host security: ${dnsErr.message}`);
  }

  // Convert standard Google Docs spreadsheet URL to CSV export URL if needed
  let exportUrl = parsed.toString();
  if (exportUrl.includes('/edit')) {
    exportUrl = exportUrl.replace(/\/edit.*$/, '/export?format=csv');
  }

  const response = await fetch(exportUrl, { redirect: 'error' });
  if (!response.ok) {
    throw new Error(`Failed to fetch Google Sheet. HTTP status: ${response.status} ${response.statusText}`);
  }

  const csvText = await response.text();
  const buffer = Buffer.from(csvText, 'utf8');
  const rows = await parseFileBuffer(buffer, 'sheet.csv');

  const result = await importCustomerRows(rows);

  // Save successful URL to settings
  await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('google_sheets_url', ?);`, [sheetUrl.trim()]);

  return result;
}

// Customer metafields that drive the punch card. Each can be matched by its display name
// ("punchcard dad subscription order") or by namespace.key / key ("custom.punchcard_dad_subscription_order").
const PUNCH_COUNT_METAFIELD = (process.env.SHOPIFY_PUNCH_METAFIELD || 'punchcard dad subscription order').trim();
const GIFT_STATUS_METAFIELDS = {
  3: (process.env.SHOPIFY_GIFT3_METAFIELD || 'punchcard dad gift 3').trim(),
  6: (process.env.SHOPIFY_GIFT6_METAFIELD || 'punchcard dad gift 6').trim(),
  9: (process.env.SHOPIFY_GIFT9_METAFIELD || 'punchcard dad gift 9').trim()
};
const SHOPIFY_API_VERSION = '2026-10';

const slug = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** Return a customer's metafield value by display name, namespace.key, or key; null if absent. */
function findMetafield(customer, wanted) {
  const target = slug(wanted);
  const nodes = (customer.metafields && customer.metafields.nodes) || [];
  for (const m of nodes) {
    const candidates = [m.definition && m.definition.name, m.key, `${m.namespace}.${m.key}`];
    if (candidates.some(c => c && slug(c) === target)) return m.value;
  }
  return null;
}

// Progress of the current/last Shopify sync, so the UI can poll it while a long sync runs.
const shopifySyncProgress = { running: false, fetched: 0, startedAt: null, finishedAt: null, result: null, error: null };

function getShopifySyncProgress() {
  return { ...shopifySyncProgress };
}

/**
 * Run a sync job in the background (one at a time). `job` is an async function returning the
 * sync result. Returns false if a sync is already running.
 */
function startShopifySyncInBackground(job) {
  if (shopifySyncProgress.running) return false;
  Object.assign(shopifySyncProgress, { running: true, fetched: 0, startedAt: new Date().toISOString(), finishedAt: null, result: null, error: null });
  Promise.resolve()
    .then(job)
    .then(result => {
      if (result && result.success === false) throw new Error(result.error || result.message || 'Sync failed');
      shopifySyncProgress.result = result;
    })
    .catch(err => {
      console.error(`[Shopify Sync] Failed: ${err.message}`);
      shopifySyncProgress.error = err.message;
    })
    .finally(() => {
      shopifySyncProgress.running = false;
      shopifySyncProgress.finishedAt = new Date().toISOString();
    });
  return true;
}

async function shopifyGraphQL(storeUrl, token, query, variables = {}) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const response = await fetch(`https://${storeUrl}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`, {
      method: 'POST',
      headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables })
    });
    const text = await response.text();
    if (response.status === 429) { await new Promise(r => setTimeout(r, 2000)); continue; }
    if (!response.ok) {
      throw new Error(`Shopify API error (${response.status}): ${text || response.statusText}`);
    }
    const body = JSON.parse(text);
    const throttled = (body.errors || []).some(e => e.extensions && e.extensions.code === 'THROTTLED');
    if (throttled) { await new Promise(r => setTimeout(r, 2000)); continue; }
    if (body.errors && body.errors.length) {
      throw new Error(`Shopify API error: ${[...new Set(body.errors.map(e => e.message))].join('; ')}`);
    }
    // Pace requests so the next page doesn't hit Shopify's rate limit
    const t = body.extensions && body.extensions.cost && body.extensions.cost.throttleStatus;
    const requested = body.extensions && body.extensions.cost && body.extensions.cost.requestedQueryCost;
    if (t && requested && t.currentlyAvailable < requested) {
      const waitMs = Math.ceil(((requested - t.currentlyAvailable) / (t.restoreRate || 50)) * 1000);
      await new Promise(r => setTimeout(r, Math.min(waitMs, 20000)));
    }
    return body;
  }
  throw new Error('Shopify API kept rate-limiting the sync. Please try again in a minute.');
}

/** Find the namespace/key of each punch-card metafield from the store's customer metafield definitions. */
async function resolvePunchCardMetafields(storeUrl, token) {
  const body = await shopifyGraphQL(storeUrl, token, `{
    metafieldDefinitions(first: 250, ownerType: CUSTOMER) { nodes { name namespace key } }
  }`);
  const defs = (body.data && body.data.metafieldDefinitions && body.data.metafieldDefinitions.nodes) || [];
  const find = (wanted) => {
    const target = slug(wanted);
    return defs.find(d => [d.name, d.key, `${d.namespace}.${d.key}`].some(c => c && slug(c) === target)) || null;
  };
  const punch = find(PUNCH_COUNT_METAFIELD);
  if (!punch) {
    const names = defs.map(d => `"${d.name}"`).join(', ') || 'none';
    throw new Error(`Could not find the customer metafield "${PUNCH_COUNT_METAFIELD}" in Shopify. Customer metafields found: ${names}.`);
  }
  return { punch, gifts: { 3: find(GIFT_STATUS_METAFIELDS[3]), 6: find(GIFT_STATUS_METAFIELDS[6]), 9: find(GIFT_STATUS_METAFIELDS[9]) } };
}

/**
 * Page through all customers via the GraphQL Admin API, requesting only the punch-card
 * metafields (100 customers per page). Returns customers shaped like
 * { legacyResourceId, firstName, ..., metafields: { nodes: [{ namespace, key, value, definition: { name } }] } }.
 */
async function fetchShopifyCustomersWithMetafields(storeUrl, token) {
  const fields = await resolvePunchCardMetafields(storeUrl, token);
  const wanted = [['punch', fields.punch], ['gift3', fields.gifts[3]], ['gift6', fields.gifts[6]], ['gift9', fields.gifts[9]]]
    .filter(([, d]) => d);
  const metafieldSelections = wanted
    .map(([alias, d]) => `${alias}: metafield(namespace: ${JSON.stringify(d.namespace)}, key: ${JSON.stringify(d.key)}) { value }`)
    .join('\n        ');
  const query = `query Customers($cursor: String) {
    customers(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        legacyResourceId firstName lastName email note
        amountSpent { amount }
        ${metafieldSelections}
      }
    }
  }`;
  const all = [];
  let cursor = null;
  for (let page = 1; page <= 100000; page++) {
    const body = await shopifyGraphQL(storeUrl, token, query, { cursor });
    const conn = body.data && body.data.customers;
    if (!conn) throw new Error('Shopify API returned no customer data. Check that the app has the read_customers scope.');
    for (const c of conn.nodes) {
      const nodes = [];
      for (const [alias, d] of wanted) {
        if (c[alias] && c[alias].value !== undefined && c[alias].value !== null) {
          nodes.push({ namespace: d.namespace, key: d.key, value: c[alias].value, definition: { name: d.name } });
        }
        delete c[alias];
      }
      c.metafields = { nodes };
      all.push(c);
    }
    shopifySyncProgress.fetched = all.length;
    if (page % 10 === 0) console.log(`[Shopify Sync] Fetched ${all.length} customers so far...`);
    if (!conn.pageInfo.hasNextPage) break;
    cursor = conn.pageInfo.endCursor;
  }
  console.log(`[Shopify Sync] Finished fetching ${all.length} customers.`);
  return all;
}

/**
 * Exchange a Dev Dashboard app's Client ID + Secret for a short-lived (24h) Admin API token
 * using Shopify's client credentials grant. Works when the app and store are in the same
 * Shopify organization (i.e. your own store).
 */
async function getShopifyClientCredentialsToken(storeUrl, clientId, clientSecret) {
  const response = await fetch(`https://${storeUrl}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret
    }).toString()
  });
  const bodyText = await response.text();
  if (!response.ok) {
    throw new Error(`Shopify token request failed (${response.status}): ${bodyText || response.statusText}`);
  }
  let data = {};
  try { data = JSON.parse(bodyText); } catch (_) { /* handled below */ }
  if (!data.access_token) {
    throw new Error('Shopify token request did not return an access token. Check the Client ID, Client Secret, and that the app is installed on this store.');
  }
  return data.access_token;
}

const isMasked = (v) => typeof v === 'string' && v.includes('••••');
const clean = (v) => (typeof v === 'string' && !isMasked(v) ? v.trim() : '');

/**
 * Sync directly from Shopify REST Admin API with pagination cursor support (>250 customers).
 *
 * Credentials are resolved in this order: values passed in the request, then values saved
 * in Settings, then environment variables (SHOPIFY_STORE_URL, SHOPIFY_ACCESS_TOKEN,
 * SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET). Either a static Admin API access token
 * (legacy custom app) or a Client ID + Client Secret (Dev Dashboard app) is accepted.
 */
async function syncFromShopify(customDomain = null, customToken = null, customClientId = null, customClientSecret = null) {
  const settingRows = await dbAll(
    "SELECT key, value FROM settings WHERE key IN ('shopify_store_url', 'shopify_access_token', 'shopify_client_id', 'shopify_client_secret');"
  );
  const saved = {};
  settingRows.forEach(r => { saved[r.key] = r.value || ''; });

  let storeUrl = clean(customDomain) || clean(saved.shopify_store_url) || clean(process.env.SHOPIFY_STORE_URL);
  const explicitToken = clean(customToken);
  const explicitClientId = clean(customClientId);
  const explicitClientSecret = clean(customClientSecret);
  const clientId = explicitClientId || clean(saved.shopify_client_id) || clean(process.env.SHOPIFY_CLIENT_ID);
  const clientSecret = explicitClientSecret || clean(saved.shopify_client_secret) || clean(process.env.SHOPIFY_CLIENT_SECRET);

  if (!storeUrl) {
    throw new Error('Shopify Store URL is required. Please configure it in the Shopify sync panel or as the SHOPIFY_STORE_URL environment variable.');
  }

  // Clean domain format: e.g., 'your-store.myshopify.com'
  storeUrl = storeUrl.replace(/^https?:\/\//, '').replace(/\/$/, '');

  let token = explicitToken;
  if (!token && clientId && clientSecret) {
    token = await getShopifyClientCredentialsToken(storeUrl, clientId, clientSecret);
  }
  if (!token) {
    token = clean(saved.shopify_access_token) || clean(process.env.SHOPIFY_ACCESS_TOKEN);
  }
  if (!token) {
    throw new Error('Shopify credentials are required: provide either an Admin API access token, or a Client ID and Client Secret from your Shopify Dev Dashboard app.');
  }

  const allShopifyCustomers = await fetchShopifyCustomersWithMetafields(storeUrl, token);

  // Only subscription orders count toward the punch card. They are tracked per customer in the
  // "punchcard dad subscription order" metafield; customers without it are not on the punch card.
  const rows = allShopifyCustomers
    .map(sc => {
      const punch = findMetafield(sc, PUNCH_COUNT_METAFIELD);
      if (punch === null || punch === '') return null;
      const count = parseInt(String(punch).trim(), 10);
      const giftSent = (tier) => {
        const v = findMetafield(sc, GIFT_STATUS_METAFIELDS[tier]);
        return typeof v === 'string' && v.trim().toLowerCase() === 'sent';
      };
      return {
        shopifyId: `gid://shopify/Customer/${sc.legacyResourceId}`,
        firstName: sc.firstName || '',
        lastName: sc.lastName || '',
        email: sc.email || '',
        phone: '',
        totalOrders: Number.isFinite(count) && count > 0 ? count : 0,
        totalSpent: parseFloat((sc.amountSpent && sc.amountSpent.amount) || 0),
        notes: sc.note || '',
        giftSent: { 3: giftSent(3), 6: giftSent(6), 9: giftSent(9) }
      };
    })
    .filter(Boolean);

  if (rows.length === 0) {
    return {
      createdCount: 0, updatedCount: 0, skippedCount: allShopifyCustomers.length, totalProcessed: 0,
      shopifyCustomersCount: allShopifyCustomers.length,
      message: `Connected to Shopify, but none of the ${allShopifyCustomers.length} customers has the "${PUNCH_COUNT_METAFIELD}" metafield set.`
    };
  }

  const result = await importCustomerRows(rows);

  // Save settings (client-credentials tokens expire after 24h, so only static tokens are stored)
  await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_store_url', ?);`, [storeUrl]);
  if (explicitToken) {
    await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_access_token', ?);`, [explicitToken]);
  }
  if (explicitClientId && explicitClientSecret) {
    await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_client_id', ?);`, [explicitClientId]);
    await dbRun(`INSERT OR REPLACE INTO settings (key, value) VALUES ('shopify_client_secret', ?);`, [explicitClientSecret]);
  }

  return { ...result, shopifyCustomersCount: allShopifyCustomers.length };
}

/**
 * Generate formatted Excel Workbook buffer for customer loyalty data with filtered sheet isolation
 */
async function generateExcelExport(filters = {}) {
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];

  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    sql += ' AND (LOWER(first_name) LIKE ? OR LOWER(last_name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)';
    params.push(q, q, q, q);
  }

  if (filters.tier && filters.tier !== 'all') {
    const t = parseInt(filters.tier, 10);
    if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
    else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
    else if (t === 9) sql += ' AND current_cycle_orders >= 9';
  }

  if (filters.cycle && filters.cycle !== 'all') {
    const cNum = parseInt(filters.cycle, 10);
    if (filters.cycle === '3+' || cNum >= 3) {
      sql += ' AND current_cycle_number >= 3';
    } else if (!isNaN(cNum)) {
      sql += ' AND current_cycle_number = ?';
      params.push(cNum);
    }
  }

  sql += ' ORDER BY total_orders DESC, id ASC;';
  const customers = await dbAll(sql, params);

  // Strict data isolation: filter Orders and Redemptions to ONLY the matched customer IDs
  const customerIds = customers.map(c => c.id);
  let orders = [];
  let redemptions = [];

  if (customerIds.length > 0) {
    const placeholders = customerIds.map(() => '?').join(',');
    orders = await dbAll(`
      SELECT o.*, c.first_name, c.last_name, c.email 
      FROM orders o 
      JOIN customers c ON o.customer_id = c.id 
      WHERE o.customer_id IN (${placeholders})
      ORDER BY o.id DESC;
    `, customerIds);

    redemptions = await dbAll(`
      SELECT r.*, c.first_name, c.last_name, c.email 
      FROM reward_redemptions r 
      JOIN customers c ON r.customer_id = c.id 
      WHERE r.customer_id IN (${placeholders})
      ORDER BY r.id DESC;
    `, customerIds);
  }

  // Transform customers sheet
  const customerRows = customers.map(c => {
    const { cycleNumber, cycleOrders } = calculateCycle(c.total_orders);
    const tier3Status = cycleOrders < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = cycleOrders < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = cycleOrders < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    return {
      'Customer ID': c.id,
      'First Name': c.first_name || '',
      'Last Name': c.last_name || '',
      'Email': c.email || '',
      'Phone': c.phone || '',
      'Lifetime Purchases': c.total_orders,
      'Total Spend ($)': c.total_spent ? `$${Number(c.total_spent).toFixed(2)}` : '$0.00',
      'Current Cycle #': cycleNumber,
      'Cycle Purchases (0-9)': `${cycleOrders} / 9`,
      'Order 3 Reward': tier3Status,
      'Order 6 Reward': tier6Status,
      'Order 9 Reward': tier9Status,
      'Cycle Reset Status': cycleOrders === 9 ? 'Cycle 9 Completed (Ready for Reset)' : 'In Progress',
      'Last Order Date': c.last_order_date || 'N/A',
      'Notes': c.notes || ''
    };
  });

  // Transform orders sheet
  const orderRows = orders.map(o => ({
    'Order ID': o.id,
    'Shopify Order ID': o.shopify_order_id || 'N/A',
    'Order Reference': o.order_name || `Order #${o.id}`,
    'Customer Name': `${o.first_name || ''} ${o.last_name || ''}`.trim(),
    'Customer Email': o.email,
    'Order Date': o.order_date,
    'Amount ($)': o.total_price ? `$${Number(o.total_price).toFixed(2)}` : '$0.00',
    'Cycle Number': o.cycle_number,
    'Order Number in Cycle (1-9)': o.cycle_order_number
  }));

  // Transform redemptions sheet
  const redemptionRows = redemptions.map(r => ({
    'Redemption ID': r.id,
    'Customer Name': `${r.first_name || ''} ${r.last_name || ''}`.trim(),
    'Customer Email': r.email,
    'Milestone': `Order ${r.tier}`,
    'Cycle Number': r.cycle_number,
    'Reward Title': r.reward_name,
    'Status': r.status,
    'Redeemed At': r.redeemed_at,
    'Redeemed By': r.redeemed_by || 'Admin',
    'Notes': r.notes || ''
  }));

  const wb = XLSX.utils.book_new();

  const wsCustomers = XLSX.utils.json_to_sheet(customerRows);
  const wsOrders = XLSX.utils.json_to_sheet(orderRows);
  const wsRedemptions = XLSX.utils.json_to_sheet(redemptionRows);

  // Column width formatting
  wsCustomers['!cols'] = [
    { wch: 14 }, { wch: 16 }, { wch: 16 }, { wch: 28 }, { wch: 18 },
    { wch: 18 }, { wch: 16 }, { wch: 16 }, { wch: 22 }, { wch: 26 },
    { wch: 26 }, { wch: 26 }, { wch: 36 }, { wch: 22 }, { wch: 25 }
  ];

  if (orderRows.length > 0) {
    wsOrders['!cols'] = [
      { wch: 12 }, { wch: 26 }, { wch: 18 }, { wch: 24 }, { wch: 28 },
      { wch: 22 }, { wch: 14 }, { wch: 14 }, { wch: 26 }
    ];
  }

  if (redemptionRows.length > 0) {
    wsRedemptions['!cols'] = [
      { wch: 15 }, { wch: 24 }, { wch: 28 }, { wch: 22 }, { wch: 14 },
      { wch: 42 }, { wch: 14 }, { wch: 22 }, { wch: 16 }, { wch: 30 }
    ];
  }

  XLSX.utils.book_append_sheet(wb, wsCustomers, 'Loyalty Customers');
  XLSX.utils.book_append_sheet(wb, wsOrders, 'Orders History');
  XLSX.utils.book_append_sheet(wb, wsRedemptions, 'Reward Redemptions');

  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

/**
 * Sanitize cell text against CSV formula injection (=, +, -, @, tab, CR)
 */
function sanitizeCsvValue(val) {
  if (val === undefined || val === null) return '""';
  let str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

/**
 * Generate CSV text for customers with formula injection neutralizing
 */
async function generateCsvExport(filters = {}) {
  let sql = 'SELECT * FROM customers WHERE 1=1';
  const params = [];

  if (filters.search && filters.search.trim()) {
    const q = `%${filters.search.trim().toLowerCase()}%`;
    sql += ' AND (LOWER(first_name) LIKE ? OR LOWER(last_name) LIKE ? OR LOWER(email) LIKE ? OR phone LIKE ?)';
    params.push(q, q, q, q);
  }

  if (filters.tier && filters.tier !== 'all') {
    const t = parseInt(filters.tier, 10);
    if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
    else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
    else if (t === 9) sql += ' AND current_cycle_orders >= 9';
  }

  if (filters.cycle && filters.cycle !== 'all') {
    const cNum = parseInt(filters.cycle, 10);
    if (filters.cycle === '3+' || cNum >= 3) {
      sql += ' AND current_cycle_number >= 3';
    } else if (!isNaN(cNum)) {
      sql += ' AND current_cycle_number = ?';
      params.push(cNum);
    }
  }

  sql += ' ORDER BY total_orders DESC, id ASC;';
  const customers = await dbAll(sql, params);

  const headers = [
    'Customer ID', 'First Name', 'Last Name', 'Email', 'Phone',
    'Lifetime Purchases', 'Total Spent', 'Current Cycle', 'Cycle Purchases (0-9)',
    'Order 3 Reward', 'Order 6 Reward', 'Order 9 Reward', 'Last Order Date', 'Notes'
  ];

  const lines = [headers.join(',')];

  for (const c of customers) {
    const { cycleNumber, cycleOrders } = calculateCycle(c.total_orders);
    const tier3Status = cycleOrders < 3 ? 'Locked' : (c.tier_3_claimed ? 'Claimed' : 'Ready to Claim');
    const tier6Status = cycleOrders < 6 ? 'Locked' : (c.tier_6_claimed ? 'Claimed' : 'Ready to Claim');
    const tier9Status = cycleOrders < 9 ? 'Locked' : (c.tier_9_claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)');

    const row = [
      c.id,
      sanitizeCsvValue(c.first_name || ''),
      sanitizeCsvValue(c.last_name || ''),
      sanitizeCsvValue(c.email || ''),
      sanitizeCsvValue(c.phone || ''),
      c.total_orders,
      c.total_spent || 0,
      cycleNumber,
      cycleOrders,
      sanitizeCsvValue(tier3Status),
      sanitizeCsvValue(tier6Status),
      sanitizeCsvValue(tier9Status),
      sanitizeCsvValue(c.last_order_date || 'N/A'),
      sanitizeCsvValue(c.notes || '')
    ];
    lines.push(row.join(','));
  }

  return lines.join('\n');
}

module.exports = {
  parseFileBuffer,
  importCustomerRows,
  syncFromGoogleSheets,
  syncFromShopify,
  generateExcelExport,
  generateCsvExport,
  sanitizeCsvValue,
  getShopifySyncProgress,
  startShopifySyncInBackground
};
