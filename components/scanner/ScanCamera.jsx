import React, { useEffect, useRef, useState } from "react";
import { AppState, Dimensions, Image, Modal, Platform, Share, StyleSheet, Switch, Text, TextInput, TouchableOpacity, View } from "react-native";
import Ionicons from "@expo/vector-icons/Ionicons";
import { CameraView, scanFromURLAsync, useCameraPermissions } from "expo-camera";
import * as ImagePicker from "expo-image-picker"; // „Odczytaj ze zdjęcia” - kod kreskowy z galerii
import { SmartScanOverlay, useSmartBarcodeScan } from "./SmartScanOverlay"; // kod tylko z ramki, potwierdzony kilkoma odczytami
import { pickPrimaryLens } from "./iosLens"; // iPhone: zwykły szeroki aparat zamiast wirtualnego (ultraszerokiego)
import { normalizeScannedCode, restoreLeadingZero } from "./smartScanLogic"; // EAN-13 z zerem na początku oddawany jako 12 cyfr
import { isValidEan13 } from "../../utils/productName"; // rozdzielanie sklejonych kodów z czytnika
import { KeyboardSafeScreen } from "../KeyboardSafe";
import { ModalHeader, look } from "../AdminLook";
import { tc } from "../../context/ThemeContext";
import { appAlert } from "../../services/appAlert";
import Logger from "../../services/logger";
import { getInputMode, setInputMode, getKeepAwake, setKeepAwake, splitScannerInput, cleanScannerCode } from "./scannerInputMode"; // czytnik Bluetooth
import { loadScreenCapture, SCREEN_CAPTURE_PROTECTION_PAUSED } from "../../services/screenCapture"; // zrzuty ekranu dozwolone w panelu czytnika (diagnostyka)
import { isSsiAvailable, startSsi, getSavedProtocol as getSavedSsiProtocol, getPendingStart as getSsiPendingStart, saveProtocol as saveSsiProtocol, onBarcode as onSsiBarcode, onStateChange as onSsiStateChange, getState as getSsiState, pairingBarcodePng, getSavedBtAddress, saveBtAddress, isValidBtAddress, refreshStatus as refreshSsiStatus, connectScanner as connectSsiScanner, noteBarcode as noteSsiBarcode, clearScanLog as clearSsiScanLog, scanLogText as ssiScanLogText, loadFeedbackEnabled as loadSsiFeedback, setFeedbackEnabled as setSsiFeedback } from "../../services/zebraSsi"; // czytnik Zebra (SSI, 12.11.2026)

// Podtrzymanie ekranu w trybie czytnika (expo-keep-awake jest w Expo; gdy modułu brak - bez podtrzymania)
const keepAwakeModule = () => {
  try {
    return require("expo-keep-awake");
  } catch (error) {
    return null;
  }
};
const KEEP_AWAKE_TAG = "scanner-bluetooth";

/**
 * Skaner kodów kreskowych - ten sam w każdym miejscu aplikacji (wzór: „Nowa sprzedaż”):
 * kamera z inteligentną ramką (kod tylko z jej wnętrza, po kilku zgodnych odczytach, wibracja),
 * pod napisem „Odczytaj ze zdjęcia” i „Wpisz kod”. Zdjęcie i wpisany kod kończą się tak samo jak skan (onScanned).
 *
 * Props:
 *   onScanned({ data, type })  - odczytany kod (type: typ kodu z kamery/zdjęcia, "manual" albo "bluetooth" - z czytnika)
 *
 * Tryb czytnika Bluetooth (26.10.2026): przycisk „Czytnik” pod ramką przełącza na czytnik sparowany z telefonem jako
 * klawiatura (np. Zebra DS2278). Kamera jest wyłączona, ukryte pole odbiera kody „wpisywane” przez czytnik (Enter = kod),
 * każdy kod idzie do onScanned jak skan. Wybór trybu i „nie gaś ekranu” zapamiętane (scannerInputMode.js).
 *   enabled                    - false = skaner wstrzymany (np. otwarty formularz); po ponownym true ramka wraca na środek
 *   continuous                 - tryb ciągły (Remanent, „Sprawdź”): po skanie ramka sama wraca do szukania,
 *                                zdjęcie nie zostaje na ekranie
 *   resolveName(code)          - nazwa produktu dla „Wpisz kod” (może być async; null = kod spoza bazy, „Dalej” zablokowane).
 *                                Bez resolveName każdy wpisany kod jest przyjmowany.
 *   onManualCode               - własne okienko „Wpisz kod” ekranu (zamiast wbudowanego)
 *   extraActions               - dodatkowe przyciski pod napisem: [{ label, icon, onPress, testID }]
 *   hint                       - własny napis w ramce
 *   facing                     - "back" (domyślnie) / "front"
 *   style                      - styl kontenera (domyślnie flex: 1)
 *   children                   - elementy nad kamerą (np. przycisk zamknięcia)
 */

// Tylko formaty, które drukujemy (metki Code 128, próbnie EAN-13) - inne (Code 39, EAN-8) dawały błędne odczyty.
// upc_a (6.11.2026): EAN-13 zaczynający się od zera to jednocześnie UPC-A i Android potrafi zgłosić go właśnie tak;
// odczyt przechodzi tylko, gdy po dopisaniu zera jest poprawnym EAN-13 (smartScanLogic.normalizeScannedCode).
export const SCAN_BARCODE_TYPES = ["code128", "ean13", "upc_a", "qr"];
// Lekkie przybliżenie TYLKO na iPhonie (audyt skanera 26.10.2026): expo-camera nie włącza obiektywu makro, a aparat
// iPhone'a ostrzy najbliżej z 12-20 cm; ramka 280 pkt kazała trzymać telefon ~9 cm od metki - obraz był nieostry
// i nic się nie dekodowało. Z przybliżeniem kod wypełnia ramkę z 15-20 cm. expo-camera liczy zoom jako
// maxZoom^zoom (CameraSessionManager.swift: videoZoomFactor = pow(videoMaxZoomFactor, zoom)), więc 0,12 ≈ 1,4-1,8×.
// Android czyta bez zoomu - bez zmian.
// 2.11.2026: zoom liczy się względem WYBRANEGO obiektywu - od teraz to zwykły szeroki aparat główny (selectedLens,
// patrz iosLens.js), nie aparat wirtualny, w którym 1,0 oznaczało ultraszeroki i przybliżenie nic nie dawało.
export const IOS_SCAN_ZOOM = 0.12;
// Zdjęcie bywa odczytane jako inny typ niż na żywo - drugie podejście ze wszystkimi formatami
const PHOTO_FALLBACK_TYPES = ["code128", "ean13", "ean8", "upc_a", "upc_e", "code39", "code93", "codabar", "itf14", "qr", "pdf417", "aztec", "datamatrix"];
const CONTINUOUS_REARM_MS = 600;
// Czytnik Bluetooth (8.11.2026): co tyle sprawdzamy, czy ukryte pole ma fokus, i przywracamy go (czytnik „pisze” tylko
// do pola z fokusem - bez niego kody szły w próżnię, a działało dopiero „Wpisz kod”)
const BT_FOCUS_WATCH_MS = 1000;
// Czytnik bez Entera po kodzie (8.11.2026: DS2278 fabrycznie wysyła „dane jak są”, bez Entera - kod zostawał
// w ukrytym polu i nic się nie działo): kod jest kompletny, gdy przez tyle ms nie przyjdzie kolejny znak.
// Czytnik wpisuje cały kod w kilkadziesiąt ms; Enter (gdy czytnik go wysyła) kończy kod od razu.
export const BT_IDLE_SUBMIT_MS = 250;
// 12.11.2026 (remanent 600 szt.: pocięte i sklejone kody): kod krótszy niż 13 cyfr to prawie na pewno kod w trakcie
// pisania (czkawka Bluetooth w środku kodu) - czekamy na resztę dłużej, zamiast oddawać ułamek i gubić sztukę
export const BT_PARTIAL_WAIT_MS = 1500;
// Pole nie jest czyszczone po każdym kodzie (clear() szedł do telefonu z opóźnieniem i wymazywał pierwsze cyfry
// następnego kodu); czyścimy je dopiero, gdy urośnie i czytnik milczy
const BT_FIELD_RESET_CHARS = 1500;
const BT_FIELD_RESET_MS = 2000;

