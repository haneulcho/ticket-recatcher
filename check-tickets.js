async function 잔여석정보가져오기() {
  const getFilteredSeats = (xml) => {
    const tables = [...xml.querySelectorAll('Table')];
    const filtered = tables
      .map((t) => ({
        GoodsCode: t.querySelector('GoodsCode')?.textContent ?? '',
        PlaceCode: t.querySelector('PlaceCode')?.textContent ?? '',
        PlaySeq: t.querySelector('PlaySeq')?.textContent ?? '',
        SelfDefineBlock: t.querySelector('SelfDefineBlock')?.textContent ?? '',
        SeatGrade: t.querySelector('SeatGrade')?.textContent ?? '',
        SeatGradeName: t.querySelector('SeatGradeName')?.textContent ?? '',
        RemainCnt: Number(t.querySelector('RemainCnt')?.textContent ?? 0),
      }))
      .filter((item) => item.RemainCnt > 0);

    return filtered;
  };

  const checkSeats = async (goodsCode = '25013011', placeCode = '25001163', tmgsOrNot = 'D2003', sessionId) => {
    const commonUrl = `https://poticket.interpark.com/Book/Lib/BookInfoXml.asp?Flag=AllBlock&GoodsCode=${goodsCode}&PlaceCode=${placeCode}&Tiki=N&TmgsOrNot=${tmgsOrNot}&SessionId=${sessionId}`;
    const urls = ['001', '002'].map((seq) => `${commonUrl}&PlaySeq=${seq}`);

    const xmlDocs = await Promise.all(
      urls.map(async (url) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status} - ${url}`);

        const xmlText = await res.text();
        return new DOMParser().parseFromString(xmlText, 'text/xml');
      })
    );

    return xmlDocs.flatMap(getFilteredSeats);
  };

  try {
    const goodsCode = document.querySelector('#GoodsCode').value;
    const placeCode = document.querySelector('#PlaceCode').value;
    const tmgsOrNot = document.querySelector('#TmgsOrNot').value;
    const sessionId = document.querySelector('#SessionId').value;

    const seats = await checkSeats(goodsCode, placeCode, tmgsOrNot, sessionId);

    if (seats.length > 0) {
      seats.forEach(({ PlaySeq, SelfDefineBlock, RemainCnt }) => {
        const day = PlaySeq === '001' ? '금요일' : PlaySeq === '002' ? '토요일' : PlaySeq;
        console.log(`${day}, ${SelfDefineBlock}구역 ${RemainCnt}표 남음`);
      });
    } else {
      console.log(`남은 좌석이 없어요.`);
    }
  } catch (err) {
    console.error(err);
  }
}

잔여석정보가져오기();
