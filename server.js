const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const crypto = require('crypto');
const cron = require('node-cron');

const {
  initDatabase,
  dbAll,
  dbGet,
  dbRun,
  withTransaction,
  DB_PATH,
  hashPassword,
  verifyPassword
} = require('./database');

const {
  getMilestoneStatus,
  claimReward,
  unclaimReward,
  addOrder,
  calculateCycle
} = require('./services/milestoneService');

const {
  parseFileBuffer,
  importCustomerRows,
  syncFromGoogleSheets,
  syncFromShopify,
  getShopifySyncProgress,
  startShopifySyncInBackground,
  generateExcelExport,
  generateCsvExport
} = require('./services/importExportService');

const {
  initScheduler,
  runDailySync,
  updateSchedule,
  getSchedulerStatus
} = require('./services/schedulerService');

const app = express();
const PORT = process.env.PORT || 3000;

// Setup multer for memory storage file uploads (25MB max)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }
});

// -----------------------------------------------------------------------------
// SECURITY & MIDDLEWARE
// -----------------------------------------------------------------------------

// Strict Origin validation against scheme + host + port (exact match, no substring bypasses)
function isOriginAllowed(origin) {
  if (!origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch (_) {
    return false;
  }

  // Only allow http: and https: protocols
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }

  // 1. Exact local development origins: hostname MUST strictly equal 'localhost' or '127.0.0.1'
  if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
    return true;
  }

  // 2. Explicitly configured ALLOWED_ORIGINS (exact scheme + host + port match)
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim().toLowerCase())
    : [];

  const normalizedOrigin = parsed.origin.toLowerCase();
  if (allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  // 3. Optional APP_URL match
  if (process.env.APP_URL) {
    try {
      const appOrigin = new URL(process.env.APP_URL).origin.toLowerCase();
      if (normalizedOrigin === appOrigin) return true;
    } catch (_) {}
  }

  return false;
}

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin) {
    // Non-browser or same-origin request without Origin header
    return next();
  }

  if (isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-staff-token');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    // Cross-origin request from untrusted origin: reject preflight and omit CORS headers
    if (req.method === 'OPTIONS') {
      return res.status(403).json({ error: 'CORS origin not allowed' });
    }
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// JSON and URL-encoded body parsers
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Optional Perimeter Gate (STAFF_PASSWORD)
// Allows access via HTTP Basic Auth OR active staff session token
app.use(async (req, res, next) => {
  const staffPassword = process.env.STAFF_PASSWORD;
  if (!staffPassword) {
    return next();
  }

  // 1. Check if the request carries a valid staff Bearer / x-staff-token
  const authHeader = req.headers.authorization;
  let token = null;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.split(' ')[1];
  } else if (req.headers['x-staff-token']) {
    token = req.headers['x-staff-token'];
  }

  if (token) {
    try {
      const session = await dbGet('SELECT * FROM staff_sessions WHERE token = ?;', [token]);
      if (session) {
        return next();
      }
    } catch (_) {}
  }

  // 2. Check HTTP Basic Auth credentials
  if (authHeader && authHeader.startsWith('Basic ')) {
    try {
      const credentials = Buffer.from(authHeader.split(' ')[1], 'base64').toString('utf8');
      const [, pass] = credentials.split(':');
      if (pass === staffPassword) {
        return next();
      }
    } catch (_) {}
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="Staff Loyalty Dashboard (Staff Only)"');
  return res.status(401).send('Access denied. Staff credentials required.');
});

// Session & Role Identification Middleware
// Populates req.user ONLY when a valid token is provided; defaults to null
app.use(async (req, res, next) => {
  req.user = null;
  try {
    const authHeader = req.headers.authorization;
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.headers['x-staff-token']) {
      token = req.headers['x-staff-token'];
    }

    if (token) {
      const session = await dbGet('SELECT * FROM staff_sessions WHERE token = ?;', [token]);
      if (session) {
        // Check session expiration
        if (session.expires_at && new Date(session.expires_at).getTime() < Date.now()) {
          await dbRun('DELETE FROM staff_sessions WHERE token = ?;', [token]).catch(() => {});
          return next();
        }

        const user = await dbGet('SELECT id, username, name, role FROM staff_users WHERE id = ?;', [session.user_id]);
        if (user) {
          req.user = user;
          return next();
        }
      }
    }
    next();
  } catch (_) {
    next();
  }
});

