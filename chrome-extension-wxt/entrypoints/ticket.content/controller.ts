import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY, TicketWatcherSettings, BlockId } from '../../src/shared/settings';

type WatcherStatus = 'idle' | 'running' | 'unavailable';

type ChromeMessage =
  | { type: 'GET_STATUS' }
  | { type: 'START'; payload?: Partial<TicketWatcherSettings> }
  | { type: 'STOP' }
  | { type: 'SEAT_FOUND'; payload?: SeatEntry }
  | { type: 'STATUS_UPDATE'; payload?: ContentStatus }
  | { type: 'OPEN_OPTIONS_PAGE' };

interface SeatSummary {
  playSeq: string;
  block: string;
  seatGrade: string;
  seatGradeName: string;
  blockCategory: string;
  remainCnt: number;
  timestamp: number;
}

interface ContentStatus {
  status: WatcherStatus;
  autoSelectEnabled: boolean;
  blockFilters: BlockId[];
  progressPercent: number;
  message: string;
  lastSeatSummary: SeatSummary | null;
}

interface SeatEntry {
  goodsCode: string;
  placeCode: string;
  playSeq: string;
  seatGrade: string;
  seatGradeName: string;
  block: string;
  blockCategory: BlockId;
  remainCnt: number;
  seats: string[];
}

interface SeatScanContext {
  goodsCode?: string;
  placeCode?: string;
  tmgsOrNot?: string;
  playSeq?: string;
  sessionId?: string;
}

interface ContentState {
  status: WatcherStatus;
  settings: TicketWatcherSettings;
  lastMessage: string;
  lastSeatSummary: SeatSummary | null;
  lastRequestTime: number;
  requestQueue: Promise<unknown>;
  cancelRequested: boolean;
  currentAbortController: AbortController | null;
  currentRunToken: number;
  restartTimerId: number | null;
  autoSelectionInProgress: boolean;
  autoSelectionCompleted: boolean;
  notifiedSeatKeys: Set<string>;
  progressPercent: number;
}

const BLOCK_FILTERS_DEFAULT: BlockId[] = [...DEFAULT_SETTINGS.blockFilters];

const CANCELLATION_CODE = 'CANCELLED';
const CAPTCHA_SIGNATURE = "parent.CaptchaOpen('S','seat')";

const state: ContentState = {
  status: 'idle',
  settings: { ...DEFAULT_SETTINGS },
  lastMessage: '',
  lastSeatSummary: null,
  lastRequestTime: 0,
  requestQueue: Promise.resolve(),
  cancelRequested: false,
  currentAbortController: null,
  currentRunToken: 0,
  restartTimerId: null,
  autoSelectionInProgress: false,
  autoSelectionCompleted: false,
  notifiedSeatKeys: new Set(),
  progressPercent: 0,
};

interface StatusSnapshot {
  status: ContentStatus;
  settings: TicketWatcherSettings;
}

type StatusListener = (snapshot: StatusSnapshot) => void;

const statusListeners = new Set<StatusListener>();

function cloneSettings(settings: TicketWatcherSettings): TicketWatcherSettings {
  return {
    ...settings,
    blockFilters: [...settings.blockFilters],
  };
}

export function getCurrentSnapshot(): StatusSnapshot {
  return {
    status: buildStatus(),
    settings: cloneSettings(state.settings),
  };
}

function notifyStatusListeners(): void {
  const snapshot = getCurrentSnapshot();
  statusListeners.forEach((listener) => {
    try {
      listener(snapshot);
    } catch (error) {
      console.warn('[TicketRecatcher] 상태 리스너 알림 실패', error);
    }
  });
}

export function subscribeContentStatus(listener: StatusListener): () => void {
  statusListeners.add(listener);
  try {
    listener(getCurrentSnapshot());
  } catch (error) {
    console.warn('[TicketRecatcher] 상태 리스너 초기 호출 실패', error);
  }
  return () => {
    statusListeners.delete(listener);
  };
}

