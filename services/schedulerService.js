const cron = require('node-cron');
const { dbRun, dbGet } = require('../database');
const { syncFromShopify } = require('./importExportService');

let scheduledTask = null;

/**
 * True when a store URL plus either a static token or a Client ID + Secret is available
 * from Settings or environment variables.
 */
async function hasShopifyCredentials() {
  const get = async (key) => {
    const row = await dbGet('SELECT value FROM settings WHERE key = ?;', [key]);
    return row && row.value ? row.value.trim() : '';
  };
  const storeUrl = (await get('shopify_store_url')) || (process.env.SHOPIFY_STORE_URL || '').trim();
  const token = (await get('shopify_access_token')) || (process.env.SHOPIFY_ACCESS_TOKEN || '').trim();
  const clientId = (await get('shopify_client_id')) || (process.env.SHOPIFY_CLIENT_ID || '').trim();
  const clientSecret = (await get('shopify_client_secret')) || (process.env.SHOPIFY_CLIENT_SECRET || '').trim();
  return Boolean(storeUrl && (token || (clientId && clientSecret)));
}
let currentCronExpression = '0 0 * * *'; // Default: Midnight every day

/**
 * Executes the daily sync routine
 */
async function runDailySync(isManualTrigger = false) {
  const triggerType = isManualTrigger ? 'Manual Trigger' : 'Scheduled Daily';
  console.log(`[Scheduler] ⏰ Starting Shopify sync (${triggerType})...`);

  const nowIso = new Date().toISOString();
  try {
    if (!(await hasShopifyCredentials())) {
      const msg = `Daily sync skipped: Shopify Store URL or API Token not configured.`;
      console.log(`[Scheduler] ⚠️ ${msg}`);
      await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Not Configured: Requires Shopify URL & Token (${nowIso})`]);
      await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);
      return { success: false, message: msg };
    }

    const result = await syncFromShopify();
    const successMsg = `Daily sync succeeded: ${result.shopifyCustomersCount} customers processed.`;
    console.log(`[Scheduler] ✅ ${successMsg}`);

    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Success: Synced ${result.shopifyCustomersCount} customers at ${nowIso}`]);
    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);

    return { success: true, message: successMsg, ...result };
  } catch (err) {
    const errMsg = `Daily sync failed: ${err.message}`;
    console.error(`[Scheduler] ❌ ${errMsg}`);

    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", [`Error: ${err.message} (${nowIso})`]);
    await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('last_sync_time', ?);", [nowIso]);

    return { success: false, error: err.message };
  }
}

/**
 * Initialize the daily scheduler with startup crash protection
 */
async function initScheduler() {
  try {
    const enabledSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_enabled';");
    const cronSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_cron';");

    const isEnabled = enabledSetting ? enabledSetting.value === 'true' : true;
    currentCronExpression = (cronSetting && cronSetting.value) ? cronSetting.value.trim() : '0 0 * * *';

    if (scheduledTask) {
      scheduledTask.stop();
      scheduledTask = null;
    }

    if (!isEnabled) {
      console.log('[Scheduler] ⏸️ Automated daily sync is currently paused in settings.');
      return;
    }

    // Validate cron expression before attempting to schedule to prevent crashing server on boot
    if (!cron.validate(currentCronExpression)) {
      console.warn(`[Scheduler] ⚠️ Invalid cron expression found in database: "${currentCronExpression}". Disabling scheduler until corrected.`);
      await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_status', ?);", ['Disabled: Invalid cron format in settings']);
      return;
    }

    console.log(`[Scheduler] 🕒 Initializing automated sync with cron: "${currentCronExpression}"`);
    scheduledTask = cron.schedule(currentCronExpression, () => {
      runDailySync(false);
    });
  } catch (err) {
    console.error('[Scheduler] ❌ Unexpected scheduler startup error:', err.message);
  }
}

/**
 * Update scheduler settings dynamically with strict validation
 */
async function updateSchedule(cronExpression = '0 0 * * *', isEnabled = true) {
  const cleanExpr = String(cronExpression).trim();
  if (isEnabled && !cron.validate(cleanExpr)) {
    throw new Error(`Invalid cron expression "${cronExpression}". Expected 5-part cron syntax (e.g., "0 0 * * *").`);
  }

  currentCronExpression = cleanExpr;
  await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_enabled', ?);", [isEnabled ? 'true' : 'false']);
  await dbRun("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_sync_cron', ?);", [cleanExpr]);
  await initScheduler();
}

/**
 * Get current scheduler status
 */
async function getSchedulerStatus() {
  const enabledSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_enabled';");
  const cronSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_cron';");
  const statusSetting = await dbGet("SELECT value FROM settings WHERE key = 'auto_sync_status';");
  const lastSyncSetting = await dbGet("SELECT value FROM settings WHERE key = 'last_sync_time';");
  const hasCredentials = await hasShopifyCredentials();
  let statusText = statusSetting ? statusSetting.value : 'Scheduled: Daily';
  if (!hasCredentials) {
    statusText = 'Not Configured (Requires Shopify URL & Token)';
  }

  return {
    isEnabled: enabledSetting ? enabledSetting.value === 'true' : true,
    cronExpression: cronSetting ? cronSetting.value : currentCronExpression,
    statusText,
    lastSyncTime: lastSyncSetting ? lastSyncSetting.value : null,
    isRunning: scheduledTask !== null,
    hasCredentials
  };
}

/**
 * Stop active scheduler task and release interval timers
 */
function stopScheduler() {
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
    console.log('[Scheduler] ⏹️ Scheduler task stopped.');
  }
}

module.exports = {
  initScheduler,
  runDailySync,
  updateSchedule,
  getSchedulerStatus,
  stopScheduler
};
