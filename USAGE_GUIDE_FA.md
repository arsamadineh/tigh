# راهنمای استفاده از تیغ

این راهنما برای تیغ ۲ است. روش نصب در [README فارسی](README_FA.md) آمده است.

## ساخت موتور

```typescript
import { TighEngine, jsonBody, problemResponse } from 'tigh';

const engine = new TighEngine({
  cache: { maxSize: 5000, defaultTTL: 60000, checkInterval: 30000 },
  rateLimit: { maxRequests: 120, windowMs: 60000, strategy: 'gcra' },
});
```

همهٔ گزینه‌ها مقدار پیش‌فرض دارند و `new TighEngine()` هم کافی است. هنگام خاموش‌کردن برنامه `engine.destroy()` را صدا بزنید.

## مسیرها

```typescript
engine.get('/users', (req) => jsonBody({ page: Number(req.query.page ?? 1) }));
engine.get('/users/[id]', (req) => jsonBody({ id: req.params.id }));
engine.post('/users', (req) => jsonBody(req.body, 201));

engine.group('/v1', (v1) => {
  v1.get('/status', () => jsonBody({ ok: true }));
});
```

پاسخ را با `jsonBody`، `textBody`، `emptyBody` یا `problemResponse` بسازید. نشانی و پارامترها به شکل NFC یکسان می‌شوند. هر مسیر `GET` به درخواست `HEAD` هم پاسخ می‌دهد.

## کش

کش هر مسیر تا وقتی گزینهٔ `cache` را ندهید خاموش است.

```typescript
engine.get('/products', async () => jsonBody(await loadProducts()), {
  cache: {
    ttl: 60000,
    swr: 300000,
    tags: ['products'],
    key: (req) => `products:${req.query.category ?? 'all'}`,
  },
});

engine.invalidateTag('products');
engine.invalidateCache('products:*');
```

مقدار `ttl` مدت تازه‌بودن پاسخ به میلی‌ثانیه است. پس از آن و در بازهٔ `swr`، پاسخ قدیمی فرستاده می‌شود و یک درخواست پس‌زمینه آن را تازه می‌کند. فقط پاسخ‌های 2xx ذخیره می‌شوند. درخواست با `Cache-Control: no-cache` یا `?random=true` از کش استفاده نمی‌کند.

پاسخ کش‌شده وضعیت و سرآیندها را نگه می‌دارد. سرآیند `Set-Cookie` و سرآیندهای محدودیت نرخ هرگز ذخیره نمی‌شوند.

## محدودیت نرخ

```typescript
const engine = new TighEngine({
  rateLimit: {
    maxRequests: 100,
    windowMs: 60000,
    strategy: 'gcra',
    keyGenerator: (req) => req.headers['x-api-key'] ?? req.ip,
  },
});

engine.post('/login', login, { rateLimit: { maxRequests: 5, windowMs: 60000 } });
engine.get('/health', health, { rateLimit: false });
```

درخواست بیش از سقف، کد 429 و سرآیند `Retry-After` می‌گیرد. شمارش در حافظهٔ هر پردازه انجام می‌شود و بین چند نمونه مشترک نیست.

## میان‌افزار

```typescript
engine.use(async (req, next) => {
  if (req.path.startsWith('/admin') && req.headers.authorization !== `Bearer ${token}`) {
    return problemResponse(401, 'Unauthorized', 'A valid token is required');
  }
  return next();
});
```

## قطع مدار

همهٔ مسیرها به‌صورت پیش‌فرض یک مدار مشترک دارند. برای هر سرویس بیرونی یک مدار نام‌دار بسازید تا خرابی یکی، بقیه را متوقف نکند.

```typescript
const payments = engine.useCircuit('payments', {
  failureThreshold: 3,
  recoveryTimeout: 10000,
});

engine.post('/pay', async (req) => {
  const receipt = await payments.execute(() => charge(req.body));
  return jsonBody(receipt);
});
```

تا وقتی مدار باز است، موتور کد 503 و `Retry-After` برمی‌گرداند.

## معیارها

```typescript
engine.get('/metrics', () => {
  engine.flushMetrics();
  return textBody(engine.metrics.toPrometheus());
});

engine.metrics.incrementCounter('orders_total');
const { latency, cache } = engine.flushMetrics();
```

## سلامت و تعمیرات

```typescript
engine.registerProbe('database', async () => {
  await db.query('select 1');
  return true;
});

engine.get('/health', async () => {
  const report = await engine.runHealthProbes();
  return jsonBody(report, report.ok ? 200 : 503);
});

engine.setKillSwitch('MAINTENANCE');
```

در حالت `MAINTENANCE` مسیرهای سلامت و معیارها پاسخ می‌دهند. در حالت `SUSPENDED` هیچ مسیری پاسخ نمی‌دهد.

## کد نوشته‌شده برای نسخهٔ ۰

کلاس قدیمی `Tigh` هنوز در بسته هست و بدنهٔ پاسخ را به شکل شیء ساده می‌گیرد:

```typescript
import { Tigh } from 'tigh';

const legacy = new Tigh();
legacy.get('/hello', async () => ({
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  body: { message: 'Hello' },
}));
```

برای کد تازه از `TighEngine` استفاده کنید.