const BOOK_SEAT_IFRAME_SELECTORS = ['iframe#ifrmSeat', "iframe[name='ifrmSeat']", "iframe[src*='BookSeat.asp']"];
const BOOK_SEAT_DETAIL_IFRAME_SELECTORS = [
  'iframe#ifrmSeatDetail',
  "iframe[name='ifrmSeatDetail']",
  "iframe[src*='BookSeatDetail.asp']",
];

let audioContext: AudioContext | null = null;

chrome.runtime.onMessage.addListener(
  (rawMessage: unknown, _sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
    if (!rawMessage || typeof rawMessage !== 'object') return false;
    const message = rawMessage as ChromeMessage;

    switch (message.type) {
      case 'GET_STATUS': {
        sendResponse?.({ status: buildStatus() });
        return false;
      }
      case 'START': {
        void startWatching(message.payload)
          .then((statusValue) => sendResponse?.({ ok: true, status: statusValue }))
          .catch((error: unknown) =>
            sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
          );
        return true;
      }
      case 'STOP': {
        void stopWatching()
          .then((statusValue) => sendResponse?.({ ok: true, status: statusValue }))
          .catch((error: unknown) =>
            sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) })
          );
        return true;
      }
      default:
        return false;
    }
  }
);

void hydrateSettingsFromStorage().catch((error) => {
  console.warn('[TicketRecatcher] 저장된 설정을 불러오지 못했습니다.', error);
});

chrome.storage.onChanged.addListener(handleStorageChange);

export async function startWatching(options: Partial<TicketWatcherSettings> = {}): Promise<ContentStatus> {
  updateSettings(options);

  if (state.status === 'running') {
    state.lastMessage = '이미 좌석 조회가 진행 중입니다.';
    sendStatusUpdate();
    return buildStatus();
  }

  clearPendingRestart();

  state.cancelRequested = false;
  state.autoSelectionCompleted = false;
  state.autoSelectionInProgress = false;
  state.notifiedSeatKeys.clear();
  state.status = 'running';
  state.lastMessage = '좌석 조회를 시작합니다.';
  state.progressPercent = 0;
  const runToken = ++state.currentRunToken;

  sendStatusUpdate();
  scheduleSeatScan(runToken, 0);

  await persistSettings(state.settings);
  void chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => undefined);
  return buildStatus();
}

export async function stopWatching(): Promise<ContentStatus> {
  state.cancelRequested = true;
  clearPendingRestart();
  if (state.currentAbortController) {
    try {
      state.currentAbortController.abort();
    } catch (error) {
      console.warn('[TicketRecatcher] AbortController 종료 실패', error);
    }
  }
  state.autoSelectionCompleted = false;
  state.autoSelectionInProgress = false;
  state.status = 'idle';
  state.lastMessage = '좌석 조회를 중단했습니다.';
  state.progressPercent = 0;
  sendStatusUpdate();
  void chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => undefined);
  return buildStatus();
}

function updateSettings(newSettings: Partial<TicketWatcherSettings> = {}): void {
  const sanitized: TicketWatcherSettings = {
    baseDelay: Number(newSettings.baseDelay ?? state.settings.baseDelay ?? DEFAULT_SETTINGS.baseDelay),
    jitter: Number(newSettings.jitter ?? state.settings.jitter ?? DEFAULT_SETTINGS.jitter),
    autoSelect:
      typeof newSettings.autoSelect === 'boolean'
        ? newSettings.autoSelect
        : (state.settings.autoSelect ?? DEFAULT_SETTINGS.autoSelect),
    blockFilters: Array.isArray(newSettings.blockFilters)
      ? newSettings.blockFilters.filter((id): id is BlockId => BLOCK_FILTERS_DEFAULT.includes(id as BlockId))
      : Array.isArray(state.settings.blockFilters)
        ? state.settings.blockFilters.filter((id): id is BlockId => BLOCK_FILTERS_DEFAULT.includes(id as BlockId))
        : [...BLOCK_FILTERS_DEFAULT],
  };
  sanitized.baseDelay = Math.max(0, sanitized.baseDelay);
  sanitized.jitter = Math.max(0, sanitized.jitter);
  if (!sanitized.blockFilters.length) sanitized.blockFilters = [...BLOCK_FILTERS_DEFAULT];
  state.settings = sanitized;
  notifyStatusListeners();
}

