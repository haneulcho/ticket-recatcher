const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REQUEST_BASE_DELAY_MS = 300;
const REQUEST_JITTER_MS = 1500;
const BLOCK_CACHE_TTL_MS = 3 * 60 * 1000;

let lastRequestTime = 0;
let requestQueue = Promise.resolve();
let cancelRequested = false;
let currentAbortController = null;
let currentRunToken = 0;
let pendingRestartTimerId = null;

const blockCacheStore = new Map();
const completedBlockStore = new Map();
const CANCELLATION_CODE = 'CANCELLED';

let autoSeatSelectionEnabled = false;
let autoSeatSelectionInProgress = false;
let autoSeatSelectionCompleted = false;

const BOOK_SEAT_IFRAME_SELECTORS = ['iframe#ifrmSeat', "iframe[name='ifrmSeat']", "iframe[src*='BookSeat.asp']"];

const BOOK_SEAT_DETAIL_IFRAME_SELECTORS = [
  'iframe#ifrmSeatDetail',
  "iframe[name='ifrmSeatDetail']",
  "iframe[src*='BookSeatDetail.asp']",
];

const findFrameWindow = (selectors, rootDocument = document) => {
  if (!rootDocument?.querySelector || !Array.isArray(selectors)) {
    return null;
  }

  for (const selector of selectors) {
    const iframe = rootDocument.querySelector(selector);
    if (!iframe) continue;
    try {
      if (iframe.contentWindow) {
        return iframe.contentWindow;
      }
    } catch {
      // 접근이 막힌 경우 이후 단계에서 처리합니다.
    }
  }

  return null;
};

const getDocumentSafely = (win) => {
  if (!win) return null;
  try {
    return win.document;
  } catch (error) {
    console.warn('[자동선택] iframe 문서에 접근할 수 없습니다.', error);
    return null;
  }
};

function 자동선택토글(forceValue) {
  if (typeof forceValue === 'boolean') {
    autoSeatSelectionEnabled = forceValue;
  } else {
    autoSeatSelectionEnabled = !autoSeatSelectionEnabled;
  }

  console.log(`자동 좌석 선택이 ${autoSeatSelectionEnabled ? '활성화' : '비활성화'}되었습니다.`);
  return autoSeatSelectionEnabled;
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
    console.warn('[자동선택] 좌석 span 클릭 이벤트 전송에 실패했습니다.', error);
  }

  return false;
};

async function attemptAutoSeatSelection(block) {
  if (!autoSeatSelectionEnabled) return false;
  if (autoSeatSelectionCompleted) return true;

  if (autoSeatSelectionInProgress) {
    console.log('[자동선택] 자동 좌석 선택이 이미 진행 중입니다.');
    return false;
  }

  const bookSeatWindow = findFrameWindow(BOOK_SEAT_IFRAME_SELECTORS);
  if (!bookSeatWindow) {
    console.log('[자동선택] BookSeat iframe을 찾지 못했습니다.');
    return false;
  }

  if (typeof bookSeatWindow.fnBlockSeatUpdate !== 'function') {
    console.log('[자동선택] fnBlockSeatUpdate 함수를 찾지 못했습니다.');
    return false;
  }

  autoSeatSelectionInProgress = true;

  try {
    console.log(`[자동선택] fnBlockSeatUpdate 호출을 시도합니다.`);
    bookSeatWindow.fnBlockSeatUpdate('', '', block);

    await sleep(1000);

    const bookSeatDocument = getDocumentSafely(bookSeatWindow);
    if (!bookSeatDocument) {
      console.log('[자동선택] BookSeat 문서에 접근할 수 없습니다.');
      return false;
    }

    const detailWindow = findFrameWindow(BOOK_SEAT_DETAIL_IFRAME_SELECTORS, bookSeatDocument);
    if (!detailWindow) {
      console.log('[자동선택] BookSeatDetail iframe을 찾지 못했습니다.');
      return false;
    }

    const detailDocument = getDocumentSafely(detailWindow);
    if (!detailDocument) {
      console.log('[자동선택] BookSeatDetail 문서에 접근할 수 없습니다.');
      return false;
    }

    const targetSeatSpan = detailDocument.querySelector("span[name='Seats']");
    if (!targetSeatSpan) {
      console.log('[자동선택] 자동으로 클릭할 좌석 span을 찾지 못했습니다.');
      return false;
    }

    const seatClicked = triggerSeatSpanOnclick(targetSeatSpan);
    if (!seatClicked) {
      console.log('[자동선택] 좌석 span 클릭을 완료하지 못했습니다.');
      return false;
    }

    await sleep(100);

    if (typeof bookSeatWindow.fnSelect === 'function') {
      bookSeatWindow.fnSelect();
      console.log('[자동선택] fnSelect() 호출을 완료했습니다.');
      autoSeatSelectionCompleted = true;
      return true;
    }

    console.log('[자동선택] fnSelect 함수를 찾지 못했습니다.');
    return false;
  } catch (error) {
    console.error('[자동선택] 좌석 자동 선택 중 오류가 발생했습니다.', error);
    return false;
  } finally {
    autoSeatSelectionInProgress = false;
  }
}

