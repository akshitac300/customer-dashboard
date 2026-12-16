/**
 * Shopify Customer Loyalty & Purchase Milestone Dashboard
 * Frontend Application Script
 */

// Application State
const state = {
  customers: [],
  stats: {},
  settings: {},
  activeCustomer: null,
  currentView: 'table', // 'table' or 'grid'
  filters: {
    search: '',
    tier: 'all',
    status: 'all',
    cycle: 'all',
    sort: 'orders_desc'
  },
  pagination: {
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 1
  },
  selectedFile: null,
  authToken: localStorage.getItem('loyalty_staff_token') || '',
  currentUser: null,
  permissions: {
    canClaimRewards: false,
    canAddPurchases: false,
    canCreateCustomers: false,
    canManageSettings: false,
    canTriggerSync: false,
    canImportExport: false
  }
};

/**
 * HTML Escaping helper to neutralize Stored XSS vectors
 */
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Global authenticated fetch helper that attaches active staff token
async function fetchWithAuth(url, options = {}) {
  options.headers = options.headers || {};
  if (state.authToken) {
    if (options.headers instanceof Headers) {
      options.headers.set('Authorization', `Bearer ${state.authToken}`);
    } else {
      options.headers['Authorization'] = `Bearer ${state.authToken}`;
    }
  }

  const res = await fetch(url, options);

  if (res.status === 403) {
    const data = await res.json().catch(() => ({}));
    showToast(data.error || 'Access Denied: Your current staff role cannot perform this action.', 'error');
    throw new Error(data.error || 'Forbidden');
  }

  return res;
}

// Load and apply staff user profile and role-based permissions
async function loadAuthUser() {
  try {
    const res = await fetchWithAuth('/api/auth/me');
    const data = res.ok ? await res.json() : null;
    state.currentUser = (data && data.user) ? data.user : null;
    state.permissions = (data && data.permissions) ? data.permissions : {
      canClaimRewards: false,
      canAddPurchases: false,
      canCreateCustomers: false,
      canManageSettings: false,
      canTriggerSync: false,
      canImportExport: false
    };

    // Update UI Header Role Badge
    if (elements.userRoleIcon && elements.userRoleName && elements.userRoleTag) {
      if (!state.currentUser) {
        elements.userRoleIcon.textContent = '🔒';
        elements.userRoleName.textContent = 'Guest / Sign In';
        elements.userRoleTag.textContent = 'Login Required';
        elements.userRoleTag.className = 'role-tag viewer';
      } else if (state.currentUser.role === 'admin') {
        elements.userRoleIcon.textContent = '👑';
        elements.userRoleName.textContent = state.currentUser.name || 'Store Admin';
        elements.userRoleTag.textContent = 'Admin';
        elements.userRoleTag.className = 'role-tag admin';
      } else if (state.currentUser.role === 'staff') {
        elements.userRoleIcon.textContent = '🛡️';
        elements.userRoleName.textContent = state.currentUser.name || 'Fulfillment';
        elements.userRoleTag.textContent = 'Staff';
        elements.userRoleTag.className = 'role-tag staff';
      } else {
        elements.userRoleIcon.textContent = '👁️';
        elements.userRoleName.textContent = state.currentUser.name || 'Support';
        elements.userRoleTag.textContent = 'Viewer';
        elements.userRoleTag.className = 'role-tag viewer';
      }
    }

    // Toggle restricted action buttons
    if (elements.btnOpenSettings) {
      elements.btnOpenSettings.style.display = state.permissions.canManageSettings ? 'inline-flex' : 'none';
    }
    if (elements.btnAddCustomer) {
      elements.btnAddCustomer.style.display = state.permissions.canCreateCustomers ? 'inline-flex' : 'none';
    }
    if (elements.btnOpenImport) {
      elements.btnOpenImport.style.display = state.permissions.canImportExport ? 'inline-flex' : 'none';
    }
    if (elements.btnSyncShopify) {
      elements.btnSyncShopify.style.display = state.permissions.canTriggerSync ? 'inline-flex' : 'none';
    }
  } catch (err) {
    console.error('Error loading auth user:', err);
  }
}

// Staff Login / Role Switch Submit Handler
async function handleStaffLoginSubmit(e) {
  e.preventDefault();
  const username = document.getElementById('login-username').value.trim();
  const password = document.getElementById('login-password').value;
  const submitBtn = document.getElementById('btn-submit-staff-login');
  const origText = submitBtn ? submitBtn.textContent : 'Switch Role';

  try {
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = 'Authenticating...';
    }

    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login failed');

    state.authToken = data.token;
    localStorage.setItem('loyalty_staff_token', data.token);

    showToast(`Switched active profile to ${data.user.name} (${data.user.role.toUpperCase()})`, 'success');
    closeModal(elements.modalStaffAuth);
    await loadAuthUser();
    await loadDashboardData();
  } catch (err) {
    showToast(`Authentication Error: ${err.message}`, 'error');
  } finally {
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = origText;
    }
  }
}

// DOM Elements
const elements = {
  // KPI Stats
  statTotalCustomers: document.getElementById('stat-total-customers'),
  statTotalOrders: document.getElementById('stat-total-orders'),
  statTier3Count: document.getElementById('stat-tier3-count'),
  statTier6Count: document.getElementById('stat-tier6-count'),
  statTier9Count: document.getElementById('stat-tier9-count'),
  statPendingRewards: document.getElementById('stat-pending-rewards'),
  statCyclesCompleted: document.getElementById('stat-cycles-completed'),
  customerCountDisplay: document.getElementById('customer-count-display'),

  // Search & Filters
  filterSearch: document.getElementById('filter-search'),
  btnClearSearch: document.getElementById('btn-clear-search'),
  filterTier: document.getElementById('filter-tier'),
  filterStatus: document.getElementById('filter-status'),
  filterCycle: document.getElementById('filter-cycle'),
  filterSort: document.getElementById('filter-sort'),
  viewTableBtn: document.getElementById('view-table-btn'),
  viewGridBtn: document.getElementById('view-grid-btn'),

  // Pagination
  btnPrevPage: document.getElementById('btn-prev-page'),
  btnNextPage: document.getElementById('btn-next-page'),
  pageSizeSelect: document.getElementById('page-size-select'),
  currentPageNum: document.getElementById('current-page-num'),
  totalPagesNum: document.getElementById('total-pages-num'),
  pageStart: document.getElementById('page-start'),
  pageEnd: document.getElementById('page-end'),
  pageTotal: document.getElementById('page-total'),

  // Views
  tableViewWrapper: document.getElementById('table-view-wrapper'),
  gridViewWrapper: document.getElementById('grid-view-wrapper'),
  customersTableBody: document.getElementById('customers-table-body'),

  // Modals
  modalCustomerDetail: document.getElementById('modal-customer-detail'),
  modalClaimReward: document.getElementById('modal-claim-reward'),
  modalImport: document.getElementById('modal-import'),
  modalSettings: document.getElementById('modal-settings'),
  modalAddCustomer: document.getElementById('modal-add-customer'),
  modalStaffAuth: document.getElementById('modal-staff-auth'),

  // Buttons
  btnSyncShopify: document.getElementById('btn-sync-shopify'),
  btnOpenImport: document.getElementById('btn-open-import'),
  btnExportDropdown: document.getElementById('btn-export-dropdown'),
  exportMenu: document.getElementById('export-menu'),
  exportExcelLink: document.getElementById('export-excel-link'),
  exportCsvLink: document.getElementById('export-csv-link'),
  btnAddCustomer: document.getElementById('btn-add-customer'),
  btnOpenSettings: document.getElementById('btn-open-settings'),
  btnOpenUserModal: document.getElementById('btn-open-user-modal'),

  // Staff User Badge Elements
  userRoleIcon: document.getElementById('user-role-icon'),
  userRoleName: document.getElementById('user-role-name'),
  userRoleTag: document.getElementById('user-role-tag'),

  // Sync Indicator
  syncStatusBadge: document.getElementById('sync-status-badge'),
  syncStatusText: document.getElementById('sync-status-text'),

  // Toast Container
  toastContainer: document.getElementById('toast-container')
};

