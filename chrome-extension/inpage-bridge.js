(() => {
  const ORIGIN_OK = location.origin;

  window.addEventListener('message', (e) => {
    if (e.origin !== ORIGIN_OK) return;
    const data = e.data;
    if (!data || data.__tr__ !== 'bridge' || !data.action) return;

    const reply = (payload) => {
      try {
        e.source?.postMessage({ __tr__: 'bridge-resp', reqId: data.reqId, ...payload }, ORIGIN_OK);
      } catch {}
    };

    try {
      if (data.action === 'ping') {
        return reply({ ok: true, world: 'MAIN' });
      }

      if (data.action === 'fnBlockSeatUpdate') {
        const { seatGrade, seatGradeName, block } = data;
        if (typeof window.fnBlockSeatUpdate !== 'function') {
          return reply({ ok: false, error: 'fnBlockSeatUpdate not found' });
        }
        window.fnBlockSeatUpdate(seatGrade, seatGradeName, block);
        return reply({ ok: true });
      }

      if (data.action === 'fnSelect') {
        if (typeof window.fnSelect !== 'function') {
          return reply({ ok: false, error: 'fnSelect not found' });
        }
        window.fnSelect();
        return reply({ ok: true });
      }

      return reply({ ok: false, error: 'Unknown action' });
    } catch (err) {
      return reply({ ok: false, error: String((err && err.message) || err) });
    }
  });
})();
