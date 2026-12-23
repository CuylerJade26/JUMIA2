import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { CATALOG } from './server/catalog.ts';
import { KENYA_DELIVERY_ZONES, calculateDeliveryFee, formatEstimatedDeliveryWindow } from './shared/deliveryZones.ts';
import type { Product } from './shared/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getCliArg(name: string): string | undefined {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === `--${name}` && args[i + 1]) {
      return args[i + 1];
    }
    if (arg.startsWith(`--${name}=`)) {
      return arg.slice(name.length + 3);
    }
  }
  return undefined;
}

function resolvePort(): number {
  const cliPort = Number(getCliArg('port'));
  if (Number.isInteger(cliPort) && cliPort > 0) return cliPort;

  const envPort = Number(process.env.PORT);
  const nginxPort = Number(process.env.NGINX_PORT);
  if (Number.isInteger(envPort) && envPort > 0 && envPort !== nginxPort) {
    return envPort;
  }

  const defaultPort = Number(process.env.DEFAULT_APP_PORT);
  return Number.isInteger(defaultPort) && defaultPort > 0 ? defaultPort : 3000;
}

const PORT = resolvePort();
const HOST = getCliArg('host') || process.env.HOST || '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';

// In-memory transaction ledger for duplicate transaction protection & Daraja STK callback tracking
interface PaymentLedgerEntry {
  idempotencyKey: string;
  orderNumber: string;
  method: 'mpesa' | 'card' | 'cod';
  amountKes: number;
  status: 'initiated' | 'confirmed' | 'failed';
  checkoutRequestId?: string;
  providerRef?: string;
  resultDesc?: string;
  createdAt: string;
}

const paymentLedgerByKey = new Map<string, PaymentLedgerEntry>();
const paymentLedgerByCheckoutId = new Map<string, PaymentLedgerEntry>();

function normalizeKenyanPhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('254') && digits.length === 12) return digits;
  if (digits.startsWith('0') && digits.length === 10) return `254${digits.slice(1)}`;
  if ((digits.startsWith('7') || digits.startsWith('1')) && digits.length === 9) return `254${digits}`;
  return null;
}

function getDarajaConfig() {
  const consumerKey = (process.env.MPESA_CONSUMER_KEY || '').trim();
  const consumerSecret = (process.env.MPESA_CONSUMER_SECRET || '').trim();
  const shortcode = (process.env.MPESA_SHORTCODE || '').trim();
  const passkey = (process.env.MPESA_PASSKEY || '').trim();
  const env = (process.env.MPESA_ENV || 'sandbox').trim().toLowerCase();
  const callbackUrl =
    (process.env.MPESA_CALLBACK_URL || '').trim() ||
    `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/api/payments/mpesa/callback`;

  const configured = Boolean(consumerKey && consumerSecret && shortcode && passkey);
  const baseUrl = env === 'production' ? 'https://api.safaricom.co.ke' : 'https://sandbox.safaricom.co.ke';

  return { consumerKey, consumerSecret, shortcode, passkey, env, callbackUrl, configured, baseUrl };
}