function buildStatus(overrides: Partial<ContentStatus> = {}): ContentStatus {
  return {
    status: state.status,
    autoSelectEnabled: state.settings.autoSelect,
    blockFilters: [...state.settings.blockFilters],
    progressPercent: state.progressPercent,
    message: state.lastMessage,
    lastSeatSummary: state.lastSeatSummary,
    ...overrides,
  };
}

function sendStatusUpdate(): void {
  const status = buildStatus();
  notifyStatusListeners();
  void chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', payload: status }).catch(() => undefined);
}

function updateScanProgress(value: number): void {
  const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(value) ? value : 0)));
  if (clamped === state.progressPercent) return;
  state.progressPercent = clamped;
  sendStatusUpdate();
}

function scheduleSeatScan(runToken: number, delayMs: number): void {
  if (state.cancelRequested || runToken !== state.currentRunToken) return;
  clearPendingRestart();
  const exec = () => {
    void executeSeatScan(runToken).catch((error) => {
      console.error('[TicketRecatcher] 좌석 조회 실패', error);
      state.lastMessage = `좌석 조회에 실패했습니다: ${error instanceof Error ? error.message : String(error)}`;
      sendStatusUpdate();
      scheduleSeatScan(runToken, 5000);
    });
  };
  if (delayMs <= 0) exec();
  else {
    state.restartTimerId = window.setTimeout(() => {
      state.restartTimerId = null;
      exec();
    }, delayMs);
  }
}

async function executeSeatScan(runToken: number): Promise<void> {
  if (state.cancelRequested || runToken !== state.currentRunToken) return;

  updateScanProgress(0);
  state.currentAbortController = new AbortController();
  try {
    const seats = await checkSeats({
      goodsCode: getInputValue('#GoodsCode'),
      placeCode: getInputValue('#PlaceCode'),
      tmgsOrNot: getInputValue('#TmgsOrNot'),
      playSeq: getInputValue('#PlaySeq'),
      sessionId: getInputValue('#SessionId'),
    });

    if (runToken !== state.currentRunToken || state.cancelRequested) return;

    const hasRemaining = seats.some(({ remainCnt }) => remainCnt > 0);

    if (!hasRemaining) {
      state.lastMessage = '남은 좌석이 없습니다. 3초 후 다시 시도합니다.';
      updateScanProgress(100);
      sendStatusUpdate();
      scheduleSeatScan(runToken, 3000);
      return;
    }

    state.lastMessage = '잔여 좌석을 찾았습니다!';
    sendStatusUpdate();

    for (const seatEntry of seats) {
      if (state.cancelRequested || runToken !== state.currentRunToken) break;

      if (seatEntry.remainCnt > 0) {
        state.lastSeatSummary = {
          playSeq: seatEntry.playSeq,
          block: seatEntry.block,
          seatGrade: seatEntry.seatGrade,
          seatGradeName: seatEntry.seatGradeName,
          blockCategory: seatEntry.blockCategory,
          remainCnt: seatEntry.remainCnt,
          timestamp: Date.now(),
        };

        notifySeatAvailability(seatEntry);

        if (state.settings.autoSelect) {
          const autoSelected = await attemptAutoSeatSelection(seatEntry);
          if (autoSelected) {
            state.lastMessage = '좌석 자동 선택을 완료했습니다.';
            state.autoSelectionCompleted = true;
            state.status = 'idle';
            state.cancelRequested = true;
            clearPendingRestart();
            updateScanProgress(100);
            sendStatusUpdate();
            void chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => undefined);
            return;
          }
        }
      }
    }

    if (!state.cancelRequested && !state.autoSelectionCompleted) {
      updateScanProgress(100);
      scheduleSeatScan(runToken, 1500);
    }
  } catch (error) {
    if ((error as { code?: string })?.code === 'CAPTCHA') {
      state.lastMessage = '캡차가 감지되었습니다. 팝업창에서 캡차를 통과한 뒤 다시 시작해 주세요.';
      sendStatusUpdate();
      await stopWatching();
      return;
    }
    if ((error as { code?: string })?.code === CANCELLATION_CODE || state.cancelRequested) return;

    console.error('[TicketRecatcher] 좌석 조회 중 오류', error);
    state.lastMessage = `좌석 조회 중 오류: ${error instanceof Error ? error.message : '알 수 없음'}`;
    updateScanProgress(0);
    sendStatusUpdate();
    scheduleSeatScan(runToken, 5000);
  } finally {
    if (runToken === state.currentRunToken) state.currentAbortController = null;
    if (state.status !== 'running') updateScanProgress(0);
  }
}

