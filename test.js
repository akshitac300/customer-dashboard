process.env.SEED_DEMO_DATA = 'true';
const assert = require('assert');
const { initDatabase, dbGet, dbAll, dbRun, DB_PATH } = require('./database');
const { calculateCycle, getMilestoneStatus, claimReward, unclaimReward, addOrder } = require('./services/milestoneService');
const { generateExcelExport, generateCsvExport, parseFileBuffer } = require('./services/importExportService');

async function runTests() {
  console.log('🧪 Starting Customer Loyalty System Automated Verification...');

  // 1. Initialize Database
  console.log('Test 1: Initializing SQLite database...');
  await initDatabase();
  const custCount = await dbGet('SELECT COUNT(*) as count FROM customers;');
  assert(custCount.count > 0, 'Database should be seeded with initial demonstration customers');
  console.log(`✅ Database initialized with ${custCount.count} customers at: ${DB_PATH}`);

  // 2. Test Cycle & Milestone Math
  console.log('Test 2: Verifying 9-order cycle & milestone logic...');
  assert.deepStrictEqual(calculateCycle(0), { cycleNumber: 1, cycleOrders: 0 }, '0 orders test failed');
  assert.deepStrictEqual(calculateCycle(1), { cycleNumber: 1, cycleOrders: 1 }, '1 order test failed');
  assert.deepStrictEqual(calculateCycle(3), { cycleNumber: 1, cycleOrders: 3 }, '3 orders test failed');
  assert.deepStrictEqual(calculateCycle(6), { cycleNumber: 1, cycleOrders: 6 }, '6 orders test failed');
  assert.deepStrictEqual(calculateCycle(9), { cycleNumber: 1, cycleOrders: 9 }, '9 orders test failed (cycle max)');
  assert.deepStrictEqual(calculateCycle(10), { cycleNumber: 2, cycleOrders: 1 }, '10 orders rollover to Cycle 2 failed');
  assert.deepStrictEqual(calculateCycle(18), { cycleNumber: 2, cycleOrders: 9 }, '18 orders test failed');
  assert.deepStrictEqual(calculateCycle(19), { cycleNumber: 3, cycleOrders: 1 }, '19 orders rollover to Cycle 3 failed');
  console.log('✅ Cycle calculations and rollover logic verified accurately.');

  // 3. Test Milestone Status Computation
  console.log('Test 3: Testing milestone eligibility calculation...');
  const mockCustomerTier3 = { current_cycle_orders: 3, current_cycle_number: 1, tier_3_claimed: 0, tier_6_claimed: 0, tier_9_claimed: 0 };
  const status3 = getMilestoneStatus(mockCustomerTier3);
  assert.strictEqual(status3.tiers[0].isEligible, true, 'Tier 3 should be eligible at 3 orders');
  assert.strictEqual(status3.tiers[1].isEligible, false, 'Tier 6 should be locked at 3 orders');
  assert.strictEqual(status3.tiers[2].isEligible, false, 'Tier 9 should be locked at 3 orders');
  assert.strictEqual(status3.pendingRewardsCount, 1, 'Should have 1 pending reward');

  const mockCustomerTier9 = { current_cycle_orders: 9, current_cycle_number: 1, tier_3_claimed: 1, tier_6_claimed: 1, tier_9_claimed: 0 };
  const status9 = getMilestoneStatus(mockCustomerTier9);
  assert.strictEqual(status9.isCycleCompleted, true, 'Cycle should be completed at 9 orders');
  assert.strictEqual(status9.tiers[2].isEligible, true, 'Tier 9 should be eligible at 9 orders');
  assert.strictEqual(status9.pendingRewardsCount, 1, 'Tier 9 pending');
  console.log('✅ Milestone status rules verified accurately.');

  // 4. Test Reward Claiming in DB
  console.log('Test 4: Testing Reward Claiming and Audit Trail...');
  // Ensure Sarah Jenkins is clean for test
  await dbRun("UPDATE customers SET total_orders = 3, current_cycle_orders = 3, current_cycle_number = 1, tier_3_claimed = 0 WHERE email = 'sarah.jenkins@example.com';");
  await dbRun("DELETE FROM reward_redemptions WHERE customer_id = (SELECT id FROM customers WHERE email = 'sarah.jenkins@example.com') AND tier = 3;");

  const sarah = await dbGet("SELECT * FROM customers WHERE email = 'sarah.jenkins@example.com';");
  assert(sarah, 'Sarah Jenkins test record should exist');

  const claimRes = await claimReward(sarah.id, 3, 'Test coupon sent', 'Automated Test');
  assert.strictEqual(claimRes.success, true, 'Claiming tier 3 should succeed');

  const sarahAfter = await dbGet('SELECT * FROM customers WHERE id = ?;', [sarah.id]);
  assert.strictEqual(sarahAfter.tier_3_claimed, 1, 'tier_3_claimed should now be 1');

  // Verify duplicate claim prevention
  let threwDuplicate = false;
  try {
    await claimReward(sarah.id, 3, 'Duplicate', 'Test');
  } catch (err) {
    threwDuplicate = true;
  }
  assert(threwDuplicate, 'Duplicate claim must throw an error');

  // Verify redemption audit log
  const redemptions = await dbAll('SELECT * FROM reward_redemptions WHERE customer_id = ? AND tier = 3;', [sarah.id]);
  assert(redemptions.length >= 1, 'Redemption log must record the claim');
  console.log('✅ Reward claiming, duplicate prevention, and audit logging verified.');

  // 5. Test Quick Purchase and Cycle Rollover
  console.log('Test 5: Testing Purchase Recording & Cycle Rollover from 9 to 10 orders...');
  // Reset Elena Rostova to 9 orders in cycle 1
  await dbRun("UPDATE customers SET total_orders = 9, current_cycle_orders = 9, current_cycle_number = 1, tier_3_claimed = 1, tier_6_claimed = 1, tier_9_claimed = 0 WHERE email = 'elena.rostova@example.com';");

  const elena = await dbGet("SELECT * FROM customers WHERE email = 'elena.rostova@example.com';");
  assert.strictEqual(elena.total_orders, 9, 'Elena should have 9 orders');
  assert.strictEqual(elena.current_cycle_orders, 9, 'Elena should have 9 cycle orders');

  // Elena adds 1 more order -> Total 10 orders -> Rollover to Cycle 2, 1 order!
  const addOrderRes = await addOrder(elena.id, { total_price: 120.0, order_name: '#1099' });
  assert.strictEqual(addOrderRes.totalOrders, 10, 'Total orders should now be 10');
  assert.strictEqual(addOrderRes.cycleNumber, 2, 'Elena should now be in Cycle 2');
  assert.strictEqual(addOrderRes.cycleOrders, 1, 'Cycle orders should reset to 1 in Cycle 2');
  assert.strictEqual(addOrderRes.isCycleReset, true, 'Cycle reset flag should be true');

  const elenaCycle2 = await dbGet('SELECT * FROM customers WHERE id = ?;', [elena.id]);
  assert.strictEqual(elenaCycle2.tier_3_claimed, 0, 'Tier 3 claimed should reset for new cycle');
  assert.strictEqual(elenaCycle2.tier_6_claimed, 0, 'Tier 6 claimed should reset for new cycle');
  assert.strictEqual(elenaCycle2.tier_9_claimed, 0, 'Tier 9 claimed should reset for new cycle');
  console.log('✅ Order 9 -> 10 cycle rollover and counter reset verified successfully.');

  // 6. Test Excel and CSV Generation
  console.log('Test 6: Testing Excel and CSV export generation...');
  const excelBuffer = await generateExcelExport();
  assert(excelBuffer && excelBuffer.length > 500, 'Excel workbook buffer must be valid');

  const csvText = await generateCsvExport();
  assert(csvText.includes('Lifetime Purchases'), 'CSV must contain headers');
  assert(csvText.includes('Sarah'), 'CSV must contain customer data');
  console.log(`✅ Excel export (${excelBuffer.length} bytes) and CSV export (${csvText.length} bytes) generated cleanly.`);

  console.log('\n🎉 ALL AUTOMATED TESTS PASSED SUCCESSFULLY! 🚀');
}

runTests().catch(err => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
