const test = require('node:test');
const assert = require('node:assert/strict');

process.env.JWT_SECRET = 'test-secret';

const jwt = require('jsonwebtoken');
const { ACCESS_COOKIE, REFRESH_COOKIE, readCookie, setAuthCookies, clearAuthCookies } = require('../utils/authCookies');
const { requireAuth, requireTrustedOrigin } = require('../middlewares/auth');

test('auth tokens are set only as HttpOnly cookies with scoped paths', () => {
  const cookies = [];
  const response = {
    cookie: (name, value, options) => cookies.push({ name, value, options }),
  };

  setAuthCookies(response, 'access.jwt.token', 'refresh.jwt.token', false);

  assert.deepEqual(cookies.map(({ name }) => name), [ACCESS_COOKIE, REFRESH_COOKIE]);
  assert.equal(cookies[0].options.httpOnly, true);
  assert.equal(cookies[0].options.path, '/api');
  assert.equal(cookies[1].options.httpOnly, true);
  assert.equal(cookies[1].options.path, '/api/auth');
  assert.equal('maxAge' in cookies[0].options, false);
  assert.equal('maxAge' in cookies[1].options, false);
});

test('production cookies are Secure and SameSite=None for cross-origin deployments', () => {
  const previousNodeEnv = process.env.NODE_ENV;
  const previousCookieSecure = process.env.AUTH_COOKIE_SECURE;
  process.env.NODE_ENV = 'production';
  delete process.env.AUTH_COOKIE_SECURE;
  const cookies = [];

  setAuthCookies({ cookie: (name, value, options) => cookies.push({ name, options }) }, 'a', 'b', true);

  assert.equal(cookies[0].options.secure, true);
  assert.equal(cookies[0].options.sameSite, 'none');
  assert.equal(cookies[0].options.maxAge, 8 * 60 * 60 * 1000);
  assert.equal(cookies[1].options.maxAge, 7 * 24 * 60 * 60 * 1000);

  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousCookieSecure === undefined) delete process.env.AUTH_COOKIE_SECURE;
  else process.env.AUTH_COOKIE_SECURE = previousCookieSecure;
});

test('auth middleware accepts a valid HttpOnly access cookie', () => {
  const token = jwt.sign({ id_admin: 7, role: 'admin' }, process.env.JWT_SECRET);
  const req = { headers: { cookie: `${ACCESS_COOKIE}=${token}` } };
  let nextCalled = false;

  requireAuth(req, {}, () => { nextCalled = true; });

  assert.equal(nextCalled, true);
  assert.equal(req.user.id_admin, 7);
});

test('mutating cookie-authenticated requests require a trusted Origin', () => {
  const req = {
    method: 'POST',
    headers: { cookie: `${REFRESH_COOKIE}=refresh.jwt.token` },
    get: () => 'https://attacker.example',
  };

  assert.throws(() => requireTrustedOrigin(req, {}, () => {}), { status: 403 });

  req.get = () => 'http://localhost:3000';
  let nextCalled = false;
  requireTrustedOrigin(req, {}, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('auth cookies are cleared using the same cookie paths', () => {
  const cookies = [];
  const response = {
    clearCookie: (name, options) => cookies.push({ name, options }),
  };

  clearAuthCookies(response);

  assert.deepEqual(cookies.map(({ name, options }) => [name, options.path]), [
    [ACCESS_COOKIE, '/api'],
    [REFRESH_COOKIE, '/api/auth'],
  ]);
  assert.equal(readCookie({ headers: { cookie: `${ACCESS_COOKIE}=jwt; other=value` } }, ACCESS_COOKIE), 'jwt');
});
