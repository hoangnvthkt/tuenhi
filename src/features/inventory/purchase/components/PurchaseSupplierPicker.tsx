import { usePrivateQueryKey } from '@/features/auth';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SearchSelect } from '@/shared/ui/forms/SearchSelect';
import { Link } from 'react-router';
import {
  SupplierForm,
  type DirectoryApi,
  type DirectoryCursor,
  type SupplierItem,
} from '@/features/directories';
import type { ConnectedExplorerApi } from '@/features/connected-explorer';

export function PurchaseSupplierPicker({
  api,
  explorerApi,
  supplierId,
  supplierName,
  seeds,
  onChange,
  onEditingChange,
  editable,
  canRead,
  canManage,
  online,
}: {
  api: DirectoryApi;
  explorerApi: ConnectedExplorerApi;
  supplierId: string;
  supplierName?: string | null;
  seeds: SupplierItem[];
  onChange: (id: string) => void;
  onEditingChange: (editing: boolean) => void;
  editable: boolean;
  canRead: boolean;
  canManage: boolean;
  online: boolean;
}) {
  const privateKey = usePrivateQueryKey();
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<{ item: SupplierItem | null } | null>(
    null,
  );
  const [savedSupplier, setSavedSupplier] = useState<SupplierItem | null>(null);
  const [supplierSaving, setSupplierSaving] = useState(false);
  const openEditor = (item: SupplierItem | null) => {
    setEditor({ item });
    onEditingChange(true);
  };
  const closeEditor = () => {
    setEditor(null);
    onEditingChange(false);
  };
  const known = [savedSupplier, ...seeds].find(
    (item) => item?.id === supplierId,
  );
  const selectedQuery = useQuery({
    queryKey: privateKey(...['purchase-supplier', supplierId]),
    queryFn: () => explorerApi.supplierDetail(supplierId),
    enabled: canRead && Boolean(supplierId) && !known,
    retry: false,
  });
  const selected = known ?? selectedQuery.data;
  const savingApi: DirectoryApi = {
    ...api,
    async saveSupplier(input) {
      setSupplierSaving(true);
      try {
        const result = await api.saveSupplier(input);
        const saved: SupplierItem = {
          ...input.values,
          id: result.supplierId,
          version: result.version,
        };
        setSavedSupplier(saved);
        queryClient.setQueryData(
          privateKey('purchase-supplier', saved.id),
          saved,
        );
        onChange(saved.id);
        return result;
      } finally {
        setSupplierSaving(false);
      }
    },
  };

  return (
    <div className="space-y-2">
      {editable && canRead ? (
        <SearchSelect<SupplierItem, DirectoryCursor>
          label="Nhà cung cấp"
          value={supplierId || null}
          selected={
            selected ??
            (supplierId && supplierName
              ? ({ id: supplierId, name: supplierName } as SupplierItem)
              : null)
          }
          queryKey={privateKey('purchase-suppliers')}
          load={async (search, cursor) => {
            const page = await api.listSuppliers({ search, cursor, limit: 30 });
            // Inactive suppliers cannot be chosen for a new receipt.
            return {
              items: page.items.filter((item) => item.isActive),
              nextCursor: page.nextCursor ?? null,
            };
          }}
          labelFor={(item) => item.name}
          emptyLabel="Không chọn"
          onChange={(item) => onChange(item?.id ?? '')}
        />
      ) : (
        <p className="text-sm font-semibold">
          Nhà cung cấp
          <span className="mt-2 block font-normal">
            {selected?.name ??
              supplierName ??
              (supplierId ? 'Nhà cung cấp đã chọn' : 'Không chọn')}
          </span>
        </p>
      )}
      {selectedQuery.isError ? (
        <div role="alert" className="text-sm text-red-700">
          Không thể tải nhà cung cấp. Lựa chọn hiện tại được giữ nguyên.
          <button
            type="button"
            onClick={() => void selectedQuery.refetch()}
            className="ml-2 min-h-11 font-semibold underline"
          >
            Thử lại nhà cung cấp
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-4 text-sm font-semibold text-teal-800">
        {canRead && supplierId ? (
          <Link
            to={`/more/suppliers/${supplierId}`}
            aria-label="Mở chi tiết Nhà cung cấp"
            className="inline-flex min-h-11 items-center"
          >
            Chi tiết
          </Link>
        ) : null}
        {editable && canManage ? (
          <>
            {supplierId ? (
              <button
                type="button"
                aria-label="Sửa nhà cung cấp"
                disabled={!online || !selected}
                onClick={() => selected && openEditor(selected)}
                className="min-h-11"
              >
                Sửa
              </button>
            ) : null}
            <button
              type="button"
              aria-label="Thêm nhà cung cấp"
              disabled={!online}
              onClick={() => openEditor(null)}
              className="min-h-11"
            >
              + Thêm mới
            </button>
          </>
        ) : null}
      </div>
      {editor && editable && canManage ? (
        <section aria-label="Thông tin nhà cung cấp">
          <p className="mb-3 text-sm text-slate-600">
            Lưu hoặc đóng thông tin nhà cung cấp để tiếp tục thao tác phiếu
            nhập.
          </p>
          <fieldset disabled={supplierSaving}>
            <SupplierForm
              key={editor.item?.id ?? 'new'}
              item={editor.item}
              api={savingApi}
              isOnline={online}
              onCancel={() => {
                if (!supplierSaving) closeEditor();
              }}
              onSaved={async () => {
                closeEditor();
                await queryClient.invalidateQueries({
                  queryKey: ['purchase-suppliers'],
                });
                await queryClient.invalidateQueries({
                  queryKey: ['directories', 'suppliers'],
                });
              }}
            />
          </fieldset>
        </section>
      ) : null}
    </div>
  );
}