function getCardConfig() {
  const paystackSecret = (process.env.PAYSTACK_SECRET_KEY || '').trim();
  return {
    configured: Boolean(paystackSecret),
    paystackSecret,
  };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  // Health check
  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      ok: true,
      totalProducts: CATALOG.products.length,
      totalCategories: CATALOG.categories.length,
    });
  });

  // Categories
  app.get('/api/categories', (_req: Request, res: Response) => {
    res.json({ categories: CATALOG.categories });
  });

  // Banners
  app.get('/api/banners', (_req: Request, res: Response) => {
    res.json({ banners: CATALOG.banners });
  });

  // Delivery zones
  app.get('/api/delivery-zones', (_req: Request, res: Response) => {
    res.json({ zones: KENYA_DELIVERY_ZONES });
  });

  // Live search suggestions
  app.get('/api/suggestions', (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    if (q.length < 2) {
      res.json({ suggestions: [], matchingCategories: [] });
      return;
    }

    const matchingCategories = CATALOG.categories
      .filter((c) => c.name.toLowerCase().includes(q))
      .slice(0, 4);

    const suggestions: Pick<Product, 'id' | 'name' | 'brand' | 'categoryName' | 'categorySlug' | 'price' | 'modelNumber' | 'visualType' | 'imageUrl'>[] = [];
    for (const p of CATALOG.products) {
      if (
        p.name.toLowerCase().includes(q) ||
        p.brand.toLowerCase().includes(q) ||
        p.modelNumber.toLowerCase().includes(q) ||
        p.categoryName.toLowerCase().includes(q)
      ) {
        suggestions.push({
          id: p.id,
          name: p.name,
          brand: p.brand,
          categoryName: p.categoryName,
          categorySlug: p.categorySlug,
          price: p.price,
          modelNumber: p.modelNumber,
          visualType: p.visualType,
          imageUrl: p.imageUrl,
        });
        if (suggestions.length >= 8) break;
      }
    }

    res.json({ suggestions, matchingCategories });
  });

  // Paginated, filtered, sorted product search
  app.get('/api/products', (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const category = String(req.query.category || '').trim();
    const brand = String(req.query.brand || '').trim();
    const brandsParam = String(req.query.brands || '').trim();
    const colorsParam = String(req.query.colors || '').trim();
    const minPrice = Number(req.query.minPrice || 0);
    const maxPrice = Number(req.query.maxPrice || 0);
    const minRating = Number(req.query.minRating || 0);
    const inStock = req.query.inStock === 'true';
    const discountOnly = req.query.discountOnly === 'true';
    const flashSale = req.query.flashSale === 'true';
    const officialStore = req.query.officialStore === 'true';
    const newArrival = req.query.newArrival === 'true';
    const sort = String(req.query.sort || 'popular');
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(60, Math.max(1, Number(req.query.limit || 24)));

    const brandList = brandsParam
      ? brandsParam.split(',').map((b) => b.trim().toLowerCase()).filter(Boolean)
      : [];
    const colorList = colorsParam
      ? colorsParam.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean)
      : [];

    let filtered = CATALOG.products.filter((p) => {
      if (!p.active) return false;
      if (category && category !== 'all' && p.categorySlug !== category) return false;
      if (brand && brand !== 'all' && p.brand.toLowerCase() !== brand.toLowerCase()) return false;
      if (brandList.length > 0 && !brandList.includes(p.brand.toLowerCase())) return false;
      if (colorList.length > 0) {
        const matchesColor = p.colors.some((pc) => {
          const lc = pc.toLowerCase();
          return colorList.some((term) => lc.includes(term));
        });
        if (!matchesColor) return false;
      }
      if (minPrice > 0 && p.price < minPrice) return false;
      if (maxPrice > 0 && p.price > maxPrice) return false;
      if (minRating > 0 && p.rating < minRating) return false;
      if (inStock && p.stock <= 0) return false;
      if (discountOnly && p.discountPercent < 1) return false;
      if (flashSale && !p.isFlashSale) return false;
      if (officialStore && !p.isOfficialStore) return false;
      if (newArrival && !p.isNewArrival) return false;
      if (q) {
        const hay = `${p.name} ${p.brand} ${p.categoryName} ${p.subcategory} ${p.modelNumber} ${p.sku} ${p.description}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    // Collect available brands within current category/search context
    const brandSet = new Set<string>();
    let minFound = Infinity;
    let maxFound = 0;
    for (const item of filtered) {
      brandSet.add(item.brand);
      if (item.price < minFound) minFound = item.price;
      if (item.price > maxFound) maxFound = item.price;
    }

    // Sort
    if (sort === 'price_asc') {
      filtered = [...filtered].sort((a, b) => a.price - b.price);
    } else if (sort === 'price_desc') {
      filtered = [...filtered].sort((a, b) => b.price - a.price);
    } else if (sort === 'rating') {
      filtered = [...filtered].sort((a, b) => b.rating - a.rating || b.reviewCount - a.reviewCount);
    } else if (sort === 'newest') {
      filtered = [...filtered].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    } else {
      filtered = [...filtered].sort((a, b) => b.soldCount - a.soldCount);
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;
    const items = filtered.slice(start, start + limit);

    res.json({
      items,
      total,
      page: safePage,
      limit,
      totalPages,
      availableBrands: Array.from(brandSet).sort(),
      priceBounds: {
        min: Number.isFinite(minFound) ? minFound : 130,
        max: maxFound > 0 ? maxFound : 300000,
      },
    });
  });

  // Single product detail + related items
  app.get('/api/products/:id', (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    const product = CATALOG.productById.get(id);
    if (!product) {
      res.status(404).json({ error: 'Product not found' });
      return;
    }

    const related = CATALOG.products
      .filter((p) => p.categorySlug === product.categorySlug && p.id !== product.id)
      .slice(0, 6);

    res.json({ product, related });
  });

  // Server-side cart & pricing validation before order creation
  app.post('/api/checkout/validate', (req: Request, res: Response) => {
    const body = req.body as {
      items?: { productId?: string; quantity?: number; clientPrice?: number }[];
      zoneId?: string;
    };

    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      res.status(400).json({ error: 'Cart must contain between 1 and 50 items.' });
      return;
    }

    const zone = KENYA_DELIVERY_ZONES.find((z) => z.id === body.zoneId) || KENYA_DELIVERY_ZONES[0];
    let subtotalKes = 0;
    const validatedItems: { productId: string; unitPrice: number; quantity: number; lineTotal: number; stockAvailable: number }[] = [];

    for (const rawItem of body.items) {
      const productId = String(rawItem.productId || '');
      const qty = Number(rawItem.quantity || 0);
      if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
        res.status(400).json({ error: `Invalid quantity for product ${productId}` });
        return;
      }

      const catalogItem = CATALOG.productById.get(productId);
      const unitPrice = catalogItem ? catalogItem.price : Number(rawItem.clientPrice || 0);
      const stockAvailable = catalogItem ? catalogItem.stock : 20;

      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        res.status(400).json({ error: `Product ${productId} has invalid pricing.` });
        return;
      }
      if (qty > stockAvailable) {
        res.status(409).json({
          error: `Requested quantity (${qty}) exceeds available stock (${stockAvailable}) for ${catalogItem?.name || productId}.`,
        });
        return;
      }

      const lineTotal = unitPrice * qty;
      subtotalKes += lineTotal;
      validatedItems.push({ productId, unitPrice, quantity: qty, lineTotal, stockAvailable });
    }

    const deliveryFeeKes = calculateDeliveryFee(zone, subtotalKes);
    const totalKes = subtotalKes + deliveryFeeKes;
    const estimatedDelivery = formatEstimatedDeliveryWindow(zone);

    res.json({
      valid: true,
      zone,
      subtotalKes,
      deliveryFeeKes,
      totalKes,
      estimatedDelivery,
      codEnabled: zone.codEnabled,
      validatedItems,
    });
  });

  // Payment gateway configuration availability (booleans only, zero secrets)
  app.get('/api/payments/config-status', (_req: Request, res: Response) => {
    const daraja = getDarajaConfig();
    const card = getCardConfig();
    res.json({
      mpesaConfigured: daraja.configured,
      mpesaEnv: daraja.env,
      cardConfigured: card.configured,
      codEnabled: true,
    });
  });

  // Safaricom Daraja M-Pesa STK Push Initiation
  app.post('/api/payments/mpesa/stkpush', async (req: Request, res: Response) => {
    const { phone, amountKes, orderNumber, idempotencyKey } = req.body as {
      phone?: string;
      amountKes?: number;
      orderNumber?: string;
      idempotencyKey?: string;
    };

    const normalizedPhone = normalizeKenyanPhone(String(phone || ''));
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Enter a valid Kenyan M-Pesa phone number (e.g. 0712345678 or 254712345678).' });
      return;
    }

    const amount = Math.round(Number(amountKes || 0));
    if (!Number.isFinite(amount) || amount < 1 || amount > 500000) {
      res.status(400).json({ error: 'M-Pesa amount must be between KES 1 and KES 500,000.' });
      return;
    }

    const safeIdempotency = String(idempotencyKey || `${orderNumber}-${normalizedPhone}-${amount}`);
    const existing = paymentLedgerByKey.get(safeIdempotency);
    if (existing) {
      res.json({
        duplicateProtected: true,
        status: existing.status,
        checkoutRequestId: existing.checkoutRequestId,
        providerRef: existing.providerRef,
        message: 'Duplicate request prevented; returning existing transaction state.',
      });
      return;
    }

    const daraja = getDarajaConfig();
    if (!daraja.configured) {
      res.status(503).json({
        code: 'MPESA_CREDENTIALS_MISSING',
        error:
          'Safaricom Daraja API credentials are not configured. Set MPESA_CONSUMER_KEY, MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, and MPESA_PASSKEY in server environment secrets to send live STK Push requests.',
        requiredEnv: ['MPESA_CONSUMER_KEY', 'MPESA_CONSUMER_SECRET', 'MPESA_SHORTCODE', 'MPESA_PASSKEY'],
      });
      return;
    }

    try {
      // 1. Fetch OAuth token from Safaricom Daraja
      const basicAuth = Buffer.from(`${daraja.consumerKey}:${daraja.consumerSecret}`).toString('base64');
      const tokenResp = await fetch(`${daraja.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
        headers: { Authorization: `Basic ${basicAuth}` },
      });
      if (!tokenResp.ok) {
        const errText = await tokenResp.text();
        res.status(502).json({ error: `Daraja OAuth authentication failed (${tokenResp.status}).`, details: errText.slice(0, 200) });
        return;
      }
      const tokenData = (await tokenResp.json()) as { access_token?: string };
      if (!tokenData.access_token) {
        res.status(502).json({ error: 'Daraja OAuth response did not include an access_token.' });
        return;
      }

      // 2. Build Timestamp & Password
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const timestamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const password = Buffer.from(`${daraja.shortcode}${daraja.passkey}${timestamp}`).toString('base64');

      // 3. Call STK Push ProcessRequest
      const stkResp = await fetch(`${daraja.baseUrl}/mpesa/stkpush/v1/processrequest`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${tokenData.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          BusinessShortCode: daraja.shortcode,
          Password: password,
          Timestamp: timestamp,
          TransactionType: 'CustomerPayBillOnline',
          Amount: amount,
          PartyA: normalizedPhone,
          PartyB: daraja.shortcode,
          PhoneNumber: normalizedPhone,
          CallBackURL: daraja.callbackUrl,
          AccountReference: String(orderNumber || 'JUMIAKE').slice(0, 12),
          TransactionDesc: `Order ${String(orderNumber || 'Payment')}`.slice(0, 13),
        }),
      });

      const stkJson = (await stkResp.json()) as {
        CheckoutRequestID?: string;
        MerchantRequestID?: string;
        ResponseCode?: string;
        CustomerMessage?: string;
        errorMessage?: string;
      };

      if (!stkResp.ok || stkJson.ResponseCode !== '0' || !stkJson.CheckoutRequestID) {
        res.status(502).json({
          error: stkJson.errorMessage || stkJson.CustomerMessage || 'Safaricom Daraja STK Push rejected.',
        });
        return;
      }

      const entry: PaymentLedgerEntry = {
        idempotencyKey: safeIdempotency,
        orderNumber: String(orderNumber || ''),
        method: 'mpesa',
        amountKes: amount,
        status: 'initiated',
        checkoutRequestId: stkJson.CheckoutRequestID,
        createdAt: new Date().toISOString(),
      };
      paymentLedgerByKey.set(safeIdempotency, entry);
      paymentLedgerByCheckoutId.set(stkJson.CheckoutRequestID, entry);

      res.json({
        status: 'initiated',
        checkoutRequestId: stkJson.CheckoutRequestID,
        merchantRequestId: stkJson.MerchantRequestID,
        customerMessage: stkJson.CustomerMessage || 'M-Pesa prompt sent to your phone. Enter your PIN to confirm.',
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : 'Unable to reach Safaricom Daraja API.',
      });
    }
  });

  // Safaricom Daraja STK Callback Webhook
  app.post('/api/payments/mpesa/callback', (req: Request, res: Response) => {
    const callback = (req.body as {
      Body?: {
        stkCallback?: {
          CheckoutRequestID?: string;
          ResultCode?: number;
          ResultDesc?: string;
          CallbackMetadata?: { Item?: { Name: string; Value?: string | number }[] };
        };
      };
    })?.Body?.stkCallback;

    if (!callback?.CheckoutRequestID) {
      res.status(400).json({ ResultCode: 1, ResultDesc: 'Invalid STK callback payload' });
      return;
    }

    const entry = paymentLedgerByCheckoutId.get(callback.CheckoutRequestID);
    if (entry) {
      if (callback.ResultCode === 0) {
        const receipt = callback.CallbackMetadata?.Item?.find((i) => i.Name === 'MpesaReceiptNumber')?.Value;
        entry.status = 'confirmed';
        entry.providerRef = receipt ? String(receipt) : callback.CheckoutRequestID;
        entry.resultDesc = callback.ResultDesc || 'Confirmed';
      } else {
        entry.status = 'failed';
        entry.resultDesc = callback.ResultDesc || 'Transaction cancelled or failed';
      }
    }

    res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
  });

  app.get('/api/payments/mpesa/status/:checkoutRequestId', (req: Request, res: Response) => {
    const id = String(req.params.checkoutRequestId || '');
    const entry = paymentLedgerByCheckoutId.get(id);
    if (!entry) {
      res.status(404).json({ error: 'Transaction not found' });
      return;
    }
    res.json({
      status: entry.status,
      providerRef: entry.providerRef,
      resultDesc: entry.resultDesc,
    });
  });

  // Card Gateway Initiation (Paystack Kenya KES)
  app.post('/api/payments/card/initiate', async (req: Request, res: Response) => {
    const { email, amountKes, orderNumber, idempotencyKey } = req.body as {
      email?: string;
      amountKes?: number;
      orderNumber?: string;
      idempotencyKey?: string;
    };

    const cleanEmail = String(email || '').trim();
    if (!cleanEmail.includes('@') || cleanEmail.length > 160) {
      res.status(400).json({ error: 'Valid customer email is required for card checkout.' });
      return;
    }

    const amount = Math.round(Number(amountKes || 0));
    if (!Number.isFinite(amount) || amount < 50) {
      res.status(400).json({ error: 'Card payment minimum is KES 50.' });
      return;
    }

    const card = getCardConfig();
    if (!card.configured) {
      res.status(503).json({
        code: 'CARD_GATEWAY_CREDENTIALS_MISSING',
        error:
          'Card payment gateway secret key (PAYSTACK_SECRET_KEY) is not configured in server environment secrets.',
        requiredEnv: ['PAYSTACK_SECRET_KEY', 'PAYSTACK_PUBLIC_KEY'],
      });
      return;
    }

    const safeIdempotency = String(idempotencyKey || crypto.randomUUID());
    const existing = paymentLedgerByKey.get(safeIdempotency);
    if (existing) {
      res.json({ duplicateProtected: true, status: existing.status, reference: existing.providerRef });
      return;
    }

    try {
      const initResp = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${card.paystackSecret}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: cleanEmail,
          amount: amount * 100,
          currency: 'KES',
          reference: `${orderNumber || 'JM'}-${Date.now()}`,
          callback_url: `${(process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '')}/?payment_verify=card`,
        }),
      });
      const initJson = (await initResp.json()) as {
        status?: boolean;
        message?: string;
        data?: { authorization_url?: string; reference?: string };
      };
      if (!initResp.ok || !initJson.status || !initJson.data?.authorization_url) {
        res.status(502).json({ error: initJson.message || 'Card payment initialization failed.' });
        return;
      }

      paymentLedgerByKey.set(safeIdempotency, {
        idempotencyKey: safeIdempotency,
        orderNumber: String(orderNumber || ''),
        method: 'card',
        amountKes: amount,
        status: 'initiated',
        providerRef: initJson.data.reference,
        createdAt: new Date().toISOString(),
      });

      res.json({
        status: 'initiated',
        authorizationUrl: initJson.data.authorization_url,
        reference: initJson.data.reference,
      });
    } catch (error) {
      res.status(502).json({
        error: error instanceof Error ? error.message : 'Unable to reach card payment gateway.',
      });
    }
  });

  const httpServer = http.createServer(app);

  // Frontend Vite / Static serving
  if (!isProduction) {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const viteReady = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : { server: httpServer },
          ws: disableHmr ? false : undefined,
        },
        appType: 'spa',
      })
    );
    viteReady.catch((err) => {
      console.error('Failed to initialize Vite dev middleware:', err);
    });
    app.use(async (req: Request, res: Response, next: NextFunction) => {
      try {
        const vite = await viteReady;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, HOST, () => {
    console.log(`Jumia online shopping server running on http://${HOST}:${PORT}`);
  });
}

startServer();