// ============================================================================
// INITIALIZATION
// ============================================================================
document.addEventListener('DOMContentLoaded', async () => {
  initEventListeners();
  await loadAuthUser();
  loadDashboardData();
  loadSettings();
  loadDatabaseInfo();
  loadSyncStatus();
});

function initEventListeners() {
  // Search & Filter Events
  let searchTimeout;
  elements.filterSearch.addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    state.filters.search = e.target.value.trim();
    state.pagination.page = 1;
    elements.btnClearSearch.style.display = state.filters.search ? 'block' : 'none';
    searchTimeout = setTimeout(loadCustomers, 250);
  });

  elements.btnClearSearch.addEventListener('click', () => {
    elements.filterSearch.value = '';
    state.filters.search = '';
    state.pagination.page = 1;
    elements.btnClearSearch.style.display = 'none';
    loadCustomers();
  });

  elements.filterTier.addEventListener('change', (e) => {
    state.filters.tier = e.target.value;
    state.pagination.page = 1;
    loadCustomers();
  });

  elements.filterStatus.addEventListener('change', (e) => {
    state.filters.status = e.target.value;
    state.pagination.page = 1;
    loadCustomers();
  });

  elements.filterCycle.addEventListener('change', (e) => {
    state.filters.cycle = e.target.value;
    state.pagination.page = 1;
    loadCustomers();
  });

  elements.filterSort.addEventListener('change', (e) => {
    state.filters.sort = e.target.value;
    state.pagination.page = 1;
    loadCustomers();
  });

  // Pagination Listeners
  if (elements.btnPrevPage) {
    elements.btnPrevPage.addEventListener('click', () => {
      if (state.pagination.page > 1) {
        state.pagination.page--;
        loadCustomers();
      }
    });
  }

  if (elements.btnNextPage) {
    elements.btnNextPage.addEventListener('click', () => {
      if (state.pagination.page < state.pagination.totalPages) {
        state.pagination.page++;
        loadCustomers();
      }
    });
  }

  if (elements.pageSizeSelect) {
    elements.pageSizeSelect.addEventListener('change', (e) => {
      state.pagination.limit = e.target.value === 'all' ? 'all' : parseInt(e.target.value, 10);
      state.pagination.page = 1;
      loadCustomers();
    });
  }

  // View Toggle
  elements.viewTableBtn.addEventListener('click', () => switchView('table'));
  elements.viewGridBtn.addEventListener('click', () => switchView('grid'));

  // Export Dropdown & Download Handlers
  elements.btnExportDropdown.addEventListener('click', (e) => {
    e.stopPropagation();
    elements.exportMenu.classList.toggle('show');
  });

  if (elements.exportExcelLink) {
    elements.exportExcelLink.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      downloadExport('excel');
    });
  }

  if (elements.exportCsvLink) {
    elements.exportCsvLink.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      downloadExport('csv');
    });
  }

  document.addEventListener('click', (e) => {
    if (elements.exportMenu && !elements.btnExportDropdown.contains(e.target) && !elements.exportMenu.contains(e.target)) {
      elements.exportMenu.classList.remove('show');
    }
  });

  // Modal Openers
  elements.btnAddCustomer.addEventListener('click', () => openModal(elements.modalAddCustomer));
  elements.btnOpenSettings.addEventListener('click', openSettingsModal);
  elements.btnOpenImport.addEventListener('click', () => openModal(elements.modalImport));
  elements.btnSyncShopify.addEventListener('click', () => {
    openModal(elements.modalImport);
    switchImportTab('shopify');
  });

  if (elements.btnOpenUserModal) {
    elements.btnOpenUserModal.addEventListener('click', () => openModal(elements.modalStaffAuth));
  }

  // Modal Closers
  setupModalCloser('modal-customer-detail', 'btn-close-customer-modal', 'btn-close-customer-modal-2');
  setupModalCloser('modal-claim-reward', 'btn-close-claim-modal', 'btn-cancel-claim');
  setupModalCloser('modal-import', 'btn-close-import-modal');
  setupModalCloser('modal-settings', 'btn-close-settings-modal', 'btn-cancel-settings');
  setupModalCloser('modal-add-customer', 'btn-close-add-modal', 'btn-cancel-add');
  setupModalCloser('modal-staff-auth', 'btn-close-staff-modal', 'btn-cancel-staff-auth');

  // Quick Role Card Click Handlers in Staff Modal
  document.querySelectorAll('.role-card').forEach(card => {
    card.addEventListener('click', () => {
      document.querySelectorAll('.role-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      const u = card.getAttribute('data-username');
      const usernameInput = document.getElementById('login-username');
      const passwordInput = document.getElementById('login-password');
      if (usernameInput) usernameInput.value = u;
      if (passwordInput) {
        passwordInput.value = '';
        passwordInput.focus();
      }
    });
  });

  // Staff Login Form Submit
  const formStaffLogin = document.getElementById('form-staff-login');
  if (formStaffLogin) {
    formStaffLogin.addEventListener('submit', handleStaffLoginSubmit);
  }

  // Staff Sign Out Button
  const btnSignoutStaff = document.getElementById('btn-signout-staff');
  if (btnSignoutStaff) {
    btnSignoutStaff.addEventListener('click', handleSignOutStaff);
  }

  // Global Escape key listener to close active modals
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-backdrop').forEach(modal => {
        if (modal.style.display === 'flex') {
          closeModal(modal);
        }
      });
    }
  });

  // Event delegation for table and card grid action buttons
  if (elements.customersTableBody) {
    elements.customersTableBody.addEventListener('click', handleActionClick);
  }
  if (elements.gridViewWrapper) {
    elements.gridViewWrapper.addEventListener('click', handleActionClick);
  }

  // Event delegation for customer detail modal reward cards (claim/unclaim)
  const modalRewardsContainer = document.getElementById('modal-rewards-cards');
  if (modalRewardsContainer) {
    modalRewardsContainer.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-action]');
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      const customerId = parseInt(btn.getAttribute('data-customer-id'), 10);
      const tier = parseInt(btn.getAttribute('data-tier'), 10);
      if (action === 'modal-unclaim') {
        unclaimRewardConfirm(customerId, tier);
      } else if (action === 'modal-claim') {
        const rewardTitle = btn.getAttribute('data-reward-title');
        const customerName = btn.getAttribute('data-customer-name');
        openClaimModal(customerId, tier, rewardTitle, customerName);
      }
    });
  }

  // Customer Detail Tabs
  const tabBtnOrders = document.getElementById('tab-btn-orders');
  const tabBtnRedemptions = document.getElementById('tab-btn-redemptions');
  const tabContentOrders = document.getElementById('tab-content-orders');
  const tabContentRedemptions = document.getElementById('tab-content-redemptions');

  tabBtnOrders.addEventListener('click', () => {
    tabBtnOrders.classList.add('active');
    tabBtnRedemptions.classList.remove('active');
    tabContentOrders.style.display = 'block';
    tabContentRedemptions.style.display = 'none';
  });

  tabBtnRedemptions.addEventListener('click', () => {
    tabBtnRedemptions.classList.add('active');
    tabBtnOrders.classList.remove('active');
    tabContentRedemptions.style.display = 'block';
    tabContentOrders.style.display = 'none';
  });

  // Quick Purchase Simulation Form
  document.getElementById('form-quick-purchase').addEventListener('submit', handleQuickPurchase);

  // Claim Reward Form
  document.getElementById('form-claim-reward').addEventListener('submit', handleClaimRewardSubmit);

  // Add Customer Form
  document.getElementById('form-add-customer').addEventListener('submit', handleAddCustomerSubmit);

  // Settings Form
  document.getElementById('form-settings').addEventListener('submit', handleSettingsSubmit);

  // Import Tabs & File Upload setup
  initImportHandlers();
}

