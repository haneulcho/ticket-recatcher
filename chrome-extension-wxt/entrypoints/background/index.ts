import {
  loadSettings as loadStoredSettings,
  loadStatusMap,
  STATUS_STORAGE_KEY,
  TicketWatcherSettings,
} from '../../src/shared/settings';

const NOTIFICATION_ID_PREFIX = 'ticket-recatcher-seat-';
const TARGET_URL = 'https://poticket.interpark.com/Book/BookMain.asp*';

interface SeatFoundPayload {
  playSeq?: string;
  block?: string;
  blockCategory?: string;
  seatGradeName?: string;
  seatGrade?: string;
  remainCnt?: number;
  seats?: string[];
}

interface StatusPayload {
  tabId?: number;
  status: 'idle' | 'running' | 'unavailable';
  autoSelectEnabled: boolean;
  blockFilters: string[];
  progressPercent: number;
  message: string;
  lastSeatSummary: Record<string, unknown> | null;
}

type StatusCache = Map<string, StatusPayload>;

const tabStatusCache: StatusCache = new Map();

export default defineBackground(() => {
  void initialize();

  chrome.runtime.onMessage.addListener(
    (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (response?: unknown) => void) => {
      if (!message || typeof message !== 'object') {
        return false;
      }

      const runtimeMessage = message as { type?: string; payload?: unknown };

      switch (runtimeMessage.type) {
        case 'SEAT_FOUND': {
          void handleSeatFoundNotification(runtimeMessage.payload as SeatFoundPayload)
            .then(() => sendResponse?.({ ok: true }))
            .catch((error: unknown) => {
              console.error('[TicketRecatcher] 알림 생성 중 오류', error);
              sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) });
            });
          return true;
        }
        case 'STATUS_UPDATE': {
          const payload = runtimeMessage.payload as StatusPayload | undefined;
          if (payload) {
            const tabId = sender?.tab?.id ?? payload.tabId;
            if (tabId) {
              void recordTabStatus(tabId, payload).catch((error: unknown) => {
                console.warn('[TicketRecatcher] 상태 저장 실패', error);
              });
              void updateActionBadge(tabId, payload.status).catch((error: unknown) => {
                console.warn('[TicketRecatcher] 배지 업데이트 실패', error);
              });
            }
          }
          sendResponse?.({ ok: true });
          return false;
        }
        case 'OPEN_OPTIONS_PAGE': {
          void chrome.runtime
            .openOptionsPage()
            .then(() => sendResponse?.({ ok: true }))
            .catch((error: unknown) => {
              console.warn('[TicketRecatcher] 옵션 페이지 열기 실패', error);
              sendResponse?.({ ok: false, error: error instanceof Error ? error.message : String(error) });
            });
          return true;
        }
        default:
          return false;
      }
    }
  );

  chrome.commands.onCommand.addListener((command: string) => {
    void (async () => {
      try {
        switch (command) {
          case 'start-watching': {
            const settings = (await loadStoredSettings()) as TicketWatcherSettings;
            const tab = await findTargetTab();
            if (!tab?.id) {
              await notifyIssue('예매 팝업 탭을 찾을 수 없습니다. 팝업을 활성화한 뒤 다시 시도하세요.');
              return;
            }
            await chrome.tabs.sendMessage(tab.id, { type: 'START', payload: settings });
            await updateActionBadge(tab.id, 'running');
            break;
          }
          case 'stop-watching': {
            const tab = await findTargetTab();
            if (!tab?.id) {
              await notifyIssue('중단할 예매 팝업 탭을 찾지 못했습니다.');
              return;
            }
            await chrome.tabs.sendMessage(tab.id, { type: 'STOP' });
            await updateActionBadge(tab.id, 'idle');
            break;
          }
          default:
            break;
        }
      } catch (error) {
        console.error('[TicketRecatcher] 명령 처리 중 오류', error);
        await notifyIssue('단축키 명령을 실행하지 못했습니다.');
      }
    })();
  });
});

async function initialize(): Promise<void> {
  await restoreStatusCache();
  chrome.tabs.onRemoved.addListener(handleTabRemoved);
}

async function handleSeatFoundNotification(payload: SeatFoundPayload = {}): Promise<void> {
  const { playSeq = '', block = '', blockCategory = '', seatGradeName = '', remainCnt = 0, seats = [] } = payload;

  const title = '좌석을 찾았어요!';
  const blockLabel = block ? `${block}${blockCategory ? ` (${String(blockCategory).toUpperCase()})` : ''}` : '구역';
  const message = `[${seatGradeName || '좌석'}] ${blockLabel} / ${remainCnt}석 이상 남음`;
  const contextMessage = seats?.length > 0 ? seats.slice(0, 3).join(', ').slice(0, 120) : '좌석 상세 정보 없음';

  const notificationId = `${NOTIFICATION_ID_PREFIX}${playSeq || 'unknown'}-${block || 'block'}-${Date.now()}`;

  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'icon/128.png',
    title,
    message,
    contextMessage,
    priority: 2,
  });
}

async function updateActionBadge(tabId: number, status: StatusPayload['status']): Promise<void> {
  if (!tabId) return;

  if (status === 'running') {
    await chrome.action.setBadgeText({ tabId, text: 'ON' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#10b981' });
  } else if (status === 'unavailable') {
    await chrome.action.setBadgeText({ tabId, text: '!' });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#f97316' });
  } else {
    await chrome.action.setBadgeText({ tabId, text: '' });
  }
}

async function findTargetTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ url: TARGET_URL });
  if (!tabs?.length) return null;

  const active = tabs.find((tab) => tab.active) ?? tabs[0];
  return active ?? null;
}

async function notifyIssue(message: string): Promise<void> {
  const notificationId = `${NOTIFICATION_ID_PREFIX}issue-${Date.now()}`;
  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'icon/128.png',
    title: 'Ticket Recatcher',
    message,
    priority: 1,
  });
}

async function recordTabStatus(tabId: number, payload: StatusPayload): Promise<void> {
  tabStatusCache.set(String(tabId), payload);
  try {
    await chrome.storage.local.set({
      [STATUS_STORAGE_KEY]: Object.fromEntries(tabStatusCache),
    });
  } catch (error) {
    console.warn('[TicketRecatcher] 상태를 chrome.storage.local에 저장하지 못했습니다.', error);
  }
}

async function restoreStatusCache(): Promise<void> {
  try {
    const map = await loadStatusMap();
    Object.entries(map).forEach(([key, status]) => {
      const tabId = Number(key);
      if (!Number.isNaN(tabId) && status) {
        tabStatusCache.set(String(tabId), status as StatusPayload);
      }
    });
  } catch (error) {
    console.warn('[TicketRecatcher] 상태 캐시 복원 실패', error);
  }
}

function handleTabRemoved(tabId: number): void {
  if (tabStatusCache.delete(String(tabId))) {
    void chrome.storage.local
      .set({
        [STATUS_STORAGE_KEY]: Object.fromEntries(tabStatusCache),
      })
      .catch((error: unknown) => {
        console.warn('[TicketRecatcher] 탭 제거 후 상태 갱신 실패', error);
      });
  }
}
