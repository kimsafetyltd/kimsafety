-- Performance indexes: every one of these columns appears in a WHERE / JOIN /
-- ORDER BY on a hot path (per-request or per-admin-load). Zero secondary
-- indexes existed before this migration, so each lookup was a sequential scan
-- burning Neon/Supabase compute + I/O allocation.
--
-- All statements are IF NOT EXISTS so the migration is safe to re-run on
-- adopted databases where some columns were added by earlier non-idempotent
-- migrations.

-- Users: login + admin referral/prefix lookups.
CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_referral_code ON users (referral_code);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at DESC);

-- Orders: user history (filtered, no longer full-scan), callbacks, stats.
CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_email_lower ON orders (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);
CREATE INDEX IF NOT EXISTS idx_orders_created_at ON orders (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_mpesa_checkout ON orders (mpesa_checkout_id);
CREATE INDEX IF NOT EXISTS idx_orders_paystack_ref ON orders (paystack_reference);
CREATE INDEX IF NOT EXISTS idx_orders_paid ON orders (paid);

-- Quotes / tickets / returns / questions / reviews: per-user + status lists.
CREATE INDEX IF NOT EXISTS idx_quotes_user_id ON quotes (user_id);
CREATE INDEX IF NOT EXISTS idx_quotes_status ON quotes (status);
CREATE INDEX IF NOT EXISTS idx_quotes_created_at ON quotes (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_tickets_user_id ON support_tickets (user_id);
CREATE INDEX IF NOT EXISTS idx_support_tickets_status ON support_tickets (status);
CREATE INDEX IF NOT EXISTS idx_ticket_replies_ticket_id ON ticket_replies (ticket_id);
CREATE INDEX IF NOT EXISTS idx_returns_user_id ON returns (user_id);
CREATE INDEX IF NOT EXISTS idx_returns_order_id ON returns (order_id);
CREATE INDEX IF NOT EXISTS idx_returns_status ON returns (status);
CREATE INDEX IF NOT EXISTS idx_product_questions_product_id ON product_questions (product_id);
CREATE INDEX IF NOT EXISTS idx_reviews_product_status ON reviews (product_id, status);
CREATE INDEX IF NOT EXISTS idx_reviews_user_product ON reviews (user_id, product_id);

-- Notifications / addresses: per-user feeds.
CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications (user_id, read);
CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_addresses_user_id ON addresses (user_id);

-- Newsletter: status filter + one-click unsubscribe token lookup.
CREATE INDEX IF NOT EXISTS idx_newsletter_status ON newsletter_subscribers (status);
CREATE INDEX IF NOT EXISTS idx_newsletter_unsubscribe_token ON newsletter_subscribers (unsubscribe_token);

-- Corporate / carts / restock: account + cron lookups.
CREATE INDEX IF NOT EXISTS idx_corporate_accounts_user_id ON corporate_accounts (user_id);
CREATE INDEX IF NOT EXISTS idx_corporate_accounts_app_id ON corporate_accounts (application_id);
CREATE INDEX IF NOT EXISTS idx_corporate_accounts_email_lower ON corporate_accounts (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_abandoned_carts_reminded ON abandoned_carts (reminded_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_restock_notifications_product ON restock_notifications (product_id, notified);
CREATE INDEX IF NOT EXISTS idx_contact_messages_created_at ON contact_messages (created_at DESC);

-- Content: published feeds.
CREATE INDEX IF NOT EXISTS idx_posts_published_created ON posts (published, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_active_dates ON marketing_campaigns (active, start_date, end_date);
