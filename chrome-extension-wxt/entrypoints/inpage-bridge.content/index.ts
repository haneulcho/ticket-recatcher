const BRIDGE_FLAG = '__ticketRecatcherBridgeInstalled__';

type BridgeRequest =
  | { __tr__?: string; action: 'ping'; reqId: string }
  | {
      __tr__?: string;
      action: 'fnBlockSeatUpdate';
      reqId: string;
      seatGrade: string;
      seatGradeName: string;
      block: string;
    }
  | { __tr__?: string; action: 'fnSelect'; reqId: string };

type BridgeResponse = {
  __tr__: 'bridge-resp';
  reqId: string;
  ok: boolean;
  error?: string;
  [key: string]: unknown;
};

function postReply(target: Window, payload: BridgeResponse, origin: string): void {
  try {
    target.postMessage(payload, origin);
  } catch (error) {
    console.warn('[TicketRecatcher] 메인 월드 브리지 응답 실패', error);
  }
}

function installBridge(origin: string): void {
  const globalWindow = window as unknown as Record<string, unknown> & {
    fnBlockSeatUpdate?: (seatGrade: string, seatGradeName: string, block: string) => void;
    fnSelect?: () => void;
  };
  if (globalWindow[BRIDGE_FLAG]) {
    return;
  }
  globalWindow[BRIDGE_FLAG] = true;

  window.addEventListener('message', (event: MessageEvent) => {
    if (event.origin !== origin) return;
    const data = event.data as BridgeRequest & { __tr__?: string };
    if (!data || data.__tr__ !== 'bridge' || !data.action) return;
    const { reqId } = data;

    const reply = (payload: BridgeResponse) => {
      if (!event.source) return;
      postReply(event.source as Window, payload, origin);
    };

    try {
      switch (data.action) {
        case 'ping': {
          reply({ __tr__: 'bridge-resp', reqId, ok: true, world: 'MAIN' });
          return;
        }
        case 'fnBlockSeatUpdate': {
          const fn = globalWindow.fnBlockSeatUpdate;
          if (typeof fn !== 'function') {
            reply({ __tr__: 'bridge-resp', reqId, ok: false, error: 'fnBlockSeatUpdate not found' });
            return;
          }
          fn(data.seatGrade, data.seatGradeName, data.block);
          reply({ __tr__: 'bridge-resp', reqId, ok: true });
          return;
        }
        case 'fnSelect': {
          const fn = globalWindow.fnSelect;
          if (typeof fn !== 'function') {
            reply({ __tr__: 'bridge-resp', reqId, ok: false, error: 'fnSelect not found' });
            return;
          }
          fn();
          reply({ __tr__: 'bridge-resp', reqId, ok: true });
          return;
        }
        default: {
          reply({ __tr__: 'bridge-resp', reqId, ok: false, error: 'Unknown action' });
        }
      }
    } catch (error) {
      reply({
        __tr__: 'bridge-resp',
        reqId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}

export default defineContentScript({
  matches: ['https://poticket.interpark.com/Book/*'],
  allFrames: true,
  runAt: 'document_start',
  world: 'MAIN',
  main() {
    const origin = window.location.origin;
    installBridge(origin);
  },
});
