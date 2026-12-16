import dns from 'node:dns';

const UNKNOWN = 'Unknown';

// Order matters: Android UAs also contain "Linux", iPhone/iPad UAs contain "Mac OS X".
function osFromUserAgent(ua) {
  if (/Android/.test(ua)) return 'Android';
  if (/iPhone|iPad/.test(ua)) return 'iOS';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(ua)) return 'macOS';
  if (/Linux/.test(ua)) return 'Linux';
  return UNKNOWN;
}

// Order matters: Edge UAs also contain "Chrome", Chrome UAs also contain "Safari".
function browserFromUserAgent(ua) {
  if (/Edg\//.test(ua)) return 'Edge';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return UNKNOWN;
}

export function deviceFromUserAgent(ua) {
  const text = ua || '';
  const os = osFromUserAgent(text);
  const browser = browserFromUserAgent(text);
  if (os === UNKNOWN && browser === UNKNOWN) return UNKNOWN;
  return `${os} · ${browser}`;
}

async function reverseLookup(ip, reverse, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  const lookup = Promise.resolve()
    .then(() => reverse(ip))
    .then((names) => (names[0] ? names[0].replace(/\.$/, '') : null))
    .catch(() => null);
  try {
    return await Promise.race([lookup, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function describeRequester(
  { ip, userAgent },
  { reverse = dns.promises.reverse, timeoutMs = 1000 } = {},
) {
  const plainIp = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  const hostname = await reverseLookup(plainIp, reverse, timeoutMs);
  return { ip: plainIp, hostname, device: deviceFromUserAgent(userAgent) };
}
