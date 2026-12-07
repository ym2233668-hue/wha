# موقع العروض — منصة العروض وباقات الرسائل (RTL)

منصة متكاملة باللغة العربية (`RTL`) للعروض والصفقات وإدارة رصيد الرسائل عبر الباقات الثلاث (`عادي`، `بلس`، `بريميوم`)، مصممة للاستضافة المجانية بالكامل على:
- **Cloudflare Pages** (الواجهة الأمامية ولوحة الإدارة)
- **Cloudflare Workers** (حماية الـ IP من تعدد الحسابات بإنذارين + إدارة الجلسات والخصم الذري)
- **Supabase** (PostgreSQL + Auth + Storage + Realtime)

---

## هيكل الملفات

- `schema.sql`: جداول قاعدة البيانات، دوال RPC الذرية (`deduct_message_credit`, `claim_free_trial`, `approve_topup_request`, `reject_topup_request`, `admin_adjust_user_credits`)، سياسات الأمان RLS، وتجهيز Storage (`offers-media`) وبيانات عروض تجريبية.
- `worker.js` و `wrangler.toml`: كود Cloudflare Worker لاستخراج `CF-Connecting-IP` وتطبيق سياسة الإنذار الأول ثم الحظر الثاني، ودعم تعدد المتصفحات والأرقام لحسابات `بريميوم` على رصيد واحد.
- `config.js`: ملف الإعدادات المشترك (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `WORKER_URL`, أرقام التحويل).
- `styles.css`: نظام التصميم الفاخر الفاتح (Warm Ivory `#F7F5F0` + White `#FFFFFF` + Deep Royal Navy `#132238` + Brass/Gold `#B58327` + Emerald `#14533E`).
- `index.html` و `app.js`: واجهة المتجر، الباقات الثلاث، متتبع الرصيد اللحظي، غرفة التحكم في المتصفحات، سجل الاستهلاك، ونوافذ الطلب والشحن والتحذير والحظر.
- `admin.html` و `admin.js`: لوحة تحكم الإدارة (العروض + رفع الصور، الطلبات، اعتماد الشحن وتعديل الأرصدة، وحظر/فك حظر الـ IP).

---

## 1. إعداد Supabase (قاعدة البيانات والمصادقة والتخزين)

1. أنشئ مشروعاً جديداً في [Supabase](https://supabase.com) (الخطة المجانية).
2. افتح **SQL Editor** والصق محتوى `schema.sql` بالكامل ثم اضغط **Run**.
3. من **Authentication -> Providers -> Email**:
   - يمكنك إيقاف **Confirm email** مؤقتاً أثناء الاختبار أو تفعيله حسب رغبتك.
4. لتعيين حسابك كمشرف (Admin):
   - سجّل حساباً عادياً من الموقع أولاً.
   - نفّذ الاستعلام التالي في **SQL Editor** لتفعيل صلاحية الإدارة لحسابك:
     ```sql
     UPDATE public.profiles
     SET is_admin = true
     WHERE email = 'your-admin-email@example.com';
     ```
5. من **Project Settings -> API** انسخ:
   - `Project URL` (`SUPABASE_URL`)
   - `anon public` key (`SUPABASE_ANON_KEY`)
   - `service_role` key (`SUPABASE_SERVICE_ROLE_KEY` — يُستخدم **فقط** داخل Cloudflare Worker ولا يُوضع في الواجهة الأمامية أبداً).

---

## 2. إعداد ونشر Cloudflare Worker

1. ثبّت Wrangler أو استخدم لوحة Cloudflare Dashboard:
   ```bash
   npm install -g wrangler
   wrangler login
   ```
2. أضف الأسرار (Secrets) الخاصة بالـ Worker:
   ```bash
   wrangler secret put SUPABASE_URL
   wrangler secret put SUPABASE_ANON_KEY
   wrangler secret put SUPABASE_SERVICE_ROLE_KEY
   ```
3. انشر الـ Worker:
   ```bash
   wrangler deploy
   ```
4. انسخ رابط الـ Worker الناتج (مثل `https://offers-platform-worker.xxx.workers.dev`).

---

## 3. تحديث الإعدادات ونشر Cloudflare Pages

1. افتح `config.js` وحدّث القيم:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `WORKER_URL`
   - `PAYMENT_INFO.vodafone_cash` و `PAYMENT_INFO.instapay`
2. ارفع مجلد المشروع إلى **Cloudflare Pages** (سواء عبر GitHub أو Direct Upload من لوحة Cloudflare):
   - Build command: *(اتركه فارغاً — ملفات ثابتة)*
   - Build output directory: `/`
3. افتح رابط موقعك على Cloudflare Pages:
   - المتجر: `/` (`index.html`)
   - لوحة الإدارة: `/admin.html`

---

## 4. آلية الحماية وتعدد المتصفحات

- **نفس الحساب في عدة متصفحات (بريميوم):** مسموح بدون أي إنذار؛ كل متصفح يسجل `session_token` و `sender_number` مختلف، ويتم الخصم ذرياً عبر `deduct_message_credit` من رصيد واحد مشترك مع تحديث لحظي عبر Supabase Realtime.
- **حسابات متعددة من نفس الـ IP:**
  - **المخالفة الأولى:** تسجيل `warnings_count = 1` (`status = 'warning'`) وعرض شريط ونافذة تحذير.
  - **المخالفة الثانية:** تفعيل `is_banned = true` (`status = 'banned'`) على الـ IP والحسابات المرتبطة وعرض شاشة الحظر المغلقة مع توجيه المستخدم للتواصل مع المالك عبر تيليجرام `@Reegwv` لفك الحظر يدوياً من لوحة الإدارة.
