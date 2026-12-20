# راه‌اندازی برای توسعه

این راهنما برای کسی است که می‌خواهد روی خود تیغ کار کند. برای استفاده از بسته، [README فارسی](README_FA.md) را ببینید.

## آماده‌سازی

به Node.js نسخهٔ ۲۰ یا بالاتر و Bun نیاز دارید.

```bash
git clone https://github.com/arsamadineh/tigh.git
cd tigh
bun install
```

## دستورها

```bash
bun run typecheck   # بررسی نوع‌ها
bun test            # اجرای آزمون‌ها
bun run build       # ساخت dist
npm pack            # ساخت بستهٔ قابل نصب
```

دستور `build` پس از کامپایل، پسوند فایل را به importهای `dist` اضافه می‌کند تا بسته در Node.js هم مستقیم بارگذاری شود.

## ساختار

```
src/
  server.ts            موتور اصلی (TighEngine)
  engine.ts            کلاس قدیمی Tigh برای کدهای نسخهٔ ۰
  engine-interface.ts  رابط مشترک موتور
  types.ts             نوع‌ها
  crypto.ts            امضای HMAC
  router/              مسیریاب radix
  cache/               کش پاسخ S3-FIFO
  rate-limiter/        محدودیت نرخ GCRA
  circuit-breaker/     قطع مدار
  telemetry/           معیارها و پالس
  adapters/            انطباق‌گر Bun، Cloudflare، Next.js و Node.js
test/                  آزمون‌ها
examples/              نمونه‌های اجرایی
```

## انتشار

۱. نسخه را در `package.json` و هر دو فایل تغییرات به‌روز کنید.
۲. آزمون‌ها را اجرا کنید و با `npm pack` بسته را بسازید.
۳. برچسب `vX.Y.Z` را بفرستید و فایل `tigh-X.Y.Z.tgz` را به انتشار GitHub پیوست کنید.