// Role Guard Middleware
function requireRole(allowedRoles = []) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        error: 'Authentication required. Please log in or provide a valid staff token.'
      });
    }
    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        error: `Permission denied. Role '${req.user.role}' is not authorized. Allowed roles: ${allowedRoles.join(', ')}`
      });
    }
    next();
  };
}

// Brute-force Login Protection (Rate Limiting)
const loginAttempts = new Map();
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGIN_ATTEMPTS = 5;

function checkLoginRateLimit(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const username = (req.body && req.body.username ? String(req.body.username).trim().toLowerCase() : '');
  const key = `${ip}:${username}`;
  const now = Date.now();

  const record = loginAttempts.get(key);
  if (record) {
    if (now - record.firstAttempt > LOGIN_WINDOW_MS) {
      loginAttempts.delete(key);
    } else if (record.count >= MAX_LOGIN_ATTEMPTS) {
      const retryAfterSec = Math.ceil((LOGIN_WINDOW_MS - (now - record.firstAttempt)) / 1000);
      res.setHeader('Retry-After', retryAfterSec);
      return res.status(429).json({
        error: `Too many failed login attempts. Please try again in ${Math.ceil(retryAfterSec / 60)} minutes.`
      });
    }
  }
  next();
}

function recordLoginFailure(ip, username) {
  const key = `${ip}:${(username || '').trim().toLowerCase()}`;
  const now = Date.now();
  const record = loginAttempts.get(key) || { count: 0, firstAttempt: now };
  record.count++;
  loginAttempts.set(key, record);
}

function clearLoginFailure(ip, username) {
  const key = `${ip}:${(username || '').trim().toLowerCase()}`;
  loginAttempts.delete(key);
}

// Serve static frontend files
app.use(express.static(path.join(__dirname, 'public')));

// Helper: load all settings as an object
async function getSettingsMap() {
  const rows = await dbAll('SELECT key, value FROM settings;');
  const map = {};
  for (const r of rows) {
    map[r.key] = r.value;
  }
  return map;
}

// Helper: escape SQL LIKE wildcards (% and _)
function escapeLike(str) {
  return str.replace(/([%_\\])/g, '\\$1');
}

// -----------------------------------------------------------------------------
// REST API ROUTES
// -----------------------------------------------------------------------------

