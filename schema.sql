-- ============================================================================
-- موقع العروض (Offers, Deals & Messaging Credits Platform)
-- Complete PostgreSQL + Supabase Auth + Storage + RLS + Atomic RPC Schema
-- ============================================================================

-- Extensions
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- 1. TABLES
-- ============================================================================

-- User Profiles & Shared Wallet
CREATE TABLE IF NOT EXISTS public.profiles (
    id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email text,
    full_name text,
    phone text,
    tier text NOT NULL DEFAULT 'basic' CHECK (tier IN ('basic', 'plus', 'premium')),
    message_balance integer NOT NULL DEFAULT 0 CHECK (message_balance >= 0),
    free_trial_claimed boolean NOT NULL DEFAULT false,
    signup_ip text,
    is_admin boolean NOT NULL DEFAULT false,
    is_banned boolean NOT NULL DEFAULT false,
    ban_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Multi-Browser / Multi-Device Sessions (Shared Wallet for Premium)
CREATE TABLE IF NOT EXISTS public.user_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    session_token text NOT NULL,
    browser_label text NOT NULL DEFAULT 'متصفح غير معروف',
    sender_number text NOT NULL,
    ip_address text,
    is_active boolean NOT NULL DEFAULT true,
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, session_token)
);

-- Persistent Baileys WhatsApp Auth & Connection State
CREATE TABLE IF NOT EXISTS public.wa_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    session_token text NOT NULL,
    phone_number text,
    status text NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected', 'pairing', 'connected', 'banned_by_wa')),
    pairing_code text,
    creds jsonb NOT NULL DEFAULT '{}'::jsonb,
    keys jsonb NOT NULL DEFAULT '{}'::jsonb,
    updated_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, session_token)
);

-- Offers & Deals Catalog
CREATE TABLE IF NOT EXISTS public.offers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title text NOT NULL,
    description text NOT NULL,
    category text NOT NULL,
    original_price numeric(10, 2) NOT NULL CHECK (original_price >= 0),
    offer_price numeric(10, 2) NOT NULL CHECK (offer_price >= 0),
    required_tier text NOT NULL DEFAULT 'basic' CHECK (required_tier IN ('basic', 'plus', 'premium')),
    badge_text text,
    image_url text,
    is_active boolean NOT NULL DEFAULT true,
    sort_order integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Customer Offer Orders
CREATE TABLE IF NOT EXISTS public.offer_orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    offer_id uuid NOT NULL REFERENCES public.offers(id) ON DELETE RESTRICT,
    user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    customer_name text NOT NULL,
    customer_phone text NOT NULL,
    notes text,
    price_at_order numeric(10, 2) NOT NULL CHECK (price_at_order >= 0),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'completed', 'cancelled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- Manual Top-Up & Tier Upgrade Requests (Vodafone Cash / InstaPay)
CREATE TABLE IF NOT EXISTS public.topup_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    requested_tier text NOT NULL CHECK (requested_tier IN ('plus', 'premium')),
    pack_messages integer NOT NULL DEFAULT 50 CHECK (pack_messages > 0),
    amount_paid numeric(10, 2) NOT NULL CHECK (amount_paid > 0),
    payment_method text NOT NULL CHECK (payment_method IN ('vodafone_cash', 'instapay')),
    sender_number text NOT NULL,
    reference_code text NOT NULL,
    notes text,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    reviewed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    reviewed_at timestamptz,
    admin_note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- IP Security & 2-Strike Anti-Abuse Status