function handleActionClick(e) {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.getAttribute('data-action');
  const customerId = parseInt(btn.getAttribute('data-customer-id'), 10);
  const customerName = btn.getAttribute('data-customer-name') || 'Customer';
  const tier = btn.getAttribute('data-tier');
  const rewardTitle = btn.getAttribute('data-reward-title');

  if (action === 'claim') {
    openClaimModal(customerId, tier, rewardTitle, customerName);
  } else if (action === 'add-purchase') {
    quickAddPurchasePrompt(customerId, customerName);
  } else if (action === 'details') {
    openCustomerDetail(customerId);
  }
}

async function handleSignOutStaff() {
  try {
    await fetchWithAuth('/api/auth/logout', { method: 'POST' });
  } catch (_) {}
  state.authToken = '';
  state.currentUser = null;
  localStorage.removeItem('loyalty_staff_token');
  closeModal(elements.modalStaffAuth);
  showToast('Logged out of staff session', 'info');
  await loadAuthUser();
  await loadDashboardData();
}

function setupModalCloser(modalId, ...closeBtnIds) {
  const modal = document.getElementById(modalId);
  closeBtnIds.forEach(btnId => {
    const btn = document.getElementById(btnId);
    if (btn) btn.addEventListener('click', () => closeModal(modal));
  });

  // Click outside modal card to close
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeModal(modal);
  });
}

function openModal(modal) {
  modal.style.display = 'flex';
  document.body.style.overflow = 'hidden';
}

function closeModal(modal) {
  modal.style.display = 'none';
  document.body.style.overflow = '';
  if (modal === elements.modalCustomerDetail || (modal && modal.id === 'modal-customer-detail')) {
    state.activeCustomer = null;
  }
}

function switchView(view) {
  state.currentView = view;
  if (view === 'table') {
    elements.viewTableBtn.classList.add('active');
    elements.viewGridBtn.classList.remove('active');
    elements.tableViewWrapper.style.display = 'block';
    elements.gridViewWrapper.style.display = 'none';
  } else {
    elements.viewGridBtn.classList.add('active');
    elements.viewTableBtn.classList.remove('active');
    elements.tableViewWrapper.style.display = 'none';
    elements.gridViewWrapper.style.display = 'grid';
  }
}

// ============================================================================
// DATA LOADING
// ============================================================================
async function loadDashboardData() {
  await Promise.all([loadStats(), loadCustomers()]);
}

async function loadStats() {
  try {
    const res = await fetch('/api/stats');
    if (!res.ok) throw new Error('Failed to load stats');
    const data = await res.json();
    state.stats = data;

    elements.statTotalCustomers.textContent = data.totalCustomers.toLocaleString();
    elements.statTotalOrders.textContent = data.totalLifetimeOrders.toLocaleString();
    elements.statTier3Count.textContent = data.atTier3Count.toLocaleString();
    elements.statTier6Count.textContent = data.atTier6Count.toLocaleString();
    elements.statTier9Count.textContent = data.atTier9Count.toLocaleString();
    elements.statPendingRewards.textContent = data.totalPendingRewards.toLocaleString();
    elements.statCyclesCompleted.textContent = data.totalCyclesCompleted.toLocaleString();
  } catch (err) {
    console.error('Error loading stats:', err);
  }
}

async function loadCustomers() {
  try {
    const queryParams = new URLSearchParams();
    if (state.filters.search) queryParams.set('search', state.filters.search);
    if (state.filters.tier !== 'all') queryParams.set('tier', state.filters.tier);
    if (state.filters.status !== 'all') queryParams.set('reward_status', state.filters.status);
    if (state.filters.cycle !== 'all') queryParams.set('cycle', state.filters.cycle);
    if (state.filters.sort) queryParams.set('sort', state.filters.sort);
    
    // Pagination parameters
    queryParams.set('page', state.pagination.page);
    queryParams.set('limit', state.pagination.limit);

    const res = await fetch(`/api/customers?${queryParams.toString()}`);
    if (!res.ok) throw new Error('Failed to fetch customers');

    const data = await res.json();
    state.customers = data.customers || [];
    state.pagination.total = data.total || 0;
    state.pagination.totalPages = data.totalPages || 1;
    state.pagination.page = data.page || 1;

    elements.customerCountDisplay.textContent = state.pagination.total.toLocaleString();

    // Update Pagination UI
    if (elements.pageTotal) {
      elements.pageTotal.textContent = state.pagination.total.toLocaleString();
      elements.currentPageNum.textContent = state.pagination.page;
      elements.totalPagesNum.textContent = state.pagination.totalPages;

      const start = state.pagination.total === 0 ? 0 : (state.pagination.limit === 'all' ? 1 : ((state.pagination.page - 1) * state.pagination.limit + 1));
      const end = state.pagination.limit === 'all' ? state.pagination.total : Math.min(state.pagination.page * state.pagination.limit, state.pagination.total);
      
      elements.pageStart.textContent = start.toLocaleString();
      elements.pageEnd.textContent = end.toLocaleString();

      elements.btnPrevPage.disabled = state.pagination.page <= 1;
      elements.btnNextPage.disabled = state.pagination.page >= state.pagination.totalPages;
    }


    renderCustomers();
  } catch (err) {
    console.error('Error loading customers:', err);
    elements.customersTableBody.innerHTML = `<tr><td colspan="6" class="table-loading" style="color: #ef4444;">Failed to load customers: ${err.message}</td></tr>`;
  }
}

