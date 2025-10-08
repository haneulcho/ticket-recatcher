async function fetchText(url, options = {}) {
  const res = await fetch(url, options);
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
  const fetchSeatsByBlock = async (blockUrl) => {
    const htmlText = await fetchText(blockUrl, {
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Cache-Control': 'no-cache',
      },
      credentials: 'include',
    });
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');

    const seats = [...doc.querySelectorAll("span[name='Seats']")].map((span) => span.getAttribute('title') || '');
    return seats;
  };

  const getFilteredSeats = async (xml, context = {}) => {
    const { tmgsOrNot = '', sessionId = '' } = context;
    const tables = [...xml.querySelectorAll('Table')];
    const getTextContent = (table, selector) => table.querySelector(selector)?.textContent ?? '';

    const availableSeats = await Promise.all(
      tables.map(async (table) => {
        const goodsCode = getTextContent(table, 'GoodsCode');
        const placeCode = getTextContent(table, 'PlaceCode');
        const playSeq = getTextContent(table, 'PlaySeq');
        const seatGrade = getTextContent(table, 'SeatGrade');
        const block = getTextContent(table, 'SelfDefineBlock');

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
        const seats = await fetchSeatsByBlock(blockUrl).catch((error) => {
          console.error(`블록 좌석 조회 실패 (${blockUrl})`, error);
          return [];
        });

        return { playSeq, block, remainCnt: seats.length, seats };
      })
    );

    return availableSeats;
  };

  const checkSeats = async (goodsCode = '25013011', placeCode = '25001163', tmgsOrNot = 'D2003', sessionId) => {
    const commonUrl = `https://poticket.interpark.com/Book/Lib/BookInfoXml.asp?Flag=AllBlock&GoodsCode=${goodsCode}&PlaceCode=${placeCode}&Tiki=N&TmgsOrNot=${tmgsOrNot}&SessionId=${
      sessionId ?? ''
    }`;
    const urls = ['001', '002'].map((seq) => `${commonUrl}&PlaySeq=${seq}`);

    const xmlDocs = await Promise.all(
      urls.map(async (url) => {
        const xmlText = await fetchText(url, {
          headers: { Accept: 'application/xml,text/xml;q=0.9,*/*;q=0.8' },
          credentials: 'include',
        });
        return new DOMParser().parseFromString(xmlText, 'text/xml');
      })
    );

    const seats = await Promise.all(xmlDocs.map((xml) => getFilteredSeats(xml, { tmgsOrNot, sessionId })));
    return seats.flat();
  };

  try {
    const getInputValue = (selector) => document.querySelector(selector)?.value?.trim() || undefined;

    const goodsCode = getInputValue('#GoodsCode');
    const placeCode = getInputValue('#PlaceCode');
    const tmgsOrNot = getInputValue('#TmgsOrNot');
    const sessionId = getInputValue('#SessionId');

    const seats = await checkSeats(goodsCode, placeCode, tmgsOrNot, sessionId);

    if (seats.length > 0) {
      seats
        .filter(({ remainCnt }) => remainCnt > 0)
        .forEach(({ playSeq, block, remainCnt, seats }) => {
          const day = playSeq === '001' ? '금요일' : playSeq === '002' ? '토요일' : playSeq || '알 수 없는 회차';
          const label = block || '구역 정보 없음';

          console.log(`🎫 ${day} / ${label} / ${remainCnt}석 남음`);
          console.log(seats);
        });
    } else {
      console.log('남은 좌석이 없어요.');
    }
  } catch (err) {
    console.error(err);
  }
}

잔여석정보가져오기();