const ensureNotCancelled = () => {
  if (state.cancelRequested) {
    const error = new Error('사용자가 조회를 취소했습니다.');
    (error as { code?: string }).code = CANCELLATION_CODE;
    throw error;
  }
};

const queueFetch = <T>(task: () => Promise<T>): Promise<T> => {
  const run = async (): Promise<T> => {
    ensureNotCancelled();
    const now = Date.now();
    const elapsed = now - state.lastRequestTime;
    const baseDelay = Math.max(0, state.settings.baseDelay - elapsed);
    const jitter = Math.random() * state.settings.jitter;
    const waitMs = baseDelay + jitter;
    if (waitMs > 0) {
      await sleep(waitMs);
      ensureNotCancelled();
    }
    state.lastRequestTime = Date.now();
    ensureNotCancelled();
    return task();
  };
  const queued = state.requestQueue.then(run, run);
  state.requestQueue = queued.catch(() => undefined);
  return queued;
};

const fetchText = async (url: string, options: RequestInit = {}): Promise<string> => {
  ensureNotCancelled();
  const mergedOptions: RequestInit = { ...options };
  if (!mergedOptions.signal && state.currentAbortController) {
    mergedOptions.signal = state.currentAbortController.signal;
  }
  let res: Response;
  try {
    res = await queueFetch(() => fetch(url, mergedOptions));
  } catch (error) {
    if ((error as { code?: string })?.code === CANCELLATION_CODE) throw error;
    if (state.cancelRequested || (error as { name?: string })?.name === 'AbortError') {
      const cancelError = new Error('사용자가 조회를 취소했습니다.');
      (cancelError as { code?: string }).code = CANCELLATION_CODE;
      throw cancelError;
    }
    throw error;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} - ${url}`);
  ensureNotCancelled();
  const buf = await res.arrayBuffer();
  const ct = res.headers.get('content-type') || '';
  const match = /charset=([^;]+)/i.exec(ct);
  let enc = (match?.[1] || '').toLowerCase();
  let tentative = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  if (!enc) {
    const metaMatch = tentative.match(/<meta[^>]+charset=["']?([\w-]+)["']?/i);
    enc = (metaMatch?.[1] || '').toLowerCase();
  }
  if (!enc) enc = 'euc-kr';
  let text: string;
  try {
    text = new TextDecoder(enc, { fatal: false }).decode(buf);
  } catch {
    text = new TextDecoder('euc-kr', { fatal: false }).decode(buf);
  }
  if ((text.match(/\uFFFD/g) || []).length > 5 && enc !== 'euc-kr') {
    text = new TextDecoder('euc-kr', { fatal: false }).decode(buf);
  }
  return text;
};

const fetchSeatsByBlock = async (blockUrl: string, meta: Partial<SeatEntry> = {}): Promise<string[]> => {
  ensureNotCancelled();
  if (state.autoSelectionCompleted) return [];
  const htmlText = await fetchText(blockUrl, {
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Cache-Control': 'no-cache',
    },
    credentials: 'include',
  });
  ensureNotCancelled();
  if (htmlText.includes(CAPTCHA_SIGNATURE)) {
    const error = new Error('캡차가 감지되었습니다.');
    (error as { code?: string; block?: string | null; playSeq?: string | null; url?: string }).code = 'CAPTCHA';
    (error as { block?: string | null }).block = meta.block ?? null;
    (error as { playSeq?: string | null }).playSeq = meta.playSeq ?? null;
    (error as { url?: string }).url = blockUrl;
    throw error;
  }
  const doc = new DOMParser().parseFromString(htmlText, 'text/html');
  return [...doc.querySelectorAll("span[name='Seats']")].map((span) => span.getAttribute('title') || '');
};

const getTextContent = (table: Element, selector: string): string =>
  table.querySelector(selector)?.textContent?.trim() ?? '';

const getFilteredSeats = async (xml: Document, context: SeatScanContext = {}): Promise<SeatEntry[]> => {
  const { tmgsOrNot = '', sessionId = '' } = context;
  const availableSeats: SeatEntry[] = [];
  const tables = [...xml.querySelectorAll('Table')];

  const totalTables = tables.length;
  if (!totalTables) {
    updateScanProgress(100);
    return availableSeats;
  }

  for (let index = 0; index < tables.length; index += 1) {
    if (state.autoSelectionCompleted) break;
    ensureNotCancelled();

    const table = tables[index];
    const goodsCode = getTextContent(table, 'GoodsCode');
    const placeCode = getTextContent(table, 'PlaceCode');
    const playSeq = getTextContent(table, 'PlaySeq');
    const seatGrade = getTextContent(table, 'SeatGrade');
    const seatGradeName =
      getTextContent(table, 'SeatGradeName') ||
      getTextContent(table, 'SeatGradeNm') ||
      getTextContent(table, 'SeatGradeNameKor') ||
      '';
    const block = getTextContent(table, 'SelfDefineBlock');

    const progress = ((index + 1) / totalTables) * 100;

    if (!goodsCode || !placeCode || !playSeq || !block || !seatGrade) {
      updateScanProgress(progress);
      continue;
    }

    const blockCategory = classifyBlock(block);
    if (!shouldIncludeBlock(blockCategory)) {
      updateScanProgress(progress);
      continue;
    }

    const params = new URLSearchParams({
      GoodsCode: goodsCode,
      PlaceCode: placeCode,
      PlaySeq: playSeq,
      SeatGrade: seatGrade,
      Block: block,
      TmgsOrNot: tmgsOrNot,
      LocOfImage: '',
      Tiki: 'N',
      UILock: 'Y',
      SessionId: sessionId ?? '',
      BizCode: 'WEBBR',
      GoodsBizCode: '',
      SeatCheckCnt: '0',
      InterlockingGoods: '',
    });

    const blockUrl = `https://poticket.interpark.com/Book/BookSeatDetail.asp?${params.toString()}`;
    let seats: string[] = [];
    try {
      seats = await fetchSeatsByBlock(blockUrl, { block, playSeq });
    } catch (error) {
      if ((error as { code?: string })?.code === 'CAPTCHA') {
        throw error;
      }
      console.warn('[TicketRecatcher] 좌석 상세 조회 실패', error);
    }

    const remainCnt = Math.max(Number(getTextContent(table, 'RemainCnt')) || seats.length || 0, 0);

    if (remainCnt > 0) {
      const entry: SeatEntry = {
        goodsCode,
        placeCode,
        playSeq,
        seatGrade,
        seatGradeName,
        block,
        blockCategory,
        remainCnt,
        seats: seats.filter(Boolean),
      };
      availableSeats.push(entry);
    }

    updateScanProgress(progress);
  }

  return availableSeats;
};

