const ACCESS_COOKIE = 'hda_access_token';
const REFRESH_COOKIE = 'hda_refresh_token';

function readCookie(req, name) {
  const cookies = req.headers.cookie || '';
  const prefix = `${name}=`;
  const entry = cookies.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : null;
}

function isSecureRequest(res) {
  const req = res.req;
  const forwardedProto = req?.headers?.['x-forwarded-proto']?.split(',')[0]?.trim().toLowerCase();
  return Boolean(req?.secure || forwardedProto === 'https');
}

function cookieOptions(path, maxAge, domain, secureRequest = false) {
  const production = process.env.NODE_ENV === 'production' || secureRequest;
  // Cross-origin HTTPS deployments need SameSite=None and Secure. Do not let
  // stale environment overrides silently turn off production session cookies.
  const sameSite = production
    ? 'none'
    : (process.env.AUTH_COOKIE_SAME_SITE || 'lax').toLowerCase();
  const secure = production || process.env.AUTH_COOKIE_SECURE === 'true' || sameSite === 'none';
  // Use a host-only cookie. The frontend and API share hda.holines.xyz in
  // production, so a configured parent/incorrect domain can make browsers
  // silently reject the session cookie.
  const options = { httpOnly: true, secure, sameSite, path };
  if (domain) options.domain = domain;
  if (maxAge) options.maxAge = maxAge;
  return options;
}

function setAuthCookies(res, accessToken, refreshToken, rememberMe = false) {
  const persistent = rememberMe === true;
  const secureRequest = isSecureRequest(res);
  setAccessCookie(res, accessToken, persistent, secureRequest);
  res.cookie(REFRESH_COOKIE, refreshToken, cookieOptions('/api/auth', persistent ? 7 * 24 * 60 * 60 * 1000 : undefined, undefined, secureRequest));
}

function setAccessCookie(res, accessToken, persistent = false, secureRequest = isSecureRequest(res)) {
  res.cookie(ACCESS_COOKIE, accessToken, cookieOptions('/api', persistent ? 8 * 60 * 60 * 1000 : undefined, undefined, secureRequest));
}

function clearAuthCookies(res) {
  const secureRequest = isSecureRequest(res);
  const cookies = [
    [ACCESS_COOKIE, '/api'],
    [REFRESH_COOKIE, '/api/auth'],
  ];
  for (const [name, path] of cookies) {
    res.clearCookie(name, cookieOptions(path, undefined, undefined, secureRequest));
    // Remove cookies created by older deployments that set an explicit domain.
    if (process.env.AUTH_COOKIE_DOMAIN) {
      res.clearCookie(name, cookieOptions(path, undefined, process.env.AUTH_COOKIE_DOMAIN, secureRequest));
    }
  }
}

module.exports = {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  readCookie,
  setAccessCookie,
  setAuthCookies,
  clearAuthCookies,
};