// Dashboard KPI Analytics
app.get('/api/stats', async (req, res) => {
  try {
    const settings = await getSettingsMap();
    const customers = await dbAll('SELECT * FROM customers;');

    let totalCustomers = customers.length;
    let totalLifetimeOrders = 0;
    let totalSpend = 0.0;
    let atTier3Count = 0;
    let atTier6Count = 0;
    let atTier9Count = 0;
    let totalPendingRewards = 0;
    let totalCyclesCompleted = 0;

    customers.forEach(c => {
      totalLifetimeOrders += (c.total_orders || 0);
      totalSpend += (c.total_spent || 0.0);

      if (c.total_orders >= 9) {
        totalCyclesCompleted += Math.floor(c.total_orders / 9);
      }

      const status = getMilestoneStatus(c, settings);
      totalPendingRewards += status.pendingRewardsCount;

      // Cumulative tier milestones: customers at or above 3/9, 6/9, and 9/9
      if (c.current_cycle_orders >= 3) atTier3Count++;
      if (c.current_cycle_orders >= 6) atTier6Count++;
      if (c.current_cycle_orders >= 9) atTier9Count++;
    });

    res.json({
      totalCustomers,
      totalLifetimeOrders,
      totalSpend: Math.round(totalSpend * 100) / 100,
      atTier3Count,
      atTier6Count,
      atTier9Count,
      totalPendingRewards,
      totalCyclesCompleted,
      dbPath: DB_PATH
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Database info for DB Browser display
app.get('/api/database-info', async (req, res) => {
  try {
    const stats = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH) : null;
    const custCount = await dbGet('SELECT COUNT(*) as count FROM customers;');
    const orderCount = await dbGet('SELECT COUNT(*) as count FROM orders;');
    const redempCount = await dbGet('SELECT COUNT(*) as count FROM reward_redemptions;');

    res.json({
      dbPath: DB_PATH,
      fileName: path.basename(DB_PATH),
      fileSizeBytes: stats ? stats.size : 0,
      fileSizeKB: stats ? Math.round(stats.size / 1024) : 0,
      lastModified: stats ? stats.mtime : null,
      counts: {
        customers: custCount ? custCount.count : 0,
        orders: orderCount ? orderCount.count : 0,
        redemptions: redempCount ? redempCount.count : 0
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Customers List with Search, Filter, Sort & Pagination
app.get('/api/customers', async (req, res) => {
  try {
    const { search, tier, reward_status, cycle, sort } = req.query;
    const settings = await getSettingsMap();

    let sql = 'SELECT * FROM customers WHERE 1=1';
    const params = [];

    // Search matches full name, first name, last name, email, and phone digits
    if (search && typeof search === 'string' && search.trim()) {
      const rawSearch = search.trim();
      const escaped = `%${escapeLike(rawSearch.toLowerCase())}%`;
      const digitsOnly = rawSearch.replace(/\D/g, '');
      const phonePattern = digitsOnly.length >= 3 ? `%${digitsOnly}%` : escaped;

      sql += ` AND (
        LOWER(first_name) LIKE ? ESCAPE '\\' OR 
        LOWER(last_name) LIKE ? ESCAPE '\\' OR 
        LOWER(first_name || ' ' || last_name) LIKE ? ESCAPE '\\' OR 
        LOWER(email) LIKE ? ESCAPE '\\' OR 
        phone LIKE ? ESCAPE '\\' OR 
        REPLACE(REPLACE(REPLACE(REPLACE(phone, '-', ''), ' ', ''), '(', ''), ')', '') LIKE ? ESCAPE '\\'
      )`;
      params.push(escaped, escaped, escaped, escaped, escaped, phonePattern);
    }

    if (tier && tier !== 'all') {
      const t = parseInt(tier, 10);
      if (t === 3) sql += ' AND current_cycle_orders >= 3 AND current_cycle_orders < 6';
      else if (t === 6) sql += ' AND current_cycle_orders >= 6 AND current_cycle_orders < 9';
      else if (t === 9) sql += ' AND current_cycle_orders >= 9';
    }

    if (cycle && cycle !== 'all') {
      const cNum = parseInt(cycle, 10);
      if (cycle === '3+' || cNum >= 3) {
        sql += ' AND current_cycle_number >= 3';
      } else if (!isNaN(cNum)) {
        sql += ' AND current_cycle_number = ?';
        params.push(cNum);
      }
    }

    // Sorting
    switch (sort) {
      case 'orders_asc':
        sql += ' ORDER BY total_orders ASC';
        break;
      case 'spend_desc':
        sql += ' ORDER BY total_spent DESC';
        break;
      case 'cycle_orders_desc':
        sql += ' ORDER BY current_cycle_orders DESC, total_orders DESC';
        break;
      case 'name':
        sql += ' ORDER BY first_name ASC, last_name ASC';
        break;
      case 'orders_desc':
      default:
        sql += ' ORDER BY current_cycle_orders DESC, total_orders DESC, id DESC';
        break;
    }

    let customers = await dbAll(sql, params);

    // Enrich customers with milestone calculations
    let enriched = customers.map(c => {
      const milestone = getMilestoneStatus(c, settings);
      return {
        ...c,
        milestone
      };
    });

    // Reward status filter
    if (reward_status && reward_status !== 'all') {
      if (reward_status === 'pending') {
        enriched = enriched.filter(c => c.milestone.pendingRewardsCount > 0);
      } else if (reward_status === 'all_claimed') {
        enriched = enriched.filter(c => (
          (c.current_cycle_orders >= 3 ? c.tier_3_claimed : true) &&
          (c.current_cycle_orders >= 6 ? c.tier_6_claimed : true) &&
          (c.current_cycle_orders >= 9 ? c.tier_9_claimed : true) &&
          c.current_cycle_orders >= 3
        ));
      } else if (reward_status === 'max_cycle') {
        enriched = enriched.filter(c => c.current_cycle_orders === 9);
      }
    }

    const total = enriched.length;
    let page = parseInt(req.query.page, 10);
    if (isNaN(page) || page < 1) page = 1;

    const limitParam = req.query.limit;
    const isAll = limitParam === 'all';
    let limit = 50;
    if (!isAll) {
      const parsedLimit = parseInt(limitParam, 10);
      limit = (isNaN(parsedLimit) || parsedLimit < 1) ? 50 : Math.min(parsedLimit, 250);
    }

    const totalPages = isAll || total === 0 ? 1 : Math.ceil(total / limit);
    const startIndex = isAll ? 0 : (page - 1) * limit;
    const pagedCustomers = isAll ? enriched : enriched.slice(startIndex, startIndex + limit);

    res.json({
      total,
      page,
      limit: isAll ? 'all' : limit,
      totalPages,
      customers: pagedCustomers
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Single Customer Profile with History
app.get('/api/customers/:id', async (req, res) => {
  try {
    const customerId = req.params.id;
    const customer = await dbGet('SELECT * FROM customers WHERE id = ?;', [customerId]);
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const settings = await getSettingsMap();
    const milestone = getMilestoneStatus(customer, settings);

    const orders = await dbAll('SELECT * FROM orders WHERE customer_id = ? ORDER BY id DESC;', [customerId]);
    const redemptions = await dbAll('SELECT * FROM reward_redemptions WHERE customer_id = ? ORDER BY id DESC;', [customerId]);

    res.json({
      customer,
      milestone,
      orders,
      redemptions
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------------
// AUTH & STAFF RBAC ENDPOINTS
// -----------------------------------------------------------------------------

app.post('/api/auth/login', checkLoginRateLimit, async (req, res) => {
  try {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password);

    const user = await dbGet(
      'SELECT id, username, name, role, password_hash FROM staff_users WHERE LOWER(username) = LOWER(?);',
      [cleanUsername]
    );

    if (!user || !verifyPassword(cleanPassword, user.password_hash)) {
      recordLoginFailure(ip, cleanUsername);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    clearLoginFailure(ip, cleanUsername);

    // Lazy on-login upgrade: If user account has legacy hash, upgrade to PBKDF2 with user's validated password
    if (!user.password_hash.startsWith('pbkdf2$')) {
      const upgradedHash = hashPassword(cleanPassword);
      await dbRun('UPDATE staff_users SET password_hash = ? WHERE id = ?;', [upgradedHash, user.id]);
      console.log(`[Security] Transparently upgraded legacy password hash to PBKDF2 for '${user.username}'`);
    }

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

    await dbRun(
      'INSERT INTO staff_sessions (token, user_id, username, role, expires_at) VALUES (?, ?, ?, ?, ?);',
      [token, user.id, user.username, user.role, expiresAt]
    );

    const safeUser = { id: user.id, username: user.username, name: user.name, role: user.role };
    res.json({
      success: true,
      token,
      user: safeUser
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/me', async (req, res) => {
  if (!req.user) {
    return res.json({
      user: null,
      permissions: {
        canClaimRewards: false,
        canAddPurchases: false,
        canCreateCustomers: false,
        canManageSettings: false,
        canTriggerSync: false,
        canImportExport: false
      }
    });
  }

  const role = req.user.role;
  res.json({
    user: req.user,
    permissions: {
      canClaimRewards: ['admin', 'staff'].includes(role),
      canAddPurchases: ['admin', 'staff'].includes(role),
      canCreateCustomers: ['admin', 'staff'].includes(role),
      canManageSettings: ['admin'].includes(role),
      canTriggerSync: ['admin'].includes(role),
      canImportExport: ['admin', 'staff'].includes(role)
    }
  });
});

app.post('/api/auth/logout', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.split(' ')[1] : req.headers['x-staff-token'];
    if (token) {
      await dbRun('DELETE FROM staff_sessions WHERE token = ?;', [token]);
    }
    res.json({ success: true, message: 'Logged out successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Staff User Management (Admin only)
app.get('/api/staff-users', requireRole(['admin']), async (req, res) => {
  try {
    const users = await dbAll('SELECT id, username, name, role, created_at FROM staff_users ORDER BY id ASC;');
    res.json(users);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/staff-users', requireRole(['admin']), async (req, res) => {
  try {
    const { username, name, role, password } = req.body || {};
    if (!username || !role || !password) {
      return res.status(400).json({ error: 'Username, role, and password required' });
    }

    const cleanUsername = String(username).trim().toLowerCase();
    const cleanRole = String(role).trim().toLowerCase();
    if (!['admin', 'staff', 'viewer'].includes(cleanRole)) {
      return res.status(400).json({ error: 'Invalid role. Must be admin, staff, or viewer.' });
    }

    const hashed = hashPassword(String(password));

    await dbRun(`
      INSERT INTO staff_users (username, name, role, password_hash)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(username) DO UPDATE SET name = excluded.name, role = excluded.role, password_hash = excluded.password_hash;
    `, [cleanUsername, name || username, cleanRole, hashed]);

    // Invalidate existing sessions for security on password/role update
    const userRow = await dbGet('SELECT id FROM staff_users WHERE username = ?;', [cleanUsername]);
    if (userRow) {
      await dbRun('DELETE FROM staff_sessions WHERE user_id = ?;', [userRow.id]);
    }

    res.json({ success: true, message: `Staff user '${cleanUsername}' saved with role '${cleanRole}'` });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------------
// MUTATING CUSTOMER OPERATIONS (RBAC PROTECTED)
// -----------------------------------------------------------------------------

// Claim Reward - Restricted to Admin & Staff
app.post('/api/customers/:id/claim', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { tier, notes } = req.body || {};
    const redeemedBy = req.user ? `${req.user.name} (${req.user.role})` : 'Staff';
    const result = await claimReward(customerId, tier, notes, redeemedBy);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Unclaim Reward (Rollback) - Restricted to Admin & Staff
app.post('/api/customers/:id/unclaim', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { tier } = req.body || {};
    const result = await unclaimReward(customerId, tier);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Add Purchase - Restricted to Admin & Staff
app.post('/api/customers/:id/add-purchase', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const customerId = req.params.id;
    const { total_price, order_name, shopify_order_id } = req.body || {};
    const result = await addOrder(customerId, {
      total_price,
      order_name,
      shopify_order_id
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Manual Create Customer - Restricted to Admin & Staff
app.post('/api/customers', requireRole(['admin', 'staff']), async (req, res) => {
  try {
    const { first_name, last_name, email, phone, total_orders, total_spent, notes } = req.body || {};

    if (!email && !first_name) {
      return res.status(400).json({ error: 'First name or email is required' });
    }

    const cleanEmail = email ? String(email).trim().toLowerCase() : null;
    if (cleanEmail) {
      const existing = await dbGet('SELECT id FROM customers WHERE LOWER(email) = ?;', [cleanEmail]);
      if (existing) {
        return res.status(400).json({ error: 'A customer with this email address already exists.' });
      }
    }

    const orders = parseInt(total_orders, 10);
    const spent = parseFloat(total_spent);
    if (!isNaN(orders) && orders < 0) {
      return res.status(400).json({ error: 'Initial order count cannot be negative.' });
    }
    if (!isNaN(spent) && spent < 0) {
      return res.status(400).json({ error: 'Initial total spend cannot be negative.' });
    }

    const finalOrders = isNaN(orders) || orders < 0 ? 0 : orders;
    const finalSpent = isNaN(spent) || spent < 0 ? 0.0 : spent;
    const { cycleNumber, cycleOrders } = calculateCycle(finalOrders);

    const fallbackEmail = `customer_${Date.now()}_${crypto.randomUUID()}@example.com`;

    const result = await dbRun(`
      INSERT INTO customers (
        shopify_customer_id, first_name, last_name, email, phone,
        total_orders, total_spent, current_cycle_orders, current_cycle_number,
        tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?);
    `, [
      `manual_${Date.now()}`,
      first_name || '',
      last_name || '',
      cleanEmail || fallbackEmail,
      phone || '',
      finalOrders,
      finalSpent,
      cycleOrders,
      cycleNumber,
      notes || ''
    ]);

    res.status(201).json({ success: true, customerId: result.lastID });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// File Upload Import - Restricted to Admin & Staff
app.post('/api/import/file', requireRole(['admin', 'staff']), upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Please select an Excel (.xlsx, .xls) or CSV (.csv) file.' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const validExtensions = ['.xlsx', '.xls', '.csv'];
    if (!validExtensions.includes(ext)) {
      return res.status(400).json({
        error: `Unsupported file format "${ext || 'unknown'}". Please upload a valid Excel spreadsheet (.xlsx, .xls) or CSV (.csv) file.`
      });
    }

    let rows;
    try {
      rows = await parseFileBuffer(req.file.buffer, req.file.originalname);
    } catch (parseErr) {
      return res.status(400).json({
        error: `Unable to read spreadsheet: ${parseErr.message}`
      });
    }

    if (!rows || rows.length === 0) {
      return res.status(400).json({ error: 'The uploaded file contains no data rows or is empty.' });
    }

    const result = await importCustomerRows(rows);
    res.json({
      success: true,
      message: `Successfully processed ${result.totalProcessed} rows (Created: ${result.createdCount}, Updated: ${result.updatedCount})`,
      ...result
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Google Sheets Sync - Restricted to Admin (SSRF Guarded)
app.post('/api/import/google-sheets', requireRole(['admin']), async (req, res) => {
  try {
    const { sheetUrl } = req.body || {};
    const result = await syncFromGoogleSheets(sheetUrl);
    res.json({
      success: true,
      message: `Synced ${result.totalProcessed} customers from Google Sheets (Created: ${result.createdCount}, Updated: ${result.updatedCount})`,
      ...result
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Shopify Direct Sync - Restricted to Admin
app.post('/api/sync/shopify', requireRole(['admin']), async (req, res) => {
  try {
    const { storeUrl, accessToken, clientId, clientSecret } = req.body || {};
    // Large stores can take many minutes, so the sync runs in the background and the
    // page polls /api/sync/shopify/status for progress.
    const started = startShopifySyncInBackground(() => syncFromShopify(storeUrl, accessToken, clientId, clientSecret));
    if (!started) {
      return res.status(409).json({ error: 'A Shopify sync is already running. Please wait for it to finish.' });
    }
    res.status(202).json({ success: true, started: true, message: 'Shopify sync started.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/sync/shopify/status', requireRole(['admin']), (req, res) => {
  res.json(getShopifySyncProgress());
});

// -----------------------------------------------------------------------------
// EXPORTS
// -----------------------------------------------------------------------------

// Export to Excel
app.get('/api/export/excel', async (req, res) => {
  try {
    const buffer = await generateExcelExport(req.query);

    const isUnfiltered = !req.query.search && (!req.query.tier || req.query.tier === 'all') && (!req.query.cycle || req.query.cycle === 'all');
    if (isUnfiltered) {
      try {
        fs.writeFileSync(path.join(__dirname, 'customer_loyalty_dashboard.xlsx'), buffer);
      } catch (_) {}
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="customer_loyalty_dashboard.xlsx"');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Export to CSV
app.get('/api/export/csv', async (req, res) => {
  try {
    const csvContent = await generateCsvExport(req.query);

    const isUnfiltered = !req.query.search && (!req.query.tier || req.query.tier === 'all') && (!req.query.cycle || req.query.cycle === 'all');
    if (isUnfiltered) {
      try {
        fs.writeFileSync(path.join(__dirname, 'customer_loyalty_export.csv'), csvContent, 'utf8');
      } catch (_) {}
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="customer_loyalty_export.csv"');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(csvContent);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------------
// SETTINGS & SCHEDULER
// -----------------------------------------------------------------------------

// Settings Read: Sensitive secrets are masked and omitted for non-admins
app.get('/api/settings', async (req, res) => {
  try {
    const map = await getSettingsMap();
    const masked = { ...map };

    const hasShopifyToken = Boolean(masked.shopify_access_token && masked.shopify_access_token.trim());
    masked.shopify_access_token_set = hasShopifyToken;
    const hasClientSecret = Boolean(masked.shopify_client_secret && masked.shopify_client_secret.trim());
    masked.shopify_client_secret_set = hasClientSecret;

    if (req.user && req.user.role === 'admin') {
      // For Admin: mask token value rather than serving verbatim secret
      if (hasShopifyToken) {
        masked.shopify_access_token = '••••••••••••••••';
      }
      if (hasClientSecret) {
        masked.shopify_client_secret = '••••••••••••••••';
      }
    } else {
      // Non-admins / unauthenticated viewers cannot see API secrets or configuration URLs
      delete masked.shopify_access_token;
      delete masked.shopify_client_id;
      delete masked.shopify_client_secret;
      delete masked.shopify_store_url;
      delete masked.google_sheets_url;
    }

    res.json(masked);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Settings Write: Restricted to Admin with key allowlist and cron validation
const ALLOWED_SETTING_KEYS = new Set([
  'tier_3_reward', 'tier_6_reward', 'tier_9_reward',
  'shopify_store_url', 'shopify_access_token', 'shopify_client_id', 'shopify_client_secret', 'google_sheets_url',
  'auto_sync_enabled', 'auto_sync_cron', 'auto_sync_time', 'auto_sync_status',
  'last_sync_time', 'rbac_enabled'
]);

app.post('/api/settings', requireRole(['admin']), async (req, res) => {
  try {
    const updates = req.body || {};
    if (typeof updates !== 'object' || Array.isArray(updates)) {
      return res.status(400).json({ error: 'Settings payload must be an object of key-value pairs.' });
    }

    // Phase 1: Pre-validate all keys and values upfront before modifying anything
    for (const [key, val] of Object.entries(updates)) {
      if (!ALLOWED_SETTING_KEYS.has(key)) {
        return res.status(400).json({ error: `Unrecognized settings key "${key}".` });
      }
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') {
        return res.status(400).json({ error: `Settings value for "${key}" must be a string.` });
      }

      if (key === 'auto_sync_cron') {
        const cronStr = String(val).trim();
        if (!cron.validate(cronStr)) {
          return res.status(400).json({ error: `Invalid cron expression "${cronStr}".` });
        }
      }
    }

    // Phase 2: Atomic transactional write
    await withTransaction(async () => {
      for (const [key, val] of Object.entries(updates)) {
        // If token is updated with masked placeholder, do not overwrite existing real token
        if ((key === 'shopify_access_token' || key === 'shopify_client_secret') && String(val).includes('••••')) {
          continue;
        }

        await dbRun('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?);', [key, String(val)]);
      }
    });

    res.json({ success: true, message: 'Settings saved successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Scheduler Status and Controls
app.get('/api/sync/status', async (req, res) => {
  try {
    const status = await getSchedulerStatus();
    res.json(status);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync/auto-trigger', requireRole(['admin']), async (req, res) => {
  try {
    const started = startShopifySyncInBackground(() => runDailySync(true));
    if (!started) {
      return res.status(409).json({ error: 'A Shopify sync is already running. Please wait for it to finish.' });
    }
    res.status(202).json({ success: true, started: true, message: 'Shopify sync started.' });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/sync/schedule', requireRole(['admin']), async (req, res) => {
  try {
    const cronVal = req.body?.cronExpression || req.body?.cron;
    const isEnabled = req.body?.isEnabled;
    if (cronVal && !cron.validate(String(cronVal).trim())) {
      return res.status(400).json({ error: `Invalid cron expression "${cronVal}".` });
    }
    await updateSchedule(cronVal, isEnabled);
    res.json({ success: true, message: 'Daily sync schedule updated successfully' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Scale Testing Endpoint: Mutex-protected bulk generator
let isScaleTestRunning = false;

app.post('/api/scale-test/generate', requireRole(['admin']), async (req, res) => {
  if (isScaleTestRunning) {
    return res.status(409).json({ error: 'A scale test generation is already in progress. Please wait for it to complete.' });
  }

  isScaleTestRunning = true;
  try {
    const count = Math.min(parseInt(req.body.count, 10) || 1000, 5000);
    const startTime = Date.now();

    const firstNames = ['James', 'Mary', 'John', 'Patricia', 'Robert', 'Jennifer', 'Michael', 'Linda', 'William', 'Elizabeth', 'David', 'Barbara', 'Richard', 'Susan', 'Joseph', 'Jessica', 'Thomas', 'Sarah', 'Charles', 'Karen', 'Christopher', 'Nancy', 'Daniel', 'Lisa', 'Matthew', 'Betty', 'Anthony', 'Margaret', 'Mark', 'Sandra'];
    const lastNames = ['Smith', 'Johnson', 'Williams', 'Brown', 'Jones', 'Garcia', 'Miller', 'Davis', 'Rodriguez', 'Martinez', 'Hernandez', 'Lopez', 'Gonzalez', 'Wilson', 'Anderson', 'Thomas', 'Taylor', 'Moore', 'Jackson', 'Martin', 'Lee', 'Perez', 'Thompson', 'White', 'Harris', 'Sanchez', 'Clark', 'Ramirez', 'Lewis', 'Robinson'];

    await withTransaction(async () => {
      for (let i = 1; i <= count; i++) {
        const fName = firstNames[Math.floor(Math.random() * firstNames.length)];
        const lName = lastNames[Math.floor(Math.random() * lastNames.length)];
        const email = `customer_${Date.now()}_${crypto.randomUUID()}@scaletest.com`;
        const phone = `+1 (555) ${String(100 + (i % 900))}-${String(1000 + (i % 9000))}`;

        const totalOrders = Math.floor(Math.random() * 28);
        const totalSpent = Math.round(totalOrders * (35 + Math.random() * 80) * 100) / 100;
        const { cycleNumber, cycleOrders } = calculateCycle(totalOrders);

        const tier3Claimed = cycleOrders >= 3 ? (Math.random() > 0.3 ? 1 : 0) : 0;
        const tier6Claimed = cycleOrders >= 6 ? (Math.random() > 0.4 ? 1 : 0) : 0;
        const tier9Claimed = cycleOrders >= 9 ? (Math.random() > 0.5 ? 1 : 0) : 0;

        await dbRun(`
          INSERT INTO customers (
            shopify_customer_id, first_name, last_name, email, phone,
            total_orders, total_spent, current_cycle_orders, current_cycle_number,
            tier_3_claimed, tier_6_claimed, tier_9_claimed, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
        `, [
          `gid://shopify/Customer/scale_${Date.now()}_${i}`,
          fName,
          lName,
          email,
          phone,
          totalOrders,
          totalSpent,
          cycleOrders,
          cycleNumber,
          tier3Claimed,
          tier6Claimed,
          tier9Claimed,
          `Scale test record #${i}`
        ]);
      }
    });

    const durationMs = Date.now() - startTime;
    res.json({
      success: true,
      message: `Generated ${count} customers in ${durationMs}ms!`,
      count,
      durationMs,
      ratePerSec: Math.round((count / (durationMs / 1000)))
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  } finally {
    isScaleTestRunning = false;
  }
});

// Clean JSON error handling middleware for any unexpected errors
app.use((err, req, res, next) => {
  if (res.headersSent) {
    return next(err);
  }
  const statusCode = err.status || err.statusCode || 400;
  res.status(statusCode).json({ error: err.message || 'An unexpected error occurred' });
});

// Start Server and initialize SQLite DB & Daily Scheduler
initDatabase()
  .then(async () => {
    await initScheduler();

    app.listen(PORT, () => {
      console.log(`====================================================`);
      console.log(`🚀 Customer Loyalty Dashboard is running!`);
      console.log(`🌐 Local URL: http://localhost:${PORT}`);
      console.log(`💾 SQLite DB: ${DB_PATH}`);
      console.log(`====================================================`);
    });
  })
  .catch(err => {
    console.error('Fatal: Failed to start server:', err);
    process.exit(1);
  });

module.exports = app;
