(() => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const BLOCK_FILTERS_DEFAULT = ['0xx', '1xx', '2xx', '3xx', '4xx', 'other'];
  const defaultSettings = {
    baseDelay: 300,
    jitter: 1500,
    autoSelect: true,
    blockFilters: [...BLOCK_FILTERS_DEFAULT],
  };
  const SETTINGS_STORAGE_KEY = 'ticketWatcherSettings';

  const CANCELLATION_CODE = 'CANCELLED';
  const CAPTCHA_SIGNATURE = "parent.CaptchaOpen('S','seat')";

  const state = {
    status: 'idle',
    settings: { ...defaultSettings },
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

  const floatingUi = createFloatingUi();

  const BOOK_SEAT_IFRAME_SELECTORS = ['iframe#ifrmSeat', "iframe[name='ifrmSeat']", "iframe[src*='BookSeat.asp']"];

  const BOOK_SEAT_DETAIL_IFRAME_SELECTORS = [
    'iframe#ifrmSeatDetail',
    "iframe[name='ifrmSeatDetail']",
    "iframe[src*='BookSeatDetail.asp']",
  ];

  const classifyBlock = (block) => {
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
  };

  const shouldIncludeBlock = (blockCategory) => {
    const filters = Array.isArray(state.settings.blockFilters) ? state.settings.blockFilters : BLOCK_FILTERS_DEFAULT;
    if (!filters.length) return true;
    return filters.includes(blockCategory);
  };

  let audioContext = null;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') return false;

    switch (message.type) {
      case 'GET_STATUS': {
        sendResponse({ status: buildStatus() });
        return false;
      }
      case 'START': {
        startWatching(message.payload)
          .then((status) => sendResponse({ ok: true, status }))
          .catch((error) => sendResponse({ ok: false, error: error.message }));
        return true;
      }
      case 'STOP': {
        stopWatching()
          .then((status) => sendResponse({ ok: true, status }))
          .catch((error) => sendResponse({ ok: false, error: error.message }));
        return true;
      }
      default:
        return false;
    }
  });

  hydrateSettingsFromStorage().catch((error) => {
    console.warn('[TicketRecatcher] 저장된 설정을 불러오지 못했습니다.', error);
  });

  chrome.storage.onChanged.addListener(handleStorageChange);

  async function startWatching(options = {}) {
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
    chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => {});
    return buildStatus();
  }

  async function stopWatching() {
    state.cancelRequested = true;
    clearPendingRestart();
    if (state.currentAbortController) {
      try {
        state.currentAbortController.abort();
      } catch {}
    }
    state.autoSelectionCompleted = false;
    state.autoSelectionInProgress = false;
    state.status = 'idle';
    state.lastMessage = '좌석 조회를 중단했습니다.';
    state.progressPercent = 0;
    sendStatusUpdate();
    chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => {});
    return buildStatus();
  }

  function updateSettings(newSettings = {}) {
    const sanitized = {
      baseDelay: Number(newSettings.baseDelay ?? state.settings.baseDelay ?? defaultSettings.baseDelay),
      jitter: Number(newSettings.jitter ?? state.settings.jitter ?? defaultSettings.jitter),
      autoSelect:
        typeof newSettings.autoSelect === 'boolean'
          ? newSettings.autoSelect
          : state.settings.autoSelect ?? defaultSettings.autoSelect,
      blockFilters: Array.isArray(newSettings.blockFilters)
        ? newSettings.blockFilters.filter((id) => BLOCK_FILTERS_DEFAULT.includes(id))
        : Array.isArray(state.settings.blockFilters)
        ? state.settings.blockFilters.filter((id) => BLOCK_FILTERS_DEFAULT.includes(id))
        : [...BLOCK_FILTERS_DEFAULT],
    };
    sanitized.baseDelay = Math.max(0, sanitized.baseDelay);
    sanitized.jitter = Math.max(0, sanitized.jitter);
    if (!sanitized.blockFilters.length) sanitized.blockFilters = [...BLOCK_FILTERS_DEFAULT];
    state.settings = sanitized;
    if (floatingUi) floatingUi.syncSettings(state.settings);
  }

  function buildStatus(overrides = {}) {
    return {
      status: state.status,
      autoSelectEnabled: state.settings.autoSelect,
      blockFilters: state.settings.blockFilters,
      progressPercent: state.progressPercent,
      message: state.lastMessage,
      lastSeatSummary: state.lastSeatSummary,
      ...overrides,
    };
  }

  function sendStatusUpdate() {
    const status = buildStatus();
    if (floatingUi) floatingUi.render(status, state.settings);
    chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', payload: status }).catch(() => {});
  }

  function updateScanProgress(value) {
    const clamped = Math.max(0, Math.min(100, Math.round(Number.isFinite(value) ? value : 0)));
    if (clamped === state.progressPercent) return;
    state.progressPercent = clamped;
    sendStatusUpdate();
  }

  function scheduleSeatScan(runToken, delayMs) {
    if (state.cancelRequested || runToken !== state.currentRunToken) return;
    clearPendingRestart();
    const exec = () => {
      executeSeatScan(runToken).catch((error) => {
        console.error('[TicketRecatcher] 좌석 조회 실패', error);
        state.lastMessage = `좌석 조회에 실패했습니다: ${error.message}`;
        sendStatusUpdate();
        scheduleSeatScan(runToken, 5000);
      });
    };
    if (delayMs <= 0) exec();
    else
      state.restartTimerId = setTimeout(() => {
        state.restartTimerId = null;
        exec();
      }, delayMs);
  }

  async function executeSeatScan(runToken) {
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
              chrome.storage.local.set({ lastTicketWatcherStatus: buildStatus() }).catch(() => {});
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
      if (error?.code === 'CAPTCHA') {
        state.lastMessage = '캡차가 감지되었습니다. 팝업창에서 캡차를 통과한 뒤 다시 시작해 주세요.';
        sendStatusUpdate();
        await stopWatching();
        return;
      }
      if (error?.code === CANCELLATION_CODE || state.cancelRequested) return;

      console.error('[TicketRecatcher] 좌석 조회 중 오류', error);
      state.lastMessage = `좌석 조회 중 오류: ${error.message || '알 수 없음'}`;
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
      error.code = CANCELLATION_CODE;
      throw error;
    }
  };

  const queueFetch = (task) => {
    const run = async () => {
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
    state.requestQueue = queued.catch(() => {});
    return queued;
  };

  const fetchText = async (url, options = {}) => {
    ensureNotCancelled();
    const mergedOptions = { ...options };
    if (!mergedOptions.signal && state.currentAbortController) {
      mergedOptions.signal = state.currentAbortController.signal;
    }
    let res;
    try {
      res = await queueFetch(() => fetch(url, mergedOptions));
    } catch (error) {
      if (error?.code === CANCELLATION_CODE) throw error;
      if (state.cancelRequested || error?.name === 'AbortError') {
        const cancelError = new Error('사용자가 조회를 취소했습니다.');
        cancelError.code = CANCELLATION_CODE;
        throw cancelError;
      }
      throw error;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} - ${url}`);
    ensureNotCancelled();
    const buf = await res.arrayBuffer();
    const ct = res.headers.get('content-type') || '';
    const m = /charset=([^;]+)/i.exec(ct);
    let enc = (m?.[1] || '').toLowerCase();
    let tentative = new TextDecoder('utf-8', { fatal: false }).decode(buf);
    if (!enc) {
      const mm = tentative.match(/<meta[^>]+charset=["']?([\w-]+)["']?/i);
      enc = (mm?.[1] || '').toLowerCase();
    }
    if (!enc) enc = 'euc-kr';
    let text;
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

  const fetchSeatsByBlock = async (blockUrl, meta = {}) => {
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
      error.code = 'CAPTCHA';
      error.block = meta.block ?? null;
      error.playSeq = meta.playSeq ?? null;
      error.url = blockUrl;
      throw error;
    }
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    return [...doc.querySelectorAll("span[name='Seats']")].map((span) => span.getAttribute('title') || '');
  };

  const getTextContent = (table, selector) => table.querySelector(selector)?.textContent ?? '';

  const getFilteredSeats = async (xml, context = {}) => {
    const { tmgsOrNot = '', sessionId = '' } = context;
    const availableSeats = [];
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
      const seatGrade = getTextContent(table, 'SeatGrade').trim();
      const seatGradeName = (
        getTextContent(table, 'SeatGradeName') ||
        getTextContent(table, 'SeatGradeNm') ||
        getTextContent(table, 'SeatGradeNameKor') ||
        ''
      ).trim();
      const block = getTextContent(table, 'SelfDefineBlock').trim();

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

      let seats;
      try {
        seats = await fetchSeatsByBlock(blockUrl, { block, playSeq });
      } catch (error) {
        updateScanProgress(progress);
        throw error;
      }

      if (!Array.isArray(seats)) {
        updateScanProgress(progress);
        continue;
      }

      const seatEntry = {
        playSeq,
        block,
        seatGrade,
        seatGradeName,
        blockCategory,
        remainCnt: seats.length,
        seats,
      };
      availableSeats.push(seatEntry);

      if (seatEntry.remainCnt > 0) {
        logSeatEntry(seatEntry);
      }

      updateScanProgress(progress);
    }

    return availableSeats;
  };

  const checkSeats = async ({
    goodsCode = '25013011',
    placeCode = '25001163',
    tmgsOrNot = 'D2003',
    playSeq = '001',
    sessionId,
  } = {}) => {
    ensureNotCancelled();
    const url = `https://poticket.interpark.com/Book/Lib/BookInfoXml.asp?Flag=AllBlock&GoodsCode=${goodsCode}&PlaceCode=${placeCode}&Tiki=N&TmgsOrNot=${tmgsOrNot}&PlaySeq=${playSeq}&SessionId=${
      sessionId ?? ''
    }`;

    const xmlText = await fetchText(url, {
      headers: { Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8' },
      credentials: 'include',
    });

    ensureNotCancelled();

    const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
    return await getFilteredSeats(xml, { tmgsOrNot, sessionId });
  };

  const formatSeatDay = (playSeq) => {
    if (playSeq === '001') return '1회차';
    if (playSeq === '002') return '2회차';
    return playSeq || '알 수 없는 회차';
  };

  const formatSeatLabel = ({ block, blockCategory, seatGradeName, seatGrade }) => {
    const blockLabel = block || '구역 정보 없음';
    const categoryLabel = blockCategory ? ` (${blockCategory.toUpperCase()})` : '';
    const gradeLabel = seatGradeName || seatGrade || '';
    return gradeLabel ? `${blockLabel}${categoryLabel} / ${gradeLabel}` : `${blockLabel}${categoryLabel}`;
  };

  function logSeatEntry(seat) {
    const day = formatSeatDay(seat.playSeq);
    const label = formatSeatLabel(seat);
    console.log(`🎫 ${day} / ${label} / ${seat.remainCnt}석 남음`);
    console.log(seat.seats);
  }

  function getInputValue(selector) {
    return document.querySelector(selector)?.value?.trim() || undefined;
  }

  const findFrameWindow = (selectors, rootDocument = document) => {
    if (!rootDocument?.querySelector || !Array.isArray(selectors)) return null;
    for (const selector of selectors) {
      const iframe = rootDocument.querySelector(selector);
      if (!iframe) continue;
      try {
        if (iframe.contentWindow) return iframe.contentWindow;
      } catch {
        // cross-origin ignore
      }
    }
    return null;
  };

  const getDocumentSafely = (win) => {
    if (!win) return null;
    try {
      return win.document;
    } catch (error) {
      console.warn('[TicketRecatcher] iframe 문서 접근 실패', error);
      return null;
    }
  };

  // ====== 브리지 통신 유틸 (content.js → inpage-bridge.js) ======
  function postToBridge(frameWin, action, payload = {}) {
    return new Promise((resolve) => {
      const reqId = Math.random().toString(36).slice(2);
      const targetOrigin = location.origin;
      const onMsg = (e) => {
        if (e.origin !== targetOrigin) return;
        const d = e.data;
        if (!d || d.__tr__ !== 'bridge-resp' || d.reqId !== reqId) return;
        window.removeEventListener('message', onMsg);
        resolve(d);
      };
      window.addEventListener('message', onMsg);
      try {
        frameWin.postMessage({ __tr__: 'bridge', action, reqId, ...payload }, targetOrigin);
      } catch (err) {
        window.removeEventListener('message', onMsg);
        resolve({ ok: false, error: String(err?.message || err) });
      }
    });
  }
  // ============================================================

  const getPrimarySeatEntry = (seatEntry) => {
    if (!seatEntry || seatEntry.remainCnt <= 0) return null;
    const seatGrade = (seatEntry.seatGrade || '').trim();
    const seatGradeName = (seatEntry.seatGradeName || seatGrade || '').trim();
    const block = (seatEntry.block || '').trim();
    if (!seatGrade || !block) return null;
    return { seatGrade, seatGradeName, block };
  };

  async function attemptAutoSeatSelection(seatEntry) {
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

      // 메인 월드 브리지에게 위임 호출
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

      const targetSeatSpan = detailDocument.querySelector("span[name='Seats']");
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

  const triggerSeatSpanOnclick = (seatSpan) => {
    if (!seatSpan) return false;
    if (typeof seatSpan.onclick === 'function') {
      seatSpan.onclick.call(seatSpan);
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
  };

  function notifySeatAvailability(seatEntry) {
    const key = `${seatEntry.playSeq}-${seatEntry.block}-${seatEntry.seatGrade}-${seatEntry.blockCategory ?? 'other'}`;
    if (state.notifiedSeatKeys.has(key)) return;
    state.notifiedSeatKeys.add(key);
    if (state.notifiedSeatKeys.size > 100) {
      const firstKey = state.notifiedSeatKeys.values().next().value;
      state.notifiedSeatKeys.delete(firstKey);
    }
    chrome.runtime.sendMessage({ type: 'SEAT_FOUND', payload: seatEntry }).catch(() => {});
    playAlertSound();
  }

  async function playAlertSound() {
    try {
      if (!audioContext) {
        const AudioContextCls = window.AudioContext || window.webkitAudioContext;
        if (!AudioContextCls) return;
        audioContext = new AudioContextCls();
      }
      if (audioContext.state === 'suspended') {
        await audioContext.resume().catch(() => {});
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

  function clearPendingRestart() {
    if (state.restartTimerId) {
      clearTimeout(state.restartTimerId);
      state.restartTimerId = null;
    }
  }

  async function hydrateSettingsFromStorage() {
    try {
      const storedSettings = await fetchStoredSettings();
      if (storedSettings) updateSettings(storedSettings);
    } catch (error) {
      console.warn('[TicketRecatcher] 설정 로드 실패', error);
    }

    try {
      const stored = await chrome.storage.local.get('lastTicketWatcherStatus');
      const status = stored?.lastTicketWatcherStatus;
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

    if (floatingUi) {
      floatingUi.syncSettings(state.settings);
      floatingUi.render(buildStatus(), state.settings);
    }
  }

  async function fetchStoredSettings() {
    try {
      const syncStored = await chrome.storage.sync.get(SETTINGS_STORAGE_KEY);
      if (syncStored?.[SETTINGS_STORAGE_KEY]) return syncStored[SETTINGS_STORAGE_KEY];
    } catch (error) {
      console.warn('[TicketRecatcher] chrome.storage.sync 접근 실패', error);
    }
    try {
      const localStored = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
      if (localStored?.[SETTINGS_STORAGE_KEY]) return localStored[SETTINGS_STORAGE_KEY];
    } catch (error) {
      console.warn('[TicketRecatcher] chrome.storage.local 접근 실패', error);
    }
    return null;
  }

  async function persistSettings(settings) {
    const payload = { [SETTINGS_STORAGE_KEY]: { ...settings } };
    try {
      await chrome.storage.sync.set(payload);
    } catch {}
    try {
      await chrome.storage.local.set(payload);
    } catch {}
  }

  function handleStorageChange(changes, areaName) {
    if (areaName !== 'sync' && areaName !== 'local') return;
    const change = changes?.[SETTINGS_STORAGE_KEY];
    if (change && typeof change.newValue !== 'undefined') {
      updateSettings(change.newValue);
      if (state.status === 'running') {
        state.lastMessage = state.lastMessage || '설정이 동기화되었습니다.';
        sendStatusUpdate();
      } else if (floatingUi) {
        floatingUi.render(buildStatus(), state.settings);
      }
    }
  }

  async function handleFloatingToggle() {
    if (state.status === 'running') {
      if (floatingUi) floatingUi.setBusy(true);
      try {
        await stopWatching();
      } catch (e) {
        console.warn(e);
      } finally {
        if (floatingUi) floatingUi.setBusy(false);
      }
      return;
    }
    if (floatingUi) floatingUi.setBusy(true);
    try {
      const stored = await fetchStoredSettings();
      const selectedSettings = stored || state.settings;
      await startWatching(selectedSettings);
    } catch (error) {
      console.warn('[TicketRecatcher] 플로팅 UI 시작 실패', error);
      state.status = 'idle';
      state.lastMessage = error?.message || '좌석 조회를 시작하지 못했습니다.';
      sendStatusUpdate();
    } finally {
      if (floatingUi) floatingUi.setBusy(false);
    }
  }

  async function handleFloatingAutoSelectChange(event) {
    const checked = Boolean(event?.target?.checked);
    updateSettings({ autoSelect: checked });
    await persistSettings(state.settings);
    if (state.status === 'running') {
      state.lastMessage = checked ? '자동 선택을 켰습니다.' : '자동 선택을 껐습니다.';
      sendStatusUpdate();
    } else if (floatingUi) {
      floatingUi.render(buildStatus(), state.settings);
    }
  }

  function openOptionsFromFloating() {
    chrome.runtime.sendMessage({ type: 'OPEN_OPTIONS_PAGE' }).catch((error) => {
      console.warn('[TicketRecatcher] 옵션 페이지를 열 수 없습니다.', error);
    });
  }

  function createFloatingUi() {
    if (typeof document === 'undefined') return null;
    if (!document.body) return null;

    const existing = document.getElementById('ticket-recatcher-floating');
    if (existing) existing.remove();

    const styleId = 'ticket-recatcher-floating-style';
    if (!document.getElementById(styleId)) {
      const style = document.createElement('style');
      style.id = styleId;
      style.textContent = `
        .ticket-recatcher-floating{position:fixed;bottom:24px;right:24px;width:280px;padding:16px 18px;border-radius:18px;background:rgba(15,23,42,.94);color:#f8fafc;font-family:'Pretendard','Noto Sans KR',system-ui,-apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 20px 48px rgba(15,23,42,.45);z-index:2147483646;backdrop-filter:blur(14px)}
        .ticket-recatcher-floating *{font-family:inherit;color:inherit}
        .ticket-recatcher-floating .tr-floating-header{display:flex;align-items:center;justify-content:space-between}
        .ticket-recatcher-floating .tr-floating-title{font-weight:600;font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:#cbd5f5}
        .ticket-recatcher-floating .tr-floating-actions{display:flex;gap:6px}
        .ticket-recatcher-floating button{font-size:12px}
        .ticket-recatcher-floating .tr-floating-icon{background:rgba(255,255,255,.08);border:none;color:#cbd5f5;border-radius:8px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;cursor:pointer}
        .ticket-recatcher-floating .tr-floating-body{margin-top:14px;display:flex;flex-direction:column;gap:12px}
        .ticket-recatcher-floating .tr-floating-status{font-size:15px;font-weight:600}
        .ticket-recatcher-floating .tr-floating-message{font-size:12px;line-height:1.5;color:#cbd5f5}
        .ticket-recatcher-floating .tr-floating-toggle{border:none;border-radius:12px;padding:10px 14px;background:linear-gradient(120deg,#2563eb,#4f46e5);color:#fff;font-size:13px;font-weight:600;cursor:pointer;transition:transform 140ms ease,box-shadow 140ms ease;box-shadow:0 12px 24px rgba(37,99,235,.35)}
        .ticket-recatcher-floating .tr-floating-toggle[data-state='running']{background:linear-gradient(120deg,#ef4444,#f97316);box-shadow:0 12px 24px rgba(239,68,68,.35)}
        .ticket-recatcher-floating[data-busy='true'] .tr-floating-toggle{opacity:.7;cursor:wait;box-shadow:none}
        .ticket-recatcher-floating .tr-floating-autoselect{display:flex;align-items:center;gap:8px;font-size:12px;color:#cbd5f5}
        .ticket-recatcher-floating.is-collapsed .tr-floating-body{display:none}
        .ticket-recatcher-floating.is-collapsed{width:auto;padding:10px 12px}
        .ticket-recatcher-floating.is-collapsed .tr-floating-title{letter-spacing:.08em}
      `;
      document.head.appendChild(style);
    }

    const root = document.createElement('div');
    root.id = 'ticket-recatcher-floating';
    root.className = 'ticket-recatcher-floating';
    root.innerHTML = `
      <div class="tr-floating-header">
        <span class="tr-floating-title">Ticket Recatcher</span>
        <div class="tr-floating-actions">
          <button type="button" class="tr-floating-icon" data-role="open-options" title="설정 열기">⚙️</button>
          <button type="button" class="tr-floating-icon" data-role="collapse" title="접기" aria-expanded="true">v</button>
        </div>
      </div>
      <div class="tr-floating-body">
        <div class="tr-floating-status" data-role="status-title">대기 중</div>
        <div class="tr-floating-message" data-role="status-message">준비되었습니다.</div>
        <button type="button" class="tr-floating-toggle" data-role="toggle">좌석 조회 시작</button>
        <label class="tr-floating-autoselect">
          <input type="checkbox" data-role="autoselect" />
          자동 선택
        </label>
      </div>
    `;
    document.body.appendChild(root);

    const toggleButton = root.querySelector('[data-role="toggle"]');
    const statusTitle = root.querySelector('[data-role="status-title"]');
    const statusMessage = root.querySelector('[data-role="status-message"]');
    const autoSelectToggle = root.querySelector('[data-role="autoselect"]');
    const optionsButton = root.querySelector('[data-role="open-options"]');
    const collapseButton = root.querySelector('[data-role="collapse"]');

    toggleButton.addEventListener('click', handleFloatingToggle);
    autoSelectToggle.addEventListener('change', handleFloatingAutoSelectChange);
    optionsButton.addEventListener('click', openOptionsFromFloating);
    collapseButton.addEventListener('click', () => {
      root.classList.toggle('is-collapsed');
      const expanded = !root.classList.contains('is-collapsed');
      collapseButton.setAttribute('aria-expanded', String(expanded));
      collapseButton.textContent = expanded ? 'v' : '^';
    });

    return {
      render(status, settings) {
        if (!statusTitle || !statusMessage || !toggleButton) return;
        const stateName = status?.status || 'idle';
        statusTitle.textContent = statusTitleFromState(stateName);
        statusMessage.textContent = formatStatusMessage(status, settings);
        toggleButton.dataset.state = stateName;
        toggleButton.textContent = stateName === 'running' ? '중단' : '좌석 조회 시작';
      },
      syncSettings(settings) {
        if (autoSelectToggle) {
          autoSelectToggle.checked = Boolean(settings?.autoSelect);
        }
        if (statusMessage) {
          statusMessage.dataset.delaySummary = formatDelaySummary(settings);
        }
      },
      setBusy(isBusy) {
        root.dataset.busy = isBusy ? 'true' : 'false';
        toggleButton.disabled = Boolean(isBusy);
      },
    };
  }

  function statusTitleFromState(state) {
    switch (state) {
      case 'running':
        return '좌석 조회 중';
      case 'unavailable':
        return '탭 미지원';
      case 'idle':
      default:
        return '대기 중';
    }
  }

  function formatStatusMessage(status, settings) {
    if (status?.message) return status.message;
    return formatDelaySummary(settings);
  }

  function formatDelaySummary(settings = {}) {
    const base = Number(settings?.baseDelay ?? defaultSettings.baseDelay);
    const jitter = Number(settings?.jitter ?? defaultSettings.jitter);
    const auto = Boolean(settings?.autoSelect);
    return `지연 ${base}ms ± ${jitter}ms · 자동 선택 ${auto ? 'ON' : 'OFF'}`;
  }

  console.info('[TicketRecatcher] 컨텐츠 스크립트가 로드되었습니다.');
})();
