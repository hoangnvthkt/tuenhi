import { X, Files } from '@phosphor-icons/react';
import { formatPosMoney } from '../model/format-money';
/* eslint-disable react-hooks/set-state-in-effect */
import { usePrivateQueryKey } from '@/features/auth';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { PosDraftStatus } from '../components/PosDraftStatus';
import { isDraftDirty } from '../model/draft-save-state';
import { useQuery } from '@tanstack/react-query';
import { useOnlineStatus } from '@/shared/hooks/use-online-status';
import {
  createCatalogApi,
  type ProductBundle,
  type ProductCatalogItem,
} from '@/features/catalog';
import { createDirectoryApi, type CustomerItem } from '@/features/directories';
import {
  createCustomerExplorerApi,
  type CustomerDetail,
} from '@/features/connected-explorer';
import { createSettingsApi } from '@/features/settings';
import { useSession } from '@/features/auth';
import { createSalesApi } from '../api/sales-api';
import type { Sale } from '../api/sales-schemas';
import { DraftPrintDialog } from '../components/DraftPrintDialog';
import { CartPanel } from '../components/CartPanel';
import { PosBundlePicker } from '../components/PosBundlePicker';
import { PosDraftsPanel } from '../components/PosDraftsPanel';
import { addBundleToCart } from '../model/pos-bundle';
import { CheckoutDialog } from '../components/CheckoutDialog';
import { ProductPicker } from '../components/ProductPicker';
import { PrefilledProductIntent } from '../components/PrefilledProductIntent';
import { PrefilledCustomerIntent } from '../components/PrefilledCustomerIntent';
import type { PosCartItem, PosPaymentMethod } from '../model/pos-types';
import {
  acquirePosEditorLease,
  migrateLegacyPosCart,
  ownsPosEditorLease,
  posCartSnapshotStorageKey,
  posEditorLeaseStorageKey,
  readPosCartSnapshot,
  refreshPosEditorLease,
  releasePosEditorLease,
  removePosCartSnapshot,
  resolvePosCartSnapshot,
  writeOwnedPosCartSnapshot,
  type PosCartIdentity,
  type PosCartSnapshotV2,
} from '../model/pos-storage';
import {
  calculatePosTotals,
  withLineQuantity,
  withUnitDiscount,
} from '../model/pos-totals';
import { usePosCommands } from '../hooks/use-pos-commands';
import {
  INTEGER_FINAL,
  incrementCanonicalInteger,
} from '@/shared/lib/numeric/canonical-number';

const POS_TAB_ID_KEY = 'tuenhi:pos:tab-id';

function getPosTabId() {
  try {
    const current = sessionStorage.getItem(POS_TAB_ID_KEY);
    if (current) return current;
    const created = crypto.randomUUID();
    sessionStorage.setItem(POS_TAB_ID_KEY, created);
    return created;
  } catch {
    return crypto.randomUUID();
  }
}

