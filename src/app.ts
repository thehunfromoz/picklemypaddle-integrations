import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { clubRoutes } from './clubs/routes.js';
import { secureHeaders } from 'hono/secure-headers';
import type { Config } from './config.js';
import type { Db } from './db/db.js';
import { currentVersion, LATEST_VERSION } from './db/migrations.js';
import { logError } from './log.js';
import type { AbuseKeys, TrustedProxies } from './orders/abuse.js';
import type { PhotoStore } from './orders/photos.js';
import { sydneyDate } from './orders/dates.js';
import { discountRoutes, orderRoutes, stripeWebhookRoutes } from './orders/routes.js';
import type { PaymentDeps } from './payments/payments.js';
import { postageGuide, postageTableOn } from './pricing/postage.js';
import { priceNote, termsOn } from './pricing/terms.js';
import type { LinksMailer } from './orders/status.js';
import type { DocsSource } from './docs/source.js';

export interface AppDeps {
  db: Db;
  /** SCRUM-136: the rendered documentation (src/docs), for the club guide on the club page. */
  docs?: DocsSource | null;
  photos: PhotoStore;
  keys: AbuseKeys;
  trusted: TrustedProxies;
  mailer?: LinksMailer | null;
  now?: () => Date;
  peer?: (c: Context) => string;
  /** Which email provider sends (SCRUM-69), for /api/status; null = none (nothing leaves). */
  emailProvider?: string | null;
  /** Which photo engine runs (SCRUM-66), for /api/status. */
  imageEngine?: string;
  /** SCRUM-82: Stripe, when STRIPE_SECRET_KEY is set; null = payments not configured. */
  payments?: PaymentDeps | null;
}

/** The HTTP app. CRM and payment routes are added by their own stories. */
export function createApp(config: Config, deps: AppDeps) {
  const app = new Hono();

  app.use('*', secureHeaders());
  app.use(
    '/api/*',
    cors({ origin: config.PUBLIC_SITE_ORIGIN, allowMethods: ['GET', 'POST'], maxAge: 600 }),
  );

  app.get('/healthz', (c) => c.text('ok'));

  // Which adapters are configured (no secret values, just on/off), and whether the order
  // database answers and its schema is current (SCRUM-64; the staging smoke test reads this).
  app.get('/api/status', async (c) => {
    let database: { reachable: boolean; migration: number | null; latest: number };
    try {
      database = { reachable: true, migration: await currentVersion(deps.db), latest: LATEST_VERSION };
    } catch {
      database = { reachable: false, migration: null, latest: LATEST_VERSION };
    }
    return c.json({
      env: config.APP_ENV,
      database,
      adapters: {
        stripe: config.STRIPE_SECRET_KEY ? 'configured' : 'not configured',
        hubspot: config.HUBSPOT_ACCESS_TOKEN ? 'configured' : 'not configured',
        email: deps.emailProvider ? 'configured' : 'not configured',
      },
      ...(deps.imageEngine ? { imageEngine: deps.imageEngine } : {}),
    });
  });

  // SCRUM-81: today's price, GST wording and postage guide, for the website (public; no personal
  // data). The site reads it so the wording changes on GST_REGISTERED_FROM without a rebuild.
  app.get('/api/pricing', (c) => {
    const today = sydneyDate((deps.now ?? (() => new Date()))());
    const terms = termsOn(today, { gstRegisteredFrom: config.GST_REGISTERED_FROM ?? null });
    const table = postageTableOn(today);
    c.header('Cache-Control', 'public, max-age=3600');
    return c.json({
      date: today,
      currency: 'AUD',
      termsVersion: terms.version,
      pricePerPaddleCents: terms.pricePerPaddleCents,
      gst: { registered: terms.treatment === 'gst_inclusive', note: priceNote(terms.treatment) },
      postage: { table: table.from, basis: table.basis, byPaddles: postageGuide(today) },
    });
  });

  app.route(
    '/api/orders',
    orderRoutes({
      db: deps.db,
      photos: deps.photos,
      keys: deps.keys,
      trusted: deps.trusted,
      mailer: deps.mailer ?? null,
      isProduction: config.APP_ENV === 'production',
      payments: deps.payments ?? null,
      siteOrigins: config.PUBLIC_SITE_ORIGIN,
      limits: {
        orderPerIpHour: config.ORDER_LIMIT_PER_IP_HOUR,
        orderPerEmailDay: config.ORDER_LIMIT_PER_EMAIL_DAY,
        linksPerEmailDay: config.LINKS_LIMIT_PER_EMAIL_DAY,
        linksPerIpHour: config.LINKS_LIMIT_PER_IP_HOUR,
        minFillSeconds: config.ORDER_MIN_FILL_SECONDS,
        discountChecksPerIpHour: config.DISCOUNT_CHECK_LIMIT_PER_IP_HOUR,
        statusPerIpHour: config.STATUS_LIMIT_PER_IP_HOUR,
      },
      now: deps.now,
      peer: deps.peer,
    }),
  );

  app.route(
    '/api/discount-codes',
    discountRoutes({
      db: deps.db,
      keys: deps.keys,
      trusted: deps.trusted,
      checksPerIpHour: config.DISCOUNT_CHECK_LIMIT_PER_IP_HOUR,
      now: deps.now,
      peer: deps.peer,
    }),
  );

  // SCRUM-85: club invoices' private pages.
  app.route('/api/clubs', clubRoutes({ db: deps.db, keys: deps.keys, trusted: deps.trusted, isProduction: config.APP_ENV === 'production', now: deps.now, peer: deps.peer, payments: deps.payments ?? null, docs: deps.docs ?? null, siteOrigins: config.PUBLIC_SITE_ORIGIN,
    linkRequests: { perIpHour: config.LINKS_LIMIT_PER_IP_HOUR, perEmailDay: config.LINKS_LIMIT_PER_EMAIL_DAY },
    lead: { isProduction: config.APP_ENV === 'production', emailAllowList: config.EMAIL_ALLOWLIST ?? [], perIpHour: config.ORDER_LIMIT_PER_IP_HOUR, perEmailDay: config.ORDER_LIMIT_PER_EMAIL_DAY, minFillSeconds: config.ORDER_MIN_FILL_SECONDS } }));

  // SCRUM-82: Stripe's webhook exists only in production (Stripe can't reach staging): 404 elsewhere.
  if (config.APP_ENV === 'production' && deps.payments && config.STRIPE_WEBHOOK_SECRET) {
    app.route('/api/stripe', stripeWebhookRoutes({ payments: deps.payments, secret: config.STRIPE_WEBHOOK_SECRET }));
  }

  app.notFound((c) => c.json({ error: 'not found' }, 404));
  app.onError((err, c) => {
    // Type, code and stack frames only: messages can quote what the customer typed.
    logError('request_failed', err, { path: c.req.path });
    return c.json({ error: 'internal error', message: 'Sorry, something went wrong. Please try again, or email us.' }, 500);
  });

  return app;
}
