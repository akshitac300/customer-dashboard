const XLSX = require('xlsx');
const fs = require('fs');
const path = require('path');

const sampleCustomers = [
  {
    "Shopify Customer ID": "gid://shopify/Customer/10001",
    "First Name": "Sarah",
    "Last Name": "Jenkins",
    "Email": "sarah.jenkins@example.com",
    "Phone": "+1 (555) 234-5678",
    "Total Orders": 3,
    "Total Spent": 245.50,
    "Notes": "Order 3 reward UNLOCKED (3/9 orders). Ready for Free Gentle Amino Powerwash!"
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10002",
    "First Name": "Marcus",
    "Last Name": "Vance",
    "Email": "m.vance@example.com",
    "Phone": "+1 (555) 345-6789",
    "Total Orders": 6,
    "Total Spent": 580.00,
    "Notes": "Order 6 reward UNLOCKED (6/9 orders). Ready for Free Travel Minis Kit!"
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10003",
    "First Name": "Elena",
    "Last Name": "Rostova",
    "Email": "elena.rostova@example.com",
    "Phone": "+1 (555) 456-7890",
    "Total Orders": 9,
    "Total Spent": 1120.00,
    "Notes": "Order 9 reward UNLOCKED (9/9 orders). Max cycle reached! Next order triggers Cycle 2 reset."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10004",
    "First Name": "David",
    "Last Name": "Kim",
    "Email": "david.kim@example.com",
    "Phone": "+1 (555) 567-8901",
    "Total Orders": 10,
    "Total Spent": 1340.00,
    "Notes": "🔁 Rolled over to Cycle #2! (10 total orders = Cycle 2, Order 1/9). Past history preserved."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10005",
    "First Name": "Aaliyah",
    "Last Name": "Patel",
    "Email": "aaliyah.p@example.com",
    "Phone": "+1 (555) 678-9012",
    "Total Orders": 12,
    "Total Spent": 1650.00,
    "Notes": "Cycle #2 Order 3 reward UNLOCKED! (12 total orders = Cycle 2, Order 3/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10006",
    "First Name": "Carlos",
    "Last Name": "Mendez",
    "Email": "carlos.m@example.com",
    "Phone": "+1 (555) 789-0123",
    "Total Orders": 15,
    "Total Spent": 1980.00,
    "Notes": "Cycle #2 Order 6 reward UNLOCKED! (15 total orders = Cycle 2, Order 6/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10007",
    "First Name": "Victoria",
    "Last Name": "Sterling",
    "Email": "v.sterling@example.com",
    "Phone": "+1 (555) 890-1234",
    "Total Orders": 18,
    "Total Spent": 2450.00,
    "Notes": "🥇 Cycle #2 Completed! (18 total orders = Cycle 2, Order 9/9). Order 9 reward ready to claim again."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10008",
    "First Name": "Nathaniel",
    "Last Name": "Drake",
    "Email": "nathan.drake@example.com",
    "Phone": "+1 (555) 901-2345",
    "Total Orders": 19,
    "Total Spent": 2780.00,
    "Notes": "🔁 Veteran customer: Entered Cycle #3! (19 total orders = Cycle 3, Order 1/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10009",
    "First Name": "Chloe",
    "Last Name": "Bennett",
    "Email": "chloe.b@example.com",
    "Phone": "+1 (555) 012-3456",
    "Total Orders": 27,
    "Total Spent": 3950.00,
    "Notes": "👑 Superfan: Completed 3 FULL 9-order cycles! (27 total orders = Cycle 3, Order 9/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10010",
    "First Name": "Lucas",
    "Last Name": "Moreau",
    "Email": "lucas.moreau@example.com",
    "Phone": "+1 (555) 123-4567",
    "Total Orders": 1,
    "Total Spent": 65.00,
    "Notes": "First purchase complete. Needs 2 more orders for Order 3 reward."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10011",
    "First Name": "Olivia",
    "Last Name": "Taylor",
    "Email": "olivia.t@example.com",
    "Phone": "+1 (555) 234-5679",
    "Total Orders": 2,
    "Total Spent": 145.00,
    "Notes": "Almost there! Needs only 1 more order to unlock the Order 3 reward."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10012",
    "First Name": "Liam",
    "Last Name": "Gallagher",
    "Email": "liam.g@example.com",
    "Phone": "+1 (555) 345-6780",
    "Total Orders": 4,
    "Total Spent": 380.00,
    "Notes": "Order 3 reward active. 2 orders away from Order 6 reward."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10013",
    "First Name": "Emma",
    "Last Name": "Watson",
    "Email": "emma.watson@example.com",
    "Phone": "+1 (555) 456-7891",
    "Total Orders": 5,
    "Total Spent": 520.00,
    "Notes": "Almost there! Needs only 1 more order for the Order 6 reward."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10014",
    "First Name": "Noah",
    "Last Name": "Centineo",
    "Email": "noah.c@example.com",
    "Phone": "+1 (555) 567-8902",
    "Total Orders": 7,
    "Total Spent": 790.00,
    "Notes": "Order 6 reward active. 2 orders away from Order 9 reward."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10015",
    "First Name": "Sophia",
    "Last Name": "Chen",
    "Email": "sophia.chen@example.com",
    "Phone": "+1 (555) 678-9013",
    "Total Orders": 8,
    "Total Spent": 940.00,
    "Notes": "Almost there! Needs only 1 more purchase for the $100 Discount & cycle reset."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10016",
    "First Name": "Benjamin",
    "Last Name": "Franklin",
    "Email": "ben.franklin@example.com",
    "Phone": "+1 (555) 789-0124",
    "Total Orders": 0,
    "Total Spent": 0.00,
    "Notes": "Brand new account registration with 0 purchases."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10017",
    "First Name": "Amara",
    "Last Name": "Okafor",
    "Email": "amara.okafor@example.com",
    "Phone": "+1 (555) 890-1235",
    "Total Orders": 3,
    "Total Spent": 210.00,
    "Notes": "Order 3 reward ready to claim. Skincare subscriber."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10018",
    "First Name": "Tariq",
    "Last Name": "Al-Mansoor",
    "Email": "tariq.m@example.com",
    "Phone": "+1 (555) 901-2346",
    "Total Orders": 6,
    "Total Spent": 890.00,
    "Notes": "Order 6 reward ready to claim. High average order value ($148/order)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10019",
    "First Name": "Isabella",
    "Last Name": "Rossi",
    "Email": "isabella.r@example.com",
    "Phone": "+1 (555) 012-3457",
    "Total Orders": 9,
    "Total Spent": 1750.00,
    "Notes": "Order 9 reward ready to claim. Luxury VIP customer."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10020",
    "First Name": "Alexander",
    "Last Name": "Wright",
    "Email": "alex.wright@example.com",
    "Phone": "+1 (555) 123-4568",
    "Total Orders": 11,
    "Total Spent": 1420.00,
    "Notes": "Cycle #2, order 2 of 9. Corporate gift buyer."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10021",
    "First Name": "Hannah",
    "Last Name": "Abbott",
    "Email": "hannah.a@example.com",
    "Phone": "+1 (555) 234-5670",
    "Total Orders": 14,
    "Total Spent": 1890.00,
    "Notes": "Cycle #2, order 5 of 9. 1 order away from Order 6 reward in Cycle 2."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10022",
    "First Name": "Gabriel",
    "Last Name": "Silva",
    "Email": "gabriel.silva@example.com",
    "Phone": "+1 (555) 345-6781",
    "Total Orders": 17,
    "Total Spent": 2310.00,
    "Notes": "Cycle #2, order 8 of 9. 1 order away from second Order 9 reset."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10023",
    "First Name": "Maya",
    "Last Name": "Lin",
    "Email": "maya.lin@example.com",
    "Phone": "+1 (555) 456-7892",
    "Total Orders": 21,
    "Total Spent": 3100.00,
    "Notes": "Cycle #3 Order 3 reward UNLOCKED! (21 orders = Cycle 3, Order 3/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10024",
    "First Name": "Zane",
    "Last Name": "Malik",
    "Email": "zane.malik@example.com",
    "Phone": "+1 (555) 567-8903",
    "Total Orders": 24,
    "Total Spent": 3450.00,
    "Notes": "Cycle #3 Order 6 reward UNLOCKED! (24 orders = Cycle 3, Order 6/9)."
  },
  {
    "Shopify Customer ID": "gid://shopify/Customer/10025",
    "First Name": "Harper",
    "Last Name": "Quinn",
    "Email": "harper.quinn@example.com",
    "Phone": "+1 (555) 678-9014",
    "Total Orders": 28,
    "Total Spent": 4200.00,
    "Notes": "👑 Cycle #4 Veteran! (28 orders = Cycle 4, Order 1/9). Our highest spending loyal customer."
  }
];

