/**
 * Szybkie logowanie (19.10.2026): wzór / PIN / odcisk zamiast hasła. Bez blokady ekranu - niedostępne;
 * bez modułu natywnego (stara wersja po OTA) - po cichu wyłączone; odcięty telefon - klucz usunięty.
 */
/* global jest, describe, test, expect, beforeEach */

const store = new Map();
const mockSecureStore = () => jest.doMock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async (key) => (store.has(key) ? store.get(key) : null)),
  setItemAsync: jest.fn(async (key, value) => { store.set(key, value); }),
  deleteItemAsync: jest.fn(async (key) => { store.delete(key); }),
}));
const auth = {
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  getEnrolledLevelAsync: jest.fn(async () => 1),
  hasHardwareAsync: jest.fn(async () => true),
  isEnrolledAsync: jest.fn(async () => true),
  authenticateAsync: jest.fn(async () => ({ success: true })),
  cancelAuthenticate: jest.fn(async () => {}),
};
const authenticatedFetch = jest.fn();

// react-native tylko w zakresie, którego używa quickLogin: platforma i stan aplikacji (na wierzchu / w tle)
const appState = { currentState: 'active', listeners: new Set() };
const mockReactNative = (platform) => jest.doMock('react-native', () => ({
  Platform: { OS: platform },
  AppState: {
    get currentState() { return appState.currentState; },
    addEventListener: jest.fn((type, listener) => {
      appState.listeners.add(listener);
      return { remove: () => appState.listeners.delete(listener) };
    }),
  },
}));
const emitAppState = (next) => { appState.currentState = next; appState.listeners.forEach((listener) => listener(next)); };

const load = ({ native = true, platform = 'android' } = {}) => {
  jest.resetModules();
  mockSecureStore();
  mockReactNative(platform);
  jest.doMock('expo-modules-core', () => ({ requireOptionalNativeModule: () => (native ? {} : null) }));
  jest.doMock('expo-local-authentication', () => auth);
  jest.doMock('../config/api', () => ({ getApiUrl: (path) => `http://api${path}`, API_CONFIG: { TIMEOUT: 1000 } }));
  jest.doMock('../services/tokenService', () => ({ __esModule: true, default: { authenticatedFetch } }));
  jest.doMock('../services/deviceId', () => ({ getDeviceId: async () => 'phone-1', getDeviceName: () => 'Android Samsung' }));
  return require('../services/quickLogin').default;
};

const respond = (status, data) => ({ ok: status < 400, status, json: async () => data });

beforeEach(() => {
  store.clear();
  jest.clearAllMocks();
  jest.useRealTimers();
  appState.currentState = 'active';
  appState.listeners.clear();
  auth.getEnrolledLevelAsync.mockResolvedValue(1);
  auth.authenticateAsync.mockResolvedValue({ success: true });
  global.fetch = jest.fn();
});

const flushMicrotasks = async (rounds = 20) => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve(); // eslint-disable-line no-await-in-loop
};

