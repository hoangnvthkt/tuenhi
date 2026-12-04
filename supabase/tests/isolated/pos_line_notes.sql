-- Tự chứa: dựng stub tối thiểu rồi nạp migration 20261204143644_pos_line_notes.sql.
-- Chỉ chạy trên PostgreSQL cô lập, database `line_notes_test`. Không chạy trên Cloud.
-- psql -X -v ON_ERROR_STOP=1 -v migration=<đường dẫn migration> -d line_notes_test -f <file này>
\set ON_ERROR_STOP 1
select current_database() = 'line_notes_test' as ok \gset
\if :ok
\else
  \echo 'Sai database, dừng.'
  \quit
\endif

drop schema if exists api cascade;
drop schema if exists app_private cascade;
drop schema if exists auth cascade;
create schema api;
create schema app_private;
create schema auth;
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;

create table app_private.test_permissions (code text primary key);
create function app_private.has_permission(p text) returns boolean language sql stable as
  $$ select exists (select 1 from app_private.test_permissions where code = p) $$;
create function app_private.command_error(c text, m text, id uuid) returns jsonb language sql as
  $$ select jsonb_build_object('ok', false, 'error', jsonb_build_object('code', c, 'message', m), 'correlationId', id) $$;
create function app_private.command_success(d jsonb, id uuid) returns jsonb language sql as
  $$ select jsonb_build_object('ok', true, 'data', d, 'correlationId', id) $$;
create function app_private.empty_to_null(p_value text) returns text language sql immutable as
  $$ select nullif(btrim(p_value), '') $$;
create table app_private.command_deduplication (
  actor_id uuid, command_name text, idempotency_key uuid, response jsonb,
  primary key (actor_id, command_name, idempotency_key)
);

create table api.profiles (id uuid primary key, display_name text not null);
create table api.customers (id uuid primary key, name text not null, phone_e164 text, code text);
create table api.sales_channels (id uuid primary key, name text not null, is_active boolean not null default true);
create table api.products (
  id uuid primary key, sku text not null, name text not null, unit_name text not null,
  is_active boolean not null default true
);
create table app_private.product_sale_prices (
  id uuid primary key default gen_random_uuid(), product_id uuid not null,
  sale_price numeric(20,2) not null, valid_to timestamptz
);
create table api.store_settings (
  id int primary key, display_name text, logo_path text, address text,
  contact_phone text, zalo text, invoice_footer text
);
create table api.sales (
  id uuid primary key, sale_number text, status text not null default 'DRAFT',
  customer_id uuid, sales_channel_id uuid not null, note text, created_by uuid not null,
  correlation_id uuid, version bigint not null default 1,
  subtotal numeric(20,2) not null default 0, line_discount_total numeric(20,2) not null default 0,
  order_discount_total numeric(20,2) not null default 0, discount_total numeric(20,2) not null default 0,
  net_total numeric(20,2) not null default 0,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  completed_at timestamptz, cancelled_at timestamptz, cancel_reason text,
  sales_channel_code_snapshot text, sales_channel_name_snapshot text, staff_name_snapshot text,
  customer_name_snapshot text, customer_phone_snapshot text
);
create table api.sale_lines (
  id uuid primary key default gen_random_uuid(), sale_id uuid not null, product_id uuid not null,
  product_name text not null, sku text not null, unit_name text not null,
  quantity numeric not null, unit_sale_price numeric(20,2) not null, gross_amount numeric(20,2) not null,
  line_discount_amount numeric(20,2) not null default 0,
  allocated_order_discount numeric(20,2) not null default 0,
  net_amount numeric(20,2) not null, line_order int not null,
  created_at timestamptz not null default now()
);
create table api.payments (sale_id uuid, method text, status text, transfer_proof_path text, amount numeric(20,2));
create table api.sale_returns (
  id uuid primary key, original_sale_id uuid, return_number text, status text, reason text,
  refund_total numeric(20,2), created_at timestamptz, completed_at timestamptz, cancel_reason text
);
create table api.sale_return_lines (sale_return_id uuid, original_sale_line_id uuid, accepted_qty numeric);
create table app_private.sale_invoice_store_snapshots (
  sale_id uuid, display_name text, logo_path text, address text,
  contact_phone text, zalo text, invoice_footer text
);
-- Bản rút gọn: chỉ cộng tổng đơn từ các dòng.
create function app_private.recalculate_sale_draft_impl(p_sale_id uuid, p_order_discount numeric)
returns void language sql as $$
  update api.sales set
    subtotal = (select coalesce(sum(gross_amount), 0) from api.sale_lines where sale_id = p_sale_id),
    line_discount_total = (select coalesce(sum(line_discount_amount), 0) from api.sale_lines where sale_id = p_sale_id),
    order_discount_total = p_order_discount,
    net_total = (select coalesce(sum(net_amount), 0) from api.sale_lines where sale_id = p_sale_id) - p_order_discount
  where id = p_sale_id;
