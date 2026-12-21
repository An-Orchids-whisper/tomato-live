import Fastify from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerRoutes } from './routes.js';
import { startWorker } from './dispatch.js';
import { hydrate } from './geo.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, bodyLimit: 1024 * 1024 });

// Keep the raw body: the payment webhook signature is computed over the exact bytes.
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  req.rawBody = body;
  if (!body) return done(null, {});
  try { done(null, JSON.parse(body)); } catch (e) { e.statusCode = 400; done(e); }
});

app.setErrorHandler((err, req, reply) => {
  const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  if (status >= 500) req.log.error(err);
  reply.code(status).send({ error: { code: status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST', message: status >= 500 ? 'Something went wrong' : err.message } });
});

app.addHook('onSend', async (req, reply, payload) => {
  reply.header('access-control-allow-origin', '*');
  reply.header('access-control-allow-headers', 'content-type,authorization,idempotency-key,x-signature');
  reply.header('access-control-allow-methods', 'GET,POST,OPTIONS');
  return payload;
});
app.options('/*', async (req, reply) => reply.code(204).send());

const specPath = path.join(__dirname, '..', 'openapi.yaml');
app.openapiSpec = fs.existsSync(specPath) ? fs.readFileSync(specPath, 'utf8') : 'openapi: 3.0.3';
app.docsHtml = `<!doctype html><html><head><meta charset="utf-8"><title>Tomato Live API</title>
<style>body{font:15px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;max-width:900px;margin:40px auto;padding:0 20px;color:#1a1a1a}
code{background:#f3f3f3;padding:2px 6px;border-radius:4px}h1{margin-bottom:4px}
.m{font-family:ui-monospace,monospace;font-weight:700}.row{padding:8px 0;border-bottom:1px solid #eee}
.tag{display:inline-block;background:#e8f5ee;color:#14683f;border-radius:4px;padding:1px 6px;font-size:12px;margin-left:8px}</style></head>
<body><h1>Tomato Live API</h1>
<p>Order dispatch and live tracking backend. Machine-readable spec: <a href="/openapi.json">/openapi.json</a>.</p>
<h3>Required contract</h3>
<div class="row"><span class="m">POST</span> /api/orders <span class="tag">Idempotency-Key</span></div>
<div class="row"><span class="m">POST</span> /api/orders/:id/status</div>
<div class="row"><span class="m">POST</span> /api/riders/:id/location</div>
<div class="row"><span class="m">POST</span> /api/riders/:id/offers/:offerId/accept</div>
<div class="row"><span class="m">GET</span> /api/orders/:id</div>
<div class="row"><span class="m">GET</span> /api/orders/:id/track <span class="tag">SSE</span></div>
<h3>Support</h3>
<div class="row"><span class="m">GET</span> /api/riders/:id/offers</div>
<div class="row"><span class="m">POST</span> /api/payments/webhook <span class="tag">X-Signature</span></div>
<div class="row"><span class="m">POST</span> /api/support/ask</div>
<div class="row"><span class="m">GET</span> /api/support/delay-reasons/:orderId</div>
<div class="row"><span class="m">POST</span> /api/auth/login</div>
<div class="row"><span class="m">POST</span> /api/eval/actors <span class="tag">test hook</span></div>
<p style="margin-top:24px;color:#666">Errors are always <code>{"error":{"code","message"}}</code>. Auth is a bearer JWT with a role claim: customer, restaurant, rider or admin.</p>
</body></html>`;

registerRoutes(app);

const hydrated = hydrate();
app.log.info({ hydrated }, 'rider location index hydrated');
startWorker();
app.log.info('dispatch worker started');

app.listen({ port: PORT, host: HOST }).then(() => {
  app.log.info(`Tomato Live listening on http://${HOST}:${PORT}`);
}).catch((err) => {
  app.log.error(err);
  process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => { await app.close(); process.exit(0); });
}
