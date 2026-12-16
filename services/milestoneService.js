const { dbRun, dbGet, dbAll, withTransaction } = require('../database');

/**
 * Calculates cycle details from total lifetime orders:
 * - 0 orders -> Cycle 1, 0 orders
 * - 1..9 orders -> Cycle 1, orders 1..9
 * - 10 orders -> Cycle 2, order 1
 * - 18 orders -> Cycle 2, order 9
 */
function calculateCycle(totalOrders) {
  if (totalOrders <= 0) {
    return { cycleNumber: 1, cycleOrders: 0 };
  }
  if (totalOrders % 9 === 0) {
    return {
      cycleNumber: Math.floor(totalOrders / 9),
      cycleOrders: 9
    };
  }
  return {
    cycleNumber: Math.floor(totalOrders / 9) + 1,
    cycleOrders: totalOrders % 9
  };
}

/**
 * Get detailed reward and milestone status for a customer
 */
function getMilestoneStatus(customer, settingsMap = {}) {
  const currentOrders = customer.current_cycle_orders || 0;
  const cycleNumber = customer.current_cycle_number || 1;

  const tier3Name = settingsMap['tier_3_reward'] || 'Free Gentle Amino Powerwash';
  const tier6Name = settingsMap['tier_6_reward'] || 'Free Travel Minis Kit';
  const tier9Name = settingsMap['tier_9_reward'] || '$100 Discount';

  const tier3Eligible = currentOrders >= 3;
  const tier6Eligible = currentOrders >= 6;
  const tier9Eligible = currentOrders >= 9;

  const tier3Claimed = Boolean(customer.tier_3_claimed);
  const tier6Claimed = Boolean(customer.tier_6_claimed);
  const tier9Claimed = Boolean(customer.tier_9_claimed);

  const pendingCount = (
    (tier3Eligible && !tier3Claimed ? 1 : 0) +
    (tier6Eligible && !tier6Claimed ? 1 : 0) +
    (tier9Eligible && !tier9Claimed ? 1 : 0)
  );

  return {
    cycleNumber,
    currentOrders,
    progressPercentage: Math.round((currentOrders / 9) * 100),
    isCycleCompleted: currentOrders === 9,
    ordersUntilNextTier: currentOrders < 3 ? (3 - currentOrders) : (currentOrders < 6 ? (6 - currentOrders) : (currentOrders < 9 ? (9 - currentOrders) : 0)),
    pendingRewardsCount: pendingCount,
    tiers: [
      {
        tier: 3,
        name: tier3Name,
        requiredOrders: 3,
        isEligible: tier3Eligible,
        isClaimed: tier3Claimed,
        status: !tier3Eligible ? 'Locked' : (tier3Claimed ? 'Claimed' : 'Ready to Claim')
      },
      {
        tier: 6,
        name: tier6Name,
        requiredOrders: 6,
        isEligible: tier6Eligible,
        isClaimed: tier6Claimed,
        status: !tier6Eligible ? 'Locked' : (tier6Claimed ? 'Claimed' : 'Ready to Claim')
      },
      {
        tier: 9,
        name: tier9Name,
        requiredOrders: 9,
        isEligible: tier9Eligible,
        isClaimed: tier9Claimed,
        status: !tier9Eligible ? 'Locked' : (tier9Claimed ? 'Claimed' : 'Ready to Claim (Cycle Max)')
      }
    ]
  };
}

/**
 * Claim or toggle reward for a given tier
 */
async function claimReward(customerId, tier, notes = '', redeemedBy = 'Admin') {
  return withCustomerLock(customerId, async () => {
    return withTransaction(async () => {
      const customer = await dbGet('SELECT * FROM customers WHERE id = ?;', [customerId]);
      if (!customer) {
        throw new Error('Customer not found');
      }

      const tierNum = Number(tier);
      if (!Number.isInteger(tierNum) || ![3, 6, 9].includes(tierNum)) {
        throw new Error('Invalid tier. Must be an integer 3, 6, or 9.');
      }

      const { cycleOrders, cycleNumber } = calculateCycle(customer.total_orders);

      if (cycleOrders < tierNum) {
        throw new Error(`Customer has only ${cycleOrders} purchases in current cycle. Needs ${tierNum} to unlock this reward.`);
      }

      const tierCol = `tier_${tierNum}_claimed`;
      const isAlreadyClaimed = customer[tierCol] === 1;

      if (isAlreadyClaimed) {
        throw new Error(`Order ${tierNum} reward has already been claimed for this cycle.`);
      }

      // Get reward name from settings
      const settingKey = `tier_${tierNum}_reward`;
      const settingRow = await dbGet('SELECT value FROM settings WHERE key = ?;', [settingKey]);
      const rewardName = settingRow ? settingRow.value : `Order ${tierNum} Reward`;

      // Update customer record
      await dbRun(`UPDATE customers SET ${tierCol} = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?;`, [customerId]);

      // Insert audit record
      await dbRun(`
        INSERT INTO reward_redemptions (
          customer_id, tier, cycle_number, reward_name, status, redeemed_at, redeemed_by, notes
        ) VALUES (?, ?, ?, ?, 'Claimed', CURRENT_TIMESTAMP, ?, ?);
      `, [customerId, tierNum, cycleNumber, rewardName, redeemedBy, notes]);

      return {
        success: true,
        message: `Order ${tierNum} reward successfully claimed for ${customer.first_name || 'Customer'}!`,
        tier: tierNum,
        rewardName,
        cycleNumber
      };
    });
  });
}

