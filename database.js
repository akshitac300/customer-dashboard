const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sqlite3 = require('sqlite3').verbose();

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'customer_loyalty.db');

/**
 * Salted PBKDF2 Password Hashing (100,000 iterations, sha512)
 */
function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return `pbkdf2$100000$${salt}$${hash}`;
}

/**
 * Verify password against stored hash (supports PBKDF2 with SHA-256 fallback)
 */
function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;
  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const [, iterations, salt, hash] = parts;
    const verify = crypto.pbkdf2Sync(password, salt, parseInt(iterations, 10), 64, 'sha512').toString('hex');
    try {
      return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(verify, 'hex'));
    } catch (_) {
      return false;
    }
  }
  // Legacy SHA-256 comparison
  const sha = crypto.createHash('sha256').update(password).digest('hex');
  return sha === storedHash;
}

// Ensure database directory exists (vital for cloud volume mounts like /data)
const dbDir = path.dirname(DB_PATH);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

// Connect to SQLite database
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) {
    console.error('Error opening SQLite database:', err.message);
  } else {
    console.log(`Connected to SQLite database at: ${DB_PATH}`);
  }
});

// Promisified database helpers
const dbRun = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve({ lastID: this.lastID, changes: this.changes });
    });
  });
};

const dbAll = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
};

const dbGet = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
};

// Global Promise-based write transaction queue
// Ensures strict serialization of all SQLite transactions across the whole application
let globalTxQueue = Promise.resolve();

function withTransaction(fn) {
  const execute = async () => {
    await dbRun('BEGIN IMMEDIATE TRANSACTION;');
    try {
      const result = await fn();
      await dbRun('COMMIT;');
      return result;
    } catch (err) {
      await dbRun('ROLLBACK;').catch(() => {});
      throw err;
    }
  };

  const nextPromise = globalTxQueue.then(execute, execute);
  // Keep the queue alive even if a previous transaction threw an error
  globalTxQueue = nextPromise.catch(() => {});
  return nextPromise;
}

