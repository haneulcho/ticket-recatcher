const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REQUEST_BASE_DELAY_MS = 1000;
const REQUEST_JITTER_MS = 300;
const BLOCK_CACHE_TTL_MS = 3 * 60 * 1000;

let lastRequestTime = 0;
let requestQueue = Promise.resolve();

const blockCacheStore = new Map();
const completedBlockStore = new Map();

const queueFetch = (task) => {
  const run = async () => {
    const now = Date.now();
    const elapsed = now - lastRequestTime;
    const baseDelay = Math.max(0, REQUEST_BASE_DELAY_MS - elapsed);
    const jitter = Math.random() * REQUEST_JITTER_MS;
    const waitMs = baseDelay + jitter;

    if (waitMs > 0) {
      await sleep(waitMs);
    }

    lastRequestTime = Date.now();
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
  const res = await queueFetch(() => fetch(url, options));
  if (!res.ok) throw new Error(`HTTP ${res.status} - ${url}`);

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

async function 잔여석정보가져오기() {
  const CAPTCHA_SIGNATURE = "parent.CaptchaOpen('S','seat')";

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
    const htmlText = await fetchText(blockUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Cache-Control': 'no-cache',
      },
      credentials: 'include',
    });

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

  const getFilteredSeats = async (xml, context = {}) => {
    const { tmgsOrNot = '', sessionId = '' } = context;
    const tables = [...xml.querySelectorAll('Table')];
    const getTextContent = (table, selector) => table.querySelector(selector)?.textContent ?? '';
    const availableSeats = [];

    for (const table of tables) {
      const goodsCode = getTextContent(table, 'GoodsCode');
      const placeCode = getTextContent(table, 'PlaceCode');
      const playSeq = getTextContent(table, 'PlaySeq');
      const seatGrade = getTextContent(table, 'SeatGrade');
      const block = getTextContent(table, 'SelfDefineBlock').trim();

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
          completedBlocks.add(cacheKey);
          if (!shouldSkipFetch) {
            completionEntry.timestamp = Date.now();
          }

          const seatEntry = { playSeq, block, seatGrade, remainCnt: seats.length, seats };
          availableSeats.push(seatEntry);

          if (seatEntry.remainCnt > 0) {
            logSeatEntry(seatEntry);
          }
        }
      } catch (error) {
        if (error?.code === 'CAPTCHA') {
          const lastCompletedSeat = availableSeats[availableSeats.length - 1];
          const currentBlock = error.block || block || '알 수 없는 구역';

          console.log(
            `⚠️ 캡차 감지: ${currentBlock} 구역 조회 중 중단되었습니다. 구역을 클릭하거나 새로고침하여 캡차를 통과하고 [잔여석정보가져오기();]를 다시 실행해 주세요.`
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
    const url = `https://poticket.interpark.com/Book/Lib/BookInfoXml.asp?Flag=AllBlock&GoodsCode=${goodsCode}&PlaceCode=${placeCode}&Tiki=N&TmgsOrNot=${tmgsOrNot}&PlaySeq=${playSeq}&SessionId=${
      sessionId ?? ''
    }`;

    const xmlText = await fetchText(url, {
      headers: { Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8' },
      credentials: 'include',
    });

    const xml = new DOMParser().parseFromString(xmlText, 'text/xml');
    return await getFilteredSeats(xml, { tmgsOrNot, sessionId });
  };

  const getInputValue = (selector) => document.querySelector(selector)?.value?.trim() || undefined;

  try {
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
    }
  } catch (error) {
    if (error?.code === 'CAPTCHA') {
      if (error.lastCompletedSeat && !error.lastCompletedSeatLogged) {
        logSeatEntry(error.lastCompletedSeat);
      }
      console.log(
        '⚠️ 캡차 감지: 좌석 조회를 중단했습니다. 구역을 클릭하거나 새로고침하여 캡차를 통과하고 [잔여석정보가져오기();]를 다시 실행해 주세요.'
      );
      return;
    } else {
      console.error(`블록 좌석 조회 실패`, error);
    }
  }
}

잔여석정보가져오기();
