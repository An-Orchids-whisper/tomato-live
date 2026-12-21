import crypto from 'node:crypto';

const SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';
const TTL = Number(process.env.JWT_TTL_SECONDS || 86400);

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export function signToken(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + TTL }));
  const sig = crypto.createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

export function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const expected = crypto.createHmac('sha256', SECRET).update(`${header}.${body}`).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let claims;
  try { claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!claims.exp || claims.exp * 1000 < Date.now()) return null;
  return claims;
}

export function authHook(req, reply, roles) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  const claims = verifyToken(token);
  if (!claims) {
    return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Missing or invalid bearer token' } });
  }
  if (roles && !roles.includes(claims.role)) {
    return reply.code(403).send({ error: { code: 'FORBIDDEN', message: `Requires role: ${roles.join(' or ')}` } });
  }
  req.user = claims;
}