/**
 * Robust Client-Side Export File Downloader
 * Fetches data with active filters, generates a Blob, and programmatically triggers native browser file download
 */
async function downloadExport(format) {
  try {
    if (elements.exportMenu) {
      elements.exportMenu.classList.remove('show');
    }

    const isExcel = format === 'excel';
    const formatLabel = isExcel ? 'Excel (.xlsx)' : 'Google Sheets (CSV)';
    const filename = isExcel ? 'customer_loyalty_dashboard.xlsx' : 'customer_loyalty_export.csv';

    showToast(`⏳ Preparing ${formatLabel} export... Download starting.`, 'info');

    // Build URL with current active filters
    const expParams = new URLSearchParams();
    if (state.filters.search) expParams.set('search', state.filters.search);
    if (state.filters.tier && state.filters.tier !== 'all') expParams.set('tier', state.filters.tier);
    if (state.filters.cycle && state.filters.cycle !== 'all') expParams.set('cycle', state.filters.cycle);
    const expQuery = expParams.toString() ? `?${expParams.toString()}` : '';

    const endpoint = isExcel ? `/api/export/excel${expQuery}` : `/api/export/csv${expQuery}`;

    // Trigger browser native download (server responds with Content-Disposition: attachment)
    window.location.assign(endpoint);

    setTimeout(() => {
      showToast(`✅ ${filename} downloaded! Check your Downloads folder.`, 'success');
    }, 1200);
  } catch (err) {
    console.error('Export download error:', err);
    showToast(`❌ Failed to export: ${err.message}`, 'error');
  }
}

async function loadSyncStatus() {
  try {
    const res = await fetch('/api/sync/status');
    if (!res.ok) return;
    const data = await res.json();

    if (elements.syncStatusText) {
      elements.syncStatusText.textContent = data.isEnabled ? 'Auto-Sync: Daily Active' : 'Auto-Sync: Paused';
    }

    const settingStatusEl = document.getElementById('setting-sync-status-text');
    const settingLastSyncEl = document.getElementById('setting-last-sync-time');
    const settingAutoSyncCheckbox = document.getElementById('setting-auto-sync-enabled');
    const settingCronSelect = document.getElementById('setting-sync-cron');

    if (settingStatusEl) settingStatusEl.textContent = data.statusText;
    if (settingLastSyncEl) settingLastSyncEl.textContent = data.lastSyncTime ? new Date(data.lastSyncTime).toLocaleString() : 'Never';
    if (settingAutoSyncCheckbox) settingAutoSyncCheckbox.checked = data.isEnabled;
    if (settingCronSelect && data.cronExpression) settingCronSelect.value = data.cronExpression;
  } catch (err) {
    console.error('Error loading sync status:', err);
  }
}

async function loadSettings() {
  try {
    const res = await fetch('/api/settings');
    if (!res.ok) return;
    const data = await res.json();
    state.settings = data;

    // Pre-populate settings form
    if (document.getElementById('setting-tier-3')) {
      document.getElementById('setting-tier-3').value = data.tier_3_reward || '';
      document.getElementById('setting-tier-6').value = data.tier_6_reward || '';
      document.getElementById('setting-tier-9').value = data.tier_9_reward || '';
    }

    if (data.shopify_store_url && document.getElementById('input-shopify-domain')) {
      document.getElementById('input-shopify-domain').value = data.shopify_store_url;
    }
  } catch (err) {
    console.error('Error loading settings:', err);
  }
}

async function loadDatabaseInfo() {
  try {
    const res = await fetch('/api/database-info');
    if (!res.ok) return;
    const info = await res.json();

    const pathEl = document.getElementById('setting-db-path');
    const sizeEl = document.getElementById('setting-db-size');
    if (pathEl) pathEl.textContent = info.dbPath;
    if (sizeEl) sizeEl.textContent = `${info.fileSizeKB} KB`;
  } catch (err) {
    console.error('Error loading database info:', err);
  }
}

// ============================================================================
// RENDERING
// ============================================================================
function renderCustomers() {
  renderTableView();
  renderGridView();
}

