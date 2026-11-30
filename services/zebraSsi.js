// Czytnik Zebra (SSI) w aplikacji (12.11.2026): uprawnienia Bluetooth, start/stop SDK, stan połączenia, sygnały
// czytnika (kod policzony = krótki wysoki pisk, kod odrzucony = długi niski podwójny), adres Bluetooth telefonu do
// kodu parowania (Android 8+ nie zdradza go aplikacji - użytkownik wpisuje raz, pamiętamy).
// Bez modułu w buildzie (stara aplikacja) wszystko jest bezpiecznym „brakiem” - tryb SSI po prostu się nie pokazuje.
import { PermissionsAndroid, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import zebra, { BEEP } from '../modules/zebra-ssi-scanner';
import { INPUT_MODE_KEY } from '../components/scanner/scannerInputMode'; // SDK startuje z aplikacją, gdy skaner był w trybie SSI (30.11.2026)

export const BT_ADDRESS_KEY = 'zebra-ssi-phone-bt-address';

export const isSsiAvailable = () => Platform.OS === 'android' && zebra.isAvailable();

// Android 12+: BLUETOOTH_CONNECT i BLUETOOTH_SCAN pyta się użytkownika; starsze - uprawnienia z manifestu wystarczą
export const ensureBluetoothPermissions = async () => {
  if (Platform.OS !== 'android') return false;
  if (Platform.Version < 31) return true;
  try {
    const result = await PermissionsAndroid.requestMultiple([
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
    ]);
    return Object.values(result).every((value) => value === PermissionsAndroid.RESULTS.GRANTED);
  } catch (error) {
    return false;
  }
};

let started = false;
let connectedScanner = null; // { id, name, model } albo null
let lastError = ''; // dlaczego SDK nie działa (brak zgody na Bluetooth, błąd modułu) - widoczne na ekranie (12.11.2026)
let availableScanners = []; // czytniki, które SDK widzi (po parowaniu), ale sesja jeszcze nie powstała - [{ id, name, model }]
let sdkLog = []; // ostatnie komunikaty z modułu (wyniki wywołań SDK) - widoczne na ekranie czytnika
// Tryb domyślny: Bluetooth LE (30.11.2026). Classic („cradle host”) na Galaxy S25+: czytnik łączył się, ale telefon nie
// potwierdzał kodów (4 długie niskie piski = błąd transmisji) i łącze padało po 30 s; w LE telefon sam znajduje czytnik
// i zestawia sesję (SUCCESS). Zapisany wybór użytkownika ma pierwszeństwo.
export const DEFAULT_PROTOCOL = 'classic'; // 30.11 wieczorem z powrotem Classic: jedyny tryb z potwierdzonymi skanami (20.11, 500+ sztuk)
let currentProtocol = DEFAULT_PROTOCOL; // tryb zapisany (wybór użytkownika)
let runningProtocol = ''; // tryb, w którym SDK faktycznie działa ('' = nie działa)
export const PROTOCOL_KEY = 'zebra-ssi-protocol';
// Bezpiecznik startu (30.11.2026): start SDK na głównym wątku potrafi zawiesić całą aplikację (panel pokazywał
// „Uruchamiam…” i nic więcej, nawet po restarcie telefonu). Przed startem zapisujemy tryb, po udanym starcie
// kasujemy; jeśli przy wejściu w panel wpis jest, poprzedni start się nie zakończył - panel NIE startuje sam,
// tylko daje wybór trybu (zapamiętany tryb LE mógł być przyczyną i bez tego nie dało się go zmienić).
export const START_PENDING_KEY = 'zebra-ssi-start-pending';
export const getPendingStart = async () => {
  try { return (await AsyncStorage.getItem(START_PENDING_KEY)) || ''; } catch (error) { return ''; }
};
export const clearPendingStart = async () => {
  try { await AsyncStorage.removeItem(START_PENDING_KEY); } catch (error) { /* bez pamięci */ }
};
const stateListeners = new Set();
const notifyState = () => stateListeners.forEach((listener) => { try { listener(getState()); } catch (error) { /* słuchacz */ } });

// Diagnostyka rozjazdów remanentu (20.11.2026): poprzedni kod wracał drugi raz, a nowy przepadał.
// 1) Dziennik skanów: każde zdarzenie z czytnika z czasem (ms), kodem, typem i tym, co aplikacja z nim zrobiła;
//    ten sam kod w ciągu 5 s = POWTÓRKA. Pozwala porównać metkę z tym, co naprawdę przyszło.
// 2) Przełącznik pisku z czytnika: po każdym skanie telefon wysyła do czytnika komendę „zapiszcz” tym samym łączem,
//    którym idą odczyty - przy szybkim skanowaniu komenda i odczyt mogą się zderzyć (SSI: brak potwierdzenia =
//    czytnik wysyła poprzedni odczyt jeszcze raz). Wyłączenie pisku = test, czy to on psuje liczenie.
export const FEEDBACK_KEY = 'zebra-ssi-feedback';
let feedbackOn = true;
let scanLog = []; // [{ at, text, kind: 'ok' | 'warn' | 'info' }]
let lastScan = { code: '', at: 0 };
const stamp = (date) => `${date.toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}.${String(date.getMilliseconds()).padStart(3, '0')}`;
const SCAN_LOG_MAX = 20000; // cały remanent musi się zmieścić w jednym dzienniku (użytkownik 20.11.2026: bywa ponad 1000 sztuk)
export const logScanEvent = (text, kind = 'info') => {
  scanLog = [...scanLog, { at: stamp(new Date()), text, kind }].slice(-SCAN_LOG_MAX);
  notifyState();
};
// Cały dziennik jako tekst do wysłania (e-mail / komunikator przez „Udostępnij”): nagłówek + wpisy od najstarszego
export const scanLogText = () => {
  const scanner = connectedScanner ? `${connectedScanner.name || connectedScanner.model || ''} (sesja ${connectedScanner.id})` : 'niepołączony';
  const head = [
    `Dziennik skanów czytnika Zebra (SSI) - ${new Date().toLocaleString('pl-PL')}`,
    `Czytnik: ${scanner}, tryb: ${currentProtocol}, pisk z czytnika: ${feedbackOn ? 'włączony' : 'wyłączony'}, wpisów: ${scanLog.length}`,
    ''
  ];
  return [...head, ...scanLog.map((entry) => `${entry.at} ${entry.kind === 'warn' ? '!! ' : ''}${entry.text}`)].join('\n');
};
// Zdarzenie „kod z czytnika”: delivered = czy ekran go przyjął (false = okno skanera zamknięte / formularz otwarty)
export const noteBarcode = (code, type, delivered, scannerId) => {
  const now = Date.now();
  const gap = now - lastScan.at;
  const repeat = lastScan.code === code && gap < 5000 ? ` POWTÓRKA po ${gap} ms` : '';
  lastScan = { code, at: now };
  // scannerId = numer sesji SDK; dwa różne numery przy jednym czytniku = SDK ma dwie sesje (Classic + LE) i ACK może iść złą
  const session = scannerId !== undefined && scannerId !== null ? `, sesja ${scannerId}` : '';
  logScanEvent(`${code} (typ ${type ?? '?'}${session})${delivered ? '' : ' BEZ ODBIORCY'}${repeat}`, repeat || !delivered ? 'warn' : 'ok');
};
export const clearScanLog = () => { scanLog = []; lastScan = { code: '', at: 0 }; notifyState(); };
export const getFeedbackEnabled = () => feedbackOn;
export const loadFeedbackEnabled = async () => {
  try { feedbackOn = (await AsyncStorage.getItem(FEEDBACK_KEY)) !== 'off'; } catch (error) { feedbackOn = true; }
  notifyState();
  return feedbackOn;
};
export const setFeedbackEnabled = async (on) => {
  feedbackOn = Boolean(on);
  try { await AsyncStorage.setItem(FEEDBACK_KEY, feedbackOn ? 'on' : 'off'); } catch (error) { /* bez pamięci */ }
  logScanEvent(`pisk z czytnika ${feedbackOn ? 'WŁĄCZONY' : 'WYŁĄCZONY'}`);
  return feedbackOn;
};

// Czytnik połączony wg list SDK: na liście aktywnych albo widoczny z active=true (id = null: którykolwiek)
const activeFromStatus = (status, id = null) => {
  const active = Array.isArray(status?.active) ? status.active : [];
  const available = Array.isArray(status?.available) ? status.available : [];
  const found = active.find((item) => id === null || item?.id === id) || available.find((item) => item?.active && (id === null || item?.id === id));
  return found ? scannerInfo(found) : null;
};
const markConnected = (info, how) => {
  connectedScanner = info;
  lastError = '';
  logScanEvent(`połączono${how ? ` (${how})` : ''}: ${info.name || info.model || info.id}`);
  notifyState();
};
// Automat łączenia z opóźnieniem (30.11.2026): moduł natywny sam próbuje zestawić sesję z czytnikiem, który się
// pojawił; druga próba z JS w tej samej chwili = dwie sesje naraz i zerwanie (build 20). Dlatego JS czeka chwilę,
// sprawdza listy SDK i łączy tylko, gdy czytnik dalej nie jest aktywny.
let connectDelayMs = 2000;
export const __setConnectDelay = (ms) => { connectDelayMs = ms; };
const connectLater = (scannerId) => {
  setTimeout(async () => {
    if (!started || connectedScanner) return;
    try {
      const status = await zebra.getStatus();
      const active = activeFromStatus(status, scannerId);
      if (active) { markConnected(active, 'automat SDK'); return; }
    } catch (error) { /* brak stanu - próbujemy połączyć */ }
    if (!connectedScanner) connectScanner(scannerId);
  }, connectDelayMs);
};

export const getState = () => ({ available: isSsiAvailable(), started, scanner: connectedScanner, error: lastError, availableScanners, log: sdkLog, protocol: currentProtocol, scanLog, feedback: feedbackOn });
const scannerInfo = (scanner) => ({ id: scanner?.id ?? -1, name: scanner?.name || '', model: scanner?.model || '', connectionType: scanner?.connectionType || '' });
// SDK bez filtru pokazuje WSZYSTKIE sparowane urządzenia Bluetooth (zegarek, czujnik tętna…) - na liście zostają
// tylko czytniki Zebry (DS/CS/RS/LI + numer albo „Zebra”); 13.11.2026 automat próbował łączyć się z zegarkiem
export const isZebraScanner = (scanner) => /\b(DS|CS|RS|LI|RFD)\s?\d{3,4}\b|zebra/i.test(`${scanner?.name || ''} ${scanner?.model || ''}`);
export const onStateChange = (listener) => { stateListeners.add(listener); return () => stateListeners.delete(listener); };

let subscriptions = [];
const unsubscribeAll = () => { subscriptions.forEach((sub) => sub.remove()); subscriptions = []; };

export const getSavedProtocol = async () => {
  try { const value = await AsyncStorage.getItem(PROTOCOL_KEY); return value === 'ble' ? 'ble' : value === 'classic' ? 'classic' : DEFAULT_PROTOCOL; } catch (error) { return DEFAULT_PROTOCOL; }
};
export const saveProtocol = async (protocol) => {
  currentProtocol = protocol === 'ble' ? 'ble' : 'classic';
  try { await AsyncStorage.setItem(PROTOCOL_KEY, currentProtocol); } catch (error) { /* bez pamięci */ }
  return currentProtocol;
};

// Uruchomienie: uprawnienia → SDK → nasłuch połączeń. Zwraca true, gdy SDK działa (czytnik może się jeszcze nie łączyć).
// protocol: 'classic' | 'ble' - tryb SDK zgodny z kodem parowania (zmiana trybu uruchamia SDK od nowa)
export const startSsi = async (protocol) => {
  if (!isSsiAvailable()) { lastError = 'Brak modułu czytnika w tej wersji aplikacji.'; return false; }
  const wanted = protocol || (await getSavedProtocol());
  if (started && wanted === runningProtocol) return true;
  if (started) { await stopSsi(); } // zmiana trybu LE <-> Classic = SDK od nowa
  currentProtocol = wanted;
  const granted = await ensureBluetoothPermissions();
  if (!granted) {
    lastError = 'Brak zgody na Bluetooth („Urządzenia w pobliżu”). Włącz ją w Ustawienia → Aplikacje → Bukowski → Uprawnienia.';
    notifyState();
    return false;
  }
  unsubscribeAll();
  subscriptions.push(zebra.addListener('onSessionEstablished', (scanner) => {
    connectedScanner = scannerInfo(scanner);
    lastError = '';
    logScanEvent(`połączono: ${connectedScanner.name || connectedScanner.model || connectedScanner.id}`);
    notifyState();
  }));
  subscriptions.push(zebra.addListener('onSessionTerminated', (event) => {
    // SDK potrafi zgłosić ten sam czytnik dwa razy (Classic i LE) - koniec tej drugiej, pustej sesji nie może
    // gasić statusu żywej sesji; gaśnie tylko, gdy zamknęła się sesja POŁĄCZONEGO czytnika
    const id = event?.id ?? -1;
    if (connectedScanner && id !== -1 && id !== connectedScanner.id) {
      lastError = `Zamknięta sesja czytnika ${id} (połączony zostaje ${connectedScanner.id})`;
      notifyState();
      return;
    }
    connectedScanner = null;
    lastError = `Czytnik ${id} rozłączył się. Naciśnij spust czytnika - czytnik sam łączy się z telefonem (próbuje przez ok. 30 s po rozłączeniu, potem budzi go spust).`;
    logScanEvent(`ROZŁĄCZONY czytnik ${id}`, 'warn');
    notifyState();
  }));
  // czytnik widoczny dla SDK (sparowany), zanim powstanie sesja - na ekranie z przyciskiem „Połącz”
  subscriptions.push(zebra.addListener('onScannerAppeared', (scanner) => {
    const info = scannerInfo(scanner);
    if (!isZebraScanner(info)) return; // zegarki, czujniki - nie pokazujemy
    availableScanners = [...availableScanners.filter((item) => item.id !== info.id), info];
    notifyState();
    // automat: pierwszy czytnik Zebry bez sesji - łączymy sami, ale po chwili (moduł natywny próbuje pierwszy)
    if (!connectedScanner) connectLater(info.id);
  }));
  subscriptions.push(zebra.addListener('onScannerDisappeared', (event) => {
    availableScanners = availableScanners.filter((item) => item.id !== (event?.id ?? -1));
    notifyState();
  }));
  subscriptions.push(zebra.addListener('onLog', (event) => {
    const stamp = new Date().toLocaleTimeString('pl-PL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    sdkLog = [...sdkLog, `${stamp} ${event?.message || ''}`].slice(-12);
    // Automat modułu natywnego zestawił sesję (LE: SUCCESS bez zdarzenia „sesja zestawiona”, 30.11.2026) - od tej chwili
    // czytnik jest połączony i JS NIE łączy drugi raz: drugie zestawienie na żywej sesji LE psuło kanał danych
    // (kody nie dochodziły, czytnik piszczał błędem), a SDK nie pokazywało sesji na listach
    const auto = /^auto-connect\((\d+)\) -> DCSSDK_RESULT_SUCCESS$/.exec(event?.message || '');
    if (auto && !connectedScanner) {
      const id = Number(auto[1]);
      markConnected(availableScanners.find((item) => item.id === id) || { id, name: '', model: '', connectionType: '' }, 'automat modułu');
      return;
    }
    notifyState();
  }));
  try {
    try { await AsyncStorage.setItem(START_PENDING_KEY, currentProtocol); } catch (error) { /* bez pamięci */ }
    const status = await zebra.start(currentProtocol);
    await clearPendingStart();
    started = true;
    runningProtocol = currentProtocol;
    lastError = '';
    const active = Array.isArray(status?.active) ? status.active[0] : null;
    if (active) connectedScanner = scannerInfo(active);
    availableScanners = (Array.isArray(status?.available) ? status.available : []).map(scannerInfo).filter(isZebraScanner);
    notifyState();
    const first = availableScanners.find((item) => item.id !== connectedScanner?.id);
    if (!connectedScanner && first) connectLater(first.id);
    return true;
  } catch (error) {
    await clearPendingStart(); // start skończył się błędem, nie zawieszeniem - następne wejście może próbować samo
    unsubscribeAll();
    lastError = `Moduł czytnika nie wystartował: ${error?.message || error}`;
    notifyState();
    return false;
  }
};

// Odświeżenie stanu z SDK (lista widocznych i połączonych czytników) - przycisk „Odśwież” na ekranie
export const refreshStatus = async () => {
  if (!started) return getState();
  try {
    // 30.11.2026 (wycofane tego samego dnia): „Odśwież” bez połączenia zamykało i uruchamiało SDK od nowa, żeby wznowić
    // wyszukiwanie LE - zamykanie SDK przy BLE blokowało główny wątek i aplikacja się wieszała. Wznowienie wyszukiwania
    // bez zamykania SDK wymaga zmiany w module natywnym (następny build).
    const status = await zebra.getStatus();
    const active = activeFromStatus(status);
    if (active) connectedScanner = active;
    const available = Array.isArray(status?.available) ? status.available : [];
    availableScanners = available.map(scannerInfo).filter(isZebraScanner);
    // połączenie gaśnie tylko, gdy SDK WPROST pokazuje połączony czytnik jako nieaktywny; puste listy (LE w trakcie
    // skanowania otoczenia) nie są dowodem rozłączenia - inaczej „Odśwież” gasił sesję LE i automat zrywał ją ponownym łączeniem
    const listedInactive = connectedScanner && available.some((item) => item?.id === connectedScanner.id && !item?.active);
    if (!active && listedInactive && !(status?.activeScannerId >= 0)) connectedScanner = null;
  } catch (error) {
    lastError = `Błąd odczytu stanu: ${error?.message || error}`;
  }
  notifyState();
  return getState();
};

// Ręczne nawiązanie sesji z widocznym czytnikiem (gdy automat po parowaniu nie zadziałał)
export const connectScanner = async (scannerId) => {
  if (!started) return false;
  try {
    const ok = await zebra.connect(scannerId);
    // SSI przez Bluetooth Classic („cradle host”): to CZYTNIK dzwoni do telefonu, telefon nie może zacząć sam - stąd
    // „Połącz” z telefonu prawie zawsze kończy się FAILURE (30.11.2026). Działa spust czytnika albo kod parowania.
    if (!ok) {
      lastError = `Telefon nie może sam połączyć czytnika ${scannerId} - w tym trybie to czytnik łączy się z telefonem. Naciśnij spust czytnika; jeśli po 10 s dalej nic, zeskanuj kod parowania („Paruj czytnik”).`;
      notifyState();
      return false;
    }
    // Bluetooth LE (30.11.2026): sesję zestawia telefon, SDK odpowiada SUCCESS, ale zdarzenie „sesja zestawiona” NIE
    // przychodzi - aplikacja pokazywała „niepołączony”, a kolejne „Połącz” zrywało żywą sesję. SUCCESS = połączony.
    if (!connectedScanner || connectedScanner.id === scannerId) {
      let status = null;
      try { status = await zebra.getStatus(); } catch (error) { status = null; }
      const info = activeFromStatus(status, scannerId) || availableScanners.find((item) => item.id === scannerId) || { id: scannerId, name: '', model: '', connectionType: '' };
      markConnected(info, 'SDK: SUCCESS');
    } else {
      lastError = '';
      notifyState();
    }
    return true;
  } catch (error) {
    lastError = `Błąd połączenia: ${error?.message || error}`;
    notifyState();
    return false;
  }
};

export const stopSsi = async () => {
  if (!started) return;
  unsubscribeAll();
  started = false;
  runningProtocol = '';
  connectedScanner = null;
  availableScanners = [];
  sdkLog = [];
  try { await zebra.stop(); } catch (error) { /* SDK już zamknięte */ }
  notifyState();
};

// Kody z czytnika: handler({ data, type, scannerId }) → { remove() }
export const onBarcode = (handler) => zebra.addListener('onBarcode', handler);

// Sygnał z czytnika po decyzji aplikacji: 'ok' = policzono, 'warn'/'error' = NIE policzono (zeskanuj jeszcze raz).
// Czytnik sam piszczy przy każdym odczycie; nasz sygnał idzie zaraz po nim i jest inny: błąd = dwa długie niskie.
export const scannerFeedback = async (kind = 'ok') => {
  if (!started || !connectedScanner) return false;
  if (!feedbackOn) return false; // wyłączony przełącznikiem w panelu czytnika (test zderzeń komenda/odczyt)
  try {
    const ok = await zebra.beep(kind === 'ok' ? BEEP.HIGH_SHORT_1 : BEEP.LOW_LONG_2);
    if (!ok) logScanEvent(`pisk ${kind}: SDK odmówiło (łącze zajęte?)`, 'warn');
    return ok;
  } catch (error) {
    logScanEvent(`pisk ${kind}: błąd ${error?.message || error}`, 'warn');
    return false;
  }
};

export const getSavedBtAddress = async () => {
  try { return (await AsyncStorage.getItem(BT_ADDRESS_KEY)) || ''; } catch (error) { return ''; }
};
export const saveBtAddress = async (address) => {
  const clean = String(address || '').trim().toUpperCase();
  try { await AsyncStorage.setItem(BT_ADDRESS_KEY, clean); } catch (error) { /* bez pamięci */ }
  return clean;
};
export const isValidBtAddress = (address) => /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i.test(String(address || '').trim());

// Start SDK razem z aplikacją (30.11.2026; w app/_layout.jsx WYCOFANY tego samego dnia - zostaje jako funkcja), gdy skaner był ostatnio w trybie SSI. Czytnik po utracie łącza sam dzwoni
// do telefonu; gdy aplikacja nie nasłuchuje (SDK startował dopiero po wejściu w panel), Android ODRZUCA połączenie,
// a czytnik po odrzuceniu KASUJE zapamiętany adres telefonu (instrukcja DS2278, Auto-Reconnect) - i trzeba parować
// od nowa. Z SDK włączonym od startu aplikacji odrzuceń nie ma. Bez uprawnień/bez modułu - cicho nic.
export const startSsiIfUsedBefore = async () => {
  if (!isSsiAvailable() || started) return false;
  try {
    const mode = await AsyncStorage.getItem(INPUT_MODE_KEY);
    if (mode !== 'ssi') return false;
  } catch (error) {
    return false;
  }
  return startSsi();
};

// Kod parowania (PNG base64) - czytnik skanuje go z ekranu i łączy się z telefonem.
// protocol: 'ble' (SSI przez Bluetooth LE - telefon sam łączy się z czytnikiem, bez potwierdzania parowania; domyślny
// w aplikacji Zebry) albo 'classic' (SSI przez Bluetooth Classic - czytnik łączy się z telefonem, Android pyta o parowanie).
// Bez działającego SDK próbujemy je uruchomić (np. zgoda na Bluetooth dana dopiero teraz); błąd modułu trafia do stanu.
// factoryDefaults: false (domyślnie, 30.11.2026) = czytnik zachowuje ustawienia i klucze Bluetooth (KEEP_CURRENT) - ponowne
// parowanie z tym samym telefonem jest szybkie i bez okienka Androida; true = SET_FACTORY_DEFAULTS, czytnik kasuje
// wszystko (także klucz telefonu) - Android ma wtedy stare sparowanie ze starym kluczem i parowanie potrafi padać
// godzinami, aż ktoś „zapomni” czytnik w Bluetooth telefonu. Reset tylko na wyraźne życzenie z okna parowania.
export const pairingBarcodePng = async ({ btAddress = '', factoryDefaults = false, protocol = DEFAULT_PROTOCOL } = {}) => {
  const wanted = protocol === 'ble' ? 'ble' : 'classic';
  await saveProtocol(wanted);
  if (!(await startSsi(wanted))) return null; // SDK w trybie zgodnym z kodem parowania
  try {
    // kod STC jest długi (adres telefonu + ustawienia) - rysujemy go w wysokiej rozdzielczości, żeby czytnik
    // odróżnił kreski z ekranu (13.11.2026: przy 1000 px kod był nieczytelny)
    const png = await zebra.getPairingBarcodePng({ protocol: wanted, factoryDefaults, btAddress, width: 2400, height: 700 });
    if (!png && btAddress) lastError = 'Moduł Zebry nie zbudował kodu parowania mimo adresu - sprawdź, czy Bluetooth w telefonie jest włączony.';
    if (png) lastError = '';
    notifyState();
    return png;
  } catch (error) {
    lastError = `Błąd kodu parowania: ${error?.message || error}`;
    notifyState();
    return null;
  }
};

export { BEEP };
