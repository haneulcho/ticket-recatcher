import { loadSettings as loadStoredSettings, loadStatusMap, STATUS_STORAGE_KEY } from './shared/settings.js';

const NOTIFICATION_ID_PREFIX = 'ticket-recatcher-seat-';
const TARGET_URL = 'https://poticket.interpark.com/Book/BookMain.asp*';

const tabStatusCache = new Map();

initialize().catch((error) => {
  console.error('[TicketRecatcher] 초기화 실패', error);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') {
    return false;
  }

  switch (message.type) {
    case 'SEAT_FOUND': {
      handleSeatFoundNotification(message.payload)
        .then(() => sendResponse?.({ ok: true }))
        .catch((error) => {
          console.error('[TicketRecatcher] 알림 생성 중 오류', error);
          sendResponse?.({ ok: false, error: error.message });
        });
      return true;
    }
    case 'STATUS_UPDATE': {
      if (message.payload) {
        const tabId = sender?.tab?.id ?? message.payload.tabId;
        if (tabId) {
          recordTabStatus(tabId, message.payload).catch((error) => {
            console.warn('[TicketRecatcher] 상태 저장 실패', error);
          });
          updateActionBadge(tabId, message.payload.status).catch((error) => {
            console.warn('[TicketRecatcher] 배지 업데이트 실패', error);
          });
        }
      }
      sendResponse?.({ ok: true });
      return false;
    }
    case 'OPEN_OPTIONS_PAGE': {
      chrome.runtime
        .openOptionsPage()
        .then(() => sendResponse?.({ ok: true }))
        .catch((error) => {
          console.warn('[TicketRecatcher] 옵션 페이지 열기 실패', error);
          sendResponse?.({ ok: false, error: error.message });
        });
      return true;
    }
    default:
      return false;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  try {
    switch (command) {
      case 'start-watching': {
        const settings = await loadStoredSettings();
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
});

async function handleSeatFoundNotification(payload = {}) {
  const { playSeq = '', block = '', blockCategory = '', seatGradeName = '', remainCnt = 0, seats = [] } = payload;

  const title = '좌석을 찾았어요!';
  const blockLabel = block ? `${block}${blockCategory ? ` (${String(blockCategory).toUpperCase()})` : ''}` : '구역';
  const message = `[${seatGradeName || '좌석'}] ${blockLabel} / ${remainCnt}석 이상 남음`;
  const contextMessage = seats?.length > 0 ? seats.slice(0, 3).join(', ').slice(0, 120) : '좌석 상세 정보 없음';

  const notificationId = NOTIFICATION_ID_PREFIX + `${playSeq || 'unknown'}-${block || 'block'}-${Date.now()}`;

  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'images/icon128.png',
    title,
    message,
    contextMessage,
    priority: 2,
  });
}

async function updateActionBadge(tabId, status) {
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

async function findTargetTab() {
  const tabs = await chrome.tabs.query({ url: TARGET_URL });
  if (!tabs?.length) return null;

  const active = tabs.find((tab) => tab.active) ?? tabs[0];
  return active;
}

async function notifyIssue(message) {
  const notificationId = NOTIFICATION_ID_PREFIX + `issue-${Date.now()}`;
  await chrome.notifications.create(notificationId, {
    type: 'basic',
    iconUrl: 'images/icon128.png',
    title: 'Ticket Recatcher',
    message,
    priority: 1,
  });
}

async function initialize() {
  await restoreStatusCache();
  chrome.tabs.onRemoved.addListener(handleTabRemoved);
}

async function restoreStatusCache() {
  try {
    const map = await loadStatusMap();
    Object.entries(map).forEach(([key, status]) => {
      const tabId = Number(key);
      if (!Number.isNaN(tabId) && status) {
        tabStatusCache.set(String(tabId), status);
      }
    });
  } catch (error) {
    console.warn('[TicketRecatcher] 상태 캐시 복원 실패', error);
  }
}

async function persistStatusCache() {
  const serialized = Object.fromEntries(tabStatusCache.entries());
  try {
    await chrome.storage.local.set({ [STATUS_STORAGE_KEY]: serialized });
  } catch (error) {
    console.warn('[TicketRecatcher] 상태 캐시 저장 실패', error);
  }
}

async function recordTabStatus(tabId, status) {
  if (!tabId || !status) return;
  const normalized = {
    ...status,
    tabId,
    updatedAt: Date.now(),
  };
  tabStatusCache.set(String(tabId), normalized);
  await persistStatusCache();
}

async function handleTabRemoved(tabId) {
  if (tabStatusCache.delete(String(tabId))) {
    await persistStatusCache();
  }
}