CREATE TABLE IF NOT EXISTS public.ip_security_status (
    ip_address text PRIMARY KEY,
    status text NOT NULL DEFAULT 'clean' CHECK (status IN ('clean', 'warning', 'banned')),
    warnings_count integer NOT NULL DEFAULT 0 CHECK (warnings_count >= 0),
    is_banned boolean NOT NULL DEFAULT false,
    linked_user_ids uuid[] NOT NULL DEFAULT '{}',
    free_trial_claimed boolean NOT NULL DEFAULT false,
    last_violation_reason text,
    banned_at timestamptz,
    unbanned_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- IP Access & Security Audit Logs
CREATE TABLE IF NOT EXISTS public.ip_access_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ip_address text NOT NULL,
    user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
    fingerprint text,
    action text NOT NULL,
    user_agent text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Credit Usage & Deduction History (for real-time multi-browser audit)
CREATE TABLE IF NOT EXISTS public.credit_usage_logs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
    session_token text,
    browser_label text,
    sender_number text,
    amount integer NOT NULL CHECK (amount > 0),
    balance_after integer NOT NULL CHECK (balance_after >= 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

-- Helpful Indexes
CREATE INDEX IF NOT EXISTS idx_user_sessions_user_id ON public.user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_credit_usage_logs_user ON public.credit_usage_logs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_offers_active_category ON public.offers(is_active, category, sort_order);
CREATE INDEX IF NOT EXISTS idx_offer_orders_user_id ON public.offer_orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_topup_requests_status ON public.topup_requests(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_topup_requests_user_id ON public.topup_requests(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ip_access_logs_ip ON public.ip_access_logs(ip_address, created_at DESC);

-- ============================================================================
-- 2. HELPER FUNCTIONS & TRIGGERS
-- ============================================================================

-- Generic updated_at trigger
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = now();
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_profiles_updated_at ON public.profiles;
CREATE TRIGGER trg_profiles_updated_at
    BEFORE UPDATE ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_wa_sessions_updated_at ON public.wa_sessions;
CREATE TRIGGER trg_wa_sessions_updated_at
    BEFORE UPDATE ON public.wa_sessions
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_offers_updated_at ON public.offers;
CREATE TRIGGER trg_offers_updated_at
    BEFORE UPDATE ON public.offers
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_offer_orders_updated_at ON public.offer_orders;
CREATE TRIGGER trg_offer_orders_updated_at
    BEFORE UPDATE ON public.offer_orders
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS trg_ip_security_updated_at ON public.ip_security_status;
CREATE TRIGGER trg_ip_security_updated_at
    BEFORE UPDATE ON public.ip_security_status
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Admin check helper (SECURITY DEFINER avoids recursive RLS lookups)
CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.profiles
        WHERE id = auth.uid() AND is_admin = true
    );
$$;

-- Auto-create profile row on Supabase Auth signup
-- Note: Free trial 50 credits are granted via claim_free_trial() after Worker IP verification
-- to prevent same-IP multi-account credit farming.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    INSERT INTO public.profiles (id, email, full_name, phone, tier, message_balance, free_trial_claimed)
    VALUES (
        NEW.id,
        NEW.email,
        COALESCE(NEW.raw_user_meta_data ->> 'full_name', split_part(COALESCE(NEW.email, ''), '@', 1)),
        NEW.raw_user_meta_data ->> 'phone',
        'basic',
        0,
        false
    )
    ON CONFLICT (id) DO NOTHING;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
    AFTER INSERT ON auth.users
    FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ============================================================================
-- 3. ATOMIC RPC FUNCTIONS (CONCURRENCY-SAFE)
-- ============================================================================

-- Atomic credit deduction for single or multi-browser Premium shared wallet
CREATE OR REPLACE FUNCTION public.deduct_message_credit(
    p_user_id uuid,
    p_amount integer DEFAULT 1,
    p_session_token text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_session public.user_sessions%ROWTYPE;
    v_new_balance integer;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'INVALID_AMOUNT', 'message', 'كمية الخصم غير صالحة');
    END IF;

    -- Row-level lock prevents race conditions across concurrent browsers
    SELECT * INTO v_profile
    FROM public.profiles
    WHERE id = p_user_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'PROFILE_NOT_FOUND', 'message', 'الحساب غير موجود');
    END IF;

    IF v_profile.is_banned THEN
        RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_BANNED', 'message', 'الحساب محظور');
    END IF;

    IF v_profile.message_balance <= 0 OR v_profile.message_balance < p_amount THEN
        RETURN jsonb_build_object(
            'ok', false,
            'error', 'INSUFFICIENT_BALANCE',
            'message', 'انتهى الرصيد أو الرصيد غير كافٍ، يرجى شحن الباقة',
            'current_balance', v_profile.message_balance,
            'tier', v_profile.tier
        );
    END IF;

    v_new_balance := v_profile.message_balance - p_amount;

    UPDATE public.profiles
    SET message_balance = v_new_balance
    WHERE id = p_user_id;

    IF p_session_token IS NOT NULL THEN
        SELECT * INTO v_session
        FROM public.user_sessions
        WHERE user_id = p_user_id AND session_token = p_session_token
        LIMIT 1;

        UPDATE public.user_sessions
        SET last_seen_at = now()
        WHERE user_id = p_user_id AND session_token = p_session_token;
    END IF;

    INSERT INTO public.credit_usage_logs (
        user_id,
        session_token,
        browser_label,
        sender_number,
        amount,
        balance_after
    ) VALUES (
        p_user_id,
        p_session_token,
        COALESCE(v_session.browser_label, 'المتصفح الأساسي'),
        COALESCE(v_session.sender_number, v_profile.phone),
        p_amount,
        v_new_balance
    );

    RETURN jsonb_build_object(
        'ok', true,
        'new_balance', v_new_balance,
        'deducted', p_amount,
        'tier', v_profile.tier
    );
END;
$$;

-- Atomic free trial claim (50 credits once per user AND once per IP)
CREATE OR REPLACE FUNCTION public.claim_free_trial(
    p_user_id uuid,
    p_ip_address text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_ip public.ip_security_status%ROWTYPE;
BEGIN
    SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'granted', false, 'reason', 'PROFILE_NOT_FOUND');
    END IF;

    IF v_profile.free_trial_claimed OR v_profile.is_banned THEN
        RETURN jsonb_build_object('ok', true, 'granted', false, 'reason', 'ALREADY_CLAIMED_OR_BANNED', 'balance', v_profile.message_balance);
    END IF;

    INSERT INTO public.ip_security_status (ip_address)
    VALUES (p_ip_address)
    ON CONFLICT (ip_address) DO NOTHING;

    SELECT * INTO v_ip FROM public.ip_security_status WHERE ip_address = p_ip_address FOR UPDATE;

    IF v_ip.is_banned OR v_ip.free_trial_claimed THEN
        RETURN jsonb_build_object('ok', true, 'granted', false, 'reason', 'IP_TRIAL_ALREADY_USED', 'balance', v_profile.message_balance);
    END IF;

    UPDATE public.profiles
    SET message_balance = message_balance + 50,
        free_trial_claimed = true,
        signup_ip = COALESCE(signup_ip, p_ip_address)
    WHERE id = p_user_id;

    UPDATE public.ip_security_status
    SET free_trial_claimed = true
    WHERE ip_address = p_ip_address;

    RETURN jsonb_build_object('ok', true, 'granted', true, 'balance', v_profile.message_balance + 50);
END;
$$;

-- Atomic Top-Up Approval (Admin only)
CREATE OR REPLACE FUNCTION public.approve_topup_request(
    p_request_id uuid,
    p_custom_credits integer DEFAULT NULL,
    p_admin_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_req public.topup_requests%ROWTYPE;
    v_profile public.profiles%ROWTYPE;
    v_credits_to_add integer;
    v_new_tier text;
    v_caller uuid := auth.uid();
BEGIN
    IF NOT public.is_admin() THEN
        RETURN jsonb_build_object('ok', false, 'error', 'FORBIDDEN', 'message', 'صلاحية الإدارة مطلوبة');
    END IF;

    SELECT * INTO v_req FROM public.topup_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'NOT_FOUND', 'message', 'طلب الشحن غير موجود');
    END IF;

    IF v_req.status <> 'pending' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'ALREADY_REVIEWED', 'message', 'تمت مراجعة هذا الطلب مسبقاً');
    END IF;

    v_credits_to_add := COALESCE(p_custom_credits, v_req.pack_messages);
    IF v_credits_to_add <= 0 THEN
        RETURN jsonb_build_object('ok', false, 'error', 'INVALID_CREDITS', 'message', 'عدد الرسائل يجب أن يكون أكبر من صفر');
    END IF;

    SELECT * INTO v_profile FROM public.profiles WHERE id = v_req.user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'USER_NOT_FOUND', 'message', 'المستخدم غير موجود');
    END IF;

    -- Preserve premium if already premium; otherwise upgrade to requested tier
    IF v_profile.tier = 'premium' OR v_req.requested_tier = 'premium' THEN
        v_new_tier := 'premium';
    ELSE
        v_new_tier := v_req.requested_tier;
    END IF;

    UPDATE public.topup_requests
    SET status = 'approved',
        reviewed_by = v_caller,
        reviewed_at = now(),
        admin_note = COALESCE(p_admin_note, admin_note)
    WHERE id = p_request_id;

    UPDATE public.profiles
    SET message_balance = message_balance + v_credits_to_add,
        tier = v_new_tier
    WHERE id = v_req.user_id;

    RETURN jsonb_build_object(
        'ok', true,
        'added_credits', v_credits_to_add,
        'new_balance', v_profile.message_balance + v_credits_to_add,
        'new_tier', v_new_tier
    );
