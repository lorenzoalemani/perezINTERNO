import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { supabase } from '../../lib/supabase';
import type { BurgerProtein, Category, ExtraSeasoning, Modifier, NewOrderItemPayload, OrderItemConfig, Product } from '../../types/database';
import { PICKUP_TIME_OPTIONS } from './orderSchedule';
import { getOrderItemConfigLines } from './orderHelpers';

type ProductWithCategory = Product & { category_name: string };
type ProductModifierLink = { product_id: string; modifier_id: string };
type Message = { type: 'success' | 'error'; text: string };

type CartItem = {
  key: string;
  product: ProductWithCategory;
  quantity: number;
  modifiers: Modifier[];
  itemConfig: OrderItemConfig;
  itemComment: string | null;
  capacityUnits: number;
  unitPrice: number;
};

type CustomerForm = {
  lastName: string;
  pickupTime: string;
  notes: string;
};

const moneyFormatter = new Intl.NumberFormat('es-AR', {
  style: 'currency',
  currency: 'ARS',
  maximumFractionDigits: 0,
});

function formatMoney(value: number) {
  return moneyFormatter.format(value);
}

function toPickupDateTime(time: string) {
  if (!time) return null;
  const [hours, minutes] = time.split(':').map(Number);

  // Los horarios operativos pertenecen al local, no a la zona configurada
  // en la computadora que esta usando la caja.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const pickup = new Date(
    Date.UTC(
      Number(values.year),
      Number(values.month) - 1,
      Number(values.day),
      hours + 3,
      minutes,
      0,
      0
    )
  );

  if (hours < 6) {
    pickup.setUTCDate(pickup.getUTCDate() + 1);
  }
  return pickup.toISOString();
}

function getLineUnitTotal(item: CartItem) {
  return item.unitPrice + item.modifiers.reduce((sum, modifier) => sum + Number(modifier.price), 0);
}

function getLineSubtotal(item: CartItem) {
  return getLineUnitTotal(item) * item.quantity;
}

function cartKey(productId: string, modifierIds: string[], itemConfig: OrderItemConfig, itemComment: string | null) {
  return `${productId}:${[...modifierIds].sort().join(',')}:${JSON.stringify(itemConfig)}:${itemComment ?? ''}`;
}

function normalizeText(value: string) {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();
}

function isCategory(product: ProductWithCategory, categoryName: string) {
  return normalizeText(product.category_name) === categoryName;
}

function isExtraCategory(product: ProductWithCategory) {
  const cat = normalizeText(product.category_name);
  return cat === 'EXTRAS' || cat === 'EXTRA' || cat.includes('EXTRA') || cat.includes('GUARNICION') || cat.includes('ACOMPAN');
}

function isDipProduct(product: ProductWithCategory) {
  const cat = normalizeText(product.category_name);
  const name = normalizeText(product.name);
  return cat === 'DIPS' || cat.includes('DIP') || cat.includes('SALSA') || (!isExtraCategory(product) && name.startsWith('DIP '));
}