// Initialize schema & tables
async function initDatabase() {
  await dbRun('PRAGMA foreign_keys = ON;');
  await dbRun('PRAGMA journal_mode = WAL;');
  await dbRun('PRAGMA synchronous = NORMAL;');
  await dbRun('PRAGMA cache_size = -64000;');

  // Customers table
  await dbRun(`
    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      shopify_customer_id TEXT UNIQUE,
      first_name TEXT,
      last_name TEXT,
      email TEXT UNIQUE,
      phone TEXT,
      total_orders INTEGER DEFAULT 0,
      total_spent REAL DEFAULT 0.0,
      current_cycle_orders INTEGER DEFAULT 0,
      current_cycle_number INTEGER DEFAULT 1,
      tier_3_claimed INTEGER DEFAULT 0,
      tier_6_claimed INTEGER DEFAULT 0,
      tier_9_claimed INTEGER DEFAULT 0,
      last_order_date TEXT,
      notes TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Performance Indexes for Scale (1,000+ Customers)
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_customers_email ON customers(email);`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_customers_shopify_id ON customers(shopify_customer_id);`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_customers_orders ON customers(total_orders);`);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_customers_cycle ON customers(current_cycle_number, current_cycle_orders);`);

  // Orders table
  await dbRun(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      shopify_order_id TEXT UNIQUE,
      order_name TEXT,
      order_date TEXT,
      total_price REAL,
      cycle_number INTEGER,
      cycle_order_number INTEGER,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_orders_customer_id ON orders(customer_id);`);

  // Reward redemptions table
  await dbRun(`
    CREATE TABLE IF NOT EXISTS reward_redemptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      tier INTEGER NOT NULL,
      cycle_number INTEGER NOT NULL,
      reward_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Claimed',
      redeemed_at TEXT DEFAULT CURRENT_TIMESTAMP,
      redeemed_by TEXT DEFAULT 'Admin',
      notes TEXT,
      FOREIGN KEY(customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );
  `);
  await dbRun(`CREATE INDEX IF NOT EXISTS idx_redemptions_customer_id ON reward_redemptions(customer_id);`);

  // Staff Users table for Role-Based Access Control (RBAC)
  await dbRun(`
    CREATE TABLE IF NOT EXISTS staff_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'staff', 'viewer')),
      password_hash TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Staff Sessions table with expires_at
  await dbRun(`
    CREATE TABLE IF NOT EXISTS staff_sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      role TEXT NOT NULL,
      expires_at TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES staff_users(id) ON DELETE CASCADE
    );
  `);

  // Ensure expires_at column exists if table was previously created
  try {
    await dbRun(`ALTER TABLE staff_sessions ADD COLUMN expires_at TEXT;`);
  } catch (_) {
    // Column already exists
  }

  // Seed default RBAC staff accounts with salted PBKDF2 hashes if table is empty
  const userCount = await dbGet('SELECT COUNT(*) as count FROM staff_users;');
  if (userCount.count === 0) {
    await dbRun(`
      INSERT INTO staff_users (username, name, role, password_hash) VALUES
      ('admin', 'Store Administrator', 'admin', ?),
      ('staff', 'Fulfillment Team', 'staff', ?),
      ('support', 'Support Specialist', 'viewer', ?);
    `, [hashPassword('admin123'), hashPassword('staff123'), hashPassword('view123')]);
    console.log('Seeded default RBAC staff accounts with PBKDF2 hashes.');
  }

  // Settings table
  await dbRun(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);

  // Default settings
  const defaultSettings = [
    ['tier_3_reward', 'Free Gentle Amino Powerwash'],
    ['tier_6_reward', 'Free Travel Minis Kit'],
    ['tier_9_reward', '$100 Discount'],
    ['shopify_store_url', ''],
    ['shopify_access_token', ''],
    ['google_sheets_url', ''],
    ['auto_sync_enabled', 'true'],
    ['auto_sync_cron', '0 0 * * *'],
    ['auto_sync_time', '00:00'],
    ['auto_sync_status', 'Scheduled: Daily at 00:00 (Midnight)'],
    ['last_sync_time', ''],
    ['rbac_enabled', 'true']
  ];

  for (const [key, val] of defaultSettings) {
    await dbRun(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?);`, [key, val]);
  }

  // Migrate reward names on existing databases: replace the old built-in defaults
  // with the new rewards, but leave any name an admin has customized untouched.
  const legacyRewardDefaults = {
    tier_3_reward: 'Tier 1 (3 Orders): 15% Off Next Purchase',
    tier_6_reward: 'Tier 2 (6 Orders): Free Premium Gift + Express Shipping',
    tier_9_reward: 'Tier 3 (9 Orders): $50 VIP Reward Voucher & Cycle Reset'
  };
  for (const [key, newVal] of defaultSettings) {
    if (legacyRewardDefaults[key]) {
      await dbRun(`UPDATE settings SET value = ? WHERE key = ? AND value = ?;`, [newVal, key, legacyRewardDefaults[key]]);
    }
  }

  // Sample customers are for local development and tests only (SEED_DEMO_DATA=true).
  // On the live site, remove any that were seeded earlier so only real Shopify customers show.
  if (process.env.SEED_DEMO_DATA === 'true') {
    const countRow = await dbGet('SELECT COUNT(*) as count FROM customers;');
    if (countRow.count === 0) {
      console.log('Seeding initial demonstration customers and orders...');
      await seedDemoData();
    }
  } else {
    const demoWhere = `shopify_customer_id IN (${DEMO_CUSTOMER_IDS.map(() => '?').join(', ')}) AND email LIKE '%@example.com'`;
    const demoRows = await dbAll(`SELECT id FROM customers WHERE ${demoWhere};`, DEMO_CUSTOMER_IDS);
    if (demoRows.length > 0) {
      const ids = demoRows.map(r => r.id);
      const marks = ids.map(() => '?').join(', ');
      await dbRun(`DELETE FROM orders WHERE customer_id IN (${marks});`, ids);
      await dbRun(`DELETE FROM reward_redemptions WHERE customer_id IN (${marks});`, ids);
      await dbRun(`DELETE FROM customers WHERE id IN (${marks});`, ids);
      console.log(`Removed ${ids.length} sample demonstration customers.`);
    }
  }
}