// 22.12.2026: na Androidzie okno odblokowania poproszone w tle potrafiło nigdy nie odpowiedzieć, a moduł natywny
// od tej chwili każdą kolejną prośbę odrzucał od razu ('app_cancel') - przycisk „Odblokuj” był martwy aż do wymuszonego
// zatrzymania aplikacji. Teraz: porządek przed każdą prośbą, limit czasu, czekanie na powrót na wierzch, jasny komunikat.
describe('zawieszone okno odblokowania (Android)', () => {
  test('przed każdą prośbą cancelAuthenticate (gasi zawieszoną flagę); na iOS nie', async () => {
    expect(await load().unlockDetailed()).toEqual({ success: true });
    expect(auth.cancelAuthenticate).toHaveBeenCalledTimes(1);
    expect(auth.cancelAuthenticate.mock.invocationCallOrder[0]).toBeLessThan(auth.authenticateAsync.mock.invocationCallOrder[0]);

    jest.clearAllMocks();
    expect(await load({ platform: 'ios' }).unlockDetailed()).toEqual({ success: true });
    expect(auth.cancelAuthenticate).not.toHaveBeenCalled();
  });

  test('okno odrzucone przez moduł (app_cancel): login -> UNLOCK_FAILED z komunikatem, nie ciche CANCELLED', async () => {
    const quick = load();
    store.set('BukowskiQuickLogin', JSON.stringify({ userId: 'u1', secret: 'x'.repeat(43), symbol: 'P' }));
    auth.authenticateAsync.mockResolvedValueOnce({ success: false, error: 'app_cancel' });
    await expect(quick.login()).rejects.toMatchObject({ code: 'UNLOCK_FAILED', reason: 'app_cancel', message: quick.UNLOCK_FAILED_MESSAGE });
    expect(global.fetch).not.toHaveBeenCalled();
    expect(quick.isUserCancel({ success: false, error: 'user_cancel' })).toBe(true);
    expect(quick.isUserCancel({ success: false, error: 'app_cancel' })).toBe(false);
  });

  test('okno nie odpowiada: po limicie czasu wynik timeout i anulowanie okna - prośba nie wisi w nieskończoność', async () => {
    jest.useFakeTimers();
    const quick = load();
    auth.authenticateAsync.mockReturnValueOnce(new Promise(() => {})); // nigdy nie odpowiada
    const pending = quick.unlockDetailed();
    await flushMicrotasks();
    expect(auth.authenticateAsync).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(quick.UNLOCK_TIMEOUT_MS ?? 90 * 1000);
    await expect(pending).resolves.toEqual({ success: false, error: 'timeout' });
    expect(auth.cancelAuthenticate).toHaveBeenCalledTimes(2); // przed prośbą i po limicie czasu
  });

  test('aplikacja w tle: okno dopiero po powrocie na wierzch', async () => {
    const quick = load();
    appState.currentState = 'background';
    const pending = quick.unlockDetailed();
    await flushMicrotasks();
    expect(auth.authenticateAsync).not.toHaveBeenCalled();
    emitAppState('active');
    await expect(pending).resolves.toEqual({ success: true });
    expect(auth.authenticateAsync).toHaveBeenCalledTimes(1);
  });
});

describe('dostępność', () => {
  test('blokada ekranu ustawiona -> ok; bez blokady -> no-lock; bez modułu natywnego -> unsupported', async () => {
    expect(await load().availability()).toBe('ok');
    auth.getEnrolledLevelAsync.mockResolvedValue(0);
    expect(await load().availability()).toBe('no-lock');
    expect(await load({ native: false }).availability()).toBe('unsupported');
    expect(await load({ native: false }).unlock()).toBe(false);
  });
});