async function checkSeats(options: SeatScanContext): Promise<SeatEntry[]> {
  ensureNotCancelled();

  const url = `https://poticket.interpark.com/Book/Lib/BookInfoXml.asp?Flag=AllBlock&GoodsCode=${options.goodsCode}&PlaceCode=${options.placeCode}&Tiki=N&TmgsOrNot=${options.tmgsOrNot}&PlaySeq=${options.playSeq}&SessionId=${options.sessionId}`;
  const xmlString = await fetchText(url, {
    headers: {
      Accept: 'text/xml,application/xml,text/html;q=0.9,*/*;q=0.8',
    },
    credentials: 'include',
  });

  ensureNotCancelled();
  const parser = new DOMParser();
  const xml = parser.parseFromString(xmlString, 'text/xml');
  return getFilteredSeats(xml, options);
}

function classifyBlock(block: string): BlockId {
  if (!block) return 'other';
  const digits = String(block).match(/\d+/);
  if (!digits) return 'other';
  const number = parseInt(digits[0], 10);
  if (Number.isNaN(number)) return 'other';
  if (number < 100) return '0xx';
  if (number < 200) return '1xx';
  if (number < 300) return '2xx';
  if (number < 400) return '3xx';
  return '4xx';
}

function shouldIncludeBlock(blockCategory: BlockId): boolean {
  const filters = Array.isArray(state.settings.blockFilters) ? state.settings.blockFilters : BLOCK_FILTERS_DEFAULT;
  if (!filters.length) return true;
  return filters.includes(blockCategory);
}

