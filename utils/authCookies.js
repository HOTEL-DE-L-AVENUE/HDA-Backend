const ACCESS_COOKIE = 'hda_access_token';
const REFRESH_COOKIE = 'hda_refresh_token';

function readCookie(req, name) {
  const cookies = req.headers.cookie || '';
  const prefix = `${name}=`;
  const entry = cookies.split(';').map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(prefix));
  return entry ? entry.slice(prefix.length) : null;
}

function cookieOptions(path, maxAge, domain) {
  const sameSite = (process.env.AUTH_COOKIE_SAME_SITE || (process.env.NODE_ENV === 'production' ? 'none' : 'lax')).toLowerCase();
  const secure = process.env.AUTH_COOKIE_SECURE === 'true'
    || (process.env.AUTH_COOKIE_SECURE !== 'false' && process.env.NODE_ENV === 'production')
    || sameSite === 'none';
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
  setAccessCookie(res, accessToken, persistent);
  res.cookie(REFRESH_COOKIE, refreshToken, cookieOptions('/api/auth', persistent ? 7 * 24 * 60 * 60 * 1000 : undefined));
}

function setAccessCookie(res, accessToken, persistent = false) {
  res.cookie(ACCESS_COOKIE, accessToken, cookieOptions('/api', persistent ? 8 * 60 * 60 * 1000 : undefined));
}

function clearAuthCookies(res) {
  const cookies = [
    [ACCESS_COOKIE, '/api'],
    [REFRESH_COOKIE, '/api/auth'],
  ];
  for (const [name, path] of cookies) {
    res.clearCookie(name, cookieOptions(path));
    // Remove cookies created by older deployments that set an explicit domain.
    if (process.env.AUTH_COOKIE_DOMAIN) {
      res.clearCookie(name, cookieOptions(path, undefined, process.env.AUTH_COOKIE_DOMAIN));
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