describe('włączenie i logowanie', () => {
  test('enable: klucz z serwera trafia do SecureStore; login: odblokowanie -> quick-login z kluczem', async () => {
    const quick = load();
    authenticatedFetch.mockResolvedValue(respond(201, { secret: 's'.repeat(43), userId: 'u1', email: 'parzygnat@wp.pl', symbol: 'P', role: 'user', sellingPoint: 'Parzygnat' }));
    await quick.enable({ userId: 'u1' });
    expect(JSON.parse(authenticatedFetch.mock.calls[0][1].body)).toEqual({ deviceId: 'phone-1', deviceName: 'Android Samsung' });
    expect(await quick.getSaved()).toMatchObject({ userId: 'u1', symbol: 'P', sellingPoint: 'Parzygnat' });
    expect(await quick.shouldOffer({ userId: 'u1' })).toBe(false); // już włączone dla tego konta

    global.fetch.mockResolvedValue(respond(200, { success: true, accessToken: 'a', refreshToken: 'r', role: 'user' }));
    const data = await quick.login();
    expect(data.accessToken).toBe('a');
    expect(auth.authenticateAsync).toHaveBeenCalledWith(expect.objectContaining({ disableDeviceFallback: false, promptMessage: 'Zaloguj jako P' }));
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('http://api/user/quick-login');
    expect(JSON.parse(options.body)).toEqual({ userId: 'u1', deviceId: 'phone-1', secret: 's'.repeat(43), deviceName: 'Android Samsung' });
  });

  test('anulowane odblokowanie: CANCELLED bez zapytania; odcięty telefon: klucz usunięty; punkt zajęty: SESSION_ACTIVE', async () => {
    const quick = load();
    store.set('BukowskiQuickLogin', JSON.stringify({ userId: 'u1', secret: 'x'.repeat(43), symbol: 'P' }));
    auth.authenticateAsync.mockResolvedValueOnce({ success: false, error: 'user_cancel' });
    await expect(quick.login()).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(global.fetch).not.toHaveBeenCalled();

    global.fetch.mockResolvedValueOnce(respond(403, { error: 'SESSION_ACTIVE', message: 'zajęte', session: { deviceName: 'iPhone' } }));
    await expect(quick.login()).rejects.toMatchObject({ code: 'SESSION_ACTIVE', session: { deviceName: 'iPhone' } });
    expect(await quick.getSaved()).not.toBeNull();

    global.fetch.mockResolvedValueOnce(respond(401, { code: 'TRUSTED_DEVICE_REJECTED', message: 'odcięty' }));
    await expect(quick.login()).rejects.toMatchObject({ code: 'TRUSTED_DEVICE_REJECTED' });
    expect(await quick.getSaved()).toBeNull();
    await expect(quick.login()).rejects.toMatchObject({ code: 'NOT_ENABLED' });
  });

  test('forget: wyłączenie na serwerze kluczem i usunięcie z telefonu; „Nie teraz” zapamiętane', async () => {
    const quick = load();
    store.set('BukowskiQuickLogin', JSON.stringify({ userId: 'u1', secret: 'x'.repeat(43) }));
    global.fetch.mockResolvedValue(respond(200, { success: true }));
    await quick.forget();
    expect(global.fetch.mock.calls[0][0]).toBe('http://api/user/trusted-device/forget');
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ userId: 'u1', deviceId: 'phone-1', secret: 'x'.repeat(43) });
    expect(await quick.getSaved()).toBeNull();

    expect(await quick.shouldOffer({ userId: 'u2' })).toBe(true);
    await quick.rememberDeclined({ userId: 'u2' });
    expect(await quick.shouldOffer({ userId: 'u2' })).toBe(false);
  });
});

describe('kilka kont na jednym telefonie (admin + konto punktu)', () => {
  const enableAs = async (quick, account) => {
    authenticatedFetch.mockResolvedValueOnce(respond(201, { secret: `${account.userId}-`.padEnd(43, 's'), ...account }));
    return quick.enable({ userId: account.userId });
  };

  test('drugie konto dopisuje się (nie nadpisuje); logowanie wybranym kontem; odcięcie usuwa tylko to konto', async () => {
    const quick = load();
    await enableAs(quick, { userId: 'admin1', email: 'admin@x.pl', symbol: 'ADM', role: 'admin' });
    await enableAs(quick, { userId: 'u1', email: 'parzygnat@wp.pl', symbol: 'P', role: 'user', sellingPoint: 'Parzygnat' });
    expect((await quick.getAccounts()).map((a) => a.userId).sort()).toEqual(['admin1', 'u1']);
    expect(await quick.shouldOffer({ userId: 'admin1' })).toBe(false);
    expect(await quick.shouldOffer({ userId: 'u1' })).toBe(false);

    global.fetch.mockResolvedValueOnce(respond(200, { success: true, accessToken: 'a', role: 'admin' }));
    await quick.login('admin1');
    expect(JSON.parse(global.fetch.mock.calls[0][1].body).userId).toBe('admin1');
    expect((await quick.getAccounts())[0].userId).toBe('admin1'); // ostatnio używane na początku

    global.fetch.mockResolvedValueOnce(respond(401, { code: 'TRUSTED_DEVICE_REJECTED', message: 'odcięty' }));
    await expect(quick.login('u1')).rejects.toMatchObject({ code: 'TRUSTED_DEVICE_REJECTED' });
    expect((await quick.getAccounts()).map((a) => a.userId)).toEqual(['admin1']);

    global.fetch.mockResolvedValueOnce(respond(200, { success: true }));
    await quick.forget('admin1');
    expect(await quick.getAccounts()).toEqual([]);
  });
});