function notifySeatAvailability(seatEntry: SeatEntry): void {
  const key = `${seatEntry.playSeq}-${seatEntry.block}-${seatEntry.seatGrade}-${seatEntry.blockCategory ?? 'other'}`;
  if (state.notifiedSeatKeys.has(key)) return;
  state.notifiedSeatKeys.add(key);
  if (state.notifiedSeatKeys.size > 100) {
    const firstKey = state.notifiedSeatKeys.values().next().value as string;
    state.notifiedSeatKeys.delete(firstKey);
  }
  void chrome.runtime.sendMessage({ type: 'SEAT_FOUND', payload: seatEntry }).catch(() => undefined);
  void playAlertSound();
}

async function playAlertSound(): Promise<void> {
  try {
    if (!audioContext) {
      const AudioContextCls =
        window.AudioContext ||
        (window as typeof window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioContextCls) return;
      audioContext = new AudioContextCls();
    }
    if (audioContext.state === 'suspended') {
      await audioContext.resume().catch(() => undefined);
    }
    const ctx = audioContext;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(880, now);
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.2, now + 0.05);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.6);
    osc.connect(gain).connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.6);
  } catch (error) {
    console.warn('[TicketRecatcher] 알림 사운드 재생 실패', error);
  }
}

function clearPendingRestart(): void {
  if (state.restartTimerId) {
    clearTimeout(state.restartTimerId);
    state.restartTimerId = null;
  }
}

async function hydrateSettingsFromStorage(): Promise<void> {
  try {
    const storedSettings = await fetchStoredSettings();
    if (storedSettings) updateSettings(storedSettings);
  } catch (error) {
    console.warn('[TicketRecatcher] 설정 로드 실패', error);
  }

  try {
    const stored = await chrome.storage.local.get('lastTicketWatcherStatus');
    const status = stored?.lastTicketWatcherStatus as ContentStatus | undefined;
    if (status) {
      state.status = status.status || state.status;
      state.lastMessage = status.message || state.lastMessage;
      state.lastSeatSummary = status.lastSeatSummary || state.lastSeatSummary;
      if (typeof status.progressPercent === 'number') {
        state.progressPercent = Math.max(0, Math.min(100, Math.round(status.progressPercent)));
      }
    }
  } catch (error) {
    console.warn('[TicketRecatcher] 마지막 상태 복원 실패', error);
  }
  notifyStatusListeners();
}

async function fetchStoredSettings(): Promise<Partial<TicketWatcherSettings> | undefined> {
  try {
    const syncStored = await chrome.storage.sync.get(SETTINGS_STORAGE_KEY);
    if (syncStored?.[SETTINGS_STORAGE_KEY]) return syncStored[SETTINGS_STORAGE_KEY] as TicketWatcherSettings;
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.sync 설정 조회 실패', error);
  }

  try {
    const localStored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    if (localStored?.[SETTINGS_STORAGE_KEY]) return localStored[SETTINGS_STORAGE_KEY] as TicketWatcherSettings;
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.local 설정 조회 실패', error);
  }

  return undefined;
}

function handleStorageChange(
  changes: { [key: string]: chrome.storage.StorageChange },
  areaName: 'sync' | 'local' | 'managed'
): void {
  if (areaName !== 'sync' && areaName !== 'local') return;
  const change = changes?.[SETTINGS_STORAGE_KEY];
  if (!change || typeof change.newValue === 'undefined') return;

  const incoming = sanitizeIncomingSettings(change.newValue as TicketWatcherSettings);
  if (!isSameSettings(incoming, state.settings)) {
    state.settings = incoming;
    notifyStatusListeners();
  }
}

