-- Ghi chú cho từng dòng hàng của đơn bán (POS), hiện trên phiếu tạm tính và hóa đơn.
-- Additive: cột mới nullable; các hàm giữ chữ ký, chỉ thêm trường "note" cho mỗi dòng.
-- Danh sách đơn: đơn nháp chưa có snapshot tên khách nên lấy tên khách hiện tại.

alter table api.sale_lines add column if not exists note text;
alter table api.sale_lines drop constraint if exists sale_lines_note_length;
alter table api.sale_lines add constraint sale_lines_note_length
  check (note is null or char_length(note) <= 500);

create or replace function app_private.save_sale_draft_impl(p_sale_id uuid, p_expected_version bigint, p_customer_id uuid, p_sales_channel_id uuid, p_lines jsonb, p_order_discount text, p_note text, p_idempotency_key uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_actor uuid := (select auth.uid()); v_correlation uuid := gen_random_uuid(); v_id uuid := coalesce(p_sale_id, gen_random_uuid()); v_sale api.sales%rowtype; v_cached jsonb; v_result jsonb; v_order numeric(20,2); v_note text := app_private.empty_to_null(p_note);
begin
  if v_actor is null or not app_private.has_permission('sale.draft.manage') then return app_private.command_error('PERMISSION_DENIED','Bạn không có quyền lập hóa đơn nháp.',v_correlation); end if;
  if p_idempotency_key is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 or exists (select 1 from jsonb_to_recordset(p_lines) as item("productId" uuid, quantity text, "lineDiscountAmount" text, "lineOrder" integer) where coalesce(item.quantity, '') !~ '^(0|[1-9][0-9]*)$') then return app_private.command_error('VALIDATION_FAILED','Giỏ hàng phải có ít nhất một sản phẩm.',v_correlation); end if;
  perform pg_advisory_xact_lock(hashtextextended(v_actor::text || ':sale.save:' || p_idempotency_key::text, 0)); select response into v_cached from app_private.command_deduplication where actor_id=v_actor and command_name='sale.save' and idempotency_key=p_idempotency_key; if found then return v_cached; end if;
  if coalesce(p_order_discount,'') !~ '^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$'
    or length(split_part(p_order_discount,'.',1)) > 18
    or exists(select from jsonb_to_recordset(p_lines) as x(quantity text,"lineDiscountAmount" text)
      where length(x.quantity)>18 or x.quantity='0'
        or coalesce(x."lineDiscountAmount",'0') !~ '^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$'
        or length(split_part(coalesce(x."lineDiscountAmount",'0'),'.',1))>18) then
    return app_private.command_error('VALIDATION_FAILED','Số lượng hoặc giảm giá chưa hợp lệ.',v_correlation);
  end if;
  if exists(select from jsonb_to_recordset(p_lines) as x(note text) where char_length(x.note) > 500) then
    return app_private.command_error('VALIDATION_FAILED','Ghi chú mỗi dòng tối đa 500 ký tự.',v_correlation);
  end if;
  begin v_order:=p_order_discount::numeric; exception when others then return app_private.command_error('VALIDATION_FAILED','Giảm giá toàn đơn chưa đúng định dạng quốc tế.',v_correlation); end;
  if v_order<0 or not exists(select 1 from api.sales_channels c where c.id=p_sales_channel_id and c.is_active) then return app_private.command_error('VALIDATION_FAILED','Thông tin hóa đơn nháp chưa hợp lệ.',v_correlation); end if;
  if exists(select 1 from jsonb_to_recordset(p_lines) as x("productId" uuid,quantity text,"lineDiscountAmount" text,"lineOrder" integer) group by "productId" having count(*)>1) or exists(select 1 from jsonb_to_recordset(p_lines) as x("productId" uuid,quantity text,"lineDiscountAmount" text,"lineOrder" integer) left join api.products p on p.id=x."productId" left join app_private.product_sale_prices price on price.product_id=p.id and price.valid_to is null where p.id is null or not p.is_active or price.id is null) then return app_private.command_error('VALIDATION_FAILED','Có sản phẩm chưa hợp lệ, ngừng bán hoặc chưa có giá.',v_correlation); end if;
  if exists(select from jsonb_to_recordset(p_lines) as x("productId" uuid,quantity text,"lineDiscountAmount" text)
    join app_private.product_sale_prices price on price.product_id=x."productId" and price.valid_to is null
    where coalesce(x."lineDiscountAmount",'0')::numeric > round(x.quantity::numeric*price.sale_price,2)) then
    return app_private.command_error('LINE_DISCOUNT_EXCEEDED','Giảm giá từng dòng không được vượt tiền hàng.',v_correlation);
  end if;
  if p_sale_id is null then insert into api.sales(id,customer_id,sales_channel_id,note,created_by,correlation_id) values(v_id,p_customer_id,p_sales_channel_id,v_note,v_actor,v_correlation); else select * into v_sale from api.sales where id=p_sale_id for update; if not found or v_sale.created_by<>v_actor or v_sale.status<>'DRAFT' then return app_private.command_error('INVALID_STATE','Không thể sửa hóa đơn nháp này.',v_correlation); end if; if p_expected_version is null or v_sale.version<>p_expected_version then return app_private.command_error('VERSION_CONFLICT','Hóa đơn nháp đã được cập nhật. Vui lòng tải lại.',v_correlation); end if; update api.sales set customer_id=p_customer_id,sales_channel_id=p_sales_channel_id,note=v_note,version=version+1,updated_at=now(),correlation_id=v_correlation where id=v_id; delete from api.sale_lines where sale_id=v_id; end if;
  insert into api.sale_lines(sale_id,product_id,product_name,sku,unit_name,quantity,unit_sale_price,gross_amount,line_discount_amount,net_amount,line_order,note) select v_id,p.id,p.name,p.sku,p.unit_name,x.quantity::numeric,price.sale_price,round(x.quantity::numeric*price.sale_price,2),coalesce(x."lineDiscountAmount",'0')::numeric,round(x.quantity::numeric*price.sale_price,2)-coalesce(x."lineDiscountAmount",'0')::numeric,x."lineOrder",app_private.empty_to_null(x.note) from jsonb_to_recordset(p_lines) as x("productId" uuid,quantity text,"lineDiscountAmount" text,"lineOrder" integer,note text) join api.products p on p.id=x."productId" join app_private.product_sale_prices price on price.product_id=p.id and price.valid_to is null;
  if exists(select 1 from api.sale_lines where sale_id=v_id and (quantity<=0 or line_discount_amount>gross_amount or line_discount_amount<0)) then raise sqlstate 'PT001'; end if;
  if (v_order>0 or exists(select 1 from api.sale_lines where sale_id=v_id and line_discount_amount>0)) and not app_private.has_permission('sale.discount.apply') then raise sqlstate 'PT003'; end if;
  begin perform app_private.recalculate_sale_draft_impl(v_id,v_order); exception when others then raise sqlstate 'PT002'; end;
  v_result:=app_private.command_success(jsonb_build_object('sale',app_private.sale_draft_json(v_id),'priceRefreshed',true),v_correlation); insert into app_private.command_deduplication(actor_id,command_name,idempotency_key,response) values(v_actor,'sale.save',p_idempotency_key,v_result); return v_result;
exception
 when sqlstate 'PT001' then return app_private.command_error('LINE_DISCOUNT_EXCEEDED','Giảm giá từng dòng không được vượt tiền hàng.',v_correlation);
 when sqlstate 'PT002' then return app_private.command_error('ORDER_DISCOUNT_EXCEEDED','Giảm giá toàn đơn vượt số tiền còn lại.',v_correlation);
 when sqlstate 'PT003' then return app_private.command_error('PERMISSION_DENIED','Bạn không có quyền áp dụng giảm giá.',v_correlation);
 when invalid_text_representation or numeric_value_out_of_range or check_violation then return app_private.command_error('VALIDATION_FAILED','Số lượng hoặc giảm giá chưa đúng định dạng quốc tế.',v_correlation); end;
$function$;

create or replace function app_private.sale_draft_json(p_sale_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select jsonb_build_object(
    'id', s.id, 'saleNumber', s.sale_number, 'status', s.status,
    'customerId', s.customer_id, 'salesChannelId', s.sales_channel_id,
    'subtotal', s.subtotal::text, 'lineDiscountTotal', s.line_discount_total::text,
    'orderDiscountTotal', s.order_discount_total::text, 'discountTotal', s.discount_total::text,
    'netTotal', s.net_total::text, 'note', s.note, 'createdBy', s.created_by,
    'version', s.version, 'createdAt', s.created_at, 'updatedAt', s.updated_at,
    'lines', coalesce((select jsonb_agg(jsonb_build_object(
      'id', l.id, 'productId', l.product_id, 'productName', l.product_name,
      'sku', l.sku, 'unitName', l.unit_name, 'quantity', l.quantity::text,
      'unitSalePrice', l.unit_sale_price::text, 'grossAmount', l.gross_amount::text,
      'lineDiscountAmount', l.line_discount_amount::text,
      'allocatedOrderDiscount', l.allocated_order_discount::text,
      'netAmount', l.net_amount::text, 'lineOrder', l.line_order, 'note', l.note
    ) order by l.line_order) from api.sale_lines l where l.sale_id = s.id), '[]'::jsonb)
  ) from api.sales s where s.id = p_sale_id;
$function$;

create or replace function app_private.get_sale_draft_print_impl(p_sale_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor uuid := (select auth.uid());
  v_sale api.sales%rowtype;
  v_correlation uuid := gen_random_uuid();
begin
  if v_actor is null or not app_private.has_permission('sale.own.read') then
    return app_private.command_error('PERMISSION_DENIED', 'Bạn không có quyền xem phiếu tạm tính.', v_correlation);
  end if;
  select * into v_sale from api.sales where id = p_sale_id;
  if not found or v_sale.status <> 'DRAFT'
    or (v_sale.created_by <> v_actor and not app_private.has_permission('sale.all.read')) then
    return app_private.command_error('PERMISSION_DENIED', 'Bạn không có quyền xem phiếu tạm tính này.', v_correlation);
  end if;
  return app_private.command_success(jsonb_build_object(
    'version', 1,
    'kind', 'PROVISIONAL',
    'store', (select jsonb_build_object(
      'displayName', s.display_name, 'logoPath', s.logo_path, 'address', s.address,
      'contactPhone', s.contact_phone, 'zalo', s.zalo, 'invoiceFooter', s.invoice_footer
    ) from api.store_settings s where s.id = 1),
    'draft', jsonb_build_object(
      'id', v_sale.id, 'status', v_sale.status, 'version', v_sale.version,
      'updatedAt', v_sale.updated_at, 'note', v_sale.note,
      'channelName', (select c.name from api.sales_channels c where c.id = v_sale.sales_channel_id),
      'staffName', (select p.display_name from api.profiles p where p.id = v_sale.created_by),
      'customerName', (select c.name from api.customers c where c.id = v_sale.customer_id),
      'customerPhone', (select c.phone_e164 from api.customers c where c.id = v_sale.customer_id)
    ),
    'lines', coalesce((select jsonb_agg(jsonb_build_object(
      'id', line.id, 'productName', line.product_name, 'sku', line.sku,
      'unitName', line.unit_name, 'quantity', line.quantity::text,
      'unitSalePrice', line.unit_sale_price::text, 'grossAmount', line.gross_amount::text,
      'lineDiscountAmount', line.line_discount_amount::text,
      'allocatedOrderDiscount', line.allocated_order_discount::text, 'netAmount', line.net_amount::text,
      'note', line.note
    ) order by line.line_order) from api.sale_lines line where line.sale_id = p_sale_id), '[]'::jsonb),
    'totals', jsonb_build_object(
      'subtotal', v_sale.subtotal::text, 'lineDiscountTotal', v_sale.line_discount_total::text,
      'orderDiscountTotal', v_sale.order_discount_total::text, 'netTotal', v_sale.net_total::text
    )
  ), v_correlation);
end;
$function$;

create or replace function app_private.get_sale_invoice_before_debt_impl(p_sale_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_actor uuid := (select auth.uid());
  v_sale api.sales%rowtype;
  v_correlation uuid := gen_random_uuid();
begin
  if v_actor is null or not app_private.has_permission('sale.own.read') then
    return app_private.command_error('PERMISSION_DENIED', 'Bạn không có quyền xem hóa đơn.', v_correlation);
  end if;
  select * into v_sale from api.sales where id = p_sale_id;
  if not found or v_sale.status = 'DRAFT'
    or (v_sale.created_by <> v_actor and not app_private.has_permission('sale.all.read')) then
    return app_private.command_error('PERMISSION_DENIED', 'Bạn không có quyền xem hóa đơn này.', v_correlation);
  end if;
  return app_private.command_success(jsonb_build_object(
    'version', 2,
    'store', (select jsonb_build_object(
      'displayName', x.display_name, 'logoPath', x.logo_path, 'address', x.address,
      'contactPhone', x.contact_phone, 'zalo', x.zalo, 'invoiceFooter', x.invoice_footer
    ) from app_private.sale_invoice_store_snapshots x where x.sale_id = p_sale_id),
    'sale', jsonb_build_object(
      'id', v_sale.id, 'saleNumber', v_sale.sale_number, 'completedAt', v_sale.completed_at,
      'status', v_sale.status, 'channelCode', v_sale.sales_channel_code_snapshot,
      'channelName', v_sale.sales_channel_name_snapshot, 'staffName', v_sale.staff_name_snapshot,
      'customerName', v_sale.customer_name_snapshot, 'customerPhone', v_sale.customer_phone_snapshot,
      'paymentMethod', (select method from api.payments where sale_id = p_sale_id),
      'paymentStatus', (select status from api.payments where sale_id = p_sale_id),
      'transferProofPath', (select transfer_proof_path from api.payments where sale_id = p_sale_id),
      'cancelledAt', v_sale.cancelled_at, 'cancelReason', v_sale.cancel_reason
    ),
    'lines', coalesce((select jsonb_agg(jsonb_build_object(
      'id', line.id, 'productName', line.product_name, 'sku', line.sku,
      'unitName', line.unit_name, 'quantity', line.quantity::text,
      'unitSalePrice', line.unit_sale_price::text, 'grossAmount', line.gross_amount::text,
      'lineDiscountAmount', line.line_discount_amount::text,
      'allocatedOrderDiscount', line.allocated_order_discount::text, 'netAmount', line.net_amount::text,
      'note', line.note,
      'returnedQty', coalesce((select sum(return_line.accepted_qty) from api.sale_return_lines return_line
        join api.sale_returns return_document on return_document.id = return_line.sale_return_id
        where return_document.status = 'COMPLETED' and return_line.original_sale_line_id = line.id), 0)::text,
      'returnableQty', greatest(line.quantity - coalesce((select sum(return_line.accepted_qty)
        from api.sale_return_lines return_line join api.sale_returns return_document
          on return_document.id = return_line.sale_return_id
        where return_document.status = 'COMPLETED' and return_line.original_sale_line_id = line.id), 0), 0)::text
    ) order by line.line_order) from api.sale_lines line where line.sale_id = p_sale_id), '[]'::jsonb),
    'totals', jsonb_build_object(
      'subtotal', v_sale.subtotal::text, 'lineDiscountTotal', v_sale.line_discount_total::text,
      'orderDiscountTotal', v_sale.order_discount_total::text, 'netTotal', v_sale.net_total::text,
      'capturedAmount', (select amount::text from api.payments where sale_id = p_sale_id)
    ),
    'lifecycle', jsonb_build_object(
      'canReturn', v_sale.status in ('COMPLETED', 'PARTIALLY_RETURNED') and exists (
        select 1 from api.sale_lines line where line.sale_id = p_sale_id and line.quantity > coalesce((
          select sum(return_line.accepted_qty) from api.sale_return_lines return_line
          join api.sale_returns return_document on return_document.id = return_line.sale_return_id
          where return_document.status = 'COMPLETED' and return_line.original_sale_line_id = line.id
        ), 0)
      ),
      'canCancel', v_sale.status = 'COMPLETED' and not exists (
        select 1 from api.sale_returns return_document
        where return_document.original_sale_id = p_sale_id and return_document.status = 'COMPLETED'
      ),
      'returns', coalesce((select jsonb_agg(jsonb_build_object(
        'id', return_document.id, 'returnNumber', return_document.return_number,
        'status', return_document.status, 'reason', return_document.reason,
        'refundTotal', return_document.refund_total::text, 'createdAt', return_document.created_at,
        'completedAt', return_document.completed_at, 'cancelReason', return_document.cancel_reason
      ) order by return_document.created_at desc, return_document.id desc)
      from api.sale_returns return_document where return_document.original_sale_id = p_sale_id), '[]'::jsonb)
    )
  ), v_correlation);
end;
$function$;

create or replace function app_private.list_sales_v2_impl(p_filters jsonb, p_cursor_sort_at timestamp with time zone, p_cursor_id uuid, p_limit integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_actor uuid:=(select auth.uid()); v_correlation uuid:=gen_random_uuid(); v_all boolean:=app_private.has_permission('sale.all.read'); v_result jsonb; v_items jsonb; v_cursor jsonb;
begin
 if v_actor is null or not app_private.has_permission('sale.own.read') then return app_private.command_error('PERMISSION_DENIED','Bạn không có quyền xem danh sách hóa đơn.',v_correlation); end if;
 if p_limit is null or p_limit<1 or p_limit>100 or ((p_cursor_sort_at is null) <> (p_cursor_id is null)) or (p_filters is not null and jsonb_typeof(p_filters)<>'object') then return app_private.command_error('VALIDATION_FAILED','Giới hạn danh sách chưa hợp lệ.',v_correlation); end if;
 v_result := app_private.command_success(jsonb_build_object('items',coalesce((select jsonb_agg(jsonb_build_object('id',s.id,'saleNumber',s.sale_number,'status',s.status,'customerName',coalesce(s.customer_name_snapshot,(select cu.name from api.customers cu where cu.id=s.customer_id)),'channelName',coalesce(s.sales_channel_name_snapshot,c.name),'netTotal',s.net_total::text,'createdByName',p.display_name,'completedAt',s.completed_at,'sortAt',coalesce(s.completed_at,s.updated_at),'version',s.version) order by coalesce(s.completed_at,s.updated_at) desc,s.id desc) from (select s.* from api.sales s where (v_all or s.created_by=v_actor) and (p_filters is null or coalesce(p_filters->>'status','')='' or s.status=p_filters->>'status') and (coalesce(p_filters->>'search','')='' or s.sale_number ilike '%'||(p_filters->>'search')||'%' or s.customer_name_snapshot ilike '%'||(p_filters->>'search')||'%' or exists(select 1 from api.sale_lines l where l.sale_id=s.id and (l.product_name ilike '%'||(p_filters->>'search')||'%' or l.sku ilike '%'||(p_filters->>'search')||'%'))) and (p_cursor_sort_at is null or (coalesce(s.completed_at,s.updated_at),s.id)<(p_cursor_sort_at,p_cursor_id)) order by coalesce(s.completed_at,s.updated_at) desc,s.id desc limit p_limit + 1) s join api.profiles p on p.id=s.created_by join api.sales_channels c on c.id=s.sales_channel_id),'[]'::jsonb),'nextCursor',null),v_correlation);
 v_items:=v_result#>'{data,items}';
 if jsonb_array_length(v_items)>p_limit then
  v_items:=v_items - p_limit;
  v_cursor:=jsonb_build_object('sortAt',v_items->-1->'sortAt','id',v_items->-1->'id');
 end if;
 return app_private.command_success(jsonb_build_object('items',v_items,'nextCursor',v_cursor),v_correlation);
end;
$function$;
