# تیغ (Tigh)

تیغ یک موتور API برای TypeScript است که هیچ وابستگی بیرونی ندارد. مسیریابی، کش پاسخ، محدودیت نرخ، قطع مدار و اندازه‌گیری عملکرد را در یک بسته دارد و روی Bun، Node.js، Next.js و Cloudflare Workers با همان کد اجرا می‌شود.

[English README](README.md) | [راهنمای استفاده](USAGE_GUIDE_FA.md) | [تغییرات](CHANGELOG_FA.md)

## امکانات

- **مسیریاب radix:** پارامتر با `[id]` یا `:id`، مسیر باز با `*` و پشتیبانی از نشانی‌های فارسی با یکسان‌سازی NFC
- **کش پاسخ S3-FIFO:** پاسخ به شکل بایت آماده نگه‌داری می‌شود و در هر درخواست دوباره به JSON تبدیل نمی‌شود
- **یک اجرا برای درخواست‌های هم‌زمان:** چند درخواست یکسان برای پاسخی که در کش نیست، فقط یک بار اجرا می‌شوند
- **محدودیت نرخ GCRA:** با سرآیندهای `RateLimit`، `RateLimit-Policy` و `Retry-After`
- **قطع مدار سه‌حالته:** پس از چند خطای پیاپی، درخواست‌ها را سریع رد می‌کند و بعد دوباره امتحان می‌کند
- **معیارهای DDSketch:** صدک‌های P50 تا P99 با حافظهٔ محدود و خروجی Prometheus
- **کنترل هنگام اجرا:** بررسی سلامت، کلید توقف و تغییر تنظیمات بدون راه‌اندازی دوباره
- **امضای HMAC:** ساخت و بررسی امضای وب‌هوک با مقایسهٔ زمان‌ثابت

## نصب

```bash
npm install https://github.com/arsamadineh/tigh/releases/download/v2.0.0/tigh-2.0.0.tgz
```

این نشانی با pnpm و Bun هم کار می‌کند. برای اجرا روی Node.js نسخهٔ ۲۰ یا بالاتر لازم است. در Cloudflare Workers گزینهٔ `nodejs_compat` را روشن کنید.

## شروع سریع

```typescript
import { TighEngine, jsonBody } from 'tigh';

const app = new TighEngine();

app.get('/poets/[name]', (req) => jsonBody({ name: req.params.name }), {
  cache: { ttl: 60000 },
});

const response = await app.fetch(new Request('http://localhost/poets/حافظ'));
console.log(await response.json()); // { name: 'حافظ' }
```

## اجرا در Next.js

```typescript
// app/api/[...route]/route.ts
import { TighEngine, jsonBody } from 'tigh';
import { createNextHandler } from 'tigh/adapters/next';

const engine = new TighEngine();
engine.get('/api/greeting', () => jsonBody({ message: 'سلام' }));

export const GET = createNextHandler(engine);
```

نمونهٔ Bun، Node.js و Cloudflare Workers در [README انگلیسی](README.md#runtime-adapters) آمده است.

## ارتقا از نسخهٔ ۱

کد مسیرها بدون تغییر کار می‌کند. اگر از انطباق‌گر Node استفاده می‌کنید، به این موارد توجه کنید:

- سرآیند `X-Forwarded-For` دیگر به‌صورت پیش‌فرض پذیرفته نمی‌شود. پشت پراکسی، `trustedProxies` را تنظیم کنید.
- بدنهٔ بزرگ‌تر از ۱ مبی‌بایت با کد 413 رد می‌شود. برای بدنهٔ بزرگ‌تر، `maxBodyBytes` را تغییر دهید.

## آزمایش

```bash
bun install
bun test
```

## مشارکت و پشتیبانی

راهنمای مشارکت در [CONTRIBUTING_FA.md](CONTRIBUTING_FA.md) است. مشکل‌ها را در [GitHub Issues](https://github.com/arsamadineh/tigh/issues) بنویسید.

## مجوز

MIT، آرسام آدینه