export function PosPage() {
  const privateKey = usePrivateQueryKey();
  const navigate = useNavigate();
  const { saleId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const online = useOnlineStatus();
  const { session } = useSession();
  const [salesApi] = useState(createSalesApi);
  const [catalogApi] = useState(createCatalogApi);
  const [directoryApi] = useState(createDirectoryApi);
  const [customerExplorerApi] = useState(createCustomerExplorerApi);
  const [settingsApi] = useState(createSettingsApi);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [items, setItems] = useState<PosCartItem[]>([]);
  const [channelId, setChannelId] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [orderDiscount, setOrderDiscount] = useState('0');
  const [note, setNote] = useState('');
  const [draft, setDraft] = useState<Sale | null>(null);
  const [localSaved, setLocalSaved] = useState(false);
  const [failedSaveFingerprint, setFailedSaveFingerprint] = useState<
    string | null
  >(null);
  const [payment, setPayment] = useState<PosPaymentMethod | null>(null);
  const [cartWarning, setCartWarning] = useState<
    'INVALID_PAYLOAD' | 'DISCARDED_LINES' | null
  >(null);
  const [staleCartWarning, setStaleCartWarning] = useState(false);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [focusedProduct, setFocusedProduct] =
    useState<ProductCatalogItem | null>(null);
  const [focusWarning, setFocusWarning] = useState<string | null>(null);
  const [linkedCustomer, setLinkedCustomer] = useState<CustomerItem | null>(
    null,
  );
  const [customerIntentVisible, setCustomerIntentVisible] = useState(false);
  const [customerIntentWarning, setCustomerIntentWarning] = useState<
    string | null
  >(null);
  const [tabId] = useState(getPosTabId);
  const [draftsOpen, setDraftsOpen] = useState(false);
  const [bundleWarning, setBundleWarning] = useState<string | null>(null);
  const revisionRef = useRef(0);
  const customerSelectionRevisionRef = useRef(0);
  const customerIntentRevisionRef = useRef(0);
  const draftVersionRef = useRef<number | null>(null);
  const identity = useMemo<PosCartIdentity>(
    () => (saleId ? { kind: 'DRAFT', saleId } : { kind: 'NEW' }),
    [saleId],
  );
  const writerIdentityRef = useRef(identity);
  const focusProductId = searchParams.get('focusProduct');
  const linkedCustomerId = searchParams.get('customerId');
  const clearFocusProduct = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('focusProduct');
    setSearchParams(next, { replace: true });
    setFocusedProduct(null);
  }, [searchParams, setSearchParams]);
  const clearCustomerIntent = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete('customerId');
    setSearchParams(next, { replace: true });
    setCustomerIntentVisible(false);
    setCustomerIntentWarning(null);
  }, [searchParams, setSearchParams]);
  useEffect(() => {
    let active = true;
    if (!focusProductId || saleId) return;
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        focusProductId,
      )
    ) {
      setFocusWarning('Liên kết sản phẩm không hợp lệ và đã được bỏ qua.');
      return;
    }
    setFocusWarning(null);
    catalogApi
      .detail(focusProductId)
      .then((product) => {
        if (!active) return;
        if (!product.isActive) {
          setFocusWarning('Sản phẩm trong liên kết đã ngừng hoạt động.');
          return;
        }
        setFocusedProduct(product);
        setSearch(product.sku);
      })
      .catch(() => {
        if (active)
          setFocusWarning(
            'Không thể mở sản phẩm từ liên kết. Vui lòng thử lại.',
          );
      });
    return () => {
      active = false;
    };
  }, [catalogApi, focusProductId, saleId]);
  useEffect(() => {
    let active = true;
    if (!linkedCustomerId) return;
    setCustomerIntentVisible(false);
    setCustomerIntentWarning(null);
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        linkedCustomerId,
      )
    ) {
      setCustomerIntentWarning(
        'Liên kết khách hàng không hợp lệ và đã được bỏ qua.',
      );
      return;
    }
    const capturedRevision = customerSelectionRevisionRef.current;
    customerIntentRevisionRef.current = capturedRevision;
    customerExplorerApi
      .customerDetail({ customerId: linkedCustomerId })
      .then((customer: CustomerDetail) => {
        if (!active) return;
        if (!customer.isActive) {
          setCustomerIntentWarning(
            'Khách hàng trong liên kết đã ngừng hoạt động.',
          );
          return;
        }
        setLinkedCustomer({
          id: customer.id,
          code: customer.code,
          customerType: customer.customerType,
          name: customer.name,
          phone: customer.phone,
          email: customer.email,
          address: customer.address,
          companyName: customer.companyName,
          taxCode: customer.taxCode,
          customerGroup: customer.customerGroup,
          notes: customer.notes,
          isActive: customer.isActive,
          version: customer.version,
        });
        setCustomerIntentVisible(true);
      })
      .catch(() => {
        if (active) {
          setCustomerIntentWarning(
            'Không thể mở khách hàng từ liên kết. Vui lòng thử lại.',
          );
        }
      });
    return () => {
      active = false;
    };
  }, [customerExplorerApi, linkedCustomerId]);
  const canDiscount = Boolean(
    session?.permissions.includes('sale.discount.apply'),
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedSearch(search), 225);
    return () => window.clearTimeout(timer);
  }, [search]);
  const catalog = useQuery({
    queryKey: privateKey(...['pos-products', debouncedSearch]),
    queryFn: () =>
      catalogApi.list({ search: debouncedSearch.trim(), limit: 30 }),
    enabled: Boolean(search.trim()) && Boolean(debouncedSearch.trim()),
  });
  const drafts = useQuery({
    queryKey: privateKey(...['sales', 'pos-drafts']),
    queryFn: () => salesApi.list({ status: 'DRAFT' }),
    enabled: online,
  });
  const bundles = useQuery({
    queryKey: privateKey('catalog', 'bundles', false),
    queryFn: () => catalogApi.listBundles(),
  });
  const channels = useQuery({
    queryKey: privateKey(...['pos-channels']),
    queryFn: () => settingsApi.listSalesChannels(false),
  });
  const customers = useQuery({
    queryKey: privateKey(...['pos-customers']),
    queryFn: () => directoryApi.listCustomers({ limit: 100 }),
  });
  const detail = useQuery({
    queryKey: privateKey(...['sale', saleId]),
    queryFn: () => salesApi.detail(saleId!),
    enabled: Boolean(saleId),
  });
  useEffect(() => {
    if (!channelId && channels.data) {
      setChannelId(
        channels.data.find((x) => x.code === 'IN_STORE')?.id ??
          channels.data[0]?.id ??
          '',
      );
    }
  }, [channelId, channels.data]);
  const restoreSnapshot = useCallback((snapshot: PosCartSnapshotV2) => {
    revisionRef.current = snapshot.revision;
    setItems(snapshot.items);
    if (snapshot.channelId) setChannelId(snapshot.channelId);
    setCustomerId(snapshot.customerId);
    setOrderDiscount(snapshot.orderDiscount);
    setNote(snapshot.note);
  }, []);

  useEffect(() => {
    const userId = session?.userId;
    if (!userId) return;
    setWorkspaceReady(false);
    setItems([]);
    setChannelId('');
    setCustomerId('');
    setOrderDiscount('0');
    setNote('');
    setDraft(null);
    setLocalSaved(false);
    setFailedSaveFingerprint(null);
    setCartWarning(null);
    setStaleCartWarning(false);
    revisionRef.current = 0;
    draftVersionRef.current = null;
    const acquired = acquirePosEditorLease({
      userId,
      identity,
      tabId,
      now: new Date(),
    });
    setCanEdit(acquired);

    if (identity.kind === 'NEW') {
      const migrated = acquired
        ? migrateLegacyPosCart({ userId, tabId, now: new Date() })
        : undefined;
      const snapshot =
        migrated && !migrated.invalidPayload
          ? migrated.snapshot
          : readPosCartSnapshot(userId, identity);
      // Older builds could leave a held or sold order's copy in the new cart.
      if (snapshot?.serverVersion != null)
        removePosCartSnapshot(userId, identity);
      else if (snapshot) restoreSnapshot(snapshot);
      setCartWarning(
        migrated?.invalidPayload
          ? 'INVALID_PAYLOAD'
          : migrated?.discardedLineCount
            ? 'DISCARDED_LINES'
            : null,
      );
      setWorkspaceReady(true);
    }

    const leaseKey = posEditorLeaseStorageKey(userId, identity);
    const snapshotKey = posCartSnapshotStorageKey(userId, identity);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== leaseKey && event.key !== snapshotKey) return;
      const ownsLease = ownsPosEditorLease({ userId, identity, tabId });
      setCanEdit(ownsLease);
      if (ownsLease) return;
      const snapshot = readPosCartSnapshot(userId, identity);
      const resolved = resolvePosCartSnapshot(
        snapshot,
        identity.kind === 'DRAFT' ? draftVersionRef.current : null,
      );
      if (resolved.status === 'RESTORE') restoreSnapshot(resolved.snapshot);
    };
    window.addEventListener('storage', onStorage);
    const heartbeat = window.setInterval(() => {
      const refreshed = refreshPosEditorLease({
        userId,
        identity,
        tabId,
        now: new Date(),
      });
      if (!refreshed) setCanEdit(false);
    }, 10_000);

    return () => {
      window.removeEventListener('storage', onStorage);
      window.clearInterval(heartbeat);
      releasePosEditorLease({ userId, identity, tabId });
    };
  }, [identity, restoreSnapshot, session?.userId, tabId]);

  useEffect(() => {
    if (!detail.data || identity.kind !== 'DRAFT' || !session?.userId) return;
    const serverDraft = detail.data;
    draftVersionRef.current = serverDraft.version;
    setDraft(serverDraft);
    const local = resolvePosCartSnapshot(
      readPosCartSnapshot(session.userId, identity),
      serverDraft.version,
    );
    if (local.status === 'RESTORE') {
      restoreSnapshot(local.snapshot);
      setStaleCartWarning(false);
    } else {
      setChannelId(serverDraft.salesChannelId);
      setCustomerId(serverDraft.customerId ?? '');
      setOrderDiscount(serverDraft.orderDiscountTotal);
      setNote(serverDraft.note ?? '');
      setItems(serverDraft.lines.map((line) => ({ ...line, onHandQty: '0' })));
      setStaleCartWarning(local.status === 'STALE');
    }
    setWorkspaceReady(true);
  }, [detail.data, identity, restoreSnapshot, session?.userId]);

  useEffect(() => {
    // The commit that changes identity still holds the previous cart's state.
    if (writerIdentityRef.current !== identity) {
      writerIdentityRef.current = identity;
      return;
    }
    const userId = session?.userId;
    if (!userId || !workspaceReady || !canEdit) return;
    // A server draft never belongs to the new cart: this is the render between
    // saving a new cart and moving to its draft route, which must not copy the
    // sold or held lines back into the new cart.
    if (identity.kind === 'NEW' && draft?.version != null) return;
    const nextRevision = revisionRef.current + 1;
    const saved = writeOwnedPosCartSnapshot({
      snapshot: {
        version: 2,
        userId,
        identity,
        serverVersion: draft?.version ?? null,
        revision: nextRevision,
        updatedAt: new Date().toISOString(),
        lastWriterTabId: tabId,
        items,
        channelId,
        customerId,
        orderDiscount,
        note,
      },
      tabId,
      now: new Date(),
    });
    setLocalSaved(saved);
    if (saved) revisionRef.current = nextRevision;
    else if (!ownsPosEditorLease({ userId, identity, tabId, now: new Date() }))
      setCanEdit(false);
  }, [
    canEdit,
    channelId,
    customerId,
    draft?.version,
    identity,
    items,
    note,
    orderDiscount,
    session?.userId,
    tabId,
    workspaceReady,
  ]);

  const takeOver = () => {
    const userId = session?.userId;
    if (!userId) return;
    const acquired = acquirePosEditorLease({
      userId,
      identity,
      tabId,
      now: new Date(),
      force: true,
    });
    if (!acquired) return;
    const snapshot = resolvePosCartSnapshot(
      readPosCartSnapshot(userId, identity),
      identity.kind === 'DRAFT' ? draftVersionRef.current : null,
    );
    if (snapshot.status === 'RESTORE') restoreSnapshot(snapshot.snapshot);
    setCanEdit(true);
  };
  const totals = useMemo(
    () => calculatePosTotals(items, orderDiscount),
    [items, orderDiscount],
  );
  const customerOptions = useMemo(() => {
    const listed = customers.data?.items ?? [];
    if (!linkedCustomer || listed.some((item) => item.id === linkedCustomer.id))
      return listed;
    return [...listed, linkedCustomer];
  }, [customers.data?.items, linkedCustomer]);
  const add = (product: {
    id: string;
    name: string;
    sku: string;
    unitName: string;
    currentSalePrice: string | null;
    onHandQty: string;
    primaryImagePath?: string | null;
  }) => {
    const salePrice = product.currentSalePrice;
    if (!salePrice) return;
    setItems((current) => {
      const found = current.find((x) => x.productId === product.id);
      if (found)
        return current.map((x) =>
          x.productId === product.id
            ? withLineQuantity(
                x,
                INTEGER_FINAL.test(x.quantity)
                  ? incrementCanonicalInteger(x.quantity)
                  : '1',
              )
            : x,
        );
      return [
        ...current,
        {
          productId: product.id,
          productName: product.name,
          sku: product.sku,
          unitName: product.unitName,
          quantity: '1',
          unitSalePrice: salePrice,
          lineDiscountAmount: '0',
          lineOrder: current.length,
          onHandQty: product.onHandQty,
          primaryImagePath: product.primaryImagePath,
        },
      ];
    });
  };
  const addBundle = (bundle: ProductBundle) => {
    const { items: next, skipped } = addBundleToCart(items, bundle.lines);
    setItems(next);
    setBundleWarning(
      skipped.length
        ? `Đã bỏ qua: ${skipped.join(', ')} (ngừng kinh doanh hoặc chưa có giá).`
        : null,
    );
  };
  const update = (
    id: string,
    field: 'quantity' | 'unitDiscountAmount' | 'note',
    value: string,
  ) => {
    if (field === 'note') {
      setItems((current) =>
        current.map((x) => (x.productId === id ? { ...x, note: value } : x)),
      );
      return;
    }
    if (field === 'quantity' && value === '0') {
      setItems((current) => current.filter((item) => item.productId !== id));
      return;
    }
    setItems((current) =>
      current.map((x) =>
        x.productId !== id
          ? x
          : field === 'quantity'
            ? withLineQuantity(x, value)
            : withUnitDiscount(x, value),
      ),
    );
  };
  const {
    discard,
    checkoutPending,
    pendingPayment,
    reconcilePayment,
    pay,
    save,
    saving,
    preparePrint,
    provisionalDocument,
    closePrint,
  } = usePosCommands({
    api: salesApi,
    online,
    userId: session?.userId,
    saleId,
    draft,
    items,
    customerId,
    channelId,
    orderDiscount,
    note,
    canDiscount,
    payment,
    setDraft,
    setItems,
    setPayment,
    onStartNew: () => {
      setDraft(null);
      setItems([]);
      setChannelId('');
      setCustomerId('');
      setOrderDiscount('0');
      setNote('');
      setStaleCartWarning(false);
    },
  });
  useEffect(() => {
    if (
      !customerIntentVisible ||
      !linkedCustomer ||
      !workspaceReady ||
      saving ||
      checkoutPending ||
      provisionalDocument
    )
      return;
    if (customerId === linkedCustomer.id) {
      clearCustomerIntent();
      return;
    }
    if (
      !customerId &&
      canEdit &&
      customerSelectionRevisionRef.current === customerIntentRevisionRef.current
    ) {
      setCustomerId(linkedCustomer.id);
      clearCustomerIntent();
    }
  }, [
    canEdit,
    clearCustomerIntent,
    customerId,
    customerIntentVisible,
    checkoutPending,
    linkedCustomer,
    saving,
    provisionalDocument,
    workspaceReady,
  ]);

  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const target = event.target;
      const targetIsEditable =
        target instanceof HTMLElement &&
        (target.matches('input, textarea, select') || target.isContentEditable);
      if ((event.key === '/' || event.key === 'F2') && !targetIsEditable) {
        event.preventDefault();
        document.getElementById('pos-product-search')?.focus();
        return;
      }
      if (
        event.key === 'Enter' &&
        (event.ctrlKey || event.metaKey) &&
        !payment &&
        !provisionalDocument &&
        workspaceReady &&
        canEdit &&
        online &&
        !saving &&
        !checkoutPending &&
        items.length > 0
      ) {
        event.preventDefault();
        setPayment('CASH');
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, [
    canEdit,
    checkoutPending,
    items.length,
    online,
    payment,
    provisionalDocument,
    saving,
    workspaceReady,
  ]);
  const saveFingerprint = JSON.stringify([
    items,
    customerId,
    channelId,
    orderDiscount,
    note,
    draft?.version,
  ]);
  const dirty = isDraftDirty(draft, {
    items,
    customerId,
    channelId,
    orderDiscount,
    note,
  });
  return (
    <main inert={Boolean(provisionalDocument)} className="pos-page">
      <div className="pos-titlebar">
        <Link to="/sales" aria-label="Đóng bán hàng" className="pos-close">
          <X size={23} />
        </Link>
        <div className="flex-1">
          <h1 className="text-2xl font-semibold text-slate-950">Bán hàng</h1>
          <p className="sr-only">Tìm hàng, lập giỏ và thanh toán.</p>
        </div>
        <button
          type="button"
          aria-label="Đơn tạm"
          className="pos-close pos-drafts-toggle"
          onClick={() => setDraftsOpen(true)}
        >
          <Files size={24} aria-hidden="true" />
          {drafts.data?.items.length ? (
            <span className="pos-drafts-badge">{drafts.data.items.length}</span>
          ) : null}
        </button>
        {draft ? (
          <button
            onClick={discard}
            className="min-h-11 rounded-lg border border-red-200 px-3 text-sm font-medium text-red-700"
            disabled={!online || saving || !canEdit || checkoutPending}
          >
            Bỏ đơn tạm
          </button>
        ) : null}
      </div>
      {workspaceReady ? (
        <PosDraftStatus
          draftId={draft?.id ?? null}
          updatedAt={draft?.updatedAt ?? null}
          dirty={dirty}
          saving={saving}
          saveFailed={failedSaveFingerprint === saveFingerprint}
          localSaved={localSaved}
          canEdit={canEdit}
        />
      ) : null}
      {cartWarning ? (
        <p
          role="alert"
          className="mb-5 rounded-lg bg-amber-50 p-3 text-sm text-amber-800"
        >
          {cartWarning === 'INVALID_PAYLOAD'
            ? 'Không thể phục hồi giỏ cũ trên thiết bị. Dữ liệu lỗi đã được bỏ qua.'
            : 'Một số dòng trong giỏ cũ có số lượng lẻ nên đã được bỏ.'}
        </p>
      ) : null}
      {staleCartWarning ? (
        <p
          role="alert"
          className="mb-5 rounded-lg bg-amber-50 p-3 text-sm text-amber-800"
        >
          Giỏ lưu trên thiết bị đã cũ. Hệ thống đang dùng bản nháp mới nhất từ
          máy chủ.
        </p>
      ) : null}
      {workspaceReady && !canEdit ? (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
          <p>Giỏ hàng đang được chỉnh sửa ở tab khác.</p>
          <button
            type="button"
            onClick={takeOver}
            className="min-h-11 rounded-lg border border-amber-700 px-3 font-semibold"
          >
            Tiếp tục ở tab này
          </button>
        </div>
      ) : null}
      <PrefilledCustomerIntent
        customer={customerIntentVisible ? linkedCustomer : null}
        warning={customerIntentWarning}
        currentCustomerId={customerId}
        disabled={
          !workspaceReady ||
          !canEdit ||
          saving ||
          checkoutPending ||
          !!payment ||
          Boolean(provisionalDocument)
        }
        onReplace={() => {
          if (
            !linkedCustomer ||
            !workspaceReady ||
            !canEdit ||
            saving ||
            checkoutPending ||
            provisionalDocument
          )
            return;
          setCustomerId(linkedCustomer.id);
          clearCustomerIntent();
        }}
        onKeep={clearCustomerIntent}
        onDismiss={clearCustomerIntent}
      />
      {checkoutPending ? (
        <section
          aria-label="Đối soát thanh toán"
          className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4"
        >
          <p className="font-semibold">Thanh toán đang chờ xác định kết quả</p>
          <p className="text-sm">
            Giỏ hàng tạm khóa để giữ nguyên giao dịch đã gửi.
          </p>
          {pendingPayment ? (
            <p className="mt-1 text-sm">
              Giao dịch ban đầu: {formatPosMoney(pendingPayment.total)} ·{' '}
              {pendingPayment.method === 'CASH'
                ? 'Tiền mặt'
                : pendingPayment.method === 'BANK_TRANSFER'
                  ? 'Chuyển khoản'
                  : 'Kết hợp / Ghi nợ'}
            </p>
          ) : (
            <p className="mt-1 text-sm">
              Kiểm tra kết quả trên máy chủ; không gửi lại khi chưa có thông tin
              giao dịch ban đầu.
            </p>
          )}
          <button
            type="button"
            disabled={!online || saving}
            onClick={() => void reconcilePayment()}
            className="mt-2 min-h-11 rounded-lg border border-amber-700 px-3 font-semibold"
          >
            Đối soát giao dịch
          </button>
        </section>
      ) : null}
      <fieldset
        disabled={
          !workspaceReady || !canEdit || saving || !!payment || checkoutPending
        }
        className="pos-workspace min-w-0 disabled:opacity-75"
      >
        <div className="pos-search-area">
          <PrefilledProductIntent
            product={focusedProduct}
            warning={focusWarning}
            disabled={!canEdit}
            onDismiss={clearFocusProduct}
            onAdd={(product) => {
              add(product);
              clearFocusProduct();
            }}
          />
          <ProductPicker
            onCreate={
              session?.permissions.includes('catalog.basic.manage')
                ? () => navigate('/products/new')
                : undefined
            }
            search={search}
            resolvedSearch={debouncedSearch}
            products={
              search.trim() === debouncedSearch.trim()
                ? (catalog.data?.items ?? [])
                : []
            }
            isLoading={
              Boolean(search.trim()) &&
              (catalog.isFetching || search.trim() !== debouncedSearch.trim())
            }
            onSearchChange={(value) => {
              if (focusedProduct && value !== focusedProduct.sku) {
                clearFocusProduct();
              }
              setSearch(value);
            }}
            onExactLookup={async (value) =>
              (await catalogApi.list({ search: value, limit: 30 })).items
            }
            onAdd={(product) => {
              add(product);
              if (focusedProduct?.id === product.id) clearFocusProduct();
            }}
          />
          <PosBundlePicker
            status={
              bundles.isLoading
                ? 'loading'
                : bundles.isError
                  ? 'error'
                  : 'ready'
            }
            bundles={bundles.data ?? []}
            onRetry={() => void bundles.refetch()}
            warning={bundleWarning}
            onPick={addBundle}
          />
          {search.trim() && catalog.isError ? (
            <p role="alert" className="px-4 py-2 text-sm text-red-700">
              Không thể tìm hàng.{' '}
              <button
                type="button"
                className="underline"
                onClick={() => void catalog.refetch()}
              >
                Thử lại
              </button>
            </p>
          ) : null}
        </div>
        <CartPanel
          items={items}
          channels={channels.data ?? []}
          customers={customerOptions}
          channelId={channelId}
          customerId={customerId}
          orderDiscount={orderDiscount}
          note={note}
          subtotal={totals.subtotal}
          itemsTotal={totals.itemsTotal}
          discountTotal={totals.discountTotal}
          total={totals.total}
          canDiscount={canDiscount}
          online={online}
          saving={saving}
          onUpdateLine={update}
          onRemoveLine={(id) =>
            setItems((current) =>
              current.filter((line) => line.productId !== id),
            )
          }
          onChannelChange={setChannelId}
          onCustomerChange={(value) => {
            customerSelectionRevisionRef.current += 1;
            setCustomerId(value);
          }}
          onOrderDiscountChange={setOrderDiscount}
          onNoteChange={setNote}
          onPrint={() => void preparePrint()}
          onSave={() => {
            setFailedSaveFingerprint(null);
            void save({ startNew: true }).then((result) => {
              if (!result) setFailedSaveFingerprint(saveFingerprint);
            });
          }}
          onCheckout={() => setPayment('CASH')}
        />
      </fieldset>
      <PosDraftsPanel
        status={
          drafts.isLoading ? 'loading' : drafts.isError ? 'error' : 'ready'
        }
        items={drafts.data?.items ?? []}
        hasMore={Boolean(drafts.data?.nextCursor)}
        currentSaleId={saleId}
        open={draftsOpen}
        onRetry={() => void drafts.refetch()}
        onClose={() => setDraftsOpen(false)}
      />
      {provisionalDocument ? (
        <DraftPrintDialog document={provisionalDocument} onClose={closePrint} />
      ) : null}
      {payment && !checkoutPending ? (
        <CheckoutDialog
          payment={payment}
          total={totals.total}
          customerId={customerId}
          saving={saving}
          onPaymentChange={setPayment}
          onCancel={() => setPayment(null)}
          onConfirm={(proofFile, allocation) => void pay(proofFile, allocation)}
        />
      ) : null}
    </main>
  );
}