// Create Workbook
const wb = XLSX.utils.book_new();

// Sheet 1: Shopify Customer Export format (for direct upload)
const ws = XLSX.utils.json_to_sheet(sampleCustomers);

// Set column widths for readability
ws['!cols'] = [
  { wch: 32 }, // Shopify Customer ID
  { wch: 14 }, // First Name
  { wch: 14 }, // Last Name
  { wch: 28 }, // Email
  { wch: 20 }, // Phone
  { wch: 14 }, // Total Orders
  { wch: 14 }, // Total Spent
  { wch: 80 }  // Notes
];

XLSX.utils.book_append_sheet(wb, ws, 'Shopify Customers');

// Write .xlsx file
const xlsxPath = path.join(__dirname, 'sample_shopify_customers_test.xlsx');
XLSX.writeFile(wb, xlsxPath);
console.log(`✅ Created Excel spreadsheet: ${xlsxPath}`);

// Write .csv file
const csvContent = [
  ['Shopify Customer ID', 'First Name', 'Last Name', 'Email', 'Phone', 'Total Orders', 'Total Spent', 'Notes'].join(','),
  ...sampleCustomers.map(c => [
    `"${c['Shopify Customer ID']}"`,
    `"${c['First Name']}"`,
    `"${c['Last Name']}"`,
    `"${c['Email']}"`,
    `"${c['Phone']}"`,
    c['Total Orders'],
    c['Total Spent'].toFixed(2),
    `"${c['Notes'].replace(/"/g, '""')}"`
  ].join(','))
].join('\n');

const csvPath = path.join(__dirname, 'sample_shopify_customers_test.csv');
fs.writeFileSync(csvPath, csvContent, 'utf8');
console.log(`✅ Created CSV spreadsheet: ${csvPath}`);