function renderTableView() {
  if (state.customers.length === 0) {
    elements.customersTableBody.innerHTML = `
      <tr>
        <td colspan="6" class="table-loading">
          No customers found matching the criteria. Try clearing search or filters.
        </td>
      </tr>
    `;
    return;
  }

  const rowsHtml = state.customers.map(c => {
    const rawFname = c.first_name || '';
    const rawLname = c.last_name || '';
    const fullName = `${rawFname} ${rawLname}`.trim();
    const displayName = fullName || 'Customer';
    const initials = `${(rawFname)[0] || ''}${(rawLname)[0] || ''}`.toUpperCase() || 'C';
    const cycleNum = c.current_cycle_number || 1;
    const ordersInCycle = c.current_cycle_orders || 0;
    const milestone = c.milestone || {};
    const tiers = milestone.tiers || [];

    // Stepper dots (1 to 9)
    let stepperDotsHtml = '';
    for (let i = 1; i <= 9; i++) {
      const isActive = i <= ordersInCycle;
      let milestoneClass = '';
      let isMarker = false;

      if (i === 3) { milestoneClass = 'milestone-3'; isMarker = true; }
      if (i === 6) { milestoneClass = 'milestone-6'; isMarker = true; }
      if (i === 9) { milestoneClass = 'milestone-9'; isMarker = true; }

      stepperDotsHtml += `
        <div class="stepper-dot ${isActive ? 'active' : ''} ${milestoneClass} ${isMarker ? 'is-milestone-marker' : ''}" 
             title="Order ${i}/9 ${i === 3 || i === 6 || i === 9 ? '(Order ' + i + ' Reward)' : ''}"></div>
      `;
    }

    // Milestone badges
    const tierPillsHtml = tiers.map(t => {
      let pillClass = 'locked';
      let icon = '🔒';
      if (t.isClaimed) {
        pillClass = 'claimed';
        icon = '✅';
      } else if (t.isEligible) {
        pillClass = 'ready';
        icon = '🎁';
      }

      return `
        <span class="tier-pill ${pillClass}" title="${escapeHtml(t.name)}">
          ${icon} Order ${t.tier} (${escapeHtml(t.status)})
        </span>
      `;
    }).join('');

    // Check if any reward is ready to claim
    const readyTier = tiers.find(t => t.isEligible && !t.isClaimed);

    return `
      <tr>
        <td>
          <div class="cust-cell">
            <div class="cust-avatar">${escapeHtml(initials)}</div>
            <div class="cust-info-main">
              <strong>${escapeHtml(displayName)}</strong>
              <span>${escapeHtml(c.email || 'No email')}</span>
            </div>
          </div>
        </td>
        <td>
          <span class="cycle-badge">Cycle #${cycleNum}</span>
        </td>
        <td>
          <div class="stepper-progress-box">
            <div class="stepper-header">
              <span class="stepper-current-count">
                ${ordersInCycle} / 9 Purchases
              </span>
              <span class="stepper-max-indicator">
                ${ordersInCycle === 9 ? '🎉 Cycle Max' : `${9 - ordersInCycle} left to reset`}
              </span>
            </div>
            <div class="stepper-track-mini">
              ${stepperDotsHtml}
            </div>
          </div>
        </td>
        <td>
          <div class="milestones-status-cell">
            ${tierPillsHtml}
            ${ordersInCycle === 9 ? '<span class="cycle-complete-pill">🔁 Reset on next order</span>' : ''}
          </div>
        </td>
        <td>
          <div style="font-size: 0.85rem;">
            <strong>${c.total_orders}</strong> lifetime orders<br>
            <span style="color: var(--text-muted);">$${(c.total_spent || 0).toFixed(2)} spent</span>
          </div>
        </td>
        <td class="text-right">
          <div class="actions-cell">
            ${readyTier && state.permissions.canClaimRewards ? `
              <button class="btn-claim-quick" data-action="claim" data-customer-id="${c.id}" data-tier="${readyTier.tier}" data-reward-title="${escapeHtml(readyTier.name)}" data-customer-name="${escapeHtml(displayName)}">
                Claim Order ${readyTier.tier}
              </button>
            ` : ''}
            ${state.permissions.canAddPurchases ? `
              <button class="btn-add-order-quick" data-action="add-purchase" data-customer-id="${c.id}" data-customer-name="${escapeHtml(displayName)}" title="Simulate Shopify Order (+1)">
                +1 Order
              </button>
            ` : ''}
            <button class="btn btn-secondary btn-sm" data-action="details" data-customer-id="${c.id}">
              Details
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  elements.customersTableBody.innerHTML = rowsHtml;
}

function renderGridView() {
  if (state.customers.length === 0) {
    elements.gridViewWrapper.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 3rem; color: var(--text-muted);">
        No customers found matching the criteria.
      </div>
    `;
    return;
  }

  const cardsHtml = state.customers.map(c => {
    const rawFname = c.first_name || '';
    const rawLname = c.last_name || '';
    const fullName = `${rawFname} ${rawLname}`.trim();
    const displayName = fullName || 'Customer';
    const initials = `${(rawFname)[0] || ''}${(rawLname)[0] || ''}`.toUpperCase() || 'C';
    const cycleNum = c.current_cycle_number || 1;
    const ordersInCycle = c.current_cycle_orders || 0;
    const milestone = c.milestone || {};
    const tiers = milestone.tiers || [];

    const readyTier = tiers.find(t => t.isEligible && !t.isClaimed);

    return `
      <div class="customer-card-item">
        <div class="customer-card-header">
          <div class="cust-cell">
            <div class="cust-avatar">${escapeHtml(initials)}</div>
            <div class="cust-info-main">
              <strong title="${escapeHtml(displayName)}">${escapeHtml(displayName)}</strong>
              <span title="${escapeHtml(c.email || '')}">${escapeHtml(c.email || 'No email')}</span>
            </div>
          </div>
          <span class="cycle-badge">Cycle #${cycleNum}</span>
        </div>

        <div style="margin-bottom: 1.25rem;">
          <div class="stepper-header">
            <strong>Progress in Cycle</strong>
            <span style="font-weight: 700; color: #ffffff;">${ordersInCycle} / 9</span>
          </div>
          <div style="background: rgba(255,255,255,0.06); height: 8px; border-radius: 4px; overflow: hidden; margin-top: 0.4rem;">
            <div style="width: ${(ordersInCycle / 9) * 100}%; height: 100%; background: var(--brand-gradient); border-radius: 4px;"></div>
          </div>
        </div>

        <div style="display: flex; flex-direction: column; gap: 0.5rem; margin-bottom: 1.25rem;">
          ${tiers.map(t => `
            <div style="display: flex; justify-content: space-between; font-size: 0.78rem;">
              <span>Order ${t.tier}:</span>
              <span style="font-weight: 600; color: ${t.isClaimed ? '#34d399' : t.isEligible ? '#fbbf24' : '#64748b'};">
                ${escapeHtml(t.status)}
              </span>
            </div>
          `).join('')}
        </div>

        <div style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--border-color); padding-top: 1rem;">
          <div>
            <div style="font-size: 0.75rem; color: var(--text-muted);">Lifetime Spend</div>
            <strong style="font-size: 0.95rem;">$${(c.total_spent || 0).toFixed(2)}</strong>
          </div>
          <div style="display: flex; gap: 0.4rem;">
            ${readyTier && state.permissions.canClaimRewards ? `
              <button class="btn-claim-quick" data-action="claim" data-customer-id="${c.id}" data-tier="${readyTier.tier}" data-reward-title="${escapeHtml(readyTier.name)}" data-customer-name="${escapeHtml(displayName)}">
                Claim Perk
              </button>
            ` : ''}
            <button class="btn btn-secondary btn-sm" data-action="details" data-customer-id="${c.id}">
              Details
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  elements.gridViewWrapper.innerHTML = cardsHtml;
}

// ============================================================================
// CUSTOMER DETAIL DRAWER & REWARD MANAGEMENT
// ============================================================================
async function openCustomerDetail(customerId) {
  try {
    const res = await fetch(`/api/customers/${customerId}`);
    if (!res.ok) throw new Error('Customer not found');

    const data = await res.json();
    state.activeCustomer = data;

    const c = data.customer;
    const m = data.milestone;

    document.getElementById('modal-cust-name').textContent = `${c.first_name || ''} ${c.last_name || ''}`.trim() || 'Customer';
    document.getElementById('modal-cust-email').textContent = `${c.email || 'No email'} • ${c.phone || 'No phone'} • Lifetime Orders: ${c.total_orders}`;

    document.getElementById('modal-cycle-badge').textContent = `Cycle #${m.cycleNumber}`;
    document.getElementById('modal-purchases-count').textContent = `${m.currentOrders} / 9 Purchases`;

    // Reset indicator
    const resetAlert = document.getElementById('modal-cycle-reset-alert');
    if (m.currentOrders === 9) {
      resetAlert.style.display = 'block';
    } else {
      resetAlert.style.display = 'none';
    }

    // Toggle purchase simulator based on role permissions
    const simCard = document.querySelector('.purchase-simulation-card');
    if (simCard) {
      simCard.style.display = state.permissions.canAddPurchases ? 'block' : 'none';
    }

    // Render Large Stepper Track (0 to 9)
    renderModalStepper(m.currentOrders);

    // Render Reward Cards (3, 6, 9)
    renderModalRewardCards(c, m);

    // Render Order History & Redemptions
    renderModalHistory(data.orders, data.redemptions);

    openModal(elements.modalCustomerDetail);
  } catch (err) {
    showToast(`Error opening customer: ${err.message}`, 'error');
  }
}

function renderModalStepper(currentOrders) {
  const container = document.getElementById('modal-stepper-track');
  let html = '';

  for (let i = 0; i <= 9; i++) {
    const isActive = i <= currentOrders;
    let tierClass = '';
    let label = `${i}`;

    if (i === 3) { tierClass = 'tier-3'; label = 'Order 3'; }
    if (i === 6) { tierClass = 'tier-6'; label = 'Order 6'; }
    if (i === 9) { tierClass = 'tier-9'; label = 'Order 9 (Reset)'; }

    html += `
      <div class="stepper-node-wrapper">
        <div class="stepper-node ${isActive ? 'active' : ''} ${tierClass}">
          ${i === 9 && isActive ? '👑' : i}
        </div>
        <span class="stepper-node-label">${label}</span>
      </div>
    `;

    if (i < 9) {
      const isConnectorActive = i < currentOrders;
      html += `<div class="stepper-connector ${isConnectorActive ? 'active' : ''}"></div>`;
    }
  }

  container.innerHTML = html;
}

function renderModalRewardCards(customer, milestone) {
  const container = document.getElementById('modal-rewards-cards');
  const tiers = milestone.tiers || [];

  const rawFname = customer.first_name || '';
  const rawLname = customer.last_name || '';
  const fullName = `${rawFname} ${rawLname}`.trim();
  const displayName = fullName || 'Customer';

  const html = tiers.map(t => {
    let borderClass = `tier-${t.tier}-border`;
    let badgeColor = t.tier === 3 ? 'var(--bronze-color)' : t.tier === 6 ? 'var(--silver-color)' : 'var(--gold-color)';

    let buttonHtml = '';
    if (t.isClaimed) {
      if (state.permissions.canClaimRewards) {
        buttonHtml = `
          <button class="btn btn-secondary btn-sm" style="width: 100%; border-color: #10b981; color: #34d399;" data-action="modal-unclaim" data-customer-id="${customer.id}" data-tier="${t.tier}">
            ✅ Claimed (Click to Undo)
          </button>
        `;
      } else {
        buttonHtml = `
          <div style="width: 100%; text-align: center; font-size: 0.8rem; font-weight: 600; color: #34d399; padding: 0.4rem;">
            ✅ Claimed
          </div>
        `;
      }
    } else if (t.isEligible) {
      if (state.permissions.canClaimRewards) {
        buttonHtml = `
          <button class="btn btn-success btn-sm" style="width: 100%;" data-action="modal-claim" data-customer-id="${customer.id}" data-tier="${t.tier}" data-reward-title="${escapeHtml(t.name)}" data-customer-name="${escapeHtml(displayName)}">
            🎁 Claim & Fulfill Reward
          </button>
        `;
      } else {
        buttonHtml = `
          <div style="width: 100%; text-align: center; font-size: 0.8rem; font-weight: 600; color: #fbbf24; padding: 0.4rem;">
            🎁 Ready to Claim (Staff Only)
          </div>
        `;
      }
    } else {
      const needed = t.requiredOrders - milestone.currentOrders;
      buttonHtml = `
        <button class="btn btn-secondary btn-sm" style="width: 100%; opacity: 0.5; cursor: not-allowed;" disabled>
          🔒 Locked (${needed} more order${needed > 1 ? 's' : ''})
        </button>
      `;
    }

    return `
      <div class="modal-reward-card ${borderClass}">
        <div class="reward-card-header">
          <span class="reward-tier-badge" style="color: ${badgeColor};">
            Order ${t.tier}
          </span>
          <div class="reward-card-title">${escapeHtml(t.name)}</div>
        </div>
        <div class="reward-claim-action">
          ${buttonHtml}
        </div>
      </div>
    `;
  }).join('');

  container.innerHTML = html;
}

function renderModalHistory(orders = [], redemptions = []) {
  document.getElementById('modal-orders-count').textContent = orders.length;
  document.getElementById('modal-redemptions-count').textContent = redemptions.length;

  const ordersTbody = document.getElementById('modal-orders-tbody');
  if (orders.length === 0) {
    ordersTbody.innerHTML = '<tr><td colspan="5" class="table-loading">No purchase records recorded yet.</td></tr>';
  } else {
    ordersTbody.innerHTML = orders.map(o => `
      <tr>
        <td><strong>${escapeHtml(o.order_name || `#${o.id}`)}</strong></td>
        <td>${new Date(o.order_date).toLocaleDateString()}</td>
        <td>$${(o.total_price || 0).toFixed(2)}</td>
        <td><span class="cycle-badge">Cycle #${o.cycle_number}</span></td>
        <td>Order ${o.cycle_order_number} of 9</td>
      </tr>
    `).join('');
  }

  const redempTbody = document.getElementById('modal-redemptions-tbody');
  if (redemptions.length === 0) {
    redempTbody.innerHTML = '<tr><td colspan="5" class="table-loading">No rewards claimed yet.</td></tr>';
  } else {
    redempTbody.innerHTML = redemptions.map(r => `
      <tr>
        <td><strong>${escapeHtml(r.reward_name)}</strong></td>
        <td>Order ${r.tier}</td>
        <td>Cycle #${r.cycle_number}</td>
        <td>${new Date(r.redeemed_at).toLocaleDateString()}</td>
        <td>${escapeHtml(r.redeemed_by || 'Admin')} ${r.notes ? `• ${escapeHtml(r.notes)}` : ''}</td>
      </tr>
    `).join('');
  }
}

// ============================================================================
// REWARD CLAIM & SIMULATION ACTIONS
// ============================================================================
window.openClaimModal = function(customerId, tier, rewardTitle, customerName) {
  document.getElementById('claim-customer-id').value = customerId;
  document.getElementById('claim-tier-value').value = tier;
  document.getElementById('claim-tier-badge').textContent = `Order ${tier} Reward`;
  document.getElementById('claim-reward-title').textContent = rewardTitle;
  document.getElementById('claim-customer-target').textContent = `Customer: ${customerName}`;
  document.getElementById('claim-notes').value = '';
  const redeemedByInput = document.getElementById('claim-redeemed-by');
  if (redeemedByInput && state.currentUser) {
    redeemedByInput.value = `${state.currentUser.name} (${state.currentUser.role})`;
  }

  openModal(elements.modalClaimReward);
};

async function handleClaimRewardSubmit(e) {
  e.preventDefault();
  const customerId = document.getElementById('claim-customer-id').value;
  const tier = document.getElementById('claim-tier-value').value;
  const redeemedBy = document.getElementById('claim-redeemed-by').value;
  const notes = document.getElementById('claim-notes').value;

  try {
    const res = await fetchWithAuth(`/api/customers/${customerId}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier, redeemedBy, notes })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to claim reward');

    showToast(data.message, 'success');
    closeModal(elements.modalClaimReward);

    // Refresh data
    await loadDashboardData();
    const isModalOpen = elements.modalCustomerDetail && elements.modalCustomerDetail.style.display === 'flex';
    if (isModalOpen && state.activeCustomer && state.activeCustomer.customer.id == customerId) {
      openCustomerDetail(customerId);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

window.unclaimRewardConfirm = async function(customerId, tier) {
  if (!confirm(`Are you sure you want to rollback and mark the Order ${tier} reward as unclaimed?`)) {
    return;
  }

  try {
    const res = await fetchWithAuth(`/api/customers/${customerId}/unclaim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tier })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    showToast(data.message, 'info');
    await loadDashboardData();
    const isModalOpen = elements.modalCustomerDetail && elements.modalCustomerDetail.style.display === 'flex';
    if (isModalOpen && state.activeCustomer && state.activeCustomer.customer.id == customerId) {
      openCustomerDetail(customerId);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

window.quickAddPurchasePrompt = async function(customerId, customerName) {
  const priceInput = prompt(`Simulate new purchase for ${customerName}:\nEnter order amount ($):`, "85.00");
  if (!priceInput) return;

  const price = parseFloat(priceInput);
  if (isNaN(price) || price <= 0) {
    showToast('Invalid purchase amount', 'error');
    return;
  }

  try {
    const res = await fetchWithAuth(`/api/customers/${customerId}/add-purchase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ total_price: price })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    if (data.isCycleReset) {
      showToast(`🎉 Order completed! ${customerName} has reached 9 orders and rolled over to Cycle #${data.cycleNumber}!`, 'success');
    } else {
      showToast(`Order recorded for ${customerName}! (${data.cycleOrders}/9 orders in Cycle #${data.cycleNumber})`, 'success');
    }

    await loadDashboardData();
    const isModalOpen = elements.modalCustomerDetail && elements.modalCustomerDetail.style.display === 'flex';
    if (isModalOpen && state.activeCustomer && state.activeCustomer.customer.id == customerId) {
      openCustomerDetail(customerId);
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
};

async function handleQuickPurchase(e) {
  e.preventDefault();
  if (!state.activeCustomer) return;

  const price = parseFloat(document.getElementById('quick-order-price').value) || 50.0;
  const customerId = state.activeCustomer.customer.id;

  try {
    const res = await fetchWithAuth(`/api/customers/${customerId}/add-purchase`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ total_price: price })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    if (data.isCycleReset) {
      showToast(`🎉 9 Orders Completed! Rolled over to Cycle #${data.cycleNumber}!`, 'success');
    } else {
      showToast(`New purchase recorded! (${data.cycleOrders}/9 in Cycle #${data.cycleNumber})`, 'success');
    }

    await loadDashboardData();
    openCustomerDetail(customerId);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ============================================================================
// ADD CUSTOMER
// ============================================================================
async function handleAddCustomerSubmit(e) {
  e.preventDefault();
  const firstName = document.getElementById('add-first-name').value.trim();
  const lastName = document.getElementById('add-last-name').value.trim();
  const email = document.getElementById('add-email').value.trim();
  const phone = document.getElementById('add-phone').value.trim();
  const orders = parseInt(document.getElementById('add-orders').value, 10) || 0;
  const spent = parseFloat(document.getElementById('add-spent').value) || 0.0;
  const notes = document.getElementById('add-notes').value.trim();

  try {
    const res = await fetchWithAuth('/api/customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        first_name: firstName,
        last_name: lastName,
        email,
        phone,
        total_orders: orders,
        total_spent: spent,
        notes
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Failed to create customer');

    showToast(`Customer ${firstName} created successfully!`, 'success');
    closeModal(elements.modalAddCustomer);
    document.getElementById('form-add-customer').reset();
    await loadDashboardData();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// ============================================================================
// SETTINGS
// ============================================================================
function openSettingsModal() {
  loadDatabaseInfo();
  loadSyncStatus();
  openModal(elements.modalSettings);
}

async function handleSettingsSubmit(e) {
  e.preventDefault();
  const tier3 = document.getElementById('setting-tier-3').value.trim();
  const tier6 = document.getElementById('setting-tier-6').value.trim();
  const tier9 = document.getElementById('setting-tier-9').value.trim();

  const autoSyncEnabled = document.getElementById('setting-auto-sync-enabled') ? document.getElementById('setting-auto-sync-enabled').checked : true;
  const syncCron = document.getElementById('setting-sync-cron') ? document.getElementById('setting-sync-cron').value : '0 0 * * *';

  try {
    const res = await fetchWithAuth('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tier_3_reward: tier3,
        tier_6_reward: tier6,
        tier_9_reward: tier9
      })
    });

    const data = await res.json();
    if (!res.ok) throw new Error(data.error);

    // Save schedule configuration
    await fetchWithAuth('/api/sync/schedule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        cronExpression: syncCron,
        isEnabled: autoSyncEnabled
      })
    });

    showToast('Settings & Daily Sync Schedule saved successfully!', 'success');
    closeModal(elements.modalSettings);
    await loadDashboardData();
    await loadSyncStatus();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

/**
 * Poll the background Shopify sync until it finishes. Calls onProgress(fetchedCount) while
 * running. Resolves with the sync result, or rejects with the sync error.
 */
async function waitForShopifySync(onProgress) {
  for (;;) {
    await new Promise(r => setTimeout(r, 3000));
    const res = await fetchWithAuth('/api/sync/shopify/status');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Could not read sync status');
    if (data.running) {
      if (onProgress) onProgress(data.fetched || 0);
      continue;
    }
    if (data.error) throw new Error(data.error);
    return data.result || {};
  }
}

function describeShopifySyncResult(result) {
  if (result && result.message && !result.success && result.shopifyCustomersCount !== undefined && result.totalProcessed === 0) {
    return result.message;
  }
  const scanned = result && result.shopifyCustomersCount !== undefined ? result.shopifyCustomersCount : 0;
  const created = (result && result.createdCount) || 0;
  const updated = (result && result.updatedCount) || 0;
  return `Synced ${created + updated} punch-card customers (${created} new, ${updated} updated) from ${scanned} Shopify customers.`;
}

// Wire up Daily Sync trigger button and Scale Test buttons
document.addEventListener('DOMContentLoaded', () => {
  const btnTriggerSync = document.getElementById('btn-trigger-sync-now');
  if (btnTriggerSync) {
    btnTriggerSync.addEventListener('click', async () => {
      btnTriggerSync.disabled = true;
      btnTriggerSync.textContent = '⏳ Running Sync...';

      try {
        const res = await fetchWithAuth('/api/sync/auto-trigger', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Sync failed');

        const result = await waitForShopifySync(n => {
          btnTriggerSync.textContent = `⏳ Fetched ${n.toLocaleString()} customers...`;
        });
        showToast(describeShopifySyncResult(result), 'success');
        await loadSyncStatus();
        await loadDashboardData();
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        btnTriggerSync.disabled = false;
        btnTriggerSync.textContent = '⚡ Run Daily Sync Now';
      }
    });
  }

  // Scale Testing Generator Buttons
  setupScaleTestBtn('btn-generate-1000', 1000);
  setupScaleTestBtn('btn-generate-2500', 2500);
});

function setupScaleTestBtn(btnId, count) {
  const btn = document.getElementById(btnId);
  const resultBox = document.getElementById('scale-test-result');
  if (!btn) return;

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    const origText = btn.textContent;
    btn.textContent = `⏳ Generating ${count}...`;

    if (resultBox) {
      resultBox.style.display = 'block';
      resultBox.style.color = '#ffffff';
      resultBox.textContent = `Inserting ${count} customers and orders into SQLite transaction...`;
    }

    try {
      const res = await fetchWithAuth('/api/scale-test/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to generate scale data');

      if (resultBox) {
        resultBox.style.color = '#34d399';
        resultBox.textContent = `⚡ Scale Test Success: ${data.count} customers created in ${data.durationMs}ms (${data.ratePerSec} records/sec)!`;
      }

      showToast(`Scale test complete: ${data.count} customers generated in ${data.durationMs}ms!`, 'success');
      await loadDashboardData();
      await loadDatabaseInfo();
    } catch (err) {
      if (resultBox) {
        resultBox.style.color = '#f87171';
        resultBox.textContent = `❌ ${err.message}`;
      }
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = origText;
    }
  });
}

// ============================================================================
// IMPORT & INTEGRATIONS (Excel, CSV, Google Sheets, Shopify)
// ============================================================================
function initImportHandlers() {
  const dropZone = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');
  const fileInfoPreview = document.getElementById('file-info-preview');
  const previewFilename = document.getElementById('preview-filename');
  const btnSubmitFile = document.getElementById('btn-submit-file-import');

  // Drag & drop
  dropZone.addEventListener('click', () => fileInput.click());

  dropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropZone.classList.add('dragover');
  });

  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));

  dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropZone.classList.remove('dragover');
    if (e.dataTransfer.files.length > 0) {
      handleFileSelected(e.dataTransfer.files[0]);
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      handleFileSelected(fileInput.files[0]);
    }
  });

  function handleFileSelected(file) {
    state.selectedFile = file;
    previewFilename.textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
    fileInfoPreview.style.display = 'flex';
  }

  btnSubmitFile.addEventListener('click', async () => {
    if (!state.selectedFile) return;

    const formData = new FormData();
    formData.append('file', state.selectedFile);

    const statusBox = document.getElementById('import-progress-status');
    statusBox.className = 'import-status-box';
    statusBox.textContent = 'Uploading and processing file...';
    statusBox.style.display = 'block';

    try {
      const res = await fetchWithAuth('/api/import/file', {
        method: 'POST',
        body: formData
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to import file');

      statusBox.className = 'import-status-box success';
      statusBox.textContent = `✅ ${data.message}`;
      showToast('Import successful!', 'success');
      await loadDashboardData();
    } catch (err) {
      statusBox.className = 'import-status-box error';
      statusBox.textContent = `❌ ${err.message}`;
      showToast(`Import error: ${err.message}`, 'error');
    }
  });

  // Tab switching
  document.getElementById('import-tab-excel').addEventListener('click', () => switchImportTab('excel'));
  document.getElementById('import-tab-sheets').addEventListener('click', () => switchImportTab('sheets'));
  document.getElementById('import-tab-shopify').addEventListener('click', () => switchImportTab('shopify'));

  // Google Sheets form
  document.getElementById('form-sheets-sync').addEventListener('submit', async (e) => {
    e.preventDefault();
    const sheetUrl = document.getElementById('input-sheets-url').value.trim();
    const statusBox = document.getElementById('import-progress-status');
    statusBox.className = 'import-status-box';
    statusBox.textContent = 'Connecting to Google Sheets and downloading CSV data...';
    statusBox.style.display = 'block';

    try {
      const res = await fetchWithAuth('/api/import/google-sheets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sheetUrl })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to sync Google Sheet');

      statusBox.className = 'import-status-box success';
      statusBox.textContent = `✅ ${data.message}`;
      showToast('Google Sheets synchronized!', 'success');
      await loadDashboardData();
    } catch (err) {
      statusBox.className = 'import-status-box error';
      statusBox.textContent = `❌ ${err.message}`;
      showToast(`Google Sheets error: ${err.message}`, 'error');
    }
  });

  // Shopify Sync Form
  document.getElementById('form-shopify-api-sync').addEventListener('submit', async (e) => {
    e.preventDefault();
    const storeUrl = document.getElementById('input-shopify-domain').value.trim();
    const accessToken = document.getElementById('input-shopify-token').value.trim();
    const clientId = document.getElementById('input-shopify-client-id').value.trim();
    const clientSecret = document.getElementById('input-shopify-client-secret').value.trim();
    const statusBox = document.getElementById('import-progress-status');

    statusBox.className = 'import-status-box';
    statusBox.textContent = 'Connecting to Shopify Admin API...';
    statusBox.style.display = 'block';

    try {
      const res = await fetchWithAuth('/api/sync/shopify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storeUrl, accessToken, clientId, clientSecret })
      });

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Shopify sync failed');

      statusBox.textContent = '⏳ Connected. Fetching customers from Shopify (large stores can take several minutes; keep this window open)...';
      const result = await waitForShopifySync(n => {
        statusBox.textContent = `⏳ Fetched ${n.toLocaleString()} customers from Shopify so far... (keep this window open)`;
      });

      statusBox.className = 'import-status-box success';
      statusBox.textContent = `✅ ${describeShopifySyncResult(result)}`;
      showToast('Shopify sync complete!', 'success');
      await loadDashboardData();
    } catch (err) {
      statusBox.className = 'import-status-box error';
      statusBox.textContent = `❌ ${err.message}`;
      showToast(`Shopify error: ${err.message}`, 'error');
    }
  });
}

function switchImportTab(tab) {
  const tabs = ['excel', 'sheets', 'shopify'];
  tabs.forEach(t => {
    const btn = document.getElementById(`import-tab-${t}`);
    const panel = document.getElementById(`import-panel-${t}`);
    if (t === tab) {
      btn.classList.add('active');
      panel.style.display = 'block';
    } else {
      btn.classList.remove('active');
      panel.style.display = 'none';
    }
  });

  const statusBox = document.getElementById('import-progress-status');
  statusBox.style.display = 'none';
}

// ============================================================================
// TOAST NOTIFICATIONS
// ============================================================================
function showToast(message, type = 'info') {
  let container = (elements && elements.toastContainer) || document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
    if (elements) elements.toastContainer = container;
  }

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;

  const icon = type === 'success' ? '✅' : type === 'error' ? '❌' : 'ℹ️';
  toast.innerHTML = `<span style="font-size:1.2rem; flex-shrink: 0;">${icon}</span> <span>${message}</span>`;

  container.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateX(30px)';
    toast.style.transition = 'all 0.3s ease';
    setTimeout(() => {
      if (toast.parentNode) {
        toast.parentNode.removeChild(toast);
      }
    }, 350);
  }, 4500);
}