$$;

\i :migration

insert into app_private.test_permissions values ('sale.draft.manage'), ('sale.own.read');
insert into api.profiles values ('00000000-0000-4000-8000-000000000001', 'Admin');
insert into api.customers values ('00000000-0000-4000-8000-000000000002', 'Hà', null, 'KH1');
insert into api.sales_channels values ('00000000-0000-4000-8000-000000000003', 'Tại quầy', true);
insert into api.store_settings (id, display_name) values (1, 'Tuệ Nhi');
insert into api.products values
  ('00000000-0000-4000-8000-000000000011', 'SP1', 'Ginko', 'Hộp', true),
  ('00000000-0000-4000-8000-000000000012', 'SP2', 'Philatop', 'Hộp', true);
insert into app_private.product_sale_prices (product_id, sale_price) values
  ('00000000-0000-4000-8000-000000000011', 55000), ('00000000-0000-4000-8000-000000000012', 31000);
select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-000000000001', false);

do $$
declare r jsonb; v_id uuid; v_version bigint;
begin
  r := app_private.save_sale_draft_impl(null, null, '00000000-0000-4000-8000-000000000002',
    '00000000-0000-4000-8000-000000000003',
    '[{"productId":"00000000-0000-4000-8000-000000000011","quantity":"2","lineDiscountAmount":"0","lineOrder":0,"note":"  Uống sau ăn  "},
      {"productId":"00000000-0000-4000-8000-000000000012","quantity":"1","lineDiscountAmount":"0","lineOrder":1}]',
    '0', 'Giao chiều', gen_random_uuid());
  assert r ->> 'ok' = 'true', 'lưu nháp có ghi chú dòng: ' || r::text;
  assert r #>> '{data,sale,lines,0,note}' = 'Uống sau ăn', 'ghi chú dòng được cắt khoảng trắng: ' || r::text;
  assert r #> '{data,sale,lines,1,note}' = 'null'::jsonb, 'dòng không ghi chú là null: ' || r::text;
  assert r #>> '{data,sale,note}' = 'Giao chiều', 'ghi chú đơn giữ nguyên';
  v_id := (r #>> '{data,sale,id}')::uuid;
  v_version := (r #>> '{data,sale,version}')::bigint;

  -- Khách lẻ được chọn ở nháp phải hiện trong danh sách đơn tạm.
  r := app_private.list_sales_v2_impl('{"status":"DRAFT"}', null, null, 30);
  assert r #>> '{data,items,0,customerName}' = 'Hà', 'đơn nháp hiện tên khách: ' || r::text;

  r := app_private.get_sale_draft_print_impl(v_id);
  assert r #>> '{data,lines,0,note}' = 'Uống sau ăn', 'phiếu tạm tính có ghi chú dòng: ' || r::text;

  -- Lưu lại không còn ghi chú thì xóa ghi chú.
  r := app_private.save_sale_draft_impl(v_id, v_version, null, '00000000-0000-4000-8000-000000000003',
    '[{"productId":"00000000-0000-4000-8000-000000000011","quantity":"2","lineDiscountAmount":"0","lineOrder":0,"note":"   "}]',
    '0', '', gen_random_uuid());
  assert r ->> 'ok' = 'true', 'lưu lại: ' || r::text;
  assert r #> '{data,sale,lines,0,note}' = 'null'::jsonb, 'ghi chú rỗng thành null: ' || r::text;

  r := app_private.save_sale_draft_impl(null, null, null, '00000000-0000-4000-8000-000000000003',
    jsonb_build_array(jsonb_build_object('productId', '00000000-0000-4000-8000-000000000011',
      'quantity', '1', 'lineDiscountAmount', '0', 'lineOrder', 0, 'note', repeat('a', 501))),
    '0', '', gen_random_uuid());
  assert r #>> '{error,code}' = 'VALIDATION_FAILED', 'ghi chú dòng quá 500 ký tự bị chặn: ' || r::text;

  -- Hóa đơn đã hoàn tất cũng trả ghi chú dòng.
  update api.sale_lines set note = 'Sáng 1 viên' where sale_id = v_id;
  update api.sales set status = 'COMPLETED', sale_number = 'HD1', completed_at = now() where id = v_id;
  r := app_private.get_sale_invoice_before_debt_impl(v_id);
  assert r #>> '{data,lines,0,note}' = 'Sáng 1 viên', 'hóa đơn có ghi chú dòng: ' || r::text;
end $$;

\echo 'PASS pos_line_notes'
