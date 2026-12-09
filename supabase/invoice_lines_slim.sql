-- KTLSALES: slim the sales-history table (invoice_line_items). No data is deleted.
-- 1) invoice_line_items_id_key is UNIQUE (id), an exact duplicate of the primary key
--    PRIMARY KEY (id). The primary key alone still keeps one row per id, and it is what
--    the Zoho sync's upsert (on conflict id) uses.                                   (-44 MB)
-- 2) idx_invoice_line_items_customer_id is covered by idx_invoice_line_items_customer_date
--    (customer_id, line_date), which answers the same store lookups.                (-4.5 MB)
-- Run at a quiet time: it briefly locks the table. Safe to run again.
-- Applied to the live database on 9 Dec 2026.
alter table public.invoice_line_items drop constraint if exists invoice_line_items_id_key;
drop index if exists public.idx_invoice_line_items_customer_id;

-- To undo (only if ever needed):
--   alter table public.invoice_line_items add constraint invoice_line_items_id_key unique (id);
--   create index idx_invoice_line_items_customer_id on public.invoice_line_items (customer_id);
