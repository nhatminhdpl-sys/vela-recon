/**
 * Zero-Backend Polar.sh License Key Verifier for Vela Recon (Web / PWA).
 * Zero-dependency ES module (Node 18+ & modern browsers).
 */

export const POLAR_ORGANIZATION_ID = '06ba80d1-2f12-4ac5-91d0-9012e8104161';
export const VELA_RECON_BENEFIT_ID = 'c9ae56de-45aa-45c2-b734-91267fdc4543';
export const POLAR_BENEFIT_ID = VELA_RECON_BENEFIT_ID;
export const POLAR_MONTHLY_CHECKOUT_URL = 'https://buy.polar.sh/polar_cl_KSxAwBHoOxC11nueOFW6JQnmZpxnYEcSuLnLX09KGkz';
export const POLAR_LIFETIME_CHECKOUT_URL = 'https://buy.polar.sh/polar_cl_OZmdQcrmforzprkf9Pu2YGiLflzDpmceUMPzz4KypFD';
export const SUPPORT_EMAIL = 'nhatminh.dpl@gmail.com';
export const PRIVACY_URL = 'https://nhatminhdpl-sys.github.io/vela-recon/privacy.html';
export const POLAR_VALIDATE_URL =
  'https://api.polar.sh/v1/customer-portal/license-keys/validate';

export const DEFAULT_REVALIDATE_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days (604,800,000 ms)
export const LICENSE_STORAGE_KEY = 'vela_recon_license_v1';

export const FREE_STATE = Object.freeze({
  isPro: false,
  licenseKey: null,
  verifiedAt: null,
  status: 'free',
});

export function getDefaultConfig() {
  return {
    organizationId: POLAR_ORGANIZATION_ID,
    benefitId: VELA_RECON_BENEFIT_ID,
    revalidateIntervalMs: DEFAULT_REVALIDATE_INTERVAL_MS,
  };
}

/**
 * Default browser localStorage adapter with safe fallback for non-browser / private contexts.
 */
export function createLocalStorageAdapter(localStorageRef = globalThis.localStorage) {
  return {
    async get(key) {
      if (!localStorageRef || typeof localStorageRef.getItem !== 'function') {
        return undefined;
      }
      try {
        const raw = localStorageRef.getItem(key);
        if (raw === null || raw === undefined) return undefined;
        return JSON.parse(raw);
      } catch {
        return undefined;
      }
    },
    async set(key, value) {
      if (!localStorageRef || typeof localStorageRef.setItem !== 'function') {
        return;
      }
      try {
        localStorageRef.setItem(key, JSON.stringify(value));
      } catch {
        // Ignore storage quota / private-mode write failures
      }
    },
    async remove(key) {
      if (!localStorageRef || typeof localStorageRef.removeItem !== 'function') {
        return;
      }
      try {
        localStorageRef.removeItem(key);
      } catch {
        // Ignore storage access errors
      }
    },
  };
}

function resolveStorage(storage) {
  if (!storage) return createLocalStorageAdapter();
  if (typeof storage.get === 'function' && typeof storage.set === 'function') {
    return storage;
  }
  if (typeof storage.getItem === 'function' && typeof storage.setItem === 'function') {
    return createLocalStorageAdapter(storage);
  }
  return createLocalStorageAdapter();
}

export function isTransientHttpStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