const ScanCamera = ({
  onScanned,
  enabled = true,
  continuous = false,
  resolveName,
  onManualCode,
  extraActions = [],
  hint = null,
  facing = "back",
  active = true, // ekran widoczny (zakładka na wierzchu) - tylko wtedy czytnik słucha; ukryta zakładka nie „zjada” kodów
  bluetoothWhenPaused = false, // true = kody z czytnika idą do onScanned także przy enabled=false (ekran je kolejkuje)
  style,
  children,
}) => {
  const [permission, requestPermission] = useCameraPermissions();
  const bluetoothWhenPausedRef = useRef(bluetoothWhenPaused);
  bluetoothWhenPausedRef.current = bluetoothWhenPaused;
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  const activeRef = useRef(active);
  activeRef.current = active;

  // Czytnik Bluetooth: tryb zapamiętany w telefonie, ukryte pole na kody, „nie gaś ekranu”
  const [inputMode, setInputModeState] = useState("camera");
  const [btBuffer, setBtBuffer] = useState("");
  const [btLastCode, setBtLastCode] = useState("");
  const [keepAwakeOn, setKeepAwakeOn] = useState(false);
  const btInputRef = useRef(null);
  useEffect(() => {
    let active = true;
    getInputMode().then((mode) => { if (active) setInputModeState(mode); });
    getKeepAwake().then((on) => { if (active) setKeepAwakeOn(on); });
    return () => { active = false; };
  }, []);
  const inputModeRef = useRef(inputMode);
  inputModeRef.current = inputMode;
  const [btListening, setBtListening] = useState(false); // ukryte pole ma fokus = czytnik słucha (widać na ekranie)
  const btListeningRef = useRef(false); // stan z prawdziwych zdarzeń telefonu (onFocus / onBlur), nie z pamięci aplikacji
  const markListening = (on) => {
    btListeningRef.current = on;
    setBtListening(on);
  };
  const switchInputMode = (mode) => {
    setInputModeState(mode);
    setBtBuffer("");
    setInputMode(mode);
  };

  // Czytnik Zebra (SSI, 12.11.2026): SDK oddaje cały kod jednym zdarzeniem; czytnik łączy się sam po zeskanowaniu
  // kodu parowania z ekranu. Tryb widoczny tylko w buildzie z modułem (Android).
  const ssiAvailable = isSsiAvailable();
  const [ssiState, setSsiState] = useState(() => getSsiState());
  const [ssiStarting, setSsiStarting] = useState(false);
  const [ssiStartBlocked, setSsiStartBlocked] = useState(""); // tryb, w którym poprzedni start SDK się nie zakończył (bezpiecznik, 30.11.2026)
  const [ssiPairing, setSsiPairing] = useState(null); // null | { png, needsAddress, address, error, protocol, factoryDefaults }
  const [ssiProtocol, setSsiProtocol] = useState("classic"); // 'classic' (domyślnie) albo 'ble'; zapamiętany w telefonie
  const [ssiLastCode, setSsiLastCode] = useState("");
  const [ssiLogOpen, setSsiLogOpen] = useState(false); // dziennik skanów (diagnostyka rozjazdów, 20.11.2026)
  useEffect(() => {
    if (inputMode !== "ssi" || !ssiAvailable) return undefined;
    let cancelled = false;
    // bezpiecznik: poprzedni start SDK zawiesił aplikację - nie startujemy sami, użytkownik wybiera tryb przyciskiem
    (async () => {
      const pending = await (getSsiPendingStart?.() || Promise.resolve(""));
      if (cancelled) return;
      if (pending) { setSsiStartBlocked(pending); return; }
      setSsiStarting(true);
      startSsi().finally(() => { if (!cancelled) setSsiStarting(false); });
    })();
    loadSsiFeedback?.().catch?.(() => {});
    // zapisany tryb do panelu (30.11.2026): bez tego „Paruj czytnik” otwierało się zawsze w Classic i PRZESTAWIAŁO SDK
    // z powrotem na Classic, choć czytnik był po kodzie LE - telefon widział czujnik tętna, a czytnika nie
    getSavedSsiProtocol?.().then?.((saved) => { if (!cancelled && saved) setSsiProtocol(saved); }).catch?.(() => {});
    const unsubscribeState = onSsiStateChange((state) => { if (!cancelled) setSsiState(state); });
    const barcodeSub = onSsiBarcode((event) => {
      const raw = String(event?.data ?? "").trim();
      if (!raw) return;
      // typy kodów Zebry: 0x08 UPC-A, 0x0B EAN-13 (także z dodatkiem: 0x48, 0x4B) - zero na początku jak przy kamerze
      const type = [0x08, 0x48].includes(event?.type) ? "upc_a" : [0x0b, 0x4b].includes(event?.type) ? "ean13" : "code128";
      const code = normalizeScannedCode(raw, type);
      setSsiLastCode(code);
      const delivered = enabledRef.current || bluetoothWhenPausedRef.current;
      noteSsiBarcode?.(code, event?.type, delivered, event?.scannerId); // dziennik: co przyszło, z której sesji, czy ekran przyjął
      if (!delivered) return; // formularz otwarty - kod bez odbiorcy
      onScannedRef.current?.({ data: code, type: "bluetooth", source: "ssi" });
    });
    setSsiState(getSsiState());
    return () => {
      cancelled = true;
      unsubscribeState();
      barcodeSub.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputMode, ssiAvailable]);
  // Panel czytnika Zebra bez danych klientów: zrzuty ekranu dozwolone (13.11.2026 - żeby dało się przesłać
  // komunikaty SDK do diagnostyki); po wyjściu z panelu blokada wraca
  useEffect(() => {
    if (inputMode !== "ssi" || !ssiAvailable) return undefined;
    const capture = loadScreenCapture();
    capture?.allowScreenCaptureAsync?.().catch?.(() => {});
    // przy globalnej pauzie blokady (diagnostyka) wyjście z panelu NIE włącza jej z powrotem
    return () => { if (!SCREEN_CAPTURE_PROTECTION_PAUSED) capture?.preventScreenCaptureAsync?.().catch?.(() => {}); };
  }, [inputMode, ssiAvailable]);
  // Cały dziennik skanów przez systemowe „Udostępnij” (e-mail, komunikator) - diagnostyka 500 sztuk bez przepisywania
  const shareSsiScanLog = async () => {
    try {
      const message = ssiScanLogText?.() || "";
      await Share.share({ title: "Dziennik skanów czytnika Zebra", message }, { subject: "Dziennik skanów czytnika Zebra", dialogTitle: "Wyślij dziennik skanów" });
    } catch (error) {
      // użytkownik zamknął okno udostępniania
    }
  };
  // factoryDefaults (30.11.2026): domyślnie NIE - czytnik zachowuje klucz Bluetooth telefonu, ponowne parowanie bez
  // okienka Androida; reset do ustawień fabrycznych tylko z linku w oknie parowania (gdy czytnik dalej nie łączy)
  const openSsiPairing = async (address = "", protocol = ssiProtocol, factoryDefaults = false) => {
    const saved = address || (await getSavedBtAddress());
    const png = await pairingBarcodePng({ btAddress: saved, factoryDefaults, protocol });
    const state = getSsiState();
    setSsiState(state);
    // bez działającego SDK pole adresu nic nie da - pokazujemy prawdziwy powód (zgoda na Bluetooth, błąd modułu)
    const reason = !state.started ? (state.error || "Moduł czytnika nie wystartował.") : (png ? "" : (saved ? (state.error || "Nie udało się zbudować kodu parowania - sprawdź adres Bluetooth telefonu.") : ""));
    setSsiPairing({ png, needsAddress: !png, address: saved, error: reason, protocol, factoryDefaults });
  };
  const switchSsiProtocol = (protocol) => {
    setSsiProtocol(protocol);
    openSsiPairing(ssiPairing?.address || "", protocol, Boolean(ssiPairing?.factoryDefaults));
  };
  const submitSsiAddress = async () => {
    const address = String(ssiPairing?.address || "").trim().toUpperCase();
    if (!isValidBtAddress(address)) {
      setSsiPairing((prev) => ({ ...(prev || {}), error: "Adres Bluetooth ma postać AA:BB:CC:DD:EE:FF (Ustawienia → Informacje o telefonie → Stan)." }));
      return;
    }
    await saveBtAddress(address);
    await openSsiPairing(address, ssiPairing?.protocol || ssiProtocol, Boolean(ssiPairing?.factoryDefaults));
  };
  // Ręczny start SDK po zablokowanym starcie (bezpiecznik): wybrany tryb zapisany, start od nowa
  const startSsiManually = async (protocol) => {
    setSsiStartBlocked("");
    setSsiProtocol(protocol);
    await saveSsiProtocol?.(protocol);
    setSsiStarting(true);
    try { await startSsi(protocol); } finally { setSsiStarting(false); }
    setSsiState(getSsiState());
  };
  const toggleKeepAwake = (on) => {
    setKeepAwakeOn(on);
    setKeepAwake(on);
  };
  // Pole czytnika musi mieć fokus, gdy skaner jest aktywny. 8.11.2026: dawniej fokus ustawiał się RAZ (włączenie trybu
  // albo zamknięcie formularza) - zakładka „+” jest zamontowana w tle, więc fokus padał na niewidoczny ekran i po wejściu
  // na zakładkę, odblokowaniu telefonu czy powrocie do aplikacji nikt go nie przywracał. Teraz: przy wejściu na ekran,
  // po powrocie aplikacji, po utracie fokusu i co sekundę (strażnik). Nie zabieramy fokusu innemu polu (np. „Wpisz kod”).
  // 8.11.2026 (2): „Czytnik nie słucha” po sprzedaży - aplikacja „myślała”, że pole ma fokus (isFocused), a telefon
  // już go zabrał; teraz liczy się stan z prawdziwych zdarzeń onFocus / onBlur, a w razie rozjazdu fokus od nowa.
  const focusReader = () => {
    if (inputModeRef.current !== "bluetooth" || !enabledRef.current || !activeRef.current) return;
    const input = btInputRef.current;
    if (!input || btListeningRef.current) return;
    const other = TextInput.State?.currentlyFocusedInput?.();
    if (other && other !== input) return; // pisze ktoś w innym polu - nie przeszkadzamy
    if (input.isFocused?.()) {
      // aplikacja uważa pole za aktywne, telefon nie - zdejmujemy i ustawiamy fokus od nowa
      input.blur?.();
      setTimeout(() => btInputRef.current?.focus?.(), 30);
      return;
    }
    input.focus?.();
  };
  useEffect(() => {
    if (inputMode !== "bluetooth") return undefined;
    if (!enabled || !active) {
      // ukryta zakładka / otwarty formularz: pole oddaje fokus, żeby kod nie trafił do niewidocznego ekranu
      if (!active) btInputRef.current?.blur?.();
      return undefined;
    }
    const timer = setTimeout(focusReader, 50);
    const watch = setInterval(focusReader, BT_FOCUS_WATCH_MS);
    const appState = AppState.addEventListener?.("change", (state) => {
      if (state === "active") setTimeout(focusReader, 150);
    });
    return () => {
      clearTimeout(timer);
      clearInterval(watch);
      appState?.remove?.();
    };
  }, [inputMode, enabled, active]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ekran nie gaśnie, dopóki działa tryb czytnika z włączonym „nie gaś ekranu”
  useEffect(() => {
    const keepAwake = keepAwakeModule();
    if (!keepAwake) return undefined;
    // 20.11.2026: także czytnik Zebra (SSI) - dawniej przełącznik był w panelu, ale blokada działała tylko w trybie klawiatury
    const shouldHold = (inputMode === "bluetooth" || inputMode === "ssi") && keepAwakeOn;
    if (shouldHold) {
      Promise.resolve(keepAwake.activateKeepAwakeAsync?.(KEEP_AWAKE_TAG)).catch(() => {});
    }
    return () => {
      Promise.resolve(keepAwake.deactivateKeepAwake?.(KEEP_AWAKE_TAG)).catch(() => {});
    };
  }, [inputMode, keepAwakeOn]);

  // Tryb ciągły: po potwierdzonym skanie ramka sama wraca do szukania (ekran sam pilnuje powtórek tej samej metki)
  const [rearmKey, setRearmKey] = useState(0);
  const rearmTimer = useRef(null);
  useEffect(() => () => clearTimeout(rearmTimer.current), []);
  const deliver = (result) => {
    onScannedRef.current?.(result);
    if (continuous) {
      clearTimeout(rearmTimer.current);
      rearmTimer.current = setTimeout(() => setRearmKey((key) => key + 1), CONTINUOUS_REARM_MS);
    }
  };

  const smartScan = useSmartBarcodeScan({ enabled, onConfirmed: deliver, rearmKey });

  // iPhone: expo-camera podaje listę obiektywów po uruchomieniu kamery (i po każdej zmianie) - wybieramy zwykły
  // szeroki aparat główny. Ta sama nazwa przy kolejnym zdarzeniu nie zmienia stanu, więc nie ma pętli.
  const [iosLens, setIosLens] = useState(null);
  const handleAvailableLenses = (event) => {
    const lenses = event?.lenses || event?.nativeEvent?.lenses;
    const lens = pickPrimaryLens(lenses);
    Logger.debug("Skaner iPhone: obiektywy", lenses, "-> wybrany:", lens);
    if (lens) setIosLens(lens);
  };

  // Kody z czytnika: Enter (onSubmitEditing) kończy kod; znak nowej linii w tekście też (kilka kodów naraz z pamięci czytnika)
  const deliverBluetoothCode = (raw) => {
    const code = restoreLeadingZero(cleanScannerCode(raw)); // czytnik oddaje EAN-13 z zerem na początku jako 12 cyfr
    if (!code) return;
    setBtLastCode(code);
    // formularz otwarty - kod bez odbiorcy (jak zasłonięta kamera); chyba że ekran sam kolejkuje kody na czas pytania
    if (!enabledRef.current && !bluetoothWhenPausedRef.current) return;
    onScannedRef.current?.({ data: code, type: "bluetooth" });
  };
  // Pole czytnika jest NIEKONTROLOWANE (11.11.2026, remanent z błędnymi kodami): dawniej aplikacja przy każdej cyfrze
  // odsyłała do pola jego treść (value={…}); przy szybkim skanowaniu telefon dostawał nieaktualny tekst w trakcie
  // „pisania” czytnika i cyfry potrafiły zginąć, zdublować się albo zamienić miejscami (np. czarna Teresa zapisana
  // jako niebieska z inną cyfrą kontrolną). Teraz tekst pola zna tylko telefon; aplikacja pamięta, ile znaków już
  // przetworzyła (btConsumedRef). btBuffer służy tylko do napisu „Odbieram: …”.
  //
  // 12.11.2026 (remanent 600 szt.: 10 sztuk za dużo, 10 brakuje) - kod to CAŁOŚĆ, nie zgadywanka po czasie:
  //  - koniec kodu wyznacza RAMKA od czytnika: Enter / nowa linia / tabulator / znak prefiksu (np. „*”), czyli każdy
  //    znak, który nie jest cyfrą ani literą; z taką ramką zegar nie ma nic do roboty;
  //  - bez ramki (czytnik fabrycznie bez Entera): 13 cyfr = kompletny kod po krótkiej ciszy; MNIEJ niż 13 cyfr = kod
  //    w trakcie pisania (czkawka Bluetooth) - czekamy dłużej na resztę, zamiast oddać ułamek i zgubić sztukę;
  //    26 / 39 cyfr bez przerwy (dwa skany szybciej niż cisza) = rozdzielamy na kody po 13 cyfr;
  //  - pole NIE jest czyszczone po każdym kodzie (clear() dochodził do telefonu z opóźnieniem i wymazywał pierwsze
  //    cyfry następnego kodu); czyścimy dopiero, gdy urośnie i czytnik milczy.
  const btTextRef = useRef(""); // cała treść pola (z ostatniego onChangeText)
  const btConsumedRef = useRef(0); // ile znaków z początku pola to kody już oddane
  const btIdleTimer = useRef(null);
  const btResetTimer = useRef(null);
  useEffect(() => () => { clearTimeout(btIdleTimer.current); clearTimeout(btResetTimer.current); }, []);
  const pendingBluetoothText = () => btTextRef.current.slice(btConsumedRef.current);
  // Tekst zaczynający się od już oddanych znaków to dalszy ciąg (bierzemy tylko nowe); pole puste / krótsze / inne =
  // wyczyszczone przez telefon - liczymy od zera (11.11.2026, kurtki „×2”)
  const resetBluetoothFieldIfIdle = () => {
    clearTimeout(btResetTimer.current);
    if (btTextRef.current.length < BT_FIELD_RESET_CHARS || cleanScannerCode(pendingBluetoothText())) return;
    btInputRef.current?.clear?.();
    btTextRef.current = "";
    btConsumedRef.current = 0;
  };
  const scheduleFieldReset = () => {
    clearTimeout(btResetTimer.current);
    if (btTextRef.current.length >= BT_FIELD_RESET_CHARS) btResetTimer.current = setTimeout(resetBluetoothFieldIfIdle, BT_FIELD_RESET_MS);
  };
  // Oddanie zebranego fragmentu jako kodu (po Enterze / ciszy); sklejone kody bez ramki rozdzielamy po 13 cyfr
  const deliverPendingChunk = (chunk) => {
    const code = cleanScannerCode(chunk);
    if (!code) return;
    if (/^\d+$/.test(code) && code.length > 13 && code.length % 13 === 0) {
      const parts = code.match(/\d{13}/g) || [];
      if (parts.every((part) => isValidEan13(part))) {
        parts.forEach(deliverBluetoothCode);
        return;
      }
    }
    deliverBluetoothCode(code);
  };
  const flushBluetoothBuffer = () => {
    clearTimeout(btIdleTimer.current);
    const value = pendingBluetoothText();
    btConsumedRef.current = btTextRef.current.length;
    setBtBuffer("");
    deliverPendingChunk(value);
    scheduleFieldReset();
  };
  const scheduleIdleSubmit = () => {
    clearTimeout(btIdleTimer.current);
    const pending = cleanScannerCode(pendingBluetoothText());
    if (!pending) return;
    // cyfry krótsze niż kod z metki = jeszcze w trakcie pisania; cały kod (13 cyfr) albo inny format = krótka cisza
    const wait = /^\d{1,12}$/.test(pending) ? BT_PARTIAL_WAIT_MS : BT_IDLE_SUBMIT_MS;
    btIdleTimer.current = setTimeout(flushBluetoothBuffer, wait);
  };
  const handleBluetoothText = (text) => {
    const value = String(text ?? "");
    const consumedPrefix = btTextRef.current.slice(0, btConsumedRef.current);
    if (value.length < btConsumedRef.current || !value.startsWith(consumedPrefix)) btConsumedRef.current = 0;
    btTextRef.current = value;
    const pending = pendingBluetoothText();
    // Ramka: Enter / nowa linia / tabulator / prefiks („*”, „$”…) - wszystko, co nie jest znakiem kodu, kończy kod
    const frameMatches = [...pending.matchAll(/[^0-9A-Za-z-]+/g)];
    if (frameMatches.length > 0) {
      clearTimeout(btIdleTimer.current);
      const last = frameMatches[frameMatches.length - 1];
      const framed = pending.slice(0, last.index + last[0].length);
      framed.split(/[^0-9A-Za-z-]+/).forEach(deliverPendingChunk);
      btConsumedRef.current += framed.length;
    }
    setBtBuffer(cleanScannerCode(pendingBluetoothText()));
    scheduleIdleSubmit(); // czytnik bez Entera: kod kompletny po ciszy
    scheduleFieldReset();
  };
  const handleBluetoothSubmit = () => {
    flushBluetoothBuffer();
    setTimeout(() => btInputRef.current?.focus?.(), 0);
  };

  // „Odczytaj ze zdjęcia”: zdjęcie z galerii pokazywane zamiast kamery, kod odczytany z pliku
  const [photoUri, setPhotoUri] = useState(null);
  const [photoScanning, setPhotoScanning] = useState(false);
  // Po wznowieniu skanera (zamknięty formularz) wracamy do kamery
  useEffect(() => {
    if (enabled) setPhotoUri(null);
  }, [enabled]);

  const pickPhotoAndScan = async () => {
    try {
      const permissionResult = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permissionResult.granted) {
        appAlert("Brak dostępu", "Zezwól aplikacji na dostęp do zdjęć, aby odczytać kod ze zdjęcia.");
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 });
      if (result.canceled || !result.assets?.length) return;
      const uri = result.assets[0].uri;
      if (!continuous) setPhotoUri(uri);
      setPhotoScanning(true);
      let found = await scanFromURLAsync(uri, SCAN_BARCODE_TYPES);
      if (!(found || []).some((item) => item?.data)) {
        found = await scanFromURLAsync(uri, PHOTO_FALLBACK_TYPES);
      }
      setPhotoScanning(false);
      const first = (found || []).find((item) => item?.data);
      if (!first) {
        setPhotoUri(null);
        const size = await new Promise((resolve) => Image.getSize(uri, (w, h) => resolve(`${w}×${h}`), () => resolve("?")));
        appAlert("Nie znaleziono kodu", `Na tym zdjęciu nie udało się odczytać kodu kreskowego. Spróbuj zdjęcia z bliska, ostrego, z kodem poziomo.

(zdjęcie ${size}, wykryto: 0 kodów)`);
        return;
      }
      Logger.debug("Scan from photo:", first.type, first.data);
      deliver({ data: String(normalizeScannedCode(first.data, first.type)), type: first.type });
    } catch (error) {
      setPhotoScanning(false);
      setPhotoUri(null);
      Logger.error("Scan from photo failed:", error);
      appAlert("Błąd", "Nie udało się odczytać kodu ze zdjęcia.");
    }
  };

  // „Wpisz kod”: ręczne wpisanie kodu kreskowego - dalej dokładnie jak po zeskanowaniu
  const [manualCodeVisible, setManualCodeVisible] = useState(false);
  const [manualCode, setManualCode] = useState("");
  // Walidacja na bieżąco: ok (kod w bazie, nazwa produktu) / invalid (nie pasuje) / checking / idle
  const [manualCodeCheck, setManualCodeCheck] = useState({ state: "idle", name: "" });
  const resolveNameRef = useRef(resolveName);
  resolveNameRef.current = resolveName;
  useEffect(() => {
    const code = manualCode.trim();
    if (!code) {
      setManualCodeCheck({ state: "idle", name: "" });
      return undefined;
    }
    if (!resolveNameRef.current) {
      setManualCodeCheck({ state: "ok", name: "" });
      return undefined;
    }
    let active = true;
    setManualCodeCheck((prev) => ({ ...prev, state: "checking" }));
    const timer = setTimeout(async () => {
      let name = null;
      try {
        name = await resolveNameRef.current(code);
      } catch (error) {
        name = null;
      }
      if (active) setManualCodeCheck(name ? { state: "ok", name } : { state: "invalid", name: "" });
    }, 200);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [manualCode]);

  const closeManualCode = () => {
    setManualCodeVisible(false);
    setManualCode("");
  };

  const submitManualCode = () => {
    const code = manualCode.trim();
    if (!code || manualCodeCheck.state !== "ok") return; // tylko kod z bazy kodów
    closeManualCode();
    deliver({ data: code, type: "manual" });
  };

  if (!permission) return <View style={[styles.container, style]} />;

  if (!permission.granted) {
    return (
      <View style={[styles.container, styles.permission, style]}>
        <Text style={styles.permissionText}>Potrzebujemy Twojej zgody na dostęp do kamery</Text>
        <TouchableOpacity style={[look.primaryButton, { flex: 0, paddingHorizontal: 24 }]} onPress={requestPermission}>
          <Text style={look.buttonText}>Włącz skaner kodów kreskowych</Text>
        </TouchableOpacity>
        {children}
      </View>
    );
  }

  const manualAction = { label: "Wpisz kod", icon: "keypad-outline", onPress: onManualCode || (() => setManualCodeVisible(true)), testID: "enter-code" };
  const actions = enabled ? [
    { label: "Odczytaj ze zdjęcia", icon: "images-outline", onPress: pickPhotoAndScan, disabled: photoScanning, testID: "scan-from-photo" },
    manualAction,
    ...extraActions,
    { label: "Czytnik", icon: "bluetooth", onPress: () => switchInputMode("bluetooth"), testID: "scan-mode-bluetooth" },
    ...(ssiAvailable ? [{ label: "Czytnik Zebra", icon: "barcode-outline", onPress: () => switchInputMode("ssi"), testID: "scan-mode-ssi" }] : []),
  ] : [];

  if (inputMode === "ssi" && ssiAvailable) {
    // Czytnik Zebra (SSI): bez kamery i bez ukrytego pola - kody przychodzą z SDK zdarzeniem
    const bt = btStyles();
    const scanner = ssiState.scanner;
    return (
      <View style={[styles.container, style]}>
        <View style={[bt.panel, enabled && !scanner && { backgroundColor: "#7F1D1D" }]} testID="ssi-panel">
          <Ionicons name="barcode-outline" size={56} color={bt.icon} />
          <Text style={bt.title}>Czytnik Zebra (SSI)</Text>
          <Text style={[bt.status, { color: scanner ? "#10B981" : "#EF4444" }]} testID="ssi-status">
            {scanner
              ? `● Połączony: ${scanner.name || scanner.model || "czytnik"}`
              : ssiStarting ? "● Uruchamiam…" : "● Czytnik niepołączony - naciśnij spust czytnika"}
          </Text>
          <Text style={[bt.hint, { fontSize: 11 }]} testID="ssi-protocol">Tryb: {(ssiState.protocol || ssiProtocol) === "classic" ? "Bluetooth Classic" : "Bluetooth LE"} (zmiana w oknie parowania)</Text>
          <Text style={bt.hint}>
            {enabled
              ? (scanner
                ? `${hint || "Naciśnij spust czytnika na metce. Kod przyjęty = krótki pisk, odrzucony = długi niski."}`
                : (ssiState.protocol || ssiProtocol) === "classic"
                  ? "Czytnik sam łączy się z telefonem (telefon nie może zacząć). Naciśnij spust czytnika i odczekaj do 10 s. Jeśli dalej nic - „Paruj czytnik” i zeskanuj kod z ekranu."
                  : "Telefon sam szuka czytnika. Naciśnij spust czytnika i odczekaj do 20 s. Jeśli dalej nic - „Paruj czytnik” i zeskanuj kod LE z ekranu.")
              : "Czytnik wstrzymany - zamknij formularz, żeby skanować dalej."}
          </Text>
          {!!ssiLastCode && <Text style={bt.last} testID="ssi-last">Ostatni odczyt: {ssiLastCode}</Text>}
          {/* Dziennik skanów (20.11.2026): czas z ms, kod, typ, BEZ ODBIORCY / POWTÓRKA - do szukania rozjazdów remanentu */}
          <TouchableOpacity onPress={() => setSsiLogOpen((open) => !open)} testID="ssi-scanlog-toggle" accessibilityRole="button">
            <Text style={[bt.hint, { textDecorationLine: "underline" }]}>Dziennik skanów ({(ssiState.scanLog || []).length}) {ssiLogOpen ? "▲" : "▼"}</Text>
          </TouchableOpacity>
          {ssiLogOpen && (
            <View style={{ alignSelf: "stretch", paddingHorizontal: 8 }} testID="ssi-scanlog">
              {(ssiState.scanLog || []).length === 0 && <Text style={[bt.hint, { fontSize: 11 }]}>Jeszcze nic nie przyszło z czytnika.</Text>}
              {(ssiState.scanLog || []).slice(-12).reverse().map((entry, index) => (
                <Text key={`${index}-${entry.at}-${entry.text}`} style={[bt.hint, { fontSize: 11, textAlign: "left", color: entry.kind === "warn" ? "#FCA5A5" : entry.kind === "ok" ? "#86EFAC" : bt.hint.color }]} numberOfLines={2}>
                  {entry.at} {entry.text}
                </Text>
              ))}
              <View style={{ flexDirection: "row", justifyContent: "center", gap: 18 }}>
                <TouchableOpacity onPress={() => shareSsiScanLog()} testID="ssi-scanlog-share" accessibilityRole="button">
                  <Text style={[bt.hint, { textDecorationLine: "underline" }]}>Wyślij dziennik (e-mail)</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => clearSsiScanLog?.()} testID="ssi-scanlog-clear" accessibilityRole="button">
                  <Text style={[bt.hint, { textDecorationLine: "underline" }]}>Wyczyść dziennik</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
          <View style={styles.btKeepAwakeRow}>
            <Text style={bt.keepAwakeText}>Pisk z czytnika po skanie (OK / błąd)</Text>
            <Switch value={ssiState.feedback !== false} onValueChange={(on) => setSsiFeedback?.(on).then(() => setSsiState(getSsiState()))} trackColor={{ true: bt.icon }} testID="ssi-feedback" />
          </View>
          {!!ssiStartBlocked && (
            <View style={{ alignItems: "center", gap: 8 }} testID="ssi-start-blocked">
              <Text style={[bt.hint, { color: "#FCA5A5" }]}>Poprzedni start czytnika w trybie {ssiStartBlocked === "ble" ? "Bluetooth LE" : "Bluetooth Classic"} nie zakończył się (aplikacja się zawiesiła). Wybierz tryb i uruchom ręcznie:</Text>
              <View style={styles.btActionsRow}>
                <TouchableOpacity style={bt.action} onPress={() => startSsiManually("classic")} testID="ssi-start-classic" accessibilityRole="button">
                  <Text style={bt.actionText}>Uruchom: Bluetooth Classic</Text>
                </TouchableOpacity>
                <TouchableOpacity style={bt.action} onPress={() => startSsiManually("ble")} testID="ssi-start-ble" accessibilityRole="button">
                  <Text style={bt.actionText}>Uruchom: Bluetooth LE</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}
          {!!ssiState.error && (
            // dlaczego czytnik nie działa (brak zgody na Bluetooth, moduł nie wystartował) - zamiast zgadywania
            <Text style={[bt.hint, { color: "#FCA5A5" }]} testID="ssi-error">{ssiState.error}</Text>
          )}
          {!scanner && (ssiState.availableScanners || []).length > 0 && (
            // SDK widzi sparowany czytnik, ale sesja nie powstała sama - ręczne „Połącz”
            <View style={{ alignItems: "center", gap: 6 }} testID="ssi-available">
              {(ssiState.availableScanners || []).map((item) => (
                <TouchableOpacity key={item.id} style={bt.action} onPress={() => connectSsiScanner(item.id)} accessibilityRole="button" testID={`ssi-connect-${item.id}`}>
                  <Ionicons name="link-outline" size={18} color={bt.actionText.color} />
                  <Text style={bt.actionText}>Połącz: {item.name || item.model || `czytnik ${item.id}`}{item.connectionType ? ` (${item.connectionType.replace("DCSSDK_CONNTYPE_", "")})` : ""}</Text>
                </TouchableOpacity>
              ))}
              <Text style={[bt.hint, { fontSize: 11 }]}>Sparowany, bez sesji: naciśnij spust czytnika (to on łączy się z telefonem). „Połącz” z telefonu działa tylko w trybie Bluetooth LE.</Text>
            </View>
          )}
          {!scanner && ssiState.started && (ssiState.availableScanners || []).length === 0 && !ssiState.error && (
            <Text style={bt.hint} testID="ssi-nothing-seen">SDK nie widzi żadnego czytnika. Naciśnij spust czytnika; jeśli po 10 s dalej nic - „Paruj czytnik”, zeskanuj kod i od razu potwierdź na telefonie prośbę o sparowanie Bluetooth (okienko albo pasek powiadomień), potem „Odśwież”.</Text>
          )}
          {(ssiState.log || []).length > 0 && (
            // komunikaty SDK (wyniki wywołań) - do diagnozy połączenia bez logcata
            <View style={{ alignSelf: "stretch", paddingHorizontal: 8 }} testID="ssi-log">
              {(ssiState.log || []).slice(-6).map((line, index) => (
                <Text key={`${index}-${line}`} style={[bt.hint, { fontSize: 11, textAlign: "left" }]} numberOfLines={2}>{line}</Text>
              ))}
            </View>
          )}
          <View style={styles.btActionsRow}>
            <TouchableOpacity style={bt.action} onPress={() => openSsiPairing()} testID="ssi-pair" accessibilityRole="button">
              <Ionicons name="link-outline" size={18} color={bt.actionText.color} />
              <Text style={bt.actionText}>{scanner ? "Paruj inny czytnik" : "Paruj czytnik"}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={bt.action} onPress={() => refreshSsiStatus().then(setSsiState)} testID="ssi-refresh" accessibilityRole="button">
              <Ionicons name="refresh-outline" size={18} color={bt.actionText.color} />
              <Text style={bt.actionText}>Odśwież</Text>
            </TouchableOpacity>
            <TouchableOpacity style={bt.action} onPress={() => switchInputMode("camera")} testID="scan-mode-camera" accessibilityRole="button">
              <Ionicons name="camera-outline" size={18} color={bt.actionText.color} />
              <Text style={bt.actionText}>Kamera</Text>
            </TouchableOpacity>
            <TouchableOpacity style={bt.action} onPress={() => switchInputMode("bluetooth")} testID="scan-mode-bluetooth" accessibilityRole="button">
              <Ionicons name="bluetooth" size={18} color={bt.actionText.color} />
              <Text style={bt.actionText}>Klawiatura BT</Text>
            </TouchableOpacity>
            {enabled && [manualAction, ...extraActions].map((action) => (
              <TouchableOpacity key={action.label} style={bt.action} onPress={action.onPress} disabled={action.disabled} testID={action.testID} accessibilityRole="button">
                {!!action.icon && <Ionicons name={action.icon} size={18} color={bt.actionText.color} />}
                <Text style={bt.actionText}>{action.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.btKeepAwakeRow}>
            <Text style={bt.keepAwakeText}>Nie gaś ekranu w trybie czytnika</Text>
            <Switch value={keepAwakeOn} onValueChange={toggleKeepAwake} trackColor={{ true: bt.icon }} testID="scanner-keep-awake" />
          </View>
          {children}
        </View>

        {/* Kod parowania Scan-To-Connect: czytnik skanuje go z ekranu i łączy się z telefonem */}
        <Modal visible={Boolean(ssiPairing)} transparent animationType="fade" onRequestClose={() => setSsiPairing(null)}>
          <KeyboardSafeScreen>
            <View style={look.modalOverlay}>
              <View style={look.modalContent}>
                <ModalHeader icon="link" color="#0D6EFD" title="Parowanie czytnika Zebra" subtitle="Zeskanuj czytnikiem kod z ekranu" />
                <View style={[styles.btActionsRow, { marginTop: 0, marginBottom: 8 }]}>
                  {[{ key: "classic", label: "Bluetooth Classic" }, { key: "ble", label: "Bluetooth LE" }].map((option) => (
                    <TouchableOpacity
                      key={option.key}
                      style={[bt.action, (ssiPairing?.protocol || ssiProtocol) === option.key && { backgroundColor: bt.icon, borderColor: bt.icon }]}
                      onPress={() => switchSsiProtocol(option.key)}
                      accessibilityRole="button"
                      testID={`ssi-protocol-${option.key}`}
                    >
                      <Text style={bt.actionText}>{option.label}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                {ssiPairing?.png ? (
                  <View style={{ alignItems: "center", gap: 8 }}>
                    {/* kod na całą szerokość ekranu, z białym marginesem (strefa ciszy) - inaczej czytnik go nie łapie */}
                    <View style={{ backgroundColor: "#fff", padding: 12, borderRadius: 6 }}>
                      <Image
                        source={{ uri: `data:image/png;base64,${ssiPairing.png}` }}
                        style={{ width: Math.max(280, Dimensions.get("window").width - 88), height: Math.max(90, (Dimensions.get("window").width - 88) * 0.3), backgroundColor: "#fff" }}
                        resizeMode="stretch"
                        testID="ssi-pairing-image"
                      />
                    </View>
                    <Text style={[bt.hint, { fontWeight: "700" }]}>Jasność ekranu na maksimum, czytnik 15–25 cm od ekranu, telefon poziomo jeśli kod dalej nie wchodzi.</Text>
                    <Text style={bt.hint}>
                      {(ssiPairing?.protocol || ssiProtocol) === "classic"
                        ? "Czytnik piszczy i sam łączy się z telefonem. Jeśli Android zapyta o parowanie Bluetooth (okienko albo pasek powiadomień) - potwierdź od razu. Jeśli po 10 s nic się nie dzieje - naciśnij spust czytnika. Potem w panelu „Odśwież”."
                        : "Czytnik piszczy i przeładowuje się; telefon łączy się z nim sam (bez pytania o parowanie). Potem w panelu „Odśwież” / „Połącz”."}
                    </Text>
                    {ssiPairing?.factoryDefaults ? (
                      <Text style={[bt.hint, { color: "#FCA5A5" }]} testID="ssi-factory-on">Ten kod przywraca czytnikowi ustawienia fabryczne. Po sparowaniu, jeśli Android nie pyta o parowanie, zapomnij czytnik w Bluetooth telefonu i zeskanuj kod jeszcze raz.</Text>
                    ) : (
                      // zwykły kod zachowuje klucze czytnika (KEEP_CURRENT); reset fabryczny tylko, gdy czytnik mimo wszystko nie łączy
                      <TouchableOpacity onPress={() => openSsiPairing(ssiPairing?.address || "", ssiPairing?.protocol || ssiProtocol, true)} testID="ssi-factory-reset" accessibilityRole="button">
                        <Text style={[bt.hint, { textDecorationLine: "underline" }]}>Czytnik dalej nie łączy? Pokaż kod z resetem czytnika do ustawień fabrycznych</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                ) : (
                  <View style={{ gap: 8 }}>
                    <Text style={bt.hint}>
                      Telefon nie zdradza aplikacji swojego adresu Bluetooth. Wpisz go raz (Ustawienia → Informacje o telefonie → Stan → Adres Bluetooth).
                    </Text>
                    <TextInput
                      testID="ssi-bt-address"
                      style={look.formInput}
                      value={ssiPairing?.address || ""}
                      onChangeText={(text) => setSsiPairing((prev) => ({ ...(prev || {}), address: text, error: "" }))}
                      placeholder="AA:BB:CC:DD:EE:FF"
                      placeholderTextColor={tc('muted', '#9ca3af')}
                      autoCapitalize="characters"
                      autoCorrect={false}
                      onSubmitEditing={submitSsiAddress}
                    />
                  </View>
                )}
                {!!ssiPairing?.error && <Text style={{ color: "#F87171", textAlign: "center", marginTop: 6 }}>{ssiPairing.error}</Text>}
                <View style={look.buttonRow}>
                  <TouchableOpacity style={look.neutralButton} onPress={() => setSsiPairing(null)} accessibilityRole="button">
                    <Text style={look.neutralButtonText}>Zamknij</Text>
                  </TouchableOpacity>
                  {!ssiPairing?.png && (
                    <TouchableOpacity style={look.primaryButton} onPress={submitSsiAddress} testID="ssi-bt-address-save" accessibilityRole="button">
                      <Text style={look.buttonText}>Pokaż kod</Text>
                    </TouchableOpacity>
                  )}
                </View>
              </View>
            </View>
          </KeyboardSafeScreen>
        </Modal>
      </View>
    );
  }

  if (inputMode === "bluetooth") {
    // Czytnik Bluetooth: kamera wyłączona, ukryte pole odbiera kody; dotknięcie panelu przywraca fokus
    const bt = btStyles();
    return (
      <View style={[styles.container, style]}>
        <TouchableOpacity
          activeOpacity={0.95}
          style={[bt.panel, enabled && !btListening && { backgroundColor: "#7F1D1D" }]} // czerwony z daleka = czytnik nie słucha
          onPress={() => { btInputRef.current?.blur?.(); setTimeout(() => btInputRef.current?.focus?.(), 30); }}
          testID="bluetooth-panel"
        >
          <TextInput
            ref={btInputRef}
            style={styles.btHiddenInput}
            // bez value={…} - patrz handleBluetoothText (pole niekontrolowane)
            onChangeText={handleBluetoothText}
            onSubmitEditing={handleBluetoothSubmit}
            onFocus={() => markListening(true)}
            onBlur={() => { markListening(false); setTimeout(focusReader, 300); }}
            blurOnSubmit={false}
            autoFocus
            autoCorrect={false}
            autoCapitalize="none"
            spellCheck={false}
            autoComplete="off"
            importantForAutofill="no"
            // Android: klawiatura telefonu (Gboard / Samsung) nie składa „słów” z cyfr czytnika - przy szybkim
            // wpisywaniu podpowiedzi potrafiły przestawić znaki (11.11.2026)
            keyboardType={Platform.OS === "android" ? "visible-password" : "default"}
            showSoftInputOnFocus={false}
            caretHidden
            // NIGDY editable={false}: na Androidzie to wyłącza pole i zabiera fokus (po każdej sprzedaży „Czytnik nie
            // słucha”, 8.11.2026). Gdy skaner nie przyjmuje kodów, deliverBluetoothCode je pomija.
            testID="bluetooth-scan-input"
          />
          <Ionicons name="bluetooth" size={56} color={bt.icon} />
          <Text style={bt.title}>Czytnik Bluetooth</Text>
          {enabled && (
            // stan nasłuchu widoczny od razu: zielony = czytnik trafi do aplikacji, czerwony = dotknij panelu
            <Text style={[bt.status, { color: btListening ? "#10B981" : "#EF4444" }]} testID="bluetooth-status">
              {btListening ? "● Gotowy - naciśnij spust czytnika" : "● Czytnik nie słucha - dotknij tutaj"}
            </Text>
          )}
          <Text style={bt.hint}>
            {enabled
              ? `${hint || "Naciśnij spust czytnika na metce."}`
              : "Czytnik wstrzymany - zamknij formularz, żeby skanować dalej."}
          </Text>
          {!!btBuffer && (
            // znaki z czytnika już dochodzą - widać, że czytnik „pisze” do aplikacji
            <Text style={bt.hint} testID="bluetooth-receiving">Odbieram: {btBuffer}</Text>
          )}
          {!!btLastCode && (
            <Text style={bt.last} testID="bluetooth-last">Ostatni odczyt: {btLastCode}</Text>
          )}
          <View style={styles.btActionsRow}>
            <TouchableOpacity style={bt.action} onPress={() => switchInputMode("camera")} testID="scan-mode-camera" accessibilityRole="button">
              <Ionicons name="camera-outline" size={18} color={bt.actionText.color} />
              <Text style={bt.actionText}>Kamera</Text>
            </TouchableOpacity>
            {ssiAvailable && (
              <TouchableOpacity style={bt.action} onPress={() => switchInputMode("ssi")} testID="scan-mode-ssi" accessibilityRole="button">
                <Ionicons name="barcode-outline" size={18} color={bt.actionText.color} />
                <Text style={bt.actionText}>Czytnik Zebra</Text>
              </TouchableOpacity>
            )}
            {enabled && [manualAction, ...extraActions].map((action) => (
              <TouchableOpacity key={action.label} style={bt.action} onPress={action.onPress} disabled={action.disabled} testID={action.testID} accessibilityRole="button">
                {!!action.icon && <Ionicons name={action.icon} size={18} color={bt.actionText.color} />}
                <Text style={bt.actionText}>{action.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <View style={styles.btKeepAwakeRow}>
            <Text style={bt.keepAwakeText}>Nie gaś ekranu w trybie czytnika</Text>
            <Switch value={keepAwakeOn} onValueChange={toggleKeepAwake} trackColor={{ true: bt.icon }} testID="scanner-keep-awake" />
          </View>
          {children}
        </TouchableOpacity>

        {/* Ręczne wpisanie kodu - to samo okienko co przy kamerze */}
        <Modal visible={manualCodeVisible} transparent animationType="fade" onRequestClose={closeManualCode}>
          <KeyboardSafeScreen>
            <View style={look.modalOverlay}>
              <View style={look.modalContent}>
                <ModalHeader icon="keypad" color="#0D6EFD" title="Wpisz kod kreskowy" subtitle="Kod z metki, np. 0040408300005" />
                <TextInput
                  testID="manual-code-input"
                  style={look.formInput}
                  value={manualCode}
                  onChangeText={(text) => setManualCode(text.replace(/\s+/g, ""))}
                  placeholder="Kod kreskowy"
                  placeholderTextColor={tc('muted', "#64748B")}
                  keyboardType="number-pad"
                  autoFocus
                  returnKeyType="done"
                  onSubmitEditing={submitManualCode}
                />
                <View style={look.buttonRow}>
                  <TouchableOpacity style={look.neutralButton} onPress={closeManualCode}>
                    <Text style={look.neutralButtonText}>Anuluj</Text>
                  </TouchableOpacity>
                  <TouchableOpacity testID="manual-code-submit" style={[look.primaryButton, manualCodeCheck.state !== "ok" && { opacity: 0.5 }]} onPress={submitManualCode} disabled={manualCodeCheck.state !== "ok"}>
                    <Text style={look.buttonText}>Dalej</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </View>
          </KeyboardSafeScreen>
        </Modal>
      </View>
    );
  }

  return (
    <View style={[styles.container, style]}>
      {photoUri ? (
        // zdjęcie z galerii zamiast podglądu kamery
        <Image source={{ uri: photoUri }} style={styles.camera} resizeMode="contain" testID="scan-photo" />
      ) : (
        <CameraView
          style={styles.camera}
          facing={facing}
          zoom={Platform.OS === "ios" ? IOS_SCAN_ZOOM : 0}
          // iPhone: zwykły szeroki aparat główny zamiast wirtualnego (ultraszerokiego) - patrz iosLens.js
          selectedLens={Platform.OS === "ios" && facing === "back" && iosLens ? iosLens : undefined}
          onAvailableLensesChanged={Platform.OS === "ios" && facing === "back" ? handleAvailableLenses : undefined}
          barcodeScannerSettings={{ barcodeTypes: SCAN_BARCODE_TYPES }}
          onBarcodeScanned={enabled ? smartScan.onBarcodeScanned : undefined}
        />
      )}
      {/* Ramka: kod przyjmowany tylko z jej wnętrza; obrys „leci” do znalezionego kodu.
          Pod napisem: odczyt kodu ze zdjęcia z galerii i ręczne wpisanie kodu */}
      <SmartScanOverlay
        {...smartScan.overlayProps}
        hint={photoScanning ? "Odczytuję kod ze zdjęcia…" : hint}
        actions={actions}
      />
      {children}

      {/* Ręczne wpisanie kodu kreskowego */}
      <Modal visible={manualCodeVisible} transparent animationType="fade" onRequestClose={closeManualCode}>
        <KeyboardSafeScreen>
          <View style={look.modalOverlay}>
            <View style={look.modalContent}>
              <ModalHeader icon="keypad" color="#0D6EFD" title="Wpisz kod kreskowy" subtitle="Kod z metki, np. 0040408300005" />
              <TextInput
                testID="manual-code-input"
                style={look.formInput}
                value={manualCode}
                onChangeText={(text) => setManualCode(text.replace(/\s+/g, ""))}
                placeholder="Kod kreskowy"
                placeholderTextColor={tc('muted', "#64748B")}
                keyboardType="number-pad"
                autoFocus
                returnKeyType="done"
                onSubmitEditing={submitManualCode}
              />
              {manualCodeCheck.state !== "idle" && !!resolveName && (
                <View testID="manual-code-status" style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 8 }}>
                  <Ionicons
                    name={manualCodeCheck.state === "ok" ? "checkmark-circle" : manualCodeCheck.state === "invalid" ? "close-circle" : "time-outline"}
                    size={18}
                    color={manualCodeCheck.state === "ok" ? "#10B981" : manualCodeCheck.state === "invalid" ? "#EF4444" : tc('muted', "#94A3B8")}
                  />
                  <Text style={{ flex: 1, fontSize: 14, fontWeight: "600", color: manualCodeCheck.state === "ok" ? "#10B981" : manualCodeCheck.state === "invalid" ? "#EF4444" : tc('muted', "#94A3B8") }}>
                    {manualCodeCheck.state === "ok"
                      ? manualCodeCheck.name
                      : manualCodeCheck.state === "invalid"
                        ? "Kod niepoprawny - nie pasuje do bazy kodów"
                        : "Sprawdzam kod…"}
                  </Text>
                </View>
              )}
              <View style={look.buttonRow}>
                <TouchableOpacity style={look.neutralButton} onPress={closeManualCode}>
                  <Text style={look.neutralButtonText}>Anuluj</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  testID="manual-code-submit"
                  style={[look.primaryButton, manualCodeCheck.state !== "ok" && { opacity: 0.5 }]}
                  onPress={submitManualCode}
                  disabled={manualCodeCheck.state !== "ok"}
                >
                  <Text style={look.buttonText}>Dalej</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </KeyboardSafeScreen>
      </Modal>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "black" },
  camera: { flex: 1 },
  permission: { justifyContent: "center", alignItems: "center", padding: 20 },
  permissionText: { color: "#fff", fontSize: 16, textAlign: "center", marginBottom: 20 },
  btHiddenInput: { position: "absolute", opacity: 0, height: 1, width: 1, top: 0, left: 0 },
  btActionsRow: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 10, marginTop: 12, paddingHorizontal: 12 },
  btKeepAwakeRow: { flexDirection: "row", alignItems: "center", gap: 10, marginTop: 14 },
});

// Panel czytnika w kolorach motywu aplikacji (szary: tło, karta, tekst), liczone przy każdym renderze
const btStyles = () => ({
  panel: { flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 10, backgroundColor: tc('bg', '#000') },
  title: { color: tc('text', '#fff'), fontSize: 20, fontWeight: "700" },
  hint: { color: tc('muted', '#CBD5E1'), fontSize: 14, textAlign: "center", lineHeight: 20 },
  status: { fontSize: 15, fontWeight: "700", textAlign: "center" },
  last: { color: "#10B981", fontSize: 15, fontWeight: "600", textAlign: "center", marginTop: 4 },
  action: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 999, borderWidth: 1, borderColor: tc('border', '#232533'), backgroundColor: tc('surface2', '#232533') },
  actionText: { color: tc('text', '#fff'), fontSize: 14, fontWeight: "600" },
  keepAwakeText: { color: tc('muted', '#CBD5E1'), fontSize: 13 },
  icon: tc('primary', '#0d6efd'),
});

export default ScanCamera;