const clearPendingRestart = () => {
  if (pendingRestartTimerId) {
    clearTimeout(pendingRestartTimerId);
    pendingRestartTimerId = null;
  }
};

const ensureNotCancelled = () => {
  if (cancelRequested) {
    const error = new Error('사용자가 조회를 취소했습니다.');
    error.code = CANCELLATION_CODE;
    throw error;
  }
};

const queueFetch = (task) => {
  const run = async () => {
    ensureNotCancelled();
    const now = Date.now();
    const elapsed = now - lastRequestTime;
    const baseDelay = Math.max(0, REQUEST_BASE_DELAY_MS - elapsed);
    const jitter = Math.random() * REQUEST_JITTER_MS;
    const waitMs = baseDelay + jitter;

    if (waitMs > 0) {
      await sleep(waitMs);
      ensureNotCancelled();
    }

    lastRequestTime = Date.now();
    ensureNotCancelled();
    return task();
  };

  const queued = requestQueue.then(run, run);
  requestQueue = queued.catch(() => {});
  return queued;
};

const getCompletionEntry = (scopeKey) => {
  const now = Date.now();
  let entry = completedBlockStore.get(scopeKey);
  if (entry && now - entry.timestamp > BLOCK_CACHE_TTL_MS) {
    completedBlockStore.delete(scopeKey);
    entry = undefined;
  }
  if (!entry) {
    entry = { blocks: new Set(), timestamp: now };
    completedBlockStore.set(scopeKey, entry);
  }
  return entry;
};

const getCacheEntry = (cacheKey) => {
  const entry = blockCacheStore.get(cacheKey);
  if (!entry) return null;

  if (entry.seats && Date.now() - entry.timestamp > BLOCK_CACHE_TTL_MS) {
    blockCacheStore.delete(cacheKey);
    return null;
  }

  return entry;
};

const setCachePromise = (cacheKey, promise) => {
  blockCacheStore.set(cacheKey, { promise, timestamp: Date.now() });
};

const setCacheResult = (cacheKey, seats) => {
  blockCacheStore.set(cacheKey, { seats, timestamp: Date.now() });
};