function formatDipOptionName(productName: string) {
  const stripped = productName.replace(/^dip\s+(de\s+)?/i, '').trim();
  if (!stripped) return productName.trim();
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

function requiresProductConfig(product: ProductWithCategory) {
  const name = normalizeText(product.name);
  const cat = normalizeText(product.category_name);
  if (isDipProduct(product)) return false;
  if (isCategory(product, 'HAMBURGUESAS') || cat.includes('BURGER') || cat.includes('HAMBURGUESA')) {
    return true;
  }
  const extraCfg = product.variant_prices?.extra_config;
  if (extraCfg) {
    return extraCfg.allowSeasoning !== false || (extraCfg.availableDips?.length ?? 0) > 0;
  }
  return (
    isExtraCategory(product) ||
    name.includes('PAPA') ||
    name.includes('BONIATO') ||
    name.includes('BATATA') ||
    name.includes('NUGGET') ||
    name.includes('ARO')
  );
}

function defaultItemConfig(product: ProductWithCategory): OrderItemConfig {
  const cat = normalizeText(product.category_name);
  const name = normalizeText(product.name);

  if (isDipProduct(product)) {
    return { kind: 'dip' };
  }
  if (
    cat === 'BEBIDAS' ||
    cat.includes('BEBIDA') ||
    cat.includes('GASEOSA') ||
    cat.includes('CERVEZA') ||
    cat.includes('TRAGO') ||
    cat.includes('REFRESCO')
  ) {
    return { kind: 'beverage' };
  }
  if (
    isExtraCategory(product) ||
    name.includes('PAPA') ||
    name.includes('BONIATO') ||
    name.includes('BATATA') ||
    name.includes('NUGGET') ||
    name.includes('ARO')
  ) {
    const extraCfg = product.variant_prices?.extra_config;
    const inferredSeasoning: ExtraSeasoning = name.includes('PAPA')
      ? 'Sazonadas'
      : (name.includes('BONIATO') || name.includes('BATATA'))
        ? 'Sazonados'
        : 'Sin sazon';
    if (extraCfg && extraCfg.allowSeasoning === false) {
      return { kind: 'extra' };
    }
    return {
      kind: 'extra',
      seasoning: extraCfg?.defaultSeasoning ?? inferredSeasoning,
    };
  }
  return { kind: 'plain' };
}

function getCapacityUnits(product: ProductWithCategory, config: OrderItemConfig) {
  if (isCategory(product, 'HAMBURGUESAS') && config.kind === 'burger') {
    return config.totalMeats;
  }
  return 0;
}

function formatProductPrice(product: ProductWithCategory) {
  if (isCategory(product, 'HAMBURGUESAS')) {
    const prices = product.variant_prices ?? {};
    const validPrices = (['Simple', 'Doble', 'Triple'] as const)
      .map((size) => Number(prices[size] ?? (size === 'Simple' ? product.price : 0)))
      .filter((p) => p > 0);
    if (validPrices.length > 0) {
      const minPrice = Math.min(...validPrices);
      const maxPrice = Math.max(...validPrices);
      return maxPrice > minPrice
        ? `${formatMoney(minPrice)} a ${formatMoney(maxPrice)}`
        : formatMoney(minPrice);
    }
  }
  return Number(product.price) > 0 ? formatMoney(Number(product.price)) : 'Precio pendiente';
}

function getConfiguredUnitPrice(product: ProductWithCategory, itemConfig: OrderItemConfig) {
  if (itemConfig.kind === 'burger') {
    const variantPrice = Number(product.variant_prices?.[itemConfig.meatSize] ?? product.price);
    // El medallón extra se cobra desde la configuración, igual que se registra
    // su cantidad en capacity_units para la producción.
    return variantPrice + itemConfig.extraMeats * 1800;
  }
  return Number(product.price);
}

function productVisual(product: ProductWithCategory) {
  const name = normalizeText(product.name);
  if (isCategory(product, 'HAMBURGUESAS')) return '/menu/burger.svg';
  if (name.includes('PAPA') || name.includes('BONIATO')) return '/menu/fries.svg';
  if (name.includes('NUGGET')) return '/menu/nuggets.svg';
  if (name.includes('ARO')) return '/menu/onion-rings.svg';
  if (name.includes('DIP')) return '/menu/dip.svg';
  if (name.includes('CARNE')) return '/menu/extra-meat.svg';
  return '/menu/drink.svg';
}

function getCartItemConfigLines(item: CartItem) {
  return getOrderItemConfigLines({
    item_config: item.itemConfig,
    item_comment: item.itemComment,
  });
}

export default function NewOrderPage() {
  const navigate = useNavigate();
  const { orderId: editOrderId } = useParams<{ orderId: string }>();
  const isEditMode = Boolean(editOrderId);
  const [searchParams] = useSearchParams();
  const requestedPickup = searchParams.get('pickup');
  const pickupOptions = PICKUP_TIME_OPTIONS;
  const initialPickup = requestedPickup && pickupOptions.includes(requestedPickup) ? requestedPickup : pickupOptions[0];
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<ProductWithCategory[]>([]);
  const [modifiers, setModifiers] = useState<Modifier[]>([]);
  const [links, setLinks] = useState<ProductModifierLink[]>([]);
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [cart, setCart] = useState<CartItem[]>([]);
  const [customer, setCustomer] = useState<CustomerForm>({
    lastName: '',
    pickupTime: initialPickup ?? '',
    notes: '',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  const [modifierProduct, setModifierProduct] = useState<ProductWithCategory | null>(null);
  const [selectedModifierIds, setSelectedModifierIds] = useState<string[]>([]);
  const [configProduct, setConfigProduct] = useState<ProductWithCategory | null>(null);
  const [editingCartItem, setEditingCartItem] = useState<CartItem | null>(null);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [hasOpenRegister, setHasOpenRegister] = useState<boolean | null>(null);

  useEffect(() => {
    loadOrderData();
  }, []);

  async function loadOrderData() {
    setLoading(true);
    setMessage(null);

    const [categoriesResult, productsResult, modifiersResult, linksResult, registerResult] = await Promise.all([
      supabase.from('categories').select('*').eq('active', true).order('sort_order').order('name'),
      supabase.from('products').select('*').eq('active', true).order('sort_order').order('name'),
      supabase.from('modifiers').select('*').eq('active', true).order('name'),
      supabase.from('product_modifiers').select('product_id, modifier_id'),
      supabase.from('cash_registers').select('id, opened_at, closed_at').is('closed_at', null).order('opened_at', { ascending: false }).limit(1),
    ]);

    const openRegs = (registerResult.data as { id: string }[] | null) ?? [];
    // In edit mode we don't require an open register
    setHasOpenRegister(isEditMode ? true : openRegs.length > 0);

    const error = categoriesResult.error ?? productsResult.error ?? modifiersResult.error ?? linksResult.error;
    if (error) {
      setMessage({
        type: 'error',
        text: 'No se pudo cargar el menu. Revisa la conexion e intenta nuevamente.',
      });
      setLoading(false);
      return;
    }

    const categoryRows = (categoriesResult.data ?? []) as Category[];
    const categoryNameById = new Map(categoryRows.map((category) => [category.id, category.name]));

    setCategories(categoryRows);
    setModifiers((modifiersResult.data ?? []) as Modifier[]);
    setLinks((linksResult.data ?? []) as ProductModifierLink[]);

    const allProducts = ((productsResult.data ?? []) as Product[]).map((product) => ({
      ...product,
      category_name: product.category_id
        ? categoryNameById.get(product.category_id) ?? 'Sin categoria'
        : 'Sin categoria',
    }));
    setProducts(allProducts);

    // Auto-select the first category (Hamburguesas) instead of 'all'
    if (categoryRows.length > 0) {
      setSelectedCategory(categoryRows[0].id);
    }

    // If editing, load the existing order and populate cart/customer
    if (isEditMode && editOrderId) {
      const modifiersMap = new Map((modifiersResult.data ?? [] as Modifier[]).map((m: Modifier) => [m.id, m]));
      const productsMap = new Map(allProducts.map((p) => [p.id, p]));
      await loadExistingOrder(editOrderId, productsMap, modifiersMap);
    }

    setLoading(false);
  }

  async function loadExistingOrder(
    orderId: string,
    productsMap: Map<string, ProductWithCategory>,
    modifiersMap: Map<string, Modifier>
  ) {
    const { data, error } = await supabase
      .from('orders')
      .select('*, order_items(*, order_item_modifiers(*))')
      .eq('id', orderId)
      .single();

    if (error || !data) {
      setMessage({ type: 'error', text: 'No se pudo cargar el pedido a editar.' });
      return;
    }

    const order = data as any;

    // Populate customer form
    const pickupIso = order.pickup_time as string | null;
    let pickupTime = '';
    if (pickupIso) {
      const d = new Date(pickupIso);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const candidate = `${hh}:${mm}`;
      pickupTime = PICKUP_TIME_OPTIONS.includes(candidate) ? candidate : PICKUP_TIME_OPTIONS[0];
    }
    setCustomer({
      lastName: order.customer_name ?? '',
      pickupTime,
      notes: order.notes ?? '',
    });

    // Rebuild cart from order items
    const loadedCart: CartItem[] = [];
    for (const item of (order.order_items ?? []) as any[]) {
      const product = item.product_id ? productsMap.get(item.product_id) : null;
      // Build a synthetic product if not found in catalog (deleted or inactive)
      const cartProduct: ProductWithCategory = product ?? {
        id: item.product_id ?? crypto.randomUUID(),
        name: item.product_name_snapshot,
        price: item.unit_price_snapshot,
        category_id: null,
        category_name: 'Sin categoria',
        active: false,
        description: null,
        image_url: null,
        sort_order: 0,
        variant_prices: {},
        created_at: '',
        updated_at: '',
      };

      const itemModifiers = ((item.order_item_modifiers ?? []) as any[])
        .map((oim: any) => {
          const mod = oim.modifier_id ? modifiersMap.get(oim.modifier_id) : null;
          return mod ?? {
            id: oim.modifier_id ?? crypto.randomUUID(),
            name: oim.name_snapshot,
            price: oim.price_snapshot,
            type: oim.type_snapshot,
            active: false,
            sort_order: 0,
            created_at: '',
            updated_at: '',
          };
        });

      const itemConfig = (item.item_config as OrderItemConfig) ?? defaultItemConfig(cartProduct);
      const modIds = itemModifiers.map((m: Modifier) => m.id);
      const key = cartKey(cartProduct.id, modIds, itemConfig, item.item_comment ?? null);

      loadedCart.push({
        key,
        product: cartProduct,
        quantity: Number(item.quantity),
        modifiers: itemModifiers,
        itemConfig,
        itemComment: item.item_comment ?? null,
        capacityUnits: Number(item.capacity_units ?? 0),
        unitPrice: Number(item.unit_price_snapshot),
      });
    }
    setCart(loadedCart);
  }

  const modifiersById = useMemo(
    () => new Map(modifiers.map((modifier) => [modifier.id, modifier])),
    [modifiers]
  );

  const modifierIdsByProduct = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const link of links) {
      const current = map.get(link.product_id) ?? [];
      current.push(link.modifier_id);
      map.set(link.product_id, current);
    }
    return map;
  }, [links]);

  const availableDipOptions = useMemo(() => {
    const seen = new Set<string>();
    const options: string[] = [];
    for (const p of products) {
      if (!isDipProduct(p)) continue;
      const label = formatDipOptionName(p.name);
      const key = normalizeText(label);
      if (!seen.has(key)) {
        seen.add(key);
        options.push(label);
      }
    }
    return options.length > 0 ? options : ['Cheddar', 'Alioli', 'Barbacoa'];
  }, [products]);

  const filteredProducts = products.filter(
    (product) => selectedCategory === 'all' || product.category_id === selectedCategory
  );

  const subtotal = cart.reduce((sum, item) => sum + getLineSubtotal(item), 0);
  const total = subtotal;
  const itemCount = cart.reduce((sum, item) => sum + item.quantity, 0);

  function addProduct(product: ProductWithCategory) {
    setMessage(null);
    if (requiresProductConfig(product)) {
      setConfigProduct(product);
      return;
    }

    const availableModifierIds = modifierIdsByProduct.get(product.id) ?? [];
    const availableModifiers = availableModifierIds
      .map((id) => modifiersById.get(id))
      .filter((modifier): modifier is Modifier => Boolean(modifier));

    if (availableModifiers.length > 0) {
      setModifierProduct(product);
      setSelectedModifierIds([]);
      return;
    }

    addConfiguredProduct(product, [], defaultItemConfig(product), null, getCapacityUnits(product, defaultItemConfig(product)));
  }

  function addConfiguredProduct(
    product: ProductWithCategory,
    selectedIds: string[],
    itemConfig: OrderItemConfig,
    itemComment: string | null,
    capacityUnits: number,
    quantityToAdd: number = 1
  ) {
    const selectedModifiers = selectedIds
      .map((id) => modifiersById.get(id))
      .filter((modifier): modifier is Modifier => Boolean(modifier));
    const key = cartKey(product.id, selectedModifiers.map((modifier) => modifier.id), itemConfig, itemComment);

    setCart((currentCart) => {
      const existing = currentCart.find((item) => item.key === key);
      if (existing) {
        return currentCart.map((item) =>
          item.key === key ? { ...item, quantity: item.quantity + quantityToAdd } : item
        );
      }
      return [...currentCart, {
        key,
        product,
        quantity: quantityToAdd,
        modifiers: selectedModifiers,
        itemConfig,
        itemComment,
        capacityUnits,
        unitPrice: getConfiguredUnitPrice(product, itemConfig),
      }];
    });
    setModifierProduct(null);
    setConfigProduct(null);
    setSelectedModifierIds([]);
  }

  function changeQuantity(key: string, delta: number) {
    setCart((currentCart) =>
      currentCart
        .map((item) => (item.key === key ? { ...item, quantity: item.quantity + delta } : item))
        .filter((item) => item.quantity > 0)
    );
  }

  function removeItem(key: string) {
    setCart((currentCart) => currentCart.filter((item) => item.key !== key));
  }

  function validateOrder() {
    if (cart.length === 0) {
      setMessage({ type: 'error', text: 'Agrega al menos un producto al pedido.' });
      return false;
    }
    if (!customer.pickupTime) {
      setMessage({ type: 'error', text: 'Selecciona un horario de retiro.' });
      return false;
    }
    return true;
  }

  function startEditCartItem(item: CartItem) {
    setEditingCartItem(item);
    setConfigProduct(item.product);
  }

  function updateConfiguredCartItem(
    originalKey: string,
    newConfig: OrderItemConfig,
    newComment: string | null,
    capacityUnits: number,
    newQuantity: number
  ) {
    setCart((currentCart) => {
      return currentCart.map((item) => {
        if (item.key !== originalKey) return item;
        const newKey = cartKey(
          item.product.id,
          item.modifiers.map((m) => m.id),
          newConfig,
          newComment
        );
        return {
          ...item,
          key: newKey,
          itemConfig: newConfig,
          itemComment: newComment,
          capacityUnits,
          quantity: newQuantity,
          unitPrice: getConfiguredUnitPrice(item.product, newConfig),
        };
      });
    });
    setEditingCartItem(null);
    setConfigProduct(null);
  }

  function openReview(event: FormEvent) {
    event.preventDefault();
    setMessage(null);
    if (!validateOrder()) return;
    setReviewOpen(true);
  }

  async function confirmOrder() {
    if (!validateOrder()) return;

    setSaving(true);
    setMessage(null);

    const payload: NewOrderItemPayload[] = cart.map((item) => ({
      product_id: item.product.id,
      product_name: item.product.name,
      unit_price: item.unitPrice,
      quantity: item.quantity,
      item_comment: item.itemComment,
      item_config: item.itemConfig,
      capacity_units: item.capacityUnits,
      modifiers: item.modifiers.map((modifier) => ({
        modifier_id: modifier.id,
        name: modifier.name,
        price: Number(modifier.price),
        type: modifier.type,
      })),
    }));

    const customerName = customer.lastName.trim() || 'Sin nombre';

    // ── EDIT MODE ──
    if (isEditMode && editOrderId) {
      const { data, error } = await supabase.rpc('update_order', {
        p_order_id: editOrderId,
        p_customer_name: customerName,
        p_pickup_time: toPickupDateTime(customer.pickupTime),
        p_notes: customer.notes.trim() || null,
        p_items: payload,
      });

      setSaving(false);

      if (error || !data) {
        setMessage({
          type: 'error',
          text: `No se pudo actualizar el pedido: ${error?.message ?? 'Respuesta vacía del servidor'}.`,
        });
        return;
      }

      const order = data as { order_number: number };
      navigate('/', {
        state: {
          message: `Pedido #${order.order_number} actualizado correctamente.`,
        },
      });
      return;
    }

    // ── CREATE MODE ──
    // Validar que exista una caja abierta antes de guardar
    const { data: openRegisters } = await supabase
      .from('cash_registers')
      .select('id')
      .is('closed_at', null)
      .limit(1);

    if (!openRegisters || openRegisters.length === 0) {
      setHasOpenRegister(false);
      setSaving(false);
      setMessage({
        type: 'error',
        text: 'No se puede cargar el pedido: no hay ninguna caja abierta. Primero debes abrir una caja.',
      });
      return;
    }

    const { data, error } = await supabase.rpc('create_order', {
      p_customer_name: customerName,
      p_pickup_time: toPickupDateTime(customer.pickupTime),
      p_notes: customer.notes.trim() || null,
      p_items: payload,
    });

    setSaving(false);

    if (error || !data) {
      setMessage({
        type: 'error',
        text: `No se pudo guardar el pedido: ${error?.message ?? 'Respuesta vacía del servidor'}.`,
      });
      return;
    }

    const order = data as { order_number: number };
    navigate('/', {
      state: {
        message: `Pedido #${order.order_number} creado correctamente.`,
      },
    });
  }

  const modifierGroups = useMemo(() => {
    if (!modifierProduct) return { addon: [], modification: [] };
    const ids = modifierIdsByProduct.get(modifierProduct.id) ?? [];
    const available = ids
      .map((id) => modifiersById.get(id))
      .filter((modifier): modifier is Modifier => Boolean(modifier));
    return {
      addon: available.filter((modifier) => modifier.type === 'addon'),
      modification: available.filter((modifier) => modifier.type === 'modification'),
    };
  }, [modifierProduct, modifierIdsByProduct, modifiersById]);

  return (
    <div className="new-order-screen">
      <div className="new-order-header">
        <div>
          <p className="new-order-eyebrow">Pedidos</p>
          <h1>{isEditMode ? 'Editar comanda' : 'Nueva comanda'}</h1>
          <p>{isEditMode ? 'Modificá los productos, cantidades o datos del pedido.' : 'Seleccioná el menú y completá los datos de retiro.'}</p>
        </div>
        <div className="new-order-summary">
          <span>{itemCount} {itemCount === 1 ? 'ítem' : 'ítems'}</span>
          <strong>{formatMoney(total)}</strong>
        </div>
      </div>

      {message && (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            message.type === 'success'
              ? 'border-green-200 bg-green-50 text-green-700'
              : 'border-red-200 bg-red-50 text-red-700'
          }`}
        >
          {message.text}
        </div>
      )}

      {loading ? (
        <div className="card py-12 text-center text-gray-500">Cargando menu...</div>
      ) : hasOpenRegister === false ? (
        <div className="card max-w-xl mx-auto py-12 px-6 text-center space-y-5 border-2 border-red-300 bg-red-50">
          <div className="text-5xl">⚠️</div>
          <h2 className="text-2xl font-black text-red-950">No hay ninguna caja abierta</h2>
          <p className="text-base font-semibold text-red-800">
            Para poder cargar pedidos primero debes abrir una caja en la sección de Caja.
          </p>
          <div className="flex flex-col sm:flex-row justify-center gap-3 pt-3">
            <button
              type="button"
              onClick={() => navigate('/caja')}
              className="btn-primary px-6 py-3 text-base"
            >
              Ir a abrir caja
            </button>
            <button
              type="button"
              onClick={() => navigate('/')}
              className="btn-secondary px-6 py-3 text-base"
            >
              Volver al dashboard
            </button>
          </div>
        </div>
      ) : (
        <div className="new-order-layout">
          <section className="new-order-menu">
            <div className="new-order-section-heading">
              <h2>Menú</h2>
              <span>Elegí una categoría</span>
            </div>
            <div className="new-order-filters">
              {categories.map((category) => (
                <button
                  key={category.id}
                  type="button"
                  onClick={() => setSelectedCategory(category.id)}
                  className={`new-order-filter ${
                    selectedCategory === category.id
                      ? 'bg-red-700 text-white'
                      : 'bg-white text-gray-700 border border-red-100 hover:border-red-300'
                  }`}
                >
                  {category.name}
                </button>
              ))}
              <button
                type="button"
                onClick={() => setSelectedCategory('all')}
                className={`new-order-filter ${
                  selectedCategory === 'all'
                    ? 'bg-red-700 text-white'
                    : 'bg-white text-gray-700 border border-red-100 hover:border-red-300'
                }`}
              >
                Todos
              </button>
            </div>

            <div className="new-order-products">
              {filteredProducts.map((product) => (
                <button
                  key={product.id}
                  type="button"
                  onClick={() => addProduct(product)}
                  className="new-order-product"
                >
                  <span className="flex items-start gap-3">
                    <img
                      src={product.image_url || productVisual(product)}
                      alt={product.name}
                      className="new-order-product-image"
                    />
                    <span className="min-w-0">
                      <span className="new-order-product-category">{product.category_name}</span>
                      <span className="new-order-product-name">{product.name}</span>
                      <span className="new-order-product-price">{formatProductPrice(product)}</span>
                    </span>
                  </span>
                  <span className="new-order-add">Agregar <b>+</b></span>
                </button>
              ))}
            </div>

            {filteredProducts.length === 0 && (
              <div className="new-order-empty">No hay productos activos en esta categoría.</div>
            )}
          </section>

          <aside>
            <form onSubmit={openReview} className="new-order-cart">
              <div className="new-order-cart-header">
                <div>
                  <p className="new-order-eyebrow">Resumen</p>
                  <h2>Pedido actual</h2>
                </div>
                {cart.length > 0 && (
                  <button type="button" onClick={() => setCart([])} className="text-sm font-bold text-gray-500 hover:text-red-700">
                    Vaciar
                  </button>
                )}
              </div>

              <div className="max-h-[38rem] space-y-3 overflow-y-auto pr-1">
                {cart.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">
                    Agrega productos para empezar la comanda.
                  </div>
                ) : (
                  cart.map((item) => (
                    <div key={item.key} className="new-order-cart-item">
                      <div className="flex items-start justify-between gap-3">
                        <div>
                          <p className="new-order-cart-name">{item.product.name}</p>
                          <p className="new-order-cart-price">
                            {item.unitPrice > 0 ? `${formatMoney(item.unitPrice)} unidad` : 'Precio pendiente'}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => startEditCartItem(item)}
                            className="rounded border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-bold text-blue-700 hover:bg-blue-100"
                          >
                            Editar
                          </button>
                          <button
                            type="button"
                            onClick={() => removeItem(item.key)}
                            className="new-order-remove"
                          >
                            Eliminar
                          </button>
                        </div>
                      </div>

                      {item.modifiers.length > 0 && (
                        <ul className="mt-2 space-y-1 text-sm text-gray-600">
                          {item.modifiers.map((modifier) => (
                            <li key={modifier.id}>
                              {modifier.name} {Number(modifier.price) > 0 ? `+${formatMoney(Number(modifier.price))}` : ''}
                            </li>
                          ))}
                        </ul>
                      )}
                      {getCartItemConfigLines(item).length > 0 && (
                        <ul className="mt-2 space-y-1 text-sm text-gray-600">
                          {getCartItemConfigLines(item).map((line) => (
                            <li key={line}>{line}</li>
                          ))}
                        </ul>
                      )}

                      <div className="new-order-cart-footer">
                        <div className="new-order-quantity">
                          <button
                            type="button"
                            onClick={() => changeQuantity(item.key, -1)}
                            className="new-order-quantity-button"
                          >
                            -
                          </button>
                          <span>{item.quantity}</span>
                          <button
                            type="button"
                            onClick={() => changeQuantity(item.key, 1)}
                            className="new-order-quantity-button"
                          >
                            +
                          </button>
                        </div>
                        <div className="new-order-line-total">
                          <p>Subtotal</p>
                          <strong>{formatMoney(getLineSubtotal(item))}</strong>
                        </div>
                      </div>
                    </div>
                  ))
                )}
              </div>

              <label className="new-order-field">
                <span>Apellido</span>
                <input
                  value={customer.lastName}
                  onChange={(event) => setCustomer({ ...customer, lastName: event.target.value })}
                  className="new-order-input"
                  placeholder="Apellido del cliente (opcional)"
                  autoComplete="off"
                />
              </label>

              <label className="new-order-field">
                <span>Horario de retiro</span>
                <select
                  value={customer.pickupTime}
                  onChange={(event) => setCustomer({ ...customer, pickupTime: event.target.value })}
                  className="new-order-input"
                >
                  {pickupOptions.map((time) => (
                    <option key={time} value={time}>
                      {time}
                    </option>
                  ))}
                </select>
              </label>

              <label className="new-order-field">
                <span>Notas del pedido</span>
                <textarea
                  value={customer.notes}
                  onChange={(event) => setCustomer({ ...customer, notes: event.target.value })}
                  className="new-order-input min-h-20"
                  placeholder="Opcional"
                />
              </label>

              <div className="new-order-total">
                <div>
                  <span>Subtotal</span>
                  <span>{formatMoney(subtotal)}</span>
                </div>
                <div>
                  <span>Total</span>
                  <span>{formatMoney(total)}</span>
                </div>
              </div>

              <button type="submit" disabled={saving} className="new-order-submit">
                Revisar pedido
              </button>
            </form>
          </aside>
        </div>
      )}

      {modifierProduct && (
        <ModifierModal
          product={modifierProduct}
          addonModifiers={modifierGroups.addon}
          modificationModifiers={modifierGroups.modification}
          selectedModifierIds={selectedModifierIds}
          setSelectedModifierIds={setSelectedModifierIds}
          onCancel={() => setModifierProduct(null)}
          onConfirm={() =>
            addConfiguredProduct(
              modifierProduct,
              selectedModifierIds,
              defaultItemConfig(modifierProduct),
              null,
              getCapacityUnits(modifierProduct, defaultItemConfig(modifierProduct))
            )
          }
        />
      )}

      {configProduct && (
        <ProductConfigModal
          product={configProduct}
          dipOptions={availableDipOptions}
          initialConfig={editingCartItem?.itemConfig}
          initialComment={editingCartItem?.itemComment}
          initialQuantity={editingCartItem?.quantity}
          isEditing={Boolean(editingCartItem)}
          onCancel={() => {
            setConfigProduct(null);
            setEditingCartItem(null);
          }}
          onConfirm={(itemConfig, itemComment, capacityUnits, quantity) => {
            if (editingCartItem) {
              updateConfiguredCartItem(editingCartItem.key, itemConfig, itemComment, capacityUnits, quantity);
            } else {
              addConfiguredProduct(configProduct, [], itemConfig, itemComment, capacityUnits, quantity);
            }
          }}
        />
      )}

      {reviewOpen && (
        <ReviewModal
          cart={cart}
          customer={customer}
          total={total}
          saving={saving}
          isEditMode={isEditMode}
          onCancel={() => setReviewOpen(false)}
          onConfirm={confirmOrder}
        />
      )}
    </div>
  );
}

function ProductConfigModal({
  product,
  dipOptions,
  initialConfig,
  initialComment,
  initialQuantity,
  isEditing = false,
  onCancel,
  onConfirm,
}: {
  product: ProductWithCategory;
  dipOptions: string[];
  initialConfig?: OrderItemConfig | null;
  initialComment?: string | null;
  initialQuantity?: number;
  isEditing?: boolean;
  onCancel: () => void;
  onConfirm: (itemConfig: OrderItemConfig, itemComment: string | null, capacityUnits: number, quantity: number) => void;
}) {
  const isBurger = isCategory(product, 'HAMBURGUESAS') || normalizeText(product.category_name).includes('BURGER') || normalizeText(product.category_name).includes('HAMBURGUESA');
  const isExtra = !isBurger;
  const productName = normalizeText(product.name);
  const extraCfg = product.variant_prices?.extra_config;
  const showSeasoning = extraCfg ? extraCfg.allowSeasoning !== false : true;
  const configuredDips = extraCfg && Array.isArray(extraCfg.availableDips) ? extraCfg.availableDips : dipOptions;
  const baseMeatsBySize = { Simple: 1, Doble: 2, Triple: 3 };

  // Only sizes with price > 0 should appear for burgers
  const availableSizes = useMemo(() => {
    if (!isBurger) return ['Simple', 'Doble', 'Triple'] as const;
    const sizes = (['Simple', 'Doble', 'Triple'] as const).filter((option) => {
      const price = Number(product.variant_prices?.[option] ?? (option === 'Simple' ? product.price : 0));
      return price > 0;
    });
    return sizes.length > 0 ? sizes : (['Simple', 'Doble', 'Triple'] as const);
  }, [product, isBurger]);

  const initialBurgerConfig = initialConfig?.kind === 'burger' ? initialConfig : null;
  const initialExtraConfig = initialConfig?.kind === 'extra' ? initialConfig : null;

  const [meatSize, setMeatSize] = useState<'Simple' | 'Doble' | 'Triple'>(
    initialBurgerConfig?.meatSize && availableSizes.includes(initialBurgerConfig.meatSize)
      ? initialBurgerConfig.meatSize
      : availableSizes[0]
  );
  const [protein, setProtein] = useState<BurgerProtein>(initialBurgerConfig?.protein ?? 'carne');
  const [extraMeats, setExtraMeats] = useState(initialBurgerConfig?.extraMeats ?? 0);
  const [quantity, setQuantity] = useState(initialQuantity ?? 1);
  const [comment, setComment] = useState(initialComment ?? '');

  const positiveSeasoning: ExtraSeasoning = productName.includes('PAPA')
    ? 'Sazonadas'
    : (productName.includes('BONIATO') || productName.includes('BATATA'))
      ? 'Sazonados'
      : 'Con sazon';

  const defaultSeasoning: ExtraSeasoning = extraCfg?.defaultSeasoning
    ? extraCfg.defaultSeasoning
    : productName.includes('PAPA')
      ? 'Sazonadas'
      : (productName.includes('BONIATO') || productName.includes('BATATA'))
        ? 'Sazonados'
        : productName.includes('SAZONAD')
          ? 'Con sazon'
          : 'Sin sazon';

  const [seasoning, setSeasoning] = useState<ExtraSeasoning>(
    initialExtraConfig?.seasoning ?? defaultSeasoning
  );

  const initialDips = useMemo(() => {
    if (Array.isArray(initialExtraConfig?.dips)) {
      return initialExtraConfig.dips.filter(Boolean);
    }
    if (initialExtraConfig?.dip) {
      return [initialExtraConfig.dip];
    }
    return [];
  }, [initialExtraConfig]);

  const [selectedDips, setSelectedDips] = useState<string[]>(initialDips);

  const allDipOptions = useMemo(() => {
    const seen = new Set(configuredDips.map((d) => normalizeText(d)));
    const merged = [...configuredDips];
    for (const savedDip of selectedDips) {
      if (!seen.has(normalizeText(savedDip))) {
        seen.add(normalizeText(savedDip));
        merged.push(savedDip);
      }
    }
    return merged;
  }, [configuredDips, selectedDips]);

  function toggleDip(option: string) {
    setSelectedDips((current) =>
      current.includes(option)
        ? current.filter((d) => d !== option)
        : [...current, option]
    );
  }

  const totalMeats = isBurger && protein === 'carne' ? baseMeatsBySize[meatSize] + extraMeats : 0;

  function confirm() {
    if (isBurger) {
      const itemConfig: OrderItemConfig = {
        kind: 'burger',
        meatSize,
        baseMeats: baseMeatsBySize[meatSize],
        extraMeats,
        totalMeats,
        protein,
      };
      onConfirm(itemConfig, comment.trim() || null, totalMeats, quantity);
      return;
    }

    if (isExtra) {
      const itemConfig: OrderItemConfig = {
        kind: 'extra',
        ...(showSeasoning ? { seasoning } : {}),
        ...(selectedDips.length > 0 ? { dips: selectedDips } : {}),
      };
      onConfirm(itemConfig, comment.trim() || null, 0, quantity);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 p-3 sm:items-center">
      <div className="perez-modal max-h-[90vh] w-full max-w-xl overflow-y-auto">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold">{product.name}</h2>
            <p className="text-sm text-gray-500">Configura el producto para la comanda.</p>
          </div>
          <button type="button" onClick={onCancel} className="rounded-lg border border-red-100 px-3 py-2 text-sm font-bold hover:border-red-300">
            Cerrar
          </button>
        </div>

        {isBurger && (
          <div className="space-y-4">
            <section>
              <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Medallón</h3>
              <div className="grid grid-cols-2 gap-2">
                {([
                  { value: 'carne', label: 'Carne' },
                  { value: 'veggie', label: 'Veggie' },
                ] as const).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => {
                      setProtein(option.value);
                      if (option.value === 'veggie') setExtraMeats(0);
                    }}
                    className={`rounded-lg border-2 px-3 py-3 font-bold ${
                      protein === option.value ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </section>

            <section>
              <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Cantidad de carnes</h3>
              <div className={`grid gap-2 ${availableSizes.length === 1 ? 'grid-cols-1' : availableSizes.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}>
                {availableSizes.map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setMeatSize(option)}
                    className={`rounded-lg border-2 px-3 py-3 font-bold ${
                      meatSize === option ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                    }`}
                  >
                    <span className="block">{option}</span>
                    <span className="mt-1 block text-xs font-semibold opacity-75">
                      {formatMoney(Number(product.variant_prices?.[option] ?? product.price))}
                    </span>
                  </button>
                ))}
              </div>
            </section>

            {protein === 'carne' && (
            <section>
              <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Carnes adicionales</h3>
              <div className="grid grid-cols-3 gap-2">
                {[0, 1, 2].map((option) => (
                  <button
                    key={option}
                    type="button"
                    onClick={() => setExtraMeats(option)}
                    className={`rounded-lg border-2 px-3 py-3 font-bold ${
                      extraMeats === option ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                    }`}
                  >
                    {option === 0 ? 'Sin extra' : `+${option} carne${option === 1 ? '' : 's'}`}
                  </button>
                ))}
              </div>
                  <p className="mt-2 text-sm font-semibold text-gray-700">
                    Total: {totalMeats} medallón(es) · {formatMoney(getConfiguredUnitPrice(product, {
                      kind: 'burger', meatSize, baseMeats: baseMeatsBySize[meatSize], extraMeats, totalMeats,
                    }))}
                  </p>
            </section>
            )}

            <section>
              <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Cantidad</h3>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-red-200 bg-white text-xl font-black text-gray-800 transition hover:border-red-500 hover:bg-red-50 active:scale-95"
                >
                  -
                </button>
                <span className="w-10 text-center text-xl font-black text-gray-900">{quantity}</span>
                <button
                  type="button"
                  onClick={() => setQuantity((q) => q + 1)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-red-200 bg-white text-xl font-black text-gray-800 transition hover:border-red-500 hover:bg-red-50 active:scale-95"
                >
                  +
                </button>
              </div>
            </section>

            <label className="block">
              <span className="text-sm font-semibold text-gray-700">Comentario</span>
              <input
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-3"
                placeholder="sin cebolla, bien cocida, poca salsa..."
              />
            </label>
          </div>
        )}

        {isExtra && (
          <div className="space-y-4">
            {showSeasoning && (
              <section>
                <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Sazón</h3>
                <div className="grid grid-cols-2 gap-2">
                  {(['Sin sazon', positiveSeasoning] as const).map((option) => (
                    <button
                      key={option}
                      type="button"
                      onClick={() => setSeasoning(option)}
                      className={`rounded-lg border-2 px-3 py-3 font-bold ${
                        seasoning === option ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                      }`}
                    >
                      {option === 'Sin sazon' ? 'Sin sazón' : option === 'Con sazon' ? 'Con sazón' : option}
                    </button>
                  ))}
                </div>
              </section>
            )}

            {allDipOptions.length > 0 && (
              <section>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="text-xs font-bold uppercase text-gray-500">Dips opcionales (podés elegir varios)</h3>
                  {selectedDips.length > 0 && (
                    <span className="text-xs font-semibold text-red-700">
                      {selectedDips.length} {selectedDips.length === 1 ? 'seleccionado' : 'seleccionados'}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <button
                    type="button"
                    onClick={() => setSelectedDips([])}
                    className={`rounded-lg border-2 px-3 py-3 font-bold ${
                      selectedDips.length === 0 ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                    }`}
                  >
                    Sin dips
                  </button>
                  {allDipOptions.map((option) => {
                    const isSelected = selectedDips.includes(option);
                    return (
                      <button
                        key={option}
                        type="button"
                        onClick={() => toggleDip(option)}
                        className={`rounded-lg border-2 px-3 py-3 font-bold ${
                          isSelected ? 'border-red-600 bg-red-50 text-red-800' : 'border-red-100 text-gray-700'
                        }`}
                      >
                        {isSelected ? `✓ ${option}` : option}
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            <section>
              <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">Cantidad</h3>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-red-200 bg-white text-xl font-black text-gray-800 transition hover:border-red-500 hover:bg-red-50 active:scale-95"
                >
                  -
                </button>
                <span className="w-10 text-center text-xl font-black text-gray-900">{quantity}</span>
                <button
                  type="button"
                  onClick={() => setQuantity((q) => q + 1)}
                  className="flex h-11 w-11 items-center justify-center rounded-xl border-2 border-red-200 bg-white text-xl font-black text-gray-800 transition hover:border-red-500 hover:bg-red-50 active:scale-95"
                >
                  +
                </button>
              </div>
            </section>

            <label className="block">
              <span className="text-sm font-semibold text-gray-700">Comentario</span>
              <input
                value={comment}
                onChange={(event) => setComment(event.target.value)}
                className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-3"
                placeholder="sin sal, bien crocantes..."
              />
            </label>
          </div>
        )}

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          <button type="button" onClick={confirm} className="btn-primary">
            {isEditing ? 'Guardar cambios' : `Agregar al pedido ${quantity > 1 ? `(${quantity})` : ''}`}
          </button>
          <button type="button" onClick={onCancel} className="btn-secondary">
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
}

function ModifierModal({
  product,
  addonModifiers,
  modificationModifiers,
  selectedModifierIds,
  setSelectedModifierIds,
  onCancel,
  onConfirm,
}: {
  product: ProductWithCategory;
  addonModifiers: Modifier[];
  modificationModifiers: Modifier[];
  selectedModifierIds: string[];
  setSelectedModifierIds: (ids: string[]) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  function toggleModifier(id: string, checked: boolean) {
    setSelectedModifierIds(
      checked ? [...selectedModifierIds, id] : selectedModifierIds.filter((modifierId) => modifierId !== id)
    );
  }

  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 p-3 sm:items-center">
      <div className="perez-modal w-full max-w-xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold">{product.name}</h2>
            <p className="text-sm text-gray-500">Selecciona modificadores</p>
          </div>
          <button type="button" onClick={onCancel} className="rounded-lg border border-red-100 px-3 py-2 text-sm font-bold hover:border-red-300">
            Cerrar
          </button>
        </div>

        <ModifierGroup title="Adicionales" modifiers={addonModifiers} selectedIds={selectedModifierIds} onToggle={toggleModifier} />
        <ModifierGroup title="Cambios" modifiers={modificationModifiers} selectedIds={selectedModifierIds} onToggle={toggleModifier} />

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          <button type="button" onClick={onConfirm} className="btn-primary">
            Agregar al pedido
          </button>
          <button type="button" onClick={onCancel} className="btn-secondary">
            Cancelar
          </button>
        </div>
      </div>
    </div>
  );
}

function ModifierGroup({
  title,
  modifiers,
  selectedIds,
  onToggle,
}: {
  title: string;
  modifiers: Modifier[];
  selectedIds: string[];
  onToggle: (id: string, checked: boolean) => void;
}) {
  if (modifiers.length === 0) return null;

  return (
    <section className="mb-4">
      <h3 className="mb-2 text-xs font-bold uppercase text-gray-500">{title}</h3>
      <div className="grid gap-2 sm:grid-cols-2">
        {modifiers.map((modifier) => (
          <label key={modifier.id} className="flex items-center gap-3 rounded-lg border border-gray-200 p-3">
            <input
              type="checkbox"
              checked={selectedIds.includes(modifier.id)}
              onChange={(event) => onToggle(modifier.id, event.target.checked)}
              className="h-5 w-5"
            />
            <span className="min-w-0">
              <span className="block font-semibold">{modifier.name}</span>
              <span className="text-sm text-gray-500">{formatMoney(Number(modifier.price))}</span>
            </span>
          </label>
        ))}
      </div>
    </section>
  );
}

function ReviewModal({
  cart,
  customer,
  total,
  saving,
  isEditMode = false,
  onCancel,
  onConfirm,
}: {
  cart: CartItem[];
  customer: CustomerForm;
  total: number;
  saving: boolean;
  isEditMode?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/40 p-3 sm:items-center">
      <div className="perez-modal max-h-[90vh] w-full max-w-2xl overflow-y-auto">
        <h2 className="text-xl font-bold">{isEditMode ? 'Revisar cambios' : 'Revisar pedido'}</h2>
        <p className="mt-1 text-sm text-gray-500">
          {customer.lastName.trim() || 'Sin nombre'} - Retiro: {customer.pickupTime}
        </p>

        <OrderSummary cart={cart} className="mt-4" />

        {customer.notes.trim() && (
          <div className="mt-4 rounded-lg bg-gray-50 p-3 text-sm text-gray-700">
            <span className="font-semibold">Notas: </span>
            {customer.notes.trim()}
          </div>
        )}

        <div className="mt-4 flex items-center justify-between rounded-lg border border-red-100 bg-red-50/70 p-4 text-xl font-bold">
          <span>Total</span>
          <span>{formatMoney(total)}</span>
        </div>

        <div className="mt-5 grid gap-2 sm:grid-cols-2">
          <button type="button" onClick={onConfirm} disabled={saving} className="btn-primary">
            {saving ? 'Guardando...' : isEditMode ? 'Guardar cambios' : 'Confirmar pedido'}
          </button>
          <button type="button" onClick={onCancel} disabled={saving} className="btn-secondary">
            Seguir editando
          </button>
        </div>
      </div>
    </div>
  );
}

function OrderSummary({ cart, className = '', compact = false }: { cart: CartItem[]; className?: string; compact?: boolean }) {
  return (
    <div className={`space-y-3 ${className}`}>
      {cart.map((item) => (
        <div key={item.key} className={compact ? '' : 'rounded-lg border border-gray-200 p-3'}>
          <div className="flex items-start justify-between gap-3">
            <div>
              <p className="font-bold">
                {item.quantity}x {item.product.name}
              </p>
              {item.modifiers.length > 0 && (
                <ul className="mt-1 space-y-1 text-sm text-gray-600">
                  {item.modifiers.map((modifier) => (
                    <li key={modifier.id}>
                      {modifier.name} {Number(modifier.price) > 0 ? `+${formatMoney(Number(modifier.price))}` : ''}
                    </li>
                  ))}
                </ul>
              )}
              {getCartItemConfigLines(item).length > 0 && (
                <ul className="mt-1 space-y-1 text-sm text-gray-600">
                  {getCartItemConfigLines(item).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
            <p className="font-semibold">{formatMoney(getLineSubtotal(item))}</p>
          </div>
        </div>
      ))}
    </div>
  );
}