END;
$$;

-- Reject Top-Up Request (Admin only)
CREATE OR REPLACE FUNCTION public.reject_topup_request(
    p_request_id uuid,
    p_admin_note text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_req public.topup_requests%ROWTYPE;
BEGIN
    IF NOT public.is_admin() THEN
        RETURN jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    END IF;

    SELECT * INTO v_req FROM public.topup_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND OR v_req.status <> 'pending' THEN
        RETURN jsonb_build_object('ok', false, 'error', 'INVALID_STATE');
    END IF;

    UPDATE public.topup_requests
    SET status = 'rejected',
        reviewed_by = auth.uid(),
        reviewed_at = now(),
        admin_note = COALESCE(p_admin_note, admin_note)
    WHERE id = p_request_id;

    RETURN jsonb_build_object('ok', true);
END;
$$;

-- Manual Admin User Credit & Tier Adjustment
CREATE OR REPLACE FUNCTION public.admin_adjust_user_credits(
    p_user_id uuid,
    p_delta integer,
    p_new_tier text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_profile public.profiles%ROWTYPE;
    v_next_balance integer;
BEGIN
    IF NOT public.is_admin() THEN
        RETURN jsonb_build_object('ok', false, 'error', 'FORBIDDEN');
    END IF;

    SELECT * INTO v_profile FROM public.profiles WHERE id = p_user_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('ok', false, 'error', 'USER_NOT_FOUND');
    END IF;

    v_next_balance := GREATEST(0, v_profile.message_balance + COALESCE(p_delta, 0));

    UPDATE public.profiles
    SET message_balance = v_next_balance,
        tier = COALESCE(p_new_tier, tier)
    WHERE id = p_user_id;

    RETURN jsonb_build_object(
        'ok', true,
        'new_balance', v_next_balance,
        'tier', COALESCE(p_new_tier, v_profile.tier)
    );
END;
$$;

-- ============================================================================
-- 4. ROW LEVEL SECURITY (RLS)
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wa_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.credit_usage_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.offer_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.topup_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ip_security_status ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ip_access_logs ENABLE ROW LEVEL SECURITY;

-- Profiles
DROP POLICY IF EXISTS "Users read own profile" ON public.profiles;
CREATE POLICY "Users read own profile" ON public.profiles
    FOR SELECT USING (auth.uid() = id OR public.is_admin());

DROP POLICY IF EXISTS "Users update basic profile fields" ON public.profiles;
CREATE POLICY "Users update basic profile fields" ON public.profiles
    FOR UPDATE USING (public.is_admin());

-- User Sessions
DROP POLICY IF EXISTS "Users manage own sessions" ON public.user_sessions;
CREATE POLICY "Users manage own sessions" ON public.user_sessions
    FOR ALL USING (auth.uid() = user_id OR public.is_admin())
    WITH CHECK (auth.uid() = user_id OR public.is_admin());

-- WhatsApp Sessions (users read own status; Baileys server writes via service_role)
DROP POLICY IF EXISTS "Users read own wa_sessions" ON public.wa_sessions;
CREATE POLICY "Users read own wa_sessions" ON public.wa_sessions
    FOR SELECT USING (auth.uid() = user_id OR public.is_admin());

-- Credit Usage Logs
DROP POLICY IF EXISTS "Users read own usage logs" ON public.credit_usage_logs;
CREATE POLICY "Users read own usage logs" ON public.credit_usage_logs
    FOR SELECT USING (auth.uid() = user_id OR public.is_admin());

-- Offers
DROP POLICY IF EXISTS "Public read active offers" ON public.offers;
CREATE POLICY "Public read active offers" ON public.offers
    FOR SELECT USING (is_active = true OR public.is_admin());

DROP POLICY IF EXISTS "Admins manage offers" ON public.offers;
CREATE POLICY "Admins manage offers" ON public.offers
    FOR ALL USING (public.is_admin())
    WITH CHECK (public.is_admin());

-- Offer Orders
DROP POLICY IF EXISTS "Users read own orders" ON public.offer_orders;
CREATE POLICY "Users read own orders" ON public.offer_orders
    FOR SELECT USING (auth.uid() = user_id OR public.is_admin());

DROP POLICY IF EXISTS "Anyone authenticated or guest can create order" ON public.offer_orders;
CREATE POLICY "Anyone authenticated or guest can create order" ON public.offer_orders
    FOR INSERT WITH CHECK (user_id IS NULL OR user_id = auth.uid());

DROP POLICY IF EXISTS "Admins manage orders" ON public.offer_orders;
CREATE POLICY "Admins manage orders" ON public.offer_orders
    FOR UPDATE USING (public.is_admin());

DROP POLICY IF EXISTS "Admins delete orders" ON public.offer_orders;
CREATE POLICY "Admins delete orders" ON public.offer_orders
    FOR DELETE USING (public.is_admin());

-- Top-Up Requests
DROP POLICY IF EXISTS "Users read own topup requests" ON public.topup_requests;
CREATE POLICY "Users read own topup requests" ON public.topup_requests
    FOR SELECT USING (auth.uid() = user_id OR public.is_admin());

DROP POLICY IF EXISTS "Users create own pending topup request" ON public.topup_requests;
CREATE POLICY "Users create own pending topup request" ON public.topup_requests
    FOR INSERT WITH CHECK (auth.uid() = user_id AND status = 'pending');

DROP POLICY IF EXISTS "Admins update topup requests" ON public.topup_requests;
CREATE POLICY "Admins update topup requests" ON public.topup_requests
    FOR UPDATE USING (public.is_admin());

-- IP Security Status & Logs (Admin read/update; Worker writes via service_role)
DROP POLICY IF EXISTS "Admins manage ip security" ON public.ip_security_status;
CREATE POLICY "Admins manage ip security" ON public.ip_security_status
    FOR ALL USING (public.is_admin())
    WITH CHECK (public.is_admin());

DROP POLICY IF EXISTS "Admins read ip logs" ON public.ip_access_logs;
CREATE POLICY "Admins read ip logs" ON public.ip_access_logs
    FOR SELECT USING (public.is_admin());

-- ============================================================================
-- 5. SUPABASE STORAGE BUCKET (offers-media)
-- ============================================================================

INSERT INTO storage.buckets (id, name, public)
VALUES ('offers-media', 'offers-media', true)
ON CONFLICT (id) DO NOTHING;

-- Enable Supabase Realtime on profiles & credit_usage_logs for live multi-browser balance sync
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
        BEGIN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.profiles;
        EXCEPTION WHEN duplicate_object THEN NULL;
        END;
        BEGIN
            ALTER PUBLICATION supabase_realtime ADD TABLE public.credit_usage_logs;
        EXCEPTION WHEN duplicate_object THEN NULL;
        END;
    END IF;
END $$;

DROP POLICY IF EXISTS "Public read offers-media" ON storage.objects;
CREATE POLICY "Public read offers-media" ON storage.objects
    FOR SELECT USING (bucket_id = 'offers-media');

DROP POLICY IF EXISTS "Admins upload offers-media" ON storage.objects;
CREATE POLICY "Admins upload offers-media" ON storage.objects
    FOR INSERT WITH CHECK (bucket_id = 'offers-media' AND public.is_admin());

DROP POLICY IF EXISTS "Admins update offers-media" ON storage.objects;
CREATE POLICY "Admins update offers-media" ON storage.objects
    FOR UPDATE USING (bucket_id = 'offers-media' AND public.is_admin());

DROP POLICY IF EXISTS "Admins delete offers-media" ON storage.objects;
CREATE POLICY "Admins delete offers-media" ON storage.objects
    FOR DELETE USING (bucket_id = 'offers-media' AND public.is_admin());

-- ============================================================================
-- 6. SAMPLE OFFERS DATA
-- ============================================================================

INSERT INTO public.offers (title, description, category, original_price, offer_price, required_tier, badge_text, is_active, sort_order)
SELECT * FROM (VALUES
    ('باقة الانطلاق الاحترافية للتسويق المباشر', 'حملة متكاملة تشمل إعداد قوالب رسائل عالية التحويل مع جدولة الإرسال وتقارير الأداء الفورية.', 'باقات الرسائل', 120.00, 75.00, 'basic', 'خصم 37%', true, 1),
    ('عرض الباقة المزدوجة لأصحاب المتاجر (بلس)', '100 رسالة ترويجية موجهة لعملاء المتجر مع أولوية في المعالجة ودعم فني مباشر عبر تيليجرام.', 'عروض حصرية', 20.00, 14.00, 'plus', 'الأكثر طلباً', true, 2),
    ('حزمة تعدد المتصفحات والأرقام (بريميوم)', 'إدارة حملات متزامنة من 5 متصفحات مختلفة بأرقام إرسال مستقلة مرتبطة برصيد واحد مشترك.', 'باقات الرسائل', 45.00, 29.00, 'premium', 'بريميوم حصري', true, 3),
    ('أتمتة رسائل تأكيد الطلبات والسلات المتروكة', 'ربط ذكي لتقليل السلات المتروكة ورفع نسبة تأكيد الطلبات بنسبة تصل إلى 42% عبر رسائل فورية.', 'أدوات التسويق', 180.00, 110.00, 'plus', 'توفير 70', true, 4),
    ('باقة تأسيس الهوية النصية للحملات الكبرى', 'صياغة 15 نموذج رسالة تسويقية احترافية باللهجة الخليجية والمصرية والفصحى المبسطة.', 'خدمات الأعمال', 95.00, 55.00, 'basic', 'عرض محدود', true, 5),
    ('باقة الوكالات والشركات متعددة الفرق', 'تهيئة كاملة لبيئة عمل متعددة الأجهزة والأرقام مع مراقبة استهلاك الرصيد لحظياً.', 'خدمات الأعمال', 250.00, 165.00, 'premium', 'للشركات', true, 6)
) AS v(title, description, category, original_price, offer_price, required_tier, badge_text, is_active, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM public.offers LIMIT 1);