function sanitizeIncomingSettings(next: Partial<TicketWatcherSettings>): TicketWatcherSettings {
  const sanitized: TicketWatcherSettings = {
    baseDelay: Number(next.baseDelay ?? DEFAULT_SETTINGS.baseDelay),
    jitter: Number(next.jitter ?? DEFAULT_SETTINGS.jitter),
    autoSelect: typeof next.autoSelect === 'boolean' ? next.autoSelect : DEFAULT_SETTINGS.autoSelect,
    blockFilters: Array.isArray(next.blockFilters)
      ? next.blockFilters.filter((id): id is BlockId => BLOCK_FILTERS_DEFAULT.includes(id as BlockId))
      : [...BLOCK_FILTERS_DEFAULT],
  };

  if (!sanitized.blockFilters.length) {
    sanitized.blockFilters = [...BLOCK_FILTERS_DEFAULT];
  }

  sanitized.baseDelay = Math.max(
    0,
    Number.isFinite(sanitized.baseDelay) ? sanitized.baseDelay : DEFAULT_SETTINGS.baseDelay
  );
  sanitized.jitter = Math.max(0, Number.isFinite(sanitized.jitter) ? sanitized.jitter : DEFAULT_SETTINGS.jitter);

  return sanitized;
}

function isSameSettings(a: TicketWatcherSettings, b: TicketWatcherSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function persistSettings(settings: TicketWatcherSettings): Promise<void> {
  try {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: settings });
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.local 설정 저장 실패', error);
  }

  try {
    await chrome.storage.sync.set({ [SETTINGS_STORAGE_KEY]: settings });
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.sync 설정 저장 실패', error);
  }
}

export async function setAutoSelect(value: boolean): Promise<void> {
  updateSettings({ autoSelect: value });
  await persistSettings(state.settings);
  sendStatusUpdate();
}

export function openOptionsPage(): void {
  void chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS_PAGE' }).catch(() => undefined);
}

function getInputValue(selector: string): string | undefined {
  return document.querySelector<HTMLInputElement>(selector)?.value?.trim() || undefined;
}

function findFrameWindow(selectors: string[], rootDocument: Document = document): Window | null {
  if (!rootDocument?.querySelector || !Array.isArray(selectors)) return null;
  for (const selector of selectors) {
    const iframe = rootDocument.querySelector<HTMLIFrameElement>(selector);
    if (!iframe) continue;
    try {
      if (iframe.contentWindow) return iframe.contentWindow;
    } catch (error) {
      console.warn('[TicketRecatcher] iframe window 접근 실패', error);
    }
  }
  return null;
}

function getDocumentSafely(win: Window | null): Document | null {
  if (!win) return null;
  try {
    return win.document;
  } catch (error) {
    console.warn('[TicketRecatcher] iframe 문서 접근 실패', error);
    return null;
  }
}