/**
 * Unclaim a reward (in case of misclick or audit rollback)
 */
async function unclaimReward(customerId, tier) {
  return withTransaction(async () => {
    const tierNum = Number(tier);
    if (!Number.isInteger(tierNum) || ![3, 6, 9].includes(tierNum)) {
      throw new Error('Invalid tier. Must be an integer 3, 6, or 9.');
    }

    const customer = await dbGet('SELECT * FROM customers WHERE id = ?;', [customerId]);
    if (!customer) throw new Error('Customer not found');

    const tierCol = `tier_${tierNum}_claimed`;
    if (!customer[tierCol]) {
      throw new Error(`Order ${tierNum} reward is not currently claimed.`);
    }

    await dbRun(`UPDATE customers SET ${tierCol} = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?;`, [customerId]);

    // Update redemption log status to 'Revoked' rather than deleting, preserving audit trail
    await dbRun(`
      UPDATE reward_redemptions 
      SET status = 'Revoked', notes = COALESCE(notes || ' | ', '') || 'Revoked by staff at ' || CURRENT_TIMESTAMP
      WHERE customer_id = ? AND tier = ? AND cycle_number = ? AND status = 'Claimed';
    `, [customerId, tierNum, customer.current_cycle_number]);

    return { success: true, message: `Order ${tierNum} reward marked as unclaimed.` };
  });
}

// In-memory FIFO promise queue per customer to prevent race conditions during high-concurrency writes
const customerQueues = new Map();

async function withCustomerLock(customerId, fn) {
  const previousPromise = customerQueues.get(customerId) || Promise.resolve();
  let release;
  const currentPromise = new Promise(resolve => { release = resolve; });
  customerQueues.set(customerId, currentPromise);

  try {
    await previousPromise;
  } catch (_) {
    // Continue even if previous operation failed
  }

  try {
    return await fn();
  } finally {
    release();
    if (customerQueues.get(customerId) === currentPromise) {
      customerQueues.delete(customerId);
    }
  }
}

/**
 * Add an order to a customer (supports manual purchase entry or webhook/sync)
 */
async function addOrder(customerId, orderData = {}) {
  return withCustomerLock(customerId, async () => {
    return withTransaction(async () => {
      const customer = await dbGet('SELECT * FROM customers WHERE id = ?;', [customerId]);
      if (!customer) throw new Error('Customer not found');

      const rawPrice = orderData.total_price;
      const orderPrice = rawPrice !== undefined && rawPrice !== null ? parseFloat(rawPrice) : 50.0;
      if (isNaN(orderPrice) || orderPrice < 0) {
        throw new Error('Order price cannot be negative or invalid.');
      }

      const newTotalOrders = (customer.total_orders || 0) + 1;
      const newTotalSpent = (customer.total_spent || 0.0) + orderPrice;

      // Calculate new cycle & order count
      const { cycleNumber, cycleOrders } = calculateCycle(newTotalOrders);
      const previousCycleNumber = customer.current_cycle_number || 1;

      // If we just rolled over to a new cycle (e.g., from cycle 1 order 9 to cycle 2 order 1)
      let tier3 = customer.tier_3_claimed;
      let tier6 = customer.tier_6_claimed;
      let tier9 = customer.tier_9_claimed;

      if (cycleNumber > previousCycleNumber) {
        // Reset cycle rewards for the fresh cycle
        tier3 = 0;
        tier6 = 0;
        tier9 = 0;
      }

      const orderName = orderData.order_name || `#${1000 + customerId * 10 + newTotalOrders}`;
      const shopifyOrderId = orderData.shopify_order_id || `manual_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`;

      // Insert order FIRST to prevent orphaned customer increments on duplicate order IDs
      await dbRun(`
        INSERT INTO orders (
          customer_id, shopify_order_id, order_name, order_date, total_price, cycle_number, cycle_order_number
        ) VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?, ?);
      `, [customerId, shopifyOrderId, orderName, orderPrice, cycleNumber, cycleOrders]);

      await dbRun(`
        UPDATE customers 
        SET total_orders = ?,
            total_spent = ?,
            current_cycle_orders = ?,
            current_cycle_number = ?,
            tier_3_claimed = ?,
            tier_6_claimed = ?,
            tier_9_claimed = ?,
            last_order_date = CURRENT_TIMESTAMP,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?;
      `, [newTotalOrders, newTotalSpent, cycleOrders, cycleNumber, tier3, tier6, tier9, customerId]);

      return {
        success: true,
        totalOrders: newTotalOrders,
        cycleNumber,
        cycleOrders,
        isCycleReset: cycleNumber > previousCycleNumber
      };
    });
  });
}

module.exports = {
  calculateCycle,
  getMilestoneStatus,
  claimReward,
  unclaimReward,
  addOrder
};