const DEMO_CUSTOMER_IDS = ['1001', '1002', '1003', '1004', '1005', '1006', '1007', '1008']
  .map(n => `gid://shopify/Customer/${n}`);

// Seed realistic customer data across various lifecycle stages
async function seedDemoData() {
  const sampleCustomers = [
    {
      shopify_id: 'gid://shopify/Customer/1001',
      first: 'Sarah',
      last: 'Jenkins',
      email: 'sarah.jenkins@example.com',
      phone: '+1 (555) 234-5678',
      orders: 3,
      spent: 245.50,
      tier3_claimed: 0,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'Loves skincare line. Reach out when Order 3 reward is ready.'
    },
    {
      shopify_id: 'gid://shopify/Customer/1002',
      first: 'Marcus',
      last: 'Vance',
      email: 'm.vance@example.com',
      phone: '+1 (555) 345-6789',
      orders: 6,
      spent: 580.00,
      tier3_claimed: 1,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'Order 3 reward claimed. Ready for Order 6 reward!'
    },
    {
      shopify_id: 'gid://shopify/Customer/1003',
      first: 'Elena',
      last: 'Rostova',
      email: 'elena.rostova@example.com',
      phone: '+1 (555) 456-7890',
      orders: 9,
      spent: 920.75,
      tier3_claimed: 1,
      tier6_claimed: 1,
      tier9_claimed: 0,
      notes: 'VIP Customer! Reached 9 orders. Needs $50 VIP voucher before cycle resets.'
    },
    {
      shopify_id: 'gid://shopify/Customer/1004',
      first: 'David',
      last: 'Kim',
      email: 'david.kim@example.com',
      phone: '+1 (555) 567-8901',
      orders: 12,
      spent: 1340.20,
      tier3_claimed: 1,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'Currently in Cycle 2 with 3 orders! Order 3 reward in Cycle 2 already claimed.'
    },
    {
      shopify_id: 'gid://shopify/Customer/1005',
      first: 'Jessica',
      last: 'Taylor',
      email: 'jess.taylor@example.com',
      phone: '+1 (555) 678-9012',
      orders: 1,
      spent: 65.00,
      tier3_claimed: 0,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'New customer, first purchase completed.'
    },
    {
      shopify_id: 'gid://shopify/Customer/1006',
      first: 'Liam',
      last: 'Patel',
      email: 'liam.patel@example.com',
      phone: '+1 (555) 789-0123',
      orders: 8,
      spent: 795.40,
      tier3_claimed: 1,
      tier6_claimed: 1,
      tier9_claimed: 0,
      notes: '1 purchase away from Cycle 1 completion (Order 9).'
    },
    {
      shopify_id: 'gid://shopify/Customer/1007',
      first: 'Amanda',
      last: 'Clark',
      email: 'amanda.clark@example.com',
      phone: '+1 (555) 890-1234',
      orders: 18,
      spent: 2150.00,
      tier3_claimed: 0,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'Completed 2 full 9-order cycles! Starting Cycle 3.'
    },
    {
      shopify_id: 'gid://shopify/Customer/1008',
      first: 'Carlos',
      last: 'Gomez',
      email: 'carlos.g@example.com',
      phone: '+1 (555) 901-2345',
      orders: 5,
      spent: 410.10,
      tier3_claimed: 1,
      tier6_claimed: 0,
      tier9_claimed: 0,
      notes: 'Needs 1 more order to hit Order 6.'
    }
  ];

  for (const c of sampleCustomers) {
    // Calculate cycle details
    const totalOrders = c.orders;
    let cycleNumber = 1;
    let cycleOrders = 0;

    if (totalOrders > 0) {
      if (totalOrders % 9 === 0) {
        cycleNumber = Math.floor(totalOrders / 9);
        cycleOrders = 9;
      } else {
        cycleNumber = Math.floor(totalOrders / 9) + 1;
        cycleOrders = totalOrders % 9;
      }
    }

    const res = await dbRun(`
      INSERT INTO customers (
        shopify_customer_id, first_name, last_name, email, phone,
        total_orders, total_spent, current_cycle_orders, current_cycle_number,
        tier_3_claimed, tier_6_claimed, tier_9_claimed,
        last_order_date, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now', '-' || ? || ' days'), ?)
    `, [
      c.shopify_id, c.first, c.last, c.email, c.phone,
      totalOrders, c.spent, cycleOrders, cycleNumber,
      c.tier3_claimed, c.tier6_claimed, c.tier9_claimed,
      (20 - totalOrders), c.notes
    ]);

    const customerId = res.lastID;

    // Generate order history
    for (let o = 1; o <= totalOrders; o++) {
      const orderCycle = Math.floor((o - 1) / 9) + 1;
      const orderInCycle = ((o - 1) % 9) + 1;
      const orderPrice = Math.round((c.spent / totalOrders) * 100) / 100;
      const daysAgo = Math.max(1, (totalOrders - o + 1) * 7);

      await dbRun(`
        INSERT INTO orders (
          customer_id, shopify_order_id, order_name, order_date,
          total_price, cycle_number, cycle_order_number
        ) VALUES (?, ?, ?, datetime('now', '-' || ? || ' days'), ?, ?, ?)
      `, [
        customerId,
        `gid://shopify/Order/${10000 + (customerId * 100) + o}`,
        `#${1000 + (customerId * 10) + o}`,
        daysAgo,
        orderPrice,
        orderCycle,
        orderInCycle
      ]);
    }

    // Generate past redemption records if claimed
    if (c.tier3_claimed) {
      await dbRun(`
        INSERT INTO reward_redemptions (
          customer_id, tier, cycle_number, reward_name, status, redeemed_at, redeemed_by, notes
        ) VALUES (?, ?, ?, ?, 'Claimed', datetime('now', '-5 days'), 'Admin', 'Redeemed in-store/coupon')
      `, [customerId, 3, cycleNumber, 'Free Gentle Amino Powerwash']);
    }

    if (c.tier6_claimed) {
      await dbRun(`
        INSERT INTO reward_redemptions (
          customer_id, tier, cycle_number, reward_name, status, redeemed_at, redeemed_by, notes
        ) VALUES (?, ?, ?, ?, 'Claimed', datetime('now', '-2 days'), 'Admin', 'Gift packaged and tracking provided')
      `, [customerId, 6, cycleNumber, 'Free Travel Minis Kit']);
    }

    // For customer 7 who completed past cycles, log redemptions for past cycles
    if (c.orders >= 18) {
      for (let prevCycle = 1; prevCycle <= 2; prevCycle++) {
        await dbRun(`
          INSERT INTO reward_redemptions (
            customer_id, tier, cycle_number, reward_name, status, redeemed_at, redeemed_by, notes
          ) VALUES (?, ?, ?, ?, 'Claimed', datetime('now', '-' || ? || ' days'), 'Admin', 'Historical cycle reward claimed')
        `, [customerId, 9, prevCycle, '$100 Discount', (30 * (3 - prevCycle))]);
      }
    }
  }

  console.log('Seeding completed successfully.');
}

module.exports = {
  db,
  dbRun,
  dbAll,
  dbGet,
  withTransaction,
  initDatabase,
  DB_PATH,
  hashPassword,
  verifyPassword
};