function postToBridge(
  frameWin: Window,
  action: string,
  payload: Record<string, unknown> = {}
): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    const reqId = Math.random().toString(36).slice(2);
    const targetOrigin = window.location.origin;
    const onMsg = (event: MessageEvent) => {
      if (event.origin !== targetOrigin) return;
      const data = event.data as { __tr__?: string; reqId?: string; ok?: boolean; error?: string };
      if (!data || data.__tr__ !== 'bridge-resp' || data.reqId !== reqId) return;
      window.removeEventListener('message', onMsg);
      resolve({ ok: Boolean(data.ok), error: data.error });
    };
    window.addEventListener('message', onMsg);
    try {
      frameWin.postMessage({ __tr__: 'bridge', action, reqId, ...payload }, targetOrigin);
    } catch (error) {
      window.removeEventListener('message', onMsg);
      resolve({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
}

function getPrimarySeatEntry(seatEntry: SeatEntry): { seatGrade: string; seatGradeName: string; block: string } | null {
  if (!seatEntry || seatEntry.remainCnt <= 0) return null;
  const seatGrade = (seatEntry.seatGrade || '').trim();
  const seatGradeName = (seatEntry.seatGradeName || seatGrade || '').trim();
  const block = (seatEntry.block || '').trim();
  if (!seatGrade || !block) return null;
  return { seatGrade, seatGradeName, block };
}

async function attemptAutoSeatSelection(seatEntry: SeatEntry): Promise<boolean> {
  if (!state.settings.autoSelect) return false;
  if (state.autoSelectionCompleted) return true;

  const normalizedSeatEntry = getPrimarySeatEntry(seatEntry);
  if (!normalizedSeatEntry) return false;

  if (state.autoSelectionInProgress) {
    console.log('[TicketRecatcher] 자동 좌석 선택이 이미 진행 중입니다.');
    return false;
  }

  const bookSeatWindow = findFrameWindow(BOOK_SEAT_IFRAME_SELECTORS);
  if (!bookSeatWindow) {
    console.log('[TicketRecatcher] BookSeat iframe을 찾지 못했습니다.');
    return false;
  }

  state.autoSelectionInProgress = true;

  try {
    const { seatGrade, seatGradeName, block } = normalizedSeatEntry;
    console.log(`[TicketRecatcher] fnBlockSeatUpdate(${seatGrade}, ${seatGradeName}, ${block}) 호출`);

    const r1 = await postToBridge(bookSeatWindow, 'fnBlockSeatUpdate', {
      seatGrade,
      seatGradeName,
      block,
    });
    if (!r1?.ok) {
      console.log('[TicketRecatcher] fnBlockSeatUpdate 브리지 호출 실패:', r1?.error || 'unknown');
      return false;
    }

    await sleep(2000);

    const bookSeatDocument = getDocumentSafely(bookSeatWindow);
    if (!bookSeatDocument) {
      console.log('[TicketRecatcher] BookSeat 문서에 접근할 수 없습니다.');
      return false;
    }

    const detailWindow = findFrameWindow(BOOK_SEAT_DETAIL_IFRAME_SELECTORS, bookSeatDocument);
    if (!detailWindow) {
      console.log('[TicketRecatcher] BookSeatDetail iframe을 찾지 못했습니다.');
      return false;
    }
    const detailDocument = getDocumentSafely(detailWindow);
    if (!detailDocument) {
      console.log('[TicketRecatcher] BookSeatDetail 문서에 접근할 수 없습니다.');
      return false;
    }

    const targetSeatSpan = detailDocument.querySelector<HTMLSpanElement>("span[name='Seats']");
    if (!targetSeatSpan) {
      console.log('[TicketRecatcher] 자동으로 클릭할 좌석 span을 찾지 못했습니다.');
      return false;
    }

    const seatClicked = triggerSeatSpanOnclick(targetSeatSpan);
    if (!seatClicked) {
      console.log('[TicketRecatcher] 좌석 span 클릭을 완료하지 못했습니다.');
      return false;
    }

    await sleep(100);

    const r2 = await postToBridge(bookSeatWindow, 'fnSelect');
    if (r2?.ok) {
      console.log('[TicketRecatcher] fnSelect() 호출을 완료했습니다.');
      state.autoSelectionCompleted = true;
      return true;
    }
    console.log('[TicketRecatcher] fnSelect 브리지 호출 실패:', r2?.error || 'unknown');
    return false;
  } catch (error) {
    console.error('[TicketRecatcher] 좌석 자동 선택 중 오류 발생', error);
    return false;
  } finally {
    state.autoSelectionInProgress = false;
  }
}

function triggerSeatSpanOnclick(seatSpan: HTMLSpanElement): boolean {
  if (!seatSpan) return false;
  if (typeof (seatSpan as unknown as { onclick?: () => void }).onclick === 'function') {
    (seatSpan as unknown as { onclick?: () => void }).onclick?.call(seatSpan);
    return true;
  }
  if (typeof seatSpan.click === 'function') {
    seatSpan.click();
    return true;
  }
  try {
    seatSpan.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    return true;
  } catch (error) {
    console.warn('[TicketRecatcher] 좌석 span 클릭 이벤트 전송 실패', error);
  }
  return false;
}

export function formatDelaySummary(settings: TicketWatcherSettings): string {
  const delay = Math.max(0, Math.round(settings.baseDelay ?? DEFAULT_SETTINGS.baseDelay));
  const jitter = Math.max(0, Math.round(settings.jitter ?? DEFAULT_SETTINGS.jitter));
  return `요청 간격: ${delay}ms ± ${jitter}ms`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
