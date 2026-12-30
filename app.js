'use strict';

/* =========================================================
   ComparaPrecios — Lógica principal (100% Vanilla JS + IndexedDB)
   Sin localStorage, sin frameworks, listo para GitHub Pages / Netlify
   ========================================================= */

const DB_NAME = 'compara_precios_db';
const DB_VERSION = 1;
const BACKUP_VERSION = 1;
const MAX_IMAGE_PX = 640;
const IMAGE_QUALITY = 0.72;
const OFF_API_BASE = 'https://world.openfoodfacts.org/api/v2/product/';
const HTML5_QRCODE_CDN = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';

const CATEGORIES = [
  { id: 'Despensa', label: 'Despensa', emoji: '🍚', cls: 'cat-despensa' },
  { id: 'Lácteos', label: 'Lácteos', emoji: '🥛', cls: 'cat-lacteos' },
  { id: 'Aseo del hogar', label: 'Aseo del hogar', emoji: '🧼', cls: 'cat-aseo' },
  { id: 'Cuidado personal', label: 'Cuidado personal', emoji: '🧴', cls: 'cat-cuidado' },
  { id: 'Bebidas', label: 'Bebidas', emoji: '🥤', cls: 'cat-bebidas' },
  { id: 'Carnes y proteínas', label: 'Carnes y proteínas', emoji: '🥚', cls: 'cat-carnes' },
  { id: 'Frutas y verduras', label: 'Frutas y verduras', emoji: '🥦', cls: 'cat-frutas' },
  { id: 'Snacks', label: 'Snacks', emoji: '🍪', cls: 'cat-snacks' },
  { id: 'Otros', label: 'Otros', emoji: '📦', cls: 'cat-otros' },
];

const CATEGORY_MAP = Object.fromEntries(CATEGORIES.map((c) => [c.id, c]));

const copFormatter = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 0,
});

function formatCOP(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return '$0';
  return copFormatter.format(Math.round(n));
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function uid(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function getCategoryInfo(categoryName) {
  return CATEGORY_MAP[categoryName] || CATEGORY_MAP['Otros'];
}

function estimateDataUrlBytes(dataUrl) {
  if (!dataUrl || !dataUrl.startsWith('data:')) return 0;
  const base64Index = dataUrl.indexOf(',');
  if (base64Index === -1) return 0;
  const b64Length = dataUrl.length - base64Index - 1;
  return Math.round((b64Length * 3) / 4);
}

function formatBytes(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function hasNutrition(nutrition) {
  if (!nutrition) return false;
  return ['serving', 'calories', 'protein', 'carbs', 'fat', 'sodium'].some(
    (k) => String(nutrition[k] || '').trim() !== ''
  );
}

/* =========================================================
   IndexedDB Layer
   ========================================================= */
let dbInstance = null;

function openDB() {
  if (dbInstance) return Promise.resolve(dbInstance);
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('stores')) {
        db.createObjectStore('stores', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('products')) {
        const prodStore = db.createObjectStore('products', { keyPath: 'id' });
        prodStore.createIndex('storeId', 'storeId', { unique: false });
        prodStore.createIndex('category', 'category', { unique: false });
        prodStore.createIndex('barcode', 'barcode', { unique: false });
      }
      if (!db.objectStoreNames.contains('cart')) {
        db.createObjectStore('cart', { keyPath: 'productId' });
      }
    };

    req.onsuccess = (event) => {
      dbInstance = event.target.result;
      dbInstance.onversionchange = () => {
        dbInstance.close();
        dbInstance = null;
      };
      resolve(dbInstance);
    };

    req.onerror = () => reject(req.error || new Error('No se pudo abrir IndexedDB'));
  });
}

function idbGetAll(storeName) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      })
  );
}

function idbGet(storeName, key) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      })
  );
}

function idbPut(storeName, value) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(value);
        tx.oncomplete = () => resolve(value);
        tx.onerror = () => reject(tx.error);
      })
  );
}

function idbDelete(storeName, key) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

function idbClear(storeName) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

function idbBulkWrite(storeName, items, clearFirst = false) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, 'readwrite');
        const os = tx.objectStore(storeName);
        if (clearFirst) os.clear();
        for (const item of items) {
          os.put(item);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      })
  );
}

/* =========================================================
   Datos iniciales (se cargan solo si la BD está vacía la 1ª vez)
   ========================================================= */
function buildSampleData() {
  const now = Date.now();
  const s1 = {
    id: 'store_don_julio',
    name: 'Tienda Don Julio',
    neighborhood: 'Chapinero · Calle 54 #12-30',
    notes: 'Buen surtido en granos y lácteos. Acepta Nequi.',
    createdAt: now,
    updatedAt: now,
  };
  const s2 = {
    id: 'store_el_ahorro',
    name: 'Supermercado El Ahorro',
    neighborhood: 'Cedritos · Cra 15 #140-20',
    notes: 'Buenos precios en aseo y paquetes familiares.',
    createdAt: now,
    updatedAt: now,
  };
  const s3 = {
    id: 'store_la_esquina',
    name: 'Minimercado La Esquina',
    neighborhood: 'Modelia · Av. 24 #75-12',
    notes: 'Abre hasta las 10 p.m. todos los días.',
    createdAt: now,
    updatedAt: now,
  };

  const products = [
    {
      id: 'prod_arroz_diana_ahorro',
      name: 'Arroz Blanco',
      brand: 'Diana',
      category: 'Despensa',
      presentation: '1 kg',
      price: 4250,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: { serving: '100 g crudo', calories: '360', protein: '7', carbs: '79', fat: '0.6', sodium: '5' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_arroz_diana_julio',
      name: 'Arroz Blanco',
      brand: 'Diana',
      category: 'Despensa',
      presentation: '1 kg',
      price: 4600,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: { serving: '100 g crudo', calories: '360', protein: '7', carbs: '79', fat: '0.6', sodium: '5' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_arroz_diana_esquina',
      name: 'Arroz Blanco',
      brand: 'Diana',
      category: 'Despensa',
      presentation: '1 kg',
      price: 4900,
      storeId: s3.id,
      barcode: '',
      image: '',
      nutrition: { serving: '100 g crudo', calories: '360', protein: '7', carbs: '79', fat: '0.6', sodium: '5' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_pasta_doria_ahorro',
      name: 'Pasta Espagueti',
      brand: 'Doria',
      category: 'Despensa',
      presentation: '500 g',
      price: 2950,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: { serving: '80 g', calories: '280', protein: '9', carbs: '57', fat: '1.2', sodium: '10' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_pasta_doria_julio',
      name: 'Pasta Espagueti',
      brand: 'Doria',
      category: 'Despensa',
      presentation: '500 g',
      price: 3300,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: { serving: '80 g', calories: '280', protein: '9', carbs: '57', fat: '1.2', sodium: '10' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_leche_colanta_julio',
      name: 'Leche Entera',
      brand: 'Colanta',
      category: 'Lácteos',
      presentation: '1 L',
      price: 4400,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: { serving: '200 ml', calories: '120', protein: '6.2', carbs: '9.4', fat: '6', sodium: '95' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_leche_colanta_esquina',
      name: 'Leche Entera',
      brand: 'Colanta',
      category: 'Lácteos',
      presentation: '1 L',
      price: 4800,
      storeId: s3.id,
      barcode: '',
      image: '',
      nutrition: { serving: '200 ml', calories: '120', protein: '6.2', carbs: '9.4', fat: '6', sodium: '95' },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_leche_alqueria_ahorro',
      name: 'Leche Deslactosada',
      brand: 'Alquería',
      category: 'Lácteos',
      presentation: '1 L',
      price: 5100,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_detergente_fab_ahorro',
      name: 'Detergente en Polvo Limón',
      brand: 'Fab',
      category: 'Aseo del hogar',
      presentation: '1 kg',
      price: 11900,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_detergente_fab_julio',
      name: 'Detergente en Polvo Limón',
      brand: 'Fab',
      category: 'Aseo del hogar',
      presentation: '1 kg',
      price: 12800,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_huevos_julio',
      name: 'Huevos AA',
      brand: 'Kikes',
      category: 'Carnes y proteínas',
      presentation: '30 unidades',
      price: 16500,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_huevos_ahorro',
      name: 'Huevos AA',
      brand: 'Kikes',
      category: 'Carnes y proteínas',
      presentation: '30 unidades',
      price: 15800,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_coca_ahorro',
      name: 'Gaseosa Original',
      brand: 'Coca-Cola',
      category: 'Bebidas',
      presentation: '1.5 L',
      price: 5900,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_banano_julio',
      name: 'Banano Criollo',
      brand: 'Sin marca',
      category: 'Frutas y verduras',
      presentation: '1 kg',
      price: 3600,
      storeId: s1.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_jabon_dove_ahorro',
      name: 'Jabón de Baño Original',
      brand: 'Dove',
      category: 'Cuidado personal',
      presentation: '90 g',
      price: 5200,
      storeId: s2.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'prod_papas_esquina',
      name: 'Papas Fritas Pollo',
      brand: 'Margarita',
      category: 'Snacks',
      presentation: '105 g',
      price: 4200,
      storeId: s3.id,
      barcode: '',
      image: '',
      nutrition: null,
      createdAt: now,
      updatedAt: now,
    },
  ];

  return { stores: [s1, s2, s3], products };
}

/* =========================================================
   Estado de la aplicación
   ========================================================= */
const state = {
  stores: [],
  products: [],
  cart: [], // [{ productId, qty, addedAt }]
  currentView: 'search',
  filters: {
    query: '',
    category: '',
    storeId: '',
    brand: '',
  },
  currentProductImage: '', // dataURL o URL temporal en el modal
  pendingImportData: null,
  deferredInstallPrompt: null,
  scanner: {
    active: false,
    mode: 'form', // 'form' | 'search'
    stream: null,
    rafId: null,
    html5Qr: null,
    lastScanTime: 0,
  },
};

/* =========================================================
   Referencias DOM
   ========================================================= */
const $ = (id) => document.getElementById(id);

const VIEW_HEADERS = {
  search: { title: 'Buscar y comparar', subtitle: 'Precios en COP · menor a mayor' },
  stores: { title: 'Tiendas locales', subtitle: 'Administra dónde compras' },
  cart: { title: 'Carrito de compras', subtitle: 'Total estimado por tienda' },
  settings: { title: 'Ajustes y respaldo', subtitle: 'Copia JSON y almacenamiento local' },
};

/* =========================================================
   Utilidades de UI (Toast & Confirmación)
   ========================================================= */
function showToast(message, type = 'default', duration = 2600) {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type !== 'default' ? type : ''}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, duration);
}

function showConfirm({ title = 'Confirmar', message, okLabel = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    const modal = $('confirmModal');
    const okBtn = $('confirmOkBtn');
    const cancelBtn = $('confirmCancelBtn');
    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    okBtn.textContent = okLabel;
    okBtn.className = danger ? 'btn btn-danger' : 'btn btn-primary';
    modal.classList.remove('hidden');

    const cleanup = (result) => {
      modal.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      resolve(result);
    };
    const onOk = () => cleanup(true);
    const onCancel = () => cleanup(false);

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
  });
}

function openModal(id) {
  $(id).classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeModal(id) {
  $(id).classList.add('hidden');
  if (id === 'scannerModal') {
    stopScanner();
  }
  const anyOpen = Array.from(document.querySelectorAll('.sheet-backdrop')).some(
    (el) => !el.classList.contains('hidden')
  );
  if (!anyOpen) {
    document.body.style.overflow = '';
  }
}

/* =========================================================
   Carga y sincronización de datos desde IndexedDB
   ========================================================= */
async function loadState() {
  const [stores, products, cart] = await Promise.all([
    idbGetAll('stores'),
    idbGetAll('products'),
    idbGetAll('cart'),
  ]);

  state.stores = stores.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  state.products = products;
  // Limpiar ítems huérfanos si algún producto fue eliminado
  const prodIds = new Set(products.map((p) => p.id));
  state.cart = cart.filter((c) => prodIds.has(c.productId) && c.qty > 0);
}

async function seedIfEmpty() {
  const seededMeta = await idbGet('meta', 'seeded');
  const existingStores = await idbGetAll('stores');
  const existingProducts = await idbGetAll('products');

  if (!seededMeta && existingStores.length === 0 && existingProducts.length === 0) {
    const sample = buildSampleData();
    await idbBulkWrite('stores', sample.stores);
    await idbBulkWrite('products', sample.products);
    await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });
    return true;
  }
  if (!seededMeta) {
    await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });
  }
  return false;
}

