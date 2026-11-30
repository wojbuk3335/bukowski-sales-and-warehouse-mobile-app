/**
 * Czytnik Zebra (SSI, 12.11.2026) - warstwa aplikacji nad modułem natywnym: uprawnienia Bluetooth (Android 12+),
 * start/stop, stan połączenia ze zdarzeń SDK, sygnał z czytnika (OK = krótki wysoki, błąd = długi niski),
 * adres Bluetooth telefonu do kodu parowania. Bez modułu w buildzie wszystko jest bezpiecznym „brakiem”.
 */
import { PermissionsAndroid, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

const listeners = {};
const mockNative = {
  isAvailable: jest.fn(() => true),
  start: jest.fn(() => Promise.resolve({ started: true, active: [], available: [] })),
  stop: jest.fn(() => Promise.resolve()),
  beep: jest.fn(() => Promise.resolve(true)),
  connect: jest.fn(() => Promise.resolve(true)),
  getStatus: jest.fn(() => Promise.resolve({ started: true, activeScannerId: -1, active: [], available: [] })),
  getPairingBarcodePng: jest.fn(() => Promise.resolve('UElORw==')),
  addListener: jest.fn((event, handler) => {
    listeners[event] = handler;
    return { remove: jest.fn(() => { delete listeners[event]; }) };
  }),
  BEEP: { HIGH_SHORT_1: 0, LOW_LONG_2: 16 },
};
jest.mock('../../modules/zebra-ssi-scanner', () => ({ __esModule: true, default: mockNative, BEEP: mockNative.BEEP }));

const zebraSsi = require('../../services/zebraSsi');

beforeEach(async () => {
  jest.clearAllMocks();
  Object.keys(listeners).forEach((key) => delete listeners[key]);
  Object.defineProperty(Platform, 'OS', { value: 'android', configurable: true });
  Object.defineProperty(Platform, 'Version', { value: 33, configurable: true });
  PermissionsAndroid.requestMultiple = jest.fn(() => Promise.resolve({
    [PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT]: 'granted',
    [PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN]: 'granted',
  }));
  await zebraSsi.stopSsi();
  await AsyncStorage.clear();
});

test('start: pyta o uprawnienia Bluetooth (Android 12+), uruchamia SDK, stan połączenia idzie ze zdarzeń', async () => {
  const seen = [];
  const unsubscribe = zebraSsi.onStateChange((state) => seen.push(state));
  expect(await zebraSsi.startSsi()).toBe(true);
  expect(PermissionsAndroid.requestMultiple).toHaveBeenCalledWith([PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT, PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN]);
  expect(mockNative.start).toHaveBeenCalledTimes(1);
  expect(zebraSsi.getState()).toMatchObject({ available: true, started: true, scanner: null, error: '', availableScanners: [], protocol: 'classic' });
  listeners.onLog({ message: 'SDK start' });
  expect(zebraSsi.getState().log[0]).toMatch(/SDK start$/);
  listeners.onScannerAppeared({ id: 5, name: 'fenix 7X Pro', model: '' }); // zegarek - nie jest czytnikiem
  expect(zebraSsi.getState().availableScanners).toEqual([]);
  listeners.onScannerAppeared({ id: 7, name: 'DS2278 26195523703468', model: '' }); // sparowany, bez sesji
  expect(zebraSsi.getState().availableScanners).toEqual([{ id: 7, name: 'DS2278 26195523703468', model: '', connectionType: '' }]);
  expect(mockNative.connect).toHaveBeenCalledWith(7); // automat łączy tylko z czytnikiem Zebry
  expect(await zebraSsi.connectScanner(7)).toBe(true);
  listeners.onScannerDisappeared({ id: 7 });
  expect(zebraSsi.getState().availableScanners).toEqual([]);

  listeners.onSessionEstablished({ id: 1, name: 'DS2278', model: 'DS2278-SR' });
  expect(zebraSsi.getState().scanner).toEqual({ id: 1, name: 'DS2278', model: 'DS2278-SR', connectionType: '' });
  listeners.onSessionTerminated({ id: 2 }); // inna (pusta) sesja - połączony czytnik 1 zostaje
  expect(zebraSsi.getState().scanner).toMatchObject({ id: 1 });
  listeners.onSessionTerminated({ id: 1 });
  expect(zebraSsi.getState().scanner).toBeNull();
  expect(zebraSsi.getState().error).toMatch(/rozłączył się/);
  expect(seen.length).toBeGreaterThanOrEqual(3);
  unsubscribe();

  await zebraSsi.startSsi(); // drugi start nic nie uruchamia ponownie
  expect(mockNative.start).toHaveBeenCalledTimes(1);
});

test('odmowa uprawnień = SDK nie startuje; sygnał tylko przy połączonym czytniku', async () => {
  PermissionsAndroid.requestMultiple = jest.fn(() => Promise.resolve({ a: 'denied', b: 'granted' }));
  expect(await zebraSsi.startSsi()).toBe(false);
  expect(mockNative.start).not.toHaveBeenCalled();
  expect(zebraSsi.getState().error).toMatch(/Brak zgody na Bluetooth/); // powód widoczny na ekranie (12.11)
  expect(await zebraSsi.scannerFeedback('ok')).toBe(false); // niepołączony - bez sygnału

  PermissionsAndroid.requestMultiple = jest.fn(() => Promise.resolve({ a: 'granted' }));
  await zebraSsi.startSsi();
  listeners.onSessionEstablished({ id: 2, name: 'DS2278' });
  expect(await zebraSsi.scannerFeedback('ok')).toBe(true);
  expect(mockNative.beep).toHaveBeenLastCalledWith(0); // krótki wysoki
  await zebraSsi.scannerFeedback('error');
  expect(mockNative.beep).toHaveBeenLastCalledWith(16); // długi niski ×2 = nie policzono, zeskanuj jeszcze raz
});

test('kod parowania: zapamiętany adres Bluetooth telefonu, walidacja postaci', async () => {
  expect(zebraSsi.isValidBtAddress('aa:bb:cc:dd:ee:ff')).toBe(true);
  expect(zebraSsi.isValidBtAddress('AA-BB-CC')).toBe(false);
  expect(await zebraSsi.saveBtAddress(' aa:bb:cc:dd:ee:ff ')).toBe('AA:BB:CC:DD:EE:FF');
  expect(await zebraSsi.getSavedBtAddress()).toBe('AA:BB:CC:DD:EE:FF');

  // przed startem SDK kod parowania sam uruchamia SDK (zgoda na Bluetooth dana dopiero teraz)
  expect(await zebraSsi.pairingBarcodePng({ btAddress: 'AA:BB:CC:DD:EE:FF' })).toBe('UElORw==');
  expect(mockNative.start).toHaveBeenCalledTimes(1);
  expect(zebraSsi.getState().started).toBe(true);
  expect(mockNative.getPairingBarcodePng).toHaveBeenCalledWith({ protocol: 'classic', factoryDefaults: false, btAddress: 'AA:BB:CC:DD:EE:FF', width: 2400, height: 700 }); // domyślnie Classic, bez resetu czytnika (KEEP_CURRENT), duża rozdzielczość
  expect(mockNative.start).toHaveBeenLastCalledWith('classic');
  await zebraSsi.pairingBarcodePng({ btAddress: 'AA:BB:CC:DD:EE:FF', protocol: 'ble' });
  // zmiana trybu = SDK od nowa w trybie LE, kod parowania LE
  expect(mockNative.stop).toHaveBeenCalled();
  expect(mockNative.start).toHaveBeenLastCalledWith('ble');
  expect(mockNative.getPairingBarcodePng).toHaveBeenLastCalledWith({ protocol: 'ble', factoryDefaults: false, btAddress: 'AA:BB:CC:DD:EE:FF', width: 2400, height: 700 });
  expect(zebraSsi.getState().protocol).toBe('ble');
  // reset fabryczny czytnika tylko na wyraźne życzenie (30.11.2026: SET_FACTORY_DEFAULTS kasował klucz telefonu, parowanie padało godzinami)
  await zebraSsi.pairingBarcodePng({ btAddress: 'AA:BB:CC:DD:EE:FF', protocol: 'ble', factoryDefaults: true });
  expect(mockNative.getPairingBarcodePng).toHaveBeenLastCalledWith({ protocol: 'ble', factoryDefaults: true, btAddress: 'AA:BB:CC:DD:EE:FF', width: 2400, height: 700 });
});

test('SDK od startu aplikacji, gdy skaner był w trybie SSI (30.11.2026): bez nasłuchu Android odrzucał czytnik, a ten kasował adres telefonu', async () => {
  expect(await zebraSsi.startSsiIfUsedBefore()).toBe(false); // tryb kamery - nic
  expect(mockNative.start).not.toHaveBeenCalled();
  await AsyncStorage.setItem('scanner-input-mode', 'ssi');
  expect(await zebraSsi.startSsiIfUsedBefore()).toBe(true);
  expect(mockNative.start).toHaveBeenCalledTimes(1);
  expect(await zebraSsi.startSsiIfUsedBefore()).toBe(false); // już działa - bez drugiego startu
  expect(mockNative.start).toHaveBeenCalledTimes(1);
  // „Połącz” z telefonu nie działa w trybie Classic (to czytnik dzwoni) - komunikat mówi, co zrobić
  mockNative.connect.mockResolvedValueOnce(false);
  expect(await zebraSsi.connectScanner(4)).toBe(false);
  expect(zebraSsi.getState().error).toMatch(/Naciśnij spust czytnika/);
});

test('stop: odpina słuchaczy i zamyka SDK; starszy Android nie pyta o uprawnienia', async () => {
  Object.defineProperty(Platform, 'Version', { value: 29, configurable: true }); // Android 10 - uprawnienia z manifestu
  await zebraSsi.startSsi();
  expect(PermissionsAndroid.requestMultiple).not.toHaveBeenCalled();
  expect(typeof listeners.onSessionEstablished).toBe('function');
  await zebraSsi.stopSsi();
  expect(mockNative.stop).toHaveBeenCalled();
  expect(listeners.onSessionEstablished).toBeUndefined();
  expect(zebraSsi.getState().started).toBe(false);
});

test('diagnostyka 20.11.2026: dziennik skanów z POWTÓRKĄ / BEZ ODBIORCY; przełącznik pisku wyłącza komendę do czytnika', async () => {
  PermissionsAndroid.requestMultiple = jest.fn(() => Promise.resolve({ a: 'granted' }));
  await zebraSsi.startSsi();
  listeners.onSessionEstablished({ id: 2, name: 'DS2278' });
  zebraSsi.clearScanLog();
  zebraSsi.noteBarcode('1234504400007', 11, true, 1);
  zebraSsi.noteBarcode('1234504400007', 11, true, 2); // ten sam kod zaraz potem = powtórka (z drugiej sesji SDK)
  zebraSsi.noteBarcode('1234504600001', 11, false); // okno skanera zamknięte
  const log = zebraSsi.getState().scanLog;
  expect(log).toHaveLength(3);
  expect(log[0]).toMatchObject({ kind: 'ok' });
  expect(log[0].text).toBe('1234504400007 (typ 11, sesja 1)');
  expect(log[1].text).toMatch(/^1234504400007 \(typ 11, sesja 2\) POWTÓRKA po \d+ ms$/);
  expect(log[1].kind).toBe('warn');
  expect(log[2].text).toBe('1234504600001 (typ 11) BEZ ODBIORCY');
  expect(log[0].at).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);
  const text = zebraSsi.scanLogText();
  expect(text).toMatch(/^Dziennik skanów czytnika Zebra \(SSI\)/);
  expect(text).toContain('Czytnik: DS2278 (sesja 2), tryb: classic, pisk z czytnika: włączony, wpisów: 3');
  expect(text).toContain('!! 1234504600001 (typ 11) BEZ ODBIORCY');

  mockNative.beep.mockClear();
  expect(await zebraSsi.setFeedbackEnabled(false)).toBe(false);
  expect(zebraSsi.getState().feedback).toBe(false);
  expect(await zebraSsi.scannerFeedback('ok')).toBe(false);
  expect(mockNative.beep).not.toHaveBeenCalled(); // bez komendy do czytnika
  expect(await zebraSsi.loadFeedbackEnabled()).toBe(false); // zapamiętane
  await zebraSsi.setFeedbackEnabled(true);
  expect(await zebraSsi.scannerFeedback('ok')).toBe(true);
  expect(mockNative.beep).toHaveBeenCalledTimes(1);
});