async function fetchText(url, options = {}) {
  ensureNotCancelled();
  const mergedOptions = { ...options };
  if (!mergedOptions.signal && currentAbortController) {
    mergedOptions.signal = currentAbortController.signal;
  }

  let res;
  try {
    res = await queueFetch(() => fetch(url, mergedOptions));
  } catch (err) {
    if (err?.code === CANCELLATION_CODE) {
      throw err;
    }
    if (cancelRequested || err?.name === 'AbortError') {
      const cancelError = new Error('사용자가 조회를 취소했습니다.');
      cancelError.code = CANCELLATION_CODE;
      throw cancelError;
    }
    throw err;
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
}

async function 시작() {
  const CAPTCHA_SIGNATURE = "parent.CaptchaOpen('S','seat')";
  clearPendingRestart();

  const formatSeatDay = (playSeq) => {
    if (playSeq === '001') return '금요일';
    if (playSeq === '002') return '토요일';
    return playSeq || '알 수 없는 회차';
  };

  const formatSeatLabel = ({ block }) => block || '구역 정보 없음';

  const logSeatEntry = (seat) => {
    const day = formatSeatDay(seat.playSeq);
    const label = formatSeatLabel(seat);
    console.log(`🎫 ${day} / ${label} / ${seat.remainCnt}석 남음`);
    console.log(seat.seats);
  };

  const fetchSeatsByBlock = async (blockUrl, meta = {}) => {
    ensureNotCancelled();
    if (autoSeatSelectionCompleted) {
      return [];
    }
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

    const seats = [...doc.querySelectorAll("span[name='Seats']")].map((span) => span.getAttribute('title') || '');
    return seats;
  };

  const getTextContent = (table, selector) => table.querySelector(selector)?.textContent ?? '';

  const getFilteredSeats = async (xml, context = {}) => {
    const { tmgsOrNot = '', sessionId = '' } = context;
    const availableSeats = [];

    // 취소표는 안 좋은 좌석에서부터 나온다는 가정 하에, 역순으로 조회
    const tables = [...xml.querySelectorAll('Table')].sort((a, b) => {
      const aBlock = getTextContent(a, 'SelfDefineBlock').trim();
      const bBlock = getTextContent(b, 'SelfDefineBlock').trim();
      return bBlock - aBlock;
    });

    for (const table of tables) {
      if (autoSeatSelectionCompleted) {
        break;
      }
      ensureNotCancelled();
      if (autoSeatSelectionCompleted) {
        break;
      }
      const goodsCode = getTextContent(table, 'GoodsCode');
      const placeCode = getTextContent(table, 'PlaceCode');
      const playSeq = getTextContent(table, 'PlaySeq');
      const seatGrade = getTextContent(table, 'SeatGrade');
      const seatGradeName = getTextContent(table, 'SeatGradeName');
      const block = getTextContent(table, 'SelfDefineBlock');

      const completionKey = `${goodsCode}_${placeCode}_${playSeq}`;
      const completionEntry = getCompletionEntry(completionKey);
      const completedBlocks = completionEntry.blocks;

      if (!goodsCode || !placeCode || !playSeq || !block) {
        continue;
      }

      const cacheKey = `${goodsCode}_${placeCode}_${playSeq}_${seatGrade}_${block}`;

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

      let cacheEntry = getCacheEntry(cacheKey);
      const hasValidCache = Boolean(cacheEntry?.seats);
      const shouldSkipFetch = hasValidCache && completedBlocks.has(cacheKey);
      let seats;

      try {
        if (shouldSkipFetch) {
          seats = cacheEntry.seats;
        } else {
          if (!cacheEntry) {
            const fetchPromise = fetchSeatsByBlock(blockUrl, { block, playSeq })
              .then((data) => {
                setCacheResult(cacheKey, data);
                return data;
              })
              .catch((error) => {
                blockCacheStore.delete(cacheKey);
                throw error;
              });

            setCachePromise(cacheKey, fetchPromise);
            cacheEntry = getCacheEntry(cacheKey) ?? { promise: fetchPromise };
          }

          if (cacheEntry.seats) {
            seats = cacheEntry.seats;
          } else {
            seats = await cacheEntry.promise;
            setCacheResult(cacheKey, seats);
          }
        }

        if (seats) {
          ensureNotCancelled();
          completedBlocks.add(cacheKey);
          if (!shouldSkipFetch) {
            completionEntry.timestamp = Date.now();
          }

          const seatEntry = {
            playSeq,
            block,
            seatGrade,
            seatGradeName,
            remainCnt: seats.length,
            seats,
          };
          availableSeats.push(seatEntry);

          if (seatEntry.remainCnt > 0) {
            logSeatEntry(seatEntry);
            const autoSelected = await attemptAutoSeatSelection(block);
            ensureNotCancelled();
            if (autoSelected) {
              return availableSeats;
            }
          }
        }
      } catch (error) {
        if (error?.code === CANCELLATION_CODE) {
          throw error;
        }
        if (error?.code === 'CAPTCHA') {
          const lastCompletedSeat = availableSeats[availableSeats.length - 1];
          const currentBlock = error.block || block || '알 수 없는 구역';

          console.log(
            `⚠️ 캡차 감지: ${currentBlock} 구역 조회 중 중단되었습니다. 구역을 클릭하거나 새로고침하여 캡차를 통과하고 [시작();]를 다시 호출해 주세요.`
          );

          if (lastCompletedSeat) {
            logSeatEntry(lastCompletedSeat);
          } else {
            console.log('현재까지 잔여석을 찾지 못했어요.');
          }

          error.lastCompletedBlock = lastCompletedSeat?.block || null;
          error.lastCompletedSeat = lastCompletedSeat || null;
          error.lastCompletedSeatLogged = Boolean(lastCompletedSeat);
        }

        throw error;
      }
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

  if (currentAbortController) {
    if (cancelRequested) {
      console.log('이전 좌석 조회 중단을 마무리하는 중입니다. 잠시 후 다시 시도해주세요.');
    } else {
      console.log('이미 좌석 조회가 진행 중입니다. 중단하려면 [중단();]을 호출하세요.');
    }
    return;
  }

  const getInputValue = (selector) => document.querySelector(selector)?.value?.trim() || undefined;

  let runToken;
  try {
    runToken = ++currentRunToken;
    cancelRequested = false;
    currentAbortController = new AbortController();
    autoSeatSelectionCompleted = false;

    const seats = await checkSeats({
      goodsCode: getInputValue('#GoodsCode'),
      placeCode: getInputValue('#PlaceCode'),
      tmgsOrNot: getInputValue('#TmgsOrNot'),
      playSeq: getInputValue('#PlaySeq'),
      sessionId: getInputValue('#SessionId'),
    });

    const hasRemaining = seats.some(({ remainCnt }) => remainCnt > 0);
    if (!hasRemaining) {
      console.log('남은 좌석이 없어요.');
      blockCacheStore.clear();
      completedBlockStore.clear();

      console.log('3초 후 다시 조회를 시도합니다.');
      clearPendingRestart();
      pendingRestartTimerId = setTimeout(() => {
        pendingRestartTimerId = null;
        if (!cancelRequested && !currentAbortController) {
          시작();
        }
      }, 3000);
    } else {
      console.log('남은 좌석을 모두 살펴봤어요.');
    }
  } catch (error) {
    if (error?.code === 'CAPTCHA') {
      if (error.lastCompletedSeat && !error.lastCompletedSeatLogged) {
        logSeatEntry(error.lastCompletedSeat);
      }
      console.log(
        '⚠️ 캡차 감지: 좌석 조회를 중단했습니다. 구역을 클릭하거나 새로고침하여 캡차를 통과하고 [시작();]을 다시 호출해 주세요.'
      );
      return;
    }

    if (error?.code === CANCELLATION_CODE) {
      console.log('좌석 조회를 취소했습니다.');
      return;
    }

    console.error('블록 좌석 조회 실패', error);
  } finally {
    if (runToken === currentRunToken) {
      currentAbortController = null;
      cancelRequested = false;
    }
  }
}

function 중단() {
  if (!currentAbortController) {
    console.log('현재 진행 중인 좌석 조회가 없습니다.');
    return;
  }

  if (cancelRequested) {
    console.log('이미 좌석 조회 취소를 요청했습니다. 잠시만 기다려주세요.');
    return;
  }

  cancelRequested = true;
  currentAbortController.abort();
  clearPendingRestart();
  console.log('좌석 조회 중단을 요청했습니다. 잠시만 기다려주세요.');
}

자동선택토글();
시작();