function getStoreById(storeId) {
  return state.stores.find((s) => s.id === storeId) || null;
}

function getProductById(productId) {
  return state.products.find((p) => p.id === productId) || null;
}

/* =========================================================
   Comparación de precios (agrupación para "Mejor precio" / "+$X")
   ========================================================= */
function getComparisonKey(product) {
  const bc = String(product.barcode || '').trim();
  if (bc) return `bc:${bc}`;
  const name = normalizeText(product.name);
  const pres = normalizeText(product.presentation);
  return `np:${name}|${pres}`;
}

function buildComparisonMap(products) {
  const groups = new Map();
  for (const p of products) {
    const key = getComparisonKey(p);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  const meta = new Map();
  for (const [, list] of groups.entries()) {
    if (list.length < 2) continue;
    const minPrice = Math.min(...list.map((p) => Number(p.price) || 0));
    for (const p of list) {
      const diff = (Number(p.price) || 0) - minPrice;
      meta.set(p.id, {
        groupSize: list.length,
        minPrice,
        diff,
        isCheapest: diff === 0,
      });
    }
  }
  return meta;
}

/* =========================================================
   Navegación y Renderizado General
   ========================================================= */
function switchView(viewName) {
  state.currentView = viewName;
  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const isActive = btn.dataset.view === viewName;
    btn.classList.toggle('active', isActive);
    if (isActive) {
      btn.setAttribute('aria-current', 'page');
    } else {
      btn.removeAttribute('aria-current');
    }
  });

  const headerInfo = VIEW_HEADERS[viewName] || VIEW_HEADERS.search;
  $('headerTitle').textContent = headerInfo.title;
  $('headerSubtitle').textContent = headerInfo.subtitle;

  const fab = $('fabBtn');
  if (viewName === 'search') {
    fab.classList.remove('hidden');
    fab.setAttribute('aria-label', 'Añadir producto');
  } else if (viewName === 'stores') {
    fab.classList.remove('hidden');
    fab.setAttribute('aria-label', 'Añadir tienda');
  } else {
    fab.classList.add('hidden');
  }

  if (viewName === 'settings') {
    renderStats();
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function renderAll() {
  renderCategoryChips();
  renderFilterOptions();
  renderProducts();
  renderStores();
  renderCart();
  renderCartBadge();
  renderStats();
}

function renderCategoryChips() {
  const container = $('categoryChips');
  const active = state.filters.category;
  const chipsHtml = [
    `<button type="button" class="chip ${active === '' ? 'active' : ''}" data-cat="">Todas</button>`,
    ...CATEGORIES.map(
      (c) =>
        `<button type="button" class="chip ${active === c.id ? 'active' : ''}" data-cat="${escapeHtml(c.id)}">${c.emoji} ${escapeHtml(c.label)}</button>`
    ),
  ];
  container.innerHTML = chipsHtml.join('');
}

function renderFilterOptions() {
  const storeSelect = $('filterStore');
  const prevStore = state.filters.storeId;
  storeSelect.innerHTML =
    `<option value="">Todas las tiendas</option>` +
    state.stores
      .map(
        (s) =>
          `<option value="${escapeHtml(s.id)}" ${prevStore === s.id ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
      )
      .join('');
  if (prevStore && !getStoreById(prevStore)) {
    state.filters.storeId = '';
    storeSelect.value = '';
  }

  const brandSelect = $('filterBrand');
  const brandsSet = new Set();
  for (const p of state.products) {
    const b = String(p.brand || '').trim();
    if (b) brandsSet.add(b);
  }
  const brands = Array.from(brandsSet).sort((a, b) => a.localeCompare(b, 'es'));
  const prevBrand = state.filters.brand;
  brandSelect.innerHTML =
    `<option value="">Todas las marcas</option>` +
    brands
      .map(
        (b) =>
          `<option value="${escapeHtml(b)}" ${prevBrand === b ? 'selected' : ''}>${escapeHtml(b)}</option>`
      )
      .join('');
  if (prevBrand && !brandsSet.has(prevBrand)) {
    state.filters.brand = '';
    brandSelect.value = '';
  }

  // Sugerencias de marca en el formulario
  $('brandSuggestions').innerHTML = brands
    .map((b) => `<option value="${escapeHtml(b)}"></option>`)
    .join('');

  const hasFilters = Boolean(
    state.filters.query || state.filters.category || state.filters.storeId || state.filters.brand
  );
  $('resetFiltersBtn').classList.toggle('hidden', !hasFilters);
  $('clearSearchBtn').classList.toggle('hidden', !state.filters.query);
}

/* =========================================================
   Render: Buscador y comparador
   ========================================================= */
function getFilteredProducts() {
  const qNorm = normalizeText(state.filters.query);
  const { category, storeId, brand } = state.filters;

  const filtered = state.products.filter((p) => {
    if (category && p.category !== category) return false;
    if (storeId && p.storeId !== storeId) return false;
    if (brand && String(p.brand || '').trim() !== brand) return false;
    if (qNorm) {
      const haystack = normalizeText(`${p.name} ${p.brand || ''} ${p.barcode || ''} ${p.presentation || ''}`);
      const tokens = qNorm.split(' ').filter(Boolean);
      if (!tokens.every((t) => haystack.includes(t))) return false;
    }
    return true;
  });

  // Ordenar SIEMPRE de menor a mayor precio
  return filtered.sort((a, b) => {
    const diff = (Number(a.price) || 0) - (Number(b.price) || 0);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, 'es');
  });
}

function renderProducts() {
  const list = $('productList');
  const metaEl = $('resultsMeta');
  const results = getFilteredProducts();
  const comparisonMap = buildComparisonMap(state.products);
  const cartMap = new Map(state.cart.map((c) => [c.productId, c.qty]));

  if (state.products.length === 0) {
    metaEl.textContent = '';
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🛒</div>
        <h3 class="empty-title">Aún no hay productos</h3>
        <p class="empty-text">${
          state.stores.length === 0
            ? 'Primero crea una tienda y luego añade tus productos para comparar precios.'
            : 'Toca el botón + para registrar tu primer producto y empezar a comparar.'
        }</p>
        <button type="button" class="btn btn-primary btn-sm" id="emptyAddBtn">
          ${state.stores.length === 0 ? 'Crear tienda' : 'Añadir producto'}
        </button>
      </div>
    `;
    const btn = $('emptyAddBtn');
    if (btn) {
      btn.addEventListener('click', () => {
        if (state.stores.length === 0) openStoreModal();
        else openProductModal();
      });
    }
    return;
  }

  if (results.length === 0) {
    metaEl.textContent = '0 resultados';
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🔍</div>
        <h3 class="empty-title">Sin coincidencias</h3>
        <p class="empty-text">Prueba con otra palabra, marca o quita los filtros activos.</p>
        <button type="button" class="btn btn-secondary btn-sm" id="emptyResetBtn">Limpiar filtros</button>
      </div>
    `;
    const btn = $('emptyResetBtn');
    if (btn) btn.addEventListener('click', resetFilters);
    return;
  }

  metaEl.innerHTML = `<span><strong>${results.length}</strong> ${results.length === 1 ? 'opción' : 'opciones'} · menor a mayor precio</span>`;

  list.innerHTML = results
    .map((p) => {
      const store = getStoreById(p.storeId);
      const cat = getCategoryInfo(p.category);
      const comp = comparisonMap.get(p.id);
      const qtyInCart = cartMap.get(p.id) || 0;

      const thumbHtml = p.image
        ? `<img src="${escapeHtml(p.image)}" alt="" loading="lazy">`
        : `<span aria-hidden="true">${cat.emoji}</span>`;

      let badgePriceHtml = '';
      if (comp) {
        if (comp.isCheapest) {
          badgePriceHtml = `<span class="price-best">Más barato</span>`;
        } else {
          badgePriceHtml = `<span class="price-diff">+${escapeHtml(formatCOP(comp.diff))}</span>`;
        }
      }

      const brandPresParts = [];
      if (p.brand) brandPresParts.push(`<strong>${escapeHtml(p.brand)}</strong>`);
      if (p.presentation) brandPresParts.push(escapeHtml(p.presentation));
      const metaText = brandPresParts.join(' · ') || 'Sin marca ni presentación';

      return `
        <article class="product-card ${comp && comp.isCheapest ? 'is-cheapest' : ''}" data-product-id="${escapeHtml(p.id)}">
          <div class="product-thumb">${thumbHtml}</div>
          <div class="product-body">
            <div class="product-top">
              <h3 class="product-name">${escapeHtml(p.name)}</h3>
              <div class="price-col">
                <div class="product-price">${escapeHtml(formatCOP(p.price))}</div>
                ${badgePriceHtml}
              </div>
            </div>
            <div class="product-meta">${metaText}</div>
            <div class="product-footer">
              <div class="badges-row">
                <span class="store-pill" title="${escapeHtml(store ? store.name : 'Tienda eliminada')}">🏪 ${escapeHtml(store ? store.name : 'Sin tienda')}</span>
                <span class="cat-pill ${cat.cls}">${escapeHtml(cat.label)}</span>
              </div>
              <button
                type="button"
                class="add-cart-btn ${qtyInCart > 0 ? 'in-cart' : ''}"
                data-add-cart="${escapeHtml(p.id)}"
                aria-label="Añadir ${escapeHtml(p.name)} al carrito"
              >
                ${qtyInCart > 0 ? `✓ ${qtyInCart}` : '+ Carrito'}
              </button>
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function resetFilters() {
  state.filters.query = '';
  state.filters.category = '';
  state.filters.storeId = '';
  state.filters.brand = '';
  $('searchInput').value = '';
  renderCategoryChips();
  renderFilterOptions();
  renderProducts();
}

/* =========================================================
   Render: Tiendas
   ========================================================= */
function renderStores() {
  const list = $('storeList');
  if (state.stores.length === 0) {
    list.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🏪</div>
        <h3 class="empty-title">Sin tiendas registradas</h3>
        <p class="empty-text">Agrega tus tiendas locales favoritas para empezar a registrar precios.</p>
        <button type="button" class="btn btn-primary btn-sm" id="emptyStoreBtn">Crear primera tienda</button>
      </div>
    `;
    const btn = $('emptyStoreBtn');
    if (btn) btn.addEventListener('click', () => openStoreModal());
    return;
  }

  const counts = new Map();
  for (const p of state.products) {
    counts.set(p.storeId, (counts.get(p.storeId) || 0) + 1);
  }

  list.innerHTML = state.stores
    .map((s) => {
      const count = counts.get(s.id) || 0;
      return `
        <article class="store-card" data-store-id="${escapeHtml(s.id)}">
          <div class="store-card-top">
            <div>
              <h3 class="store-name">${escapeHtml(s.name)}</h3>
              ${s.neighborhood ? `<p class="store-detail">📍 ${escapeHtml(s.neighborhood)}</p>` : ''}
            </div>
            <span class="store-count-pill">${count} ${count === 1 ? 'prod.' : 'prods.'}</span>
          </div>
          ${s.notes ? `<p class="store-notes">${escapeHtml(s.notes)}</p>` : ''}
          <div class="store-actions">
            <button type="button" class="btn btn-secondary btn-sm" data-view-store="${escapeHtml(s.id)}">Ver precios</button>
            <button type="button" class="btn btn-outline btn-sm" data-add-prod-store="${escapeHtml(s.id)}">+ Producto</button>
            <button type="button" class="btn btn-outline btn-sm" data-edit-store="${escapeHtml(s.id)}">Editar</button>
            <button type="button" class="btn btn-danger-outline btn-sm" data-delete-store="${escapeHtml(s.id)}">Eliminar</button>
          </div>
        </article>
      `;
    })
    .join('');
}

/* =========================================================
   Render: Carrito
   ========================================================= */
function renderCartBadge() {
  const totalQty = state.cart.reduce((sum, item) => sum + item.qty, 0);
  const badge = $('cartBadge');
  badge.textContent = totalQty > 99 ? '99+' : String(totalQty);
  badge.classList.toggle('hidden', totalQty === 0);
}

function renderCart() {
  const container = $('cartContainer');
  if (state.cart.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">🧺</div>
        <h3 class="empty-title">Tu carrito está vacío</h3>
        <p class="empty-text">Añade productos desde el buscador para estimar el total general y el gasto por tienda.</p>
        <button type="button" class="btn btn-primary btn-sm" id="goSearchFromCartBtn">Ir a buscar</button>
      </div>
    `;
    const btn = $('goSearchFromCartBtn');
    if (btn) btn.addEventListener('click', () => switchView('search'));
    return;
  }

  const groups = new Map();
  let grandTotal = 0;
  let totalItems = 0;

  for (const item of state.cart) {
    const product = getProductById(item.productId);
    if (!product) continue;
    const store = getStoreById(product.storeId);
    const storeKey = store ? store.id : '_sin_tienda';
    const storeName = store ? store.name : 'Sin tienda asignada';
    if (!groups.has(storeKey)) {
      groups.set(storeKey, {
        storeName,
        neighborhood: store ? store.neighborhood : '',
        subtotal: 0,
        items: [],
      });
    }
    const g = groups.get(storeKey);
    const lineTotal = (Number(product.price) || 0) * item.qty;
    g.subtotal += lineTotal;
    g.items.push({ product, qty: item.qty, lineTotal });
    grandTotal += lineTotal;
    totalItems += item.qty;
  }

  const storeGroups = Array.from(groups.values()).sort((a, b) =>
    a.storeName.localeCompare(b.storeName, 'es')
  );

  const summaryHtml = `
    <div class="cart-summary-card">
      <div class="cart-summary-label">Total estimado (${totalItems} ${totalItems === 1 ? 'unidad' : 'unidades'})</div>
      <div class="cart-summary-total">${escapeHtml(formatCOP(grandTotal))}</div>
      <div class="cart-summary-sub">Distribuido en ${storeGroups.length} ${storeGroups.length === 1 ? 'tienda' : 'tiendas'}</div>
      <div class="cart-summary-actions">
        <button type="button" class="btn-on-dark" id="shareCartBtn">Copiar / compartir lista</button>
        <button type="button" class="btn-on-dark" id="clearCartBtn">Vaciar carrito</button>
      </div>
    </div>
  `;

  const groupsHtml = storeGroups
    .map(
      (g) => `
      <section class="cart-group">
        <div class="cart-group-header">
          <div>
            <h3 class="cart-group-title">🏪 ${escapeHtml(g.storeName)}</h3>
            ${g.neighborhood ? `<div class="cart-item-meta">${escapeHtml(g.neighborhood)}</div>` : ''}
          </div>
          <span class="cart-group-subtotal">${escapeHtml(formatCOP(g.subtotal))}</span>
        </div>
        ${g.items
          .map(
            ({ product, qty, lineTotal }) => `
            <div class="cart-item">
              <div class="cart-item-info">
                <p class="cart-item-name">${escapeHtml(product.name)}</p>
                <div class="cart-item-meta">
                  ${product.brand ? `${escapeHtml(product.brand)} · ` : ''}${product.presentation ? `${escapeHtml(product.presentation)} · ` : ''}${escapeHtml(formatCOP(product.price))} c/u
                </div>
              </div>
              <div class="cart-item-right">
                <span class="cart-item-subtotal">${escapeHtml(formatCOP(lineTotal))}</span>
                <div class="qty-control">
                  <button type="button" class="qty-btn ${qty === 1 ? 'remove' : ''}" data-cart-dec="${escapeHtml(product.id)}" aria-label="${qty === 1 ? 'Eliminar' : 'Disminuir cantidad'}">${qty === 1 ? '🗑' : '−'}</button>
                  <span class="qty-val">${qty}</span>
                  <button type="button" class="qty-btn" data-cart-inc="${escapeHtml(product.id)}" aria-label="Aumentar cantidad">+</button>
                </div>
              </div>
            </div>
          `
          )
          .join('')}
      </section>
    `
    )
    .join('');

  container.innerHTML = summaryHtml + groupsHtml;

  $('shareCartBtn').addEventListener('click', () => shareCartList(storeGroups, grandTotal));
  $('clearCartBtn').addEventListener('click', async () => {
    const ok = await showConfirm({
      title: 'Vaciar carrito',
      message: '¿Seguro que quieres quitar todos los productos del carrito?',
      okLabel: 'Vaciar',
      danger: true,
    });
    if (!ok) return;
    await idbClear('cart');
    state.cart = [];
    renderCart();
    renderCartBadge();
    renderProducts();
    showToast('Carrito vaciado');
  });
}

async function shareCartList(storeGroups, grandTotal) {
  const lines = ['Lista de compras (ComparaPrecios):', ''];
  for (const g of storeGroups) {
    lines.push(`🏪 ${g.storeName} — ${formatCOP(g.subtotal)}`);
    for (const { product, qty, lineTotal } of g.items) {
      const extra = [product.brand, product.presentation].filter(Boolean).join(' ');
      lines.push(`  • ${qty}x ${product.name}${extra ? ` (${extra})` : ''} — ${formatCOP(lineTotal)}`);
    }
    lines.push('');
  }
  lines.push(`Total estimado: ${formatCOP(grandTotal)}`);
  const text = lines.join('\n');

  if (navigator.share) {
    try {
      await navigator.share({ title: 'Lista de compras', text });
      return;
    } catch {
      // Si el usuario cancela o falla, intentamos copiar
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast('Lista copiada al portapapeles', 'success');
  } catch {
    showToast('No se pudo copiar la lista', 'error');
  }
}

async function addToCart(productId) {
  const existing = state.cart.find((c) => c.productId === productId);
  const updated = existing
    ? { ...existing, qty: existing.qty + 1 }
    : { productId, qty: 1, addedAt: Date.now() };
  await idbPut('cart', updated);
  if (existing) {
    existing.qty = updated.qty;
  } else {
    state.cart.push(updated);
  }
  renderCartBadge();
  renderProducts();
  renderCart();
  const prod = getProductById(productId);
  showToast(`Añadido: ${prod ? prod.name : 'Producto'} (${updated.qty})`, 'success', 1700);
}

async function updateCartQty(productId, delta) {
  const existing = state.cart.find((c) => c.productId === productId);
  if (!existing) return;
  const nextQty = existing.qty + delta;
  if (nextQty <= 0) {
    await idbDelete('cart', productId);
    state.cart = state.cart.filter((c) => c.productId !== productId);
  } else {
    existing.qty = nextQty;
    await idbPut('cart', existing);
  }
  renderCartBadge();
  renderProducts();
  renderCart();
}

/* =========================================================
   Render: Estadísticas en Ajustes
   ========================================================= */
function renderStats() {
  const imagesCount = state.products.filter((p) => Boolean(p.image)).length;
  let bytes = 0;
  try {
    const payload = JSON.stringify({
      stores: state.stores,
      products: state.products,
      cart: state.cart,
    });
    bytes = new Blob([payload]).size;
  } catch {
    bytes = 0;
  }
  $('statStores').textContent = String(state.stores.length);
  $('statProducts').textContent = String(state.products.length);
  $('statImages').textContent = String(imagesCount);
  $('statSize').textContent = formatBytes(bytes);
}

/* =========================================================
   CRUD Tiendas
   ========================================================= */
function openStoreModal(store = null) {
  $('storeModalTitle').textContent = store ? 'Editar tienda' : 'Nueva tienda';
  $('storeId').value = store ? store.id : '';
  $('storeName').value = store ? store.name : '';
  $('storeNeighborhood').value = store ? store.neighborhood || '' : '';
  $('storeNotes').value = store ? store.notes || '' : '';
  openModal('storeModal');
  setTimeout(() => $('storeName').focus(), 180);
}

async function handleStoreSubmit(e) {
  e.preventDefault();
  const id = $('storeId').value.trim();
  const name = $('storeName').value.trim();
  const neighborhood = $('storeNeighborhood').value.trim();
  const notes = $('storeNotes').value.trim();

  if (!name) {
    showToast('Escribe el nombre de la tienda', 'error');
    $('storeName').focus();
    return;
  }

  const now = Date.now();
  const existing = id ? getStoreById(id) : null;
  const record = {
    id: existing ? existing.id : uid('store'),
    name,
    neighborhood,
    notes,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };

  await idbPut('stores', record);
  await loadState();
  closeModal('storeModal');
  renderAll();
  showToast(existing ? 'Tienda actualizada' : 'Tienda creada', 'success');
}

async function deleteStore(storeId) {
  const store = getStoreById(storeId);
  if (!store) return;
  const linkedProducts = state.products.filter((p) => p.storeId === storeId);
  const msg =
    linkedProducts.length > 0
      ? `“${store.name}” tiene ${linkedProducts.length} ${linkedProducts.length === 1 ? 'producto asociado' : 'productos asociados'}. Si la eliminas, también se borrarán esos productos y se quitarán del carrito.`
      : `¿Seguro que deseas eliminar “${store.name}”?`;

  const ok = await showConfirm({
    title: 'Eliminar tienda',
    message: msg,
    okLabel: 'Eliminar',
    danger: true,
  });
  if (!ok) return;

  await idbDelete('stores', storeId);
  for (const p of linkedProducts) {
    await idbDelete('products', p.id);
    await idbDelete('cart', p.id);
  }
  await loadState();
  renderAll();
  showToast('Tienda eliminada');
}

/* =========================================================
   CRUD Productos
   ========================================================= */
function populateProductFormSelects(selectedCategory = 'Despensa', selectedStoreId = '') {
  $('prodCategory').innerHTML = CATEGORIES.map(
    (c) =>
      `<option value="${escapeHtml(c.id)}" ${c.id === selectedCategory ? 'selected' : ''}>${c.emoji} ${escapeHtml(c.label)}</option>`
  ).join('');

  $('prodStore').innerHTML = state.stores
    .map(
      (s) =>
        `<option value="${escapeHtml(s.id)}" ${s.id === selectedStoreId ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
    )
    .join('');
}

function setProductImagePreview(dataUrl, metaText = '') {
  state.currentProductImage = dataUrl || '';
  const wrap = $('prodImagePreviewWrap');
  const img = $('prodImagePreview');
  const meta = $('imageMeta');
  if (dataUrl) {
    img.src = dataUrl;
    wrap.classList.remove('hidden');
    if (metaText) {
      meta.textContent = metaText;
    } else if (dataUrl.startsWith('data:')) {
      meta.textContent = `Foto comprimida · ${formatBytes(estimateDataUrlBytes(dataUrl))}`;
    } else {
      meta.textContent = 'Imagen externa (Open Food Facts)';
    }
  } else {
    img.src = '';
    wrap.classList.add('hidden');
    meta.textContent = '';
  }
}

function setOffFeedback(message, type = 'info') {
  const el = $('offFeedback');
  if (!message) {
    el.textContent = '';
    el.className = 'field-feedback hidden';
    return;
  }
  el.textContent = message;
  el.className = `field-feedback ${type === 'error' ? 'error' : type === 'warn' ? 'warn' : ''}`;
}

function openProductModal(options = {}) {
  if (state.stores.length === 0) {
    showToast('Primero crea al menos una tienda', 'error');
    openStoreModal();
    return;
  }

  const { product = null, prefill = null, duplicateFrom = null } = options;
  const source = product || duplicateFrom || prefill || {};
  const isEdit = Boolean(product);

  $('productModalTitle').textContent = isEdit
    ? 'Editar producto'
    : duplicateFrom
      ? 'Copiar producto a otra tienda'
      : 'Nuevo producto';

  $('prodId').value = isEdit ? product.id : '';
  $('prodBarcode').value = source.barcode || '';
  $('prodName').value = source.name || '';
  $('prodBrand').value = source.brand || '';
  $('prodPresentation').value = source.presentation || '';
  $('prodPrice').value = duplicateFrom ? '' : source.price ? String(source.price) : '';
  $('pricePreview').textContent =
    !duplicateFrom && source.price ? formatCOP(source.price) : '';

  const defaultStoreId =
    (isEdit && product.storeId) ||
    (prefill && prefill.storeId) ||
    (duplicateFrom
      ? (state.stores.find((s) => s.id !== duplicateFrom.storeId) || state.stores[0]).id
      : state.filters.storeId || state.stores[0].id);

  populateProductFormSelects(source.category || 'Despensa', defaultStoreId);
  setProductImagePreview(source.image || '');
  setOffFeedback('');

  const nut = source.nutrition || {};
  $('nutServing').value = nut.serving || '';
  $('nutCalories').value = nut.calories || '';
  $('nutProtein').value = nut.protein || '';
  $('nutCarbs').value = nut.carbs || '';
  $('nutFat').value = nut.fat || '';
  $('nutSodium').value = nut.sodium || '';
  $('nutritionDetails').open = hasNutrition(nut);

  $('prodCameraInput').value = '';
  $('prodGalleryInput').value = '';

  openModal('productModal');
  if (duplicateFrom) {
    setTimeout(() => $('prodPrice').focus(), 180);
  }
}

async function handleProductSubmit(e) {
  e.preventDefault();
  const id = $('prodId').value.trim();
  const name = $('prodName').value.trim();
  const brand = $('prodBrand').value.trim();
  const presentation = $('prodPresentation').value.trim();
  const priceRaw = $('prodPrice').value;
  const price = Math.round(Number(priceRaw));
  const category = $('prodCategory').value;
  const storeId = $('prodStore').value;
  const barcode = $('prodBarcode').value.trim();

  if (!name) {
    showToast('Escribe el nombre del producto', 'error');
    $('prodName').focus();
    return;
  }
  if (!Number.isFinite(price) || price <= 0) {
    showToast('Ingresa un precio válido en COP', 'error');
    $('prodPrice').focus();
    return;
  }
  if (!storeId) {
    showToast('Selecciona una tienda', 'error');
    return;
  }

  const nutrition = {
    serving: $('nutServing').value.trim(),
    calories: $('nutCalories').value.trim(),
    protein: $('nutProtein').value.trim(),
    carbs: $('nutCarbs').value.trim(),
    fat: $('nutFat').value.trim(),
    sodium: $('nutSodium').value.trim(),
  };

  const existing = id ? getProductById(id) : null;
  const now = Date.now();
  const record = {
    id: existing ? existing.id : uid('prod'),
    name,
    brand,
    category: CATEGORY_MAP[category] ? category : 'Otros',
    presentation,
    price,
    storeId,
    barcode,
    image: state.currentProductImage || '',
    nutrition: hasNutrition(nutrition) ? nutrition : null,
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now,
  };

  await idbPut('products', record);
  await loadState();
  closeModal('productModal');
  renderAll();
  showToast(existing ? 'Producto actualizado' : 'Producto guardado', 'success');
}

async function deleteProduct(productId) {
  const prod = getProductById(productId);
  if (!prod) return;
  const ok = await showConfirm({
    title: 'Eliminar producto',
    message: `¿Eliminar “${prod.name}” (${formatCOP(prod.price)})?`,
    okLabel: 'Eliminar',
    danger: true,
  });
  if (!ok) return;
  await idbDelete('products', productId);
  await idbDelete('cart', productId);
  await loadState();
  closeModal('detailModal');
  renderAll();
  showToast('Producto eliminado');
}

/* =========================================================
   Modal de detalle del producto
   ========================================================= */
function openProductDetail(productId) {
  const prod = getProductById(productId);
  if (!prod) return;
  const store = getStoreById(prod.storeId);
  const cat = getCategoryInfo(prod.category);

  // Buscar opciones equivalentes en otras tiendas
  const key = getComparisonKey(prod);
  const equivalents = state.products
    .filter((p) => getComparisonKey(p) === key)
    .sort((a, b) => (Number(a.price) || 0) - (Number(b.price) || 0));

  const heroImg = prod.image
    ? `<img src="${escapeHtml(prod.image)}" alt="${escapeHtml(prod.name)}">`
    : `<span aria-hidden="true">${cat.emoji}</span>`;

  let compareHtml = '';
  if (equivalents.length > 1) {
    compareHtml = `
      <div class="detail-section">
        <h3 class="detail-section-title">Comparación entre tiendas (${equivalents.length})</h3>
        ${equivalents
          .map((eq) => {
            const st = getStoreById(eq.storeId);
            const isCurrent = eq.id === prod.id;
            return `
              <div class="compare-mini-row">
                <span>${isCurrent ? '👉 ' : ''}<strong>${escapeHtml(st ? st.name : 'Sin tienda')}</strong>${eq.brand ? ` · ${escapeHtml(eq.brand)}` : ''}</span>
                <span class="compare-mini-price">${escapeHtml(formatCOP(eq.price))}</span>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  let nutritionHtml = '';
  if (hasNutrition(prod.nutrition)) {
    const n = prod.nutrition;
    const rows = [
      ['Porción / base', n.serving],
      ['Calorías', n.calories ? `${n.calories} kcal` : ''],
      ['Proteína', n.protein ? `${n.protein} g` : ''],
      ['Carbohidratos', n.carbs ? `${n.carbs} g` : ''],
      ['Grasas', n.fat ? `${n.fat} g` : ''],
      ['Sodio', n.sodium ? `${n.sodium} mg` : ''],
    ].filter(([, v]) => String(v || '').trim() !== '');

    nutritionHtml = `
      <div class="detail-section">
        <h3 class="detail-section-title">Información nutricional</h3>
        ${rows
          .map(
            ([label, val]) =>
              `<div class="detail-kv"><span>${escapeHtml(label)}</span><span>${escapeHtml(val)}</span></div>`
          )
          .join('')}
      </div>
    `;
  }

  $('detailTitle').textContent = prod.category;
  $('detailBody').innerHTML = `
    <div class="detail-hero">
      <div class="detail-img">${heroImg}</div>
      <div class="detail-main">
        <h3 class="detail-name">${escapeHtml(prod.name)}</h3>
        <p class="detail-brand">${escapeHtml([prod.brand, prod.presentation].filter(Boolean).join(' · ') || 'Sin marca')}</p>
        <div class="detail-price">${escapeHtml(formatCOP(prod.price))}</div>
      </div>
    </div>

    <div class="detail-section">
      <h3 class="detail-section-title">Datos generales</h3>
      <div class="detail-kv"><span>Tienda</span><span>${escapeHtml(store ? store.name : 'Sin tienda')}</span></div>
      ${store && store.neighborhood ? `<div class="detail-kv"><span>Ubicación</span><span>${escapeHtml(store.neighborhood)}</span></div>` : ''}
      <div class="detail-kv"><span>Categoría</span><span><span class="cat-pill ${cat.cls}">${cat.emoji} ${escapeHtml(cat.label)}</span></span></div>
      ${prod.barcode ? `<div class="detail-kv"><span>Código de barras</span><span>${escapeHtml(prod.barcode)}</span></div>` : ''}
    </div>

    ${compareHtml}
    ${nutritionHtml}

    <div class="detail-actions">
      <button type="button" class="btn btn-primary span-2" id="detailAddCartBtn">+ Añadir al carrito</button>
      <button type="button" class="btn btn-secondary" id="detailDuplicateBtn">Copiar a otra tienda</button>
      <button type="button" class="btn btn-outline" id="detailEditBtn">Editar</button>
      <button type="button" class="btn btn-danger-outline span-2" id="detailDeleteBtn">Eliminar producto</button>
    </div>
  `;

  $('detailAddCartBtn').addEventListener('click', () => addToCart(prod.id));
  $('detailEditBtn').addEventListener('click', () => {
    closeModal('detailModal');
    openProductModal({ product: prod });
  });
  $('detailDuplicateBtn').addEventListener('click', () => {
    closeModal('detailModal');
    openProductModal({ duplicateFrom: prod });
  });
  $('detailDeleteBtn').addEventListener('click', () => deleteProduct(prod.id));

  openModal('detailModal');
}

/* =========================================================
   Compresión de imágenes (Canvas -> WebP / JPEG)
   ========================================================= */
function compressBlobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > MAX_IMAGE_PX || height > MAX_IMAGE_PX) {
          if (width >= height) {
            height = Math.round((height * MAX_IMAGE_PX) / width);
            width = MAX_IMAGE_PX;
          } else {
            width = Math.round((width * MAX_IMAGE_PX) / height);
            height = MAX_IMAGE_PX;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        let dataUrl = canvas.toDataURL('image/webp', IMAGE_QUALITY);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
        }
        resolve(dataUrl);
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('No se pudo cargar la imagen'));
    };
    img.src = url;
  });
}

async function handleImageInputChange(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const compressed = await compressBlobToDataUrl(file);
    setProductImagePreview(compressed);
    showToast(`Foto comprimida (${formatBytes(estimateDataUrlBytes(compressed))})`, 'success', 1800);
  } catch {
    showToast('No se pudo procesar la imagen', 'error');
  }
}

async function fetchAndCompressRemoteImage(url) {
  if (!url) return '';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const res = await fetch(url, { mode: 'cors', signal: controller.signal });
    if (!res.ok) return '';
    const blob = await res.blob();
    return await compressBlobToDataUrl(blob);
  } catch {
    // Si CORS impide comprimirla, devolvemos vacío para no romper modo offline
    return '';
  } finally {
    clearTimeout(timer);
  }
}

/* =========================================================
   Open Food Facts API
   ========================================================= */
function mapOffCategory(product) {
  const raw = `${(product.categories_tags || []).join(' ')} ${product.categories || ''}`.toLowerCase();
  if (/milk|dairy|yogurt|cheese|queso|leche|mantequilla|crema/.test(raw)) return 'Lácteos';
  if (/beverage|drink|soda|juice|water|tea|coffee|bebida|gaseosa|jugo|agua|cafe/.test(raw)) return 'Bebidas';
  if (/meat|fish|poultry|egg|seafood|chicken|beef|pork|carne|pollo|pescado|atun|huevo/.test(raw)) return 'Carnes y proteínas';
  if (/fruit|vegetable|produce|fruta|verdura|banano|tomate|cebolla/.test(raw)) return 'Frutas y verduras';
  if (/snack|chip|cookie|chocolate|candy|cracker|galleta|papa|dulce/.test(raw)) return 'Snacks';
  if (/detergent|cleaning|dish|bleach|detergente|limpieza|aseo|lavaloza/.test(raw)) return 'Aseo del hogar';
  if (/shampoo|soap|toothpaste|cosmetic|hygiene|jabon|champu|crema dental/.test(raw)) return 'Cuidado personal';
  if (/pasta|rice|grain|flour|oil|sugar|salt|canned|arroz|aceite|harina|azucar|sal|frijol/.test(raw)) return 'Despensa';
  return 'Otros';
}

function roundClean(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return '';
  return String(Math.round(n * 10) / 10);
}

async function lookupOpenFoodFacts(barcode) {
  const code = String(barcode || '').replace(/\s+/g, '').trim();
  if (!code) {
    setOffFeedback('Escribe o escanea primero un código de barras.', 'warn');
    return;
  }
  if (!navigator.onLine) {
    setOffFeedback('Estás sin conexión. Puedes llenar los datos manualmente sin problema.', 'warn');
    return;
  }

  const btn = $('lookupOffBtn');
  const prevText = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Buscando en Open Food Facts...';
  setOffFeedback('Consultando información del producto...');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(`${OFF_API_BASE}${encodeURIComponent(code)}.json`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      setOffFeedback('No se pudo consultar Open Food Facts. Continúa manualmente.', 'warn');
      return;
    }
    const data = await res.json();
    if (data.status !== 1 || !data.product) {
      setOffFeedback('Producto no encontrado en Open Food Facts. Puedes registrarlo manualmente.', 'warn');
      return;
    }

    const p = data.product;
    const foundName = (p.product_name_es || p.product_name || p.generic_name_es || p.generic_name || '').trim();
    const foundBrand = (p.brands || '').split(',')[0].trim();
    const foundQty = (p.quantity || '').trim();
    const mappedCat = mapOffCategory(p);

    if (foundName) $('prodName').value = foundName;
    if (foundBrand) $('prodBrand').value = foundBrand;
    if (foundQty) $('prodPresentation').value = foundQty;
    $('prodCategory').value = mappedCat;

    // Nutrición (Open Food Facts entrega sodio en gramos -> convertir a mg)
    const nut = p.nutriments || {};
    const servingBase = p.serving_size ? `100 g/ml (porción: ${p.serving_size})` : '100 g/ml';
    const kcal = nut['energy-kcal_100g'] ?? nut['energy-kcal'] ?? '';
    const protein = nut.proteins_100g ?? '';
    const carbs = nut.carbohydrates_100g ?? '';
    const fat = nut.fat_100g ?? '';
    const sodiumG = nut.sodium_100g;
    const sodiumMg = Number.isFinite(Number(sodiumG)) ? String(Math.round(Number(sodiumG) * 1000)) : '';

    if (kcal !== '' || protein !== '' || carbs !== '' || fat !== '' || sodiumMg !== '') {
      $('nutServing').value = servingBase;
      $('nutCalories').value = kcal !== '' ? roundClean(kcal) : '';
      $('nutProtein').value = protein !== '' ? roundClean(protein) : '';
      $('nutCarbs').value = carbs !== '' ? roundClean(carbs) : '';
      $('nutFat').value = fat !== '' ? roundClean(fat) : '';
      $('nutSodium').value = sodiumMg;
      $('nutritionDetails').open = true;
    }

    // Imagen
    const remoteImg = p.image_front_small_url || p.image_front_url || '';
    if (remoteImg) {
      const compressed = await fetchAndCompressRemoteImage(remoteImg);
      if (compressed) {
        setProductImagePreview(compressed);
      }
    }

    setOffFeedback('Datos completados desde Open Food Facts. Revisa el precio y la tienda antes de guardar.');
    showToast('Información autocompletada', 'success');
  } catch (err) {
    if (err && err.name === 'AbortError') {
      setOffFeedback('La consulta tardó demasiado. Continúa con el registro manual.', 'warn');
    } else {
      setOffFeedback('Sin respuesta de Open Food Facts. Continúa manualmente.', 'warn');
    }
  } finally {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = prevText;
  }
}

/* =========================================================
   Escáner de código de barras (BarcodeDetector + fallback CDN)
   ========================================================= */
function loadExternalScript(src) {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
      resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('No se pudo cargar la librería de escaneo'));
    document.head.appendChild(script);
  });
}

async function openScanner(mode = 'form') {
  state.scanner.mode = mode;
  state.scanner.active = true;
  $('manualBarcodeInput').value = '';
  $('scannerStatus').textContent = 'Preparando cámara...';
  $('scannerVideo').classList.remove('hidden');
  $('scannerFallbackContainer').classList.add('hidden');
  $('scannerFallbackContainer').innerHTML = '';

  openModal('scannerModal');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    $('scannerStatus').textContent = 'Tu navegador no permite acceso a la cámara. Ingresa el código abajo.';
    return;
  }

  // Estrategia 1: BarcodeDetector nativo (rápido y funciona sin internet)
  if ('BarcodeDetector' in window) {
    try {
      const supported = await BarcodeDetector.getSupportedFormats();
      const desired = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39'];
      const formats = desired.filter((f) => supported.includes(f));
      if (formats.length > 0) {
        const detector = new BarcodeDetector({ formats });
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!state.scanner.active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        state.scanner.stream = stream;
        const video = $('scannerVideo');
        video.srcObject = stream;
        await video.play();
        $('scannerStatus').textContent = 'Apunta al código de barras...';

        const scanLoop = async () => {
          if (!state.scanner.active) return;
          const now = Date.now();
          if (video.readyState >= 2 && now - state.scanner.lastScanTime > 180) {
            state.scanner.lastScanTime = now;
            try {
              const codes = await detector.detect(video);
              if (codes && codes.length > 0 && codes[0].rawValue) {
                handleBarcodeDetected(codes[0].rawValue);
                return;
              }
            } catch {
              // Ignorar frame puntual
            }
          }
          state.scanner.rafId = requestAnimationFrame(scanLoop);
        };
        state.scanner.rafId = requestAnimationFrame(scanLoop);
        return;
      }
    } catch {
      // Si falla BarcodeDetector o permisos, intentar fallback o avisar
    }
  }

  // Estrategia 2: Librería ligera html5-qrcode por CDN (si hay internet)
  if (navigator.onLine) {
    try {
      $('scannerStatus').textContent = 'Cargando lector de códigos...';
      await loadExternalScript(HTML5_QRCODE_CDN);
      if (!state.scanner.active || typeof window.Html5Qrcode === 'undefined') return;

      $('scannerVideo').classList.add('hidden');
      const fallbackEl = $('scannerFallbackContainer');
      fallbackEl.classList.remove('hidden');

      const qr = new window.Html5Qrcode('scannerFallbackContainer');
      state.scanner.html5Qr = qr;
      await qr.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 250, height: 120 } },
        (decodedText) => {
          if (decodedText) handleBarcodeDetected(decodedText);
        },
        () => {}
      );
      $('scannerStatus').textContent = 'Apunta al código de barras...';
      return;
    } catch {
      // Caer al aviso manual
    }
  }

  $('scannerStatus').textContent = 'No se pudo iniciar la cámara en este navegador. Escribe el código manualmente abajo.';
}

function stopScanner() {
  state.scanner.active = false;
  if (state.scanner.rafId) {
    cancelAnimationFrame(state.scanner.rafId);
    state.scanner.rafId = null;
  }
  if (state.scanner.stream) {
    state.scanner.stream.getTracks().forEach((t) => t.stop());
    state.scanner.stream = null;
  }
  const video = $('scannerVideo');
  if (video) video.srcObject = null;

  if (state.scanner.html5Qr) {
    const qr = state.scanner.html5Qr;
    state.scanner.html5Qr = null;
    qr.stop()
      .then(() => qr.clear())
      .catch(() => {});
  }
}

async function handleBarcodeDetected(rawCode) {
  const code = String(rawCode || '').trim();
  if (!code) return;
  if (navigator.vibrate) {
    try { navigator.vibrate(60); } catch {}
  }
  const mode = state.scanner.mode;
  closeModal('scannerModal');

  if (mode === 'form') {
    $('prodBarcode').value = code;
    showToast(`Código detectado: ${code}`, 'success', 1900);
    setOffFeedback('Código listo. Toca "Consultar en Open Food Facts" para autocompletar.');
    return;
  }

  // Modo búsqueda rápida
  const matches = state.products.filter((p) => String(p.barcode || '').trim() === code);
  if (matches.length > 0) {
    state.filters.query = code;
    state.filters.category = '';
    state.filters.storeId = '';
    state.filters.brand = '';
    $('searchInput').value = code;
    renderCategoryChips();
    renderFilterOptions();
    renderProducts();
    showToast(`${matches.length} ${matches.length === 1 ? 'resultado' : 'resultados'} para ${code}`, 'success');
  } else {
    const createNow = await showConfirm({
      title: 'Código no registrado',
      message: `No tienes productos guardados con el código ${code}. ¿Quieres añadirlo ahora?`,
      okLabel: 'Añadir producto',
    });
    if (createNow) {
      openProductModal({ prefill: { barcode: code } });
      if (navigator.onLine) {
        lookupOpenFoodFacts(code);
      }
    }
  }
}

/* =========================================================
   Respaldo y Restauración JSON
   ========================================================= */
async function exportBackup() {
  const payload = {
    app: 'ComparaPrecios',
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    stores: state.stores,
    products: state.products,
    cart: state.cart,
  };
  const json = JSON.stringify(payload, null, 2);
  const blob = new Blob([json], { type: 'application/json' });
  const dateStr = new Date().toISOString().slice(0, 10);
  const filename = `comparaprecios-respaldo-${dateStr}.json`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast(`Respaldo exportado (${filename})`, 'success');
}

async function handleImportFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;

  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || !Array.isArray(data.stores) || !Array.isArray(data.products)) {
      showToast('El archivo JSON no tiene un formato de respaldo válido.', 'error', 3200);
      return;
    }

    const cartArr = Array.isArray(data.cart) ? data.cart : [];
    state.pendingImportData = {
      stores: data.stores,
      products: data.products,
      cart: cartArr,
      exportedAt: data.exportedAt || null,
    };

    const dateLabel = data.exportedAt
      ? new Date(data.exportedAt).toLocaleString('es-CO')
      : 'No especificada';

    $('importSummary').innerHTML = `
      <strong>Archivo listo:</strong> ${escapeHtml(file.name)}<br>
      Tiendas: <strong>${data.stores.length}</strong> · Productos: <strong>${data.products.length}</strong> · Carrito: <strong>${cartArr.length}</strong><br>
      <span class="muted-text">Fecha del respaldo: ${escapeHtml(dateLabel)}</span>
    `;
    openModal('importModal');
  } catch {
    showToast('No se pudo leer el archivo JSON.', 'error', 3000);
  }
}

function sanitizeStore(raw) {
  const now = Date.now();
  return {
    id: String(raw.id || uid('store')),
    name: String(raw.name || 'Tienda sin nombre').trim(),
    neighborhood: String(raw.neighborhood || '').trim(),
    notes: String(raw.notes || '').trim(),
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
  };
}

function sanitizeProduct(raw, storeIdOverride = null) {
  const now = Date.now();
  const cat = CATEGORY_MAP[raw.category] ? raw.category : 'Otros';
  const nut = raw.nutrition && hasNutrition(raw.nutrition) ? raw.nutrition : null;
  return {
    id: String(raw.id || uid('prod')),
    name: String(raw.name || 'Producto').trim(),
    brand: String(raw.brand || '').trim(),
    category: cat,
    presentation: String(raw.presentation || '').trim(),
    price: Math.max(0, Math.round(Number(raw.price) || 0)),
    storeId: String(storeIdOverride || raw.storeId || ''),
    barcode: String(raw.barcode || '').trim(),
    image: typeof raw.image === 'string' ? raw.image : '',
    nutrition: nut
      ? {
          serving: String(nut.serving || '').trim(),
          calories: String(nut.calories || '').trim(),
          protein: String(nut.protein || '').trim(),
          carbs: String(nut.carbs || '').trim(),
          fat: String(nut.fat || '').trim(),
          sodium: String(nut.sodium || '').trim(),
        }
      : null,
    createdAt: Number(raw.createdAt) || now,
    updatedAt: Number(raw.updatedAt) || now,
  };
}

async function applyImport(mode) {
  const incoming = state.pendingImportData;
  if (!incoming) return;
  closeModal('importModal');

  if (mode === 'replace') {
    const stores = incoming.stores.map(sanitizeStore);
    const storeIds = new Set(stores.map((s) => s.id));
    const fallbackStoreId = stores[0] ? stores[0].id : '';
    const products = incoming.products.map((p) =>
      sanitizeProduct(p, storeIds.has(p.storeId) ? p.storeId : fallbackStoreId)
    );
    const prodIds = new Set(products.map((p) => p.id));
    const cart = incoming.cart
      .filter((c) => c && prodIds.has(c.productId) && Number(c.qty) > 0)
      .map((c) => ({ productId: c.productId, qty: Math.round(Number(c.qty)), addedAt: Number(c.addedAt) || Date.now() }));

    await idbBulkWrite('stores', stores, true);
    await idbBulkWrite('products', products, true);
    await idbBulkWrite('cart', cart, true);
    await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });

    state.pendingImportData = null;
    await loadState();
    renderAll();
    showToast('Respaldo restaurado (reemplazado)', 'success');
    return;
  }

  // Modo Fusionar: evitar duplicar tiendas por id o nombre normalizado
  const storesById = new Map(state.stores.map((s) => [s.id, s]));
  const storesByName = new Map(state.stores.map((s) => [normalizeText(s.name), s]));
  const storeIdMap = new Map();
  const storesToWrite = [];

  for (const rawStore of incoming.stores) {
    const s = sanitizeStore(rawStore);
    const matchById = storesById.get(s.id);
    const matchByName = storesByName.get(normalizeText(s.name));
    if (matchById) {
      storeIdMap.set(s.id, matchById.id);
      if (s.updatedAt >= (matchById.updatedAt || 0)) {
        const merged = { ...matchById, ...s, id: matchById.id };
        storesById.set(merged.id, merged);
        storesToWrite.push(merged);
      }
    } else if (matchByName) {
      storeIdMap.set(s.id, matchByName.id);
    } else {
      storeIdMap.set(s.id, s.id);
      storesById.set(s.id, s);
      storesByName.set(normalizeText(s.name), s);
      storesToWrite.push(s);
    }
  }

  const productsById = new Map(state.products.map((p) => [p.id, p]));
  const productsToWrite = [];
  for (const rawProd of incoming.products) {
    const mappedStoreId = storeIdMap.get(rawProd.storeId) || rawProd.storeId;
    const p = sanitizeProduct(rawProd, mappedStoreId);
    const existing = productsById.get(p.id);
    if (!existing || p.updatedAt >= (existing.updatedAt || 0)) {
      productsById.set(p.id, p);
      productsToWrite.push(p);
    }
  }

  const cartById = new Map(state.cart.map((c) => [c.productId, c]));
  const cartToWrite = [];
  for (const rawCart of incoming.cart) {
    if (!rawCart || !rawCart.productId || !productsById.has(rawCart.productId)) continue;
    if (!cartById.has(rawCart.productId)) {
      const item = {
        productId: rawCart.productId,
        qty: Math.max(1, Math.round(Number(rawCart.qty) || 1)),
        addedAt: Number(rawCart.addedAt) || Date.now(),
      };
      cartById.set(item.productId, item);
      cartToWrite.push(item);
    }
  }

  if (storesToWrite.length > 0) await idbBulkWrite('stores', storesToWrite);
  if (productsToWrite.length > 0) await idbBulkWrite('products', productsToWrite);
  if (cartToWrite.length > 0) await idbBulkWrite('cart', cartToWrite);
  await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });

  state.pendingImportData = null;
  await loadState();
  renderAll();
  showToast(`Fusión completa (+${productsToWrite.length} productos actualizados/nuevos)`, 'success');
}

/* =========================================================
   Estado de conexión + Instalación PWA + Service Worker
   ========================================================= */
function updateConnectionStatus() {
  const pill = $('connStatus');
  const text = pill.querySelector('.conn-text');
  if (navigator.onLine) {
    pill.classList.remove('offline');
    text.textContent = 'En línea';
  } else {
    pill.classList.add('offline');
    text.textContent = 'Sin conexión';
  }
}

function setupInstallPrompt() {
  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  if (isStandalone) {
    $('installHint').textContent = 'La aplicación ya está instalada en tu dispositivo.';
    return;
  }

  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (isIos) {
    $('installIosTip').classList.remove('hidden');
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    $('installPwaBtn').classList.remove('hidden');
  });

  $('installPwaBtn').addEventListener('click', async () => {
    const promptEvt = state.deferredInstallPrompt;
    if (!promptEvt) return;
    promptEvt.prompt();
    const { outcome } = await promptEvt.userChoice;
    if (outcome === 'accepted') {
      $('installPwaBtn').classList.add('hidden');
      $('installHint').textContent = '¡Aplicación instalada!';
    }
    state.deferredInstallPrompt = null;
  });

  window.addEventListener('appinstalled', () => {
    $('installPwaBtn').classList.add('hidden');
    $('installHint').textContent = 'La aplicación ya está instalada en tu dispositivo.';
    showToast('ComparaPrecios instalada', 'success');
  });
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('./sw.js', { scope: './' })
      .then((reg) => {
        reg.addEventListener('updatefound', () => {
          const newWorker = reg.installing;
          if (!newWorker) return;
          newWorker.addEventListener('statechange', () => {
            if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
              showToast('Nueva versión lista. Recarga para actualizar.', 'default', 4000);
            }
          });
        });
      })
      .catch(() => {
        // Silencioso en contextos no seguros (ej. file://)
      });
  });
}

/* =========================================================
   Enlaces de eventos (Event Delegation)
   ========================================================= */
function bindEvents() {
  // Navegación inferior
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // FAB contextual
  $('fabBtn').addEventListener('click', () => {
    if (state.currentView === 'stores') openStoreModal();
    else openProductModal();
  });

  // Buscador en tiempo real
  $('searchInput').addEventListener('input', (e) => {
    state.filters.query = e.target.value;
    $('clearSearchBtn').classList.toggle('hidden', !state.filters.query);
    $('resetFiltersBtn').classList.toggle(
      'hidden',
      !(state.filters.query || state.filters.category || state.filters.storeId || state.filters.brand)
    );
    renderProducts();
  });

  $('clearSearchBtn').addEventListener('click', () => {
    state.filters.query = '';
    $('searchInput').value = '';
    $('clearSearchBtn').classList.add('hidden');
    renderFilterOptions();
    renderProducts();
    $('searchInput').focus();
  });

  $('quickScanBtn').addEventListener('click', () => openScanner('search'));

  // Chips de categoría
  $('categoryChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.filters.category = chip.dataset.cat || '';
    renderCategoryChips();
    renderFilterOptions();
    renderProducts();
  });

  // Filtros select
  $('filterStore').addEventListener('change', (e) => {
    state.filters.storeId = e.target.value;
    renderFilterOptions();
    renderProducts();
  });

  $('filterBrand').addEventListener('change', (e) => {
    state.filters.brand = e.target.value;
    renderFilterOptions();
    renderProducts();
  });

  $('resetFiltersBtn').addEventListener('click', resetFilters);

  // Clic en tarjetas de producto o botón "+ Carrito"
  $('productList').addEventListener('click', (e) => {
    const cartBtn = e.target.closest('[data-add-cart]');
    if (cartBtn) {
      e.stopPropagation();
      addToCart(cartBtn.dataset.addCart);
      return;
    }
    const card = e.target.closest('[data-product-id]');
    if (card) {
      openProductDetail(card.dataset.productId);
    }
  });

  // Tiendas
  $('addStoreInlineBtn').addEventListener('click', () => openStoreModal());
  $('storeList').addEventListener('click', (e) => {
    const viewBtn = e.target.closest('[data-view-store]');
    if (viewBtn) {
      state.filters.storeId = viewBtn.dataset.viewStore;
      renderFilterOptions();
      renderProducts();
      switchView('search');
      return;
    }
    const addProdBtn = e.target.closest('[data-add-prod-store]');
    if (addProdBtn) {
      openProductModal({ prefill: { storeId: addProdBtn.dataset.addProdStore } });
      return;
    }
    const editBtn = e.target.closest('[data-edit-store]');
    if (editBtn) {
      openStoreModal(getStoreById(editBtn.dataset.editStore));
      return;
    }
    const delBtn = e.target.closest('[data-delete-store]');
    if (delBtn) {
      deleteStore(delBtn.dataset.deleteStore);
    }
  });

  // Controles de cantidad en Carrito
  $('cartContainer').addEventListener('click', (e) => {
    const incBtn = e.target.closest('[data-cart-inc]');
    if (incBtn) {
      updateCartQty(incBtn.dataset.cartInc, 1);
      return;
    }
    const decBtn = e.target.closest('[data-cart-dec]');
    if (decBtn) {
      updateCartQty(decBtn.dataset.cartDec, -1);
    }
  });

  // Formularios
  $('storeForm').addEventListener('submit', handleStoreSubmit);
  $('productForm').addEventListener('submit', handleProductSubmit);

  $('prodPrice').addEventListener('input', (e) => {
    const val = Number(e.target.value);
    $('pricePreview').textContent = val > 0 ? formatCOP(val) : '';
  });

  // Imagen producto
  $('prodCameraInput').addEventListener('change', handleImageInputChange);
  $('prodGalleryInput').addEventListener('change', handleImageInputChange);
  $('removeProdImageBtn').addEventListener('click', () => {
    setProductImagePreview('');
    $('prodCameraInput').value = '';
    $('prodGalleryInput').value = '';
  });

  // Escáner y Open Food Facts en formulario
  $('formScanBtn').addEventListener('click', () => openScanner('form'));
  $('lookupOffBtn').addEventListener('click', () => lookupOpenFoodFacts($('prodBarcode').value));

  $('useManualBarcodeBtn').addEventListener('click', () => {
    const code = $('manualBarcodeInput').value.trim();
    if (!code) {
      showToast('Escribe un código de barras', 'error');
      return;
    }
    handleBarcodeDetected(code);
  });

  $('manualBarcodeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('useManualBarcodeBtn').click();
    }
  });

  // Respaldo y mantenimiento
  $('exportBackupBtn').addEventListener('click', exportBackup);
  $('importBackupBtn').addEventListener('click', () => $('importFileInput').click());
  $('importFileInput').addEventListener('change', handleImportFileSelected);
  $('importMergeBtn').addEventListener('click', () => applyImport('merge'));
  $('importReplaceBtn').addEventListener('click', () => applyImport('replace'));

  $('loadSampleBtn').addEventListener('click', async () => {
    const ok = await showConfirm({
      title: 'Cargar datos de ejemplo',
      message: 'Se agregarán 3 tiendas locales y productos de prueba en COP sin borrar tus datos actuales.',
      okLabel: 'Cargar',
    });
    if (!ok) return;
    const sample = buildSampleData();
    await idbBulkWrite('stores', sample.stores);
    await idbBulkWrite('products', sample.products);
    await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });
    await loadState();
    renderAll();
    showToast('Datos de ejemplo cargados', 'success');
  });

  $('clearAllDataBtn').addEventListener('click', async () => {
    const ok = await showConfirm({
      title: 'Borrar todos los datos',
      message: 'Esto eliminará permanentemente todas las tiendas, productos, fotos y el carrito de este navegador.',
      okLabel: 'Borrar todo',
      danger: true,
    });
    if (!ok) return;
    await Promise.all([idbClear('stores'), idbClear('products'), idbClear('cart')]);
    await idbPut('meta', { key: 'seeded', value: true, at: Date.now() });
    await loadState();
    renderAll();
    showToast('Todos los datos han sido borrados');
  });

  // Cerrar modales con botón o tocando el fondo
  document.querySelectorAll('[data-close]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.close));
  });
  document.querySelectorAll('.sheet-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && backdrop.id !== 'confirmModal') {
        closeModal(backdrop.id);
      }
    });
  });

  // Tecla Escape para cerrar modal superior
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const openSheets = Array.from(document.querySelectorAll('.sheet-backdrop:not(.hidden)'));
    const top = openSheets[openSheets.length - 1];
    if (top && top.id !== 'confirmModal') {
      closeModal(top.id);
    }
  });

  // Estado de red
  window.addEventListener('online', updateConnectionStatus);
  window.addEventListener('offline', updateConnectionStatus);
}

/* =========================================================
   Inicialización
   ========================================================= */
async function init() {
  updateConnectionStatus();
  bindEvents();
  setupInstallPrompt();
  registerServiceWorker();

  try {
    await openDB();
    await seedIfEmpty();
    await loadState();
    renderAll();
  } catch (err) {
    console.error('Error iniciando IndexedDB:', err);
    showToast('No se pudo acceder a IndexedDB en este navegador.', 'error', 5000);
  }
}

document.addEventListener('DOMContentLoaded', init);
