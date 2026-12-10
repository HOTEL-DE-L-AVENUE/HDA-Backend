const ACCESS_COOKIE = 'hda_access_token';
const REFRESH_COOKIE = 'hda_refresh_token';

function readCookie(req, name) {
  const cookies = req.headers.cookie || '';
  const prefix = `${name}=`;
  const entry = cookies.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : null;
}

function cookieOptions(path, maxAge) {
  const sameSite = (process.env.AUTH_COOKIE_SAME_SITE || (process.env.NODE_ENV === 'production' ? 'none' : 'lax')).toLowerCase();
  const secure = process.env.AUTH_COOKIE_SECURE === 'true'
    || (process.env.AUTH_COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production')
    || sameSite === 'none';
  const options = { httpOnly: true, secure, sameSite, path };

  if (process.env.AUTH_COOKIE_DOMAIN) options.domain = process.env.AUTH_COOKIE_DOMAIN;
  if (maxAge) options.maxAge = maxAge;
  return options;
}

function setAuthCookies(res, accessToken, refreshToken, rememberMe = false) {
  const persistent = rememberMe === true;
  setAccessCookie(res, accessToken, persistent);
  res.cookie(REFRESH_COOKIE, refreshToken, cookieOptions('/api/auth', persistent ? 7 * 24 * 60 * 60 * 1000 : undefined));
}

function setAccessCookie(res, accessToken, persistent = false) {
  res.cookie(ACCESS_COOKIE, accessToken, cookieOptions('/api', persistent ? 8 * 60 * 60 * 1000 : undefined));
}

function clearAuthCookies(res) {
  res.clearCookie(ACCESS_COOKIE, cookieOptions('/api'));
  res.clearCookie(REFRESH_COOKIE, cookieOptions('/api/auth'));
}

module.exports = {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  readCookie,
  setAccessCookie,
  setAuthCookies,
  clearAuthCookies,
};