export async function validateWithPolar(key, config, fetchFn, currentNow) {
  const orgId = config?.organizationId || POLAR_ORGANIZATION_ID;
  const benefitId = config?.benefitId || VELA_RECON_BENEFIT_ID;

  const payload = {
    key,
    organization_id: orgId,
    benefit_id: benefitId,
  };

  const response = await fetchFn(POLAR_VALIDATE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (isTransientHttpStatus(response.status)) {
    throw new Error(`Polar API transient error: HTTP ${response.status}`);
  }
  if (!response.ok) {
    return false;
  }

  const data = await response.json();
  if (!data || typeof data !== 'object') {
    return false;
  }

  if (benefitId && data.benefit_id !== benefitId) {
    return false;
  }

  if (data.status !== 'granted') {
    return false;
  }

  if (typeof data.valid === 'boolean' && !data.valid) {
    return false;
  }

  if (typeof data.expires_at === 'string' && data.expires_at.length > 0) {
    const expiresMs = Date.parse(data.expires_at);
    if (!Number.isNaN(expiresMs) && expiresMs <= currentNow) {
      return false;
    }
  }

  return true;
}

export async function verifyAndActivateLicense(rawKey, deps = {}) {
  const trimmedKey = String(rawKey || '').trim();
  if (trimmedKey.length === 0) {
    return {
      isPro: false,
      licenseKey: null,
      verifiedAt: null,
      status: 'invalid',
    };
  }

  const storage = resolveStorage(deps.storage);
  const fetchFn = deps.fetchFn || globalThis.fetch?.bind(globalThis);
  const currentNow = typeof deps.now === 'function' ? deps.now() : Date.now();
  const config = { ...getDefaultConfig(), ...(deps.config || {}) };

  if (typeof config.benefitId === 'string' && config.benefitId.startsWith('REPLACE_WITH_')) {
    return {
      isPro: false,
      licenseKey: null,
      verifiedAt: null,
      status: 'misconfigured',
      error: `Polar.sh benefit ID is not configured (${config.benefitId}). Set VELA_RECON_BENEFIT_ID before activating licenses.`,
    };
  }

  try {
    if (typeof fetchFn !== 'function') {
      throw new Error('fetch is unavailable');
    }
    const isValid = await validateWithPolar(trimmedKey, config, fetchFn, currentNow);
    if (!isValid) {
      return {
        isPro: false,
        licenseKey: null,
        verifiedAt: null,
        status: 'invalid',
      };
    }

    const activeState = {
      isPro: true,
      licenseKey: trimmedKey,
      verifiedAt: currentNow,
      status: 'active',
    };
    await storage.set(LICENSE_STORAGE_KEY, activeState);
    return activeState;
  } catch {
    return {
      isPro: false,
      licenseKey: null,
      verifiedAt: null,
      status: 'network_error',
    };
  }
}

export async function getLicenseState(deps = {}) {
  const storage = resolveStorage(deps.storage);
  const cached = await storage.get(LICENSE_STORAGE_KEY);
  if (!cached || typeof cached !== 'object') {
    return { ...FREE_STATE };
  }

  if (!cached.isPro || !cached.licenseKey) {
    return { ...cached };
  }

  const config = { ...getDefaultConfig(), ...(deps.config || {}) };
  const revalidateIntervalMs =
    typeof config.revalidateIntervalMs === 'number'
      ? config.revalidateIntervalMs
      : DEFAULT_REVALIDATE_INTERVAL_MS;
  const currentNow = typeof deps.now === 'function' ? deps.now() : Date.now();

  if (
    cached.verifiedAt !== null &&
    typeof cached.verifiedAt === 'number' &&
    currentNow - cached.verifiedAt < revalidateIntervalMs
  ) {
    return { ...cached };
  }

  const fetchFn = deps.fetchFn || globalThis.fetch?.bind(globalThis);

  try {
    if (typeof fetchFn !== 'function') {
      throw new Error('fetch is unavailable');
    }
    const isValid = await validateWithPolar(cached.licenseKey, config, fetchFn, currentNow);
    if (isValid) {
      const refreshed = {
        isPro: true,
        licenseKey: cached.licenseKey,
        verifiedAt: currentNow,
        status: 'active',
      };
      await storage.set(LICENSE_STORAGE_KEY, refreshed);
      return refreshed;
    }

    const downgraded = {
      isPro: false,
      licenseKey: null,
      verifiedAt: currentNow,
      status: 'invalid',
    };
    await storage.set(LICENSE_STORAGE_KEY, downgraded);
    return downgraded;
  } catch {
    const graceState = {
      isPro: true,
      licenseKey: cached.licenseKey,
      verifiedAt: cached.verifiedAt,
      status: 'offline_grace',
    };
    await storage.set(LICENSE_STORAGE_KEY, graceState);
    return graceState;
  }
}

export async function clearLicense(deps = {}) {
  const storage = resolveStorage(deps.storage);
  await storage.remove(LICENSE_STORAGE_KEY);
  return { ...FREE_STATE };
}

export function getCheckoutUrl(plan = 'monthly') {
  return plan === 'lifetime' ? POLAR_LIFETIME_CHECKOUT_URL : POLAR_MONTHLY_CHECKOUT_URL;
}
