export const SETTINGS_STORAGE_KEY = 'ticketWatcherSettings';
export const STATUS_STORAGE_KEY = 'ticketWatcherStatusPerTab';

export type BlockId = '0xx' | '1xx' | '2xx' | '3xx' | '4xx' | 'other';

export interface BlockGroup {
  id: BlockId;
  title: string;
  badge: string;
  description: string;
}

export const BLOCK_GROUPS: BlockGroup[] = [
  {
    id: '0xx',
    title: '0xx',
    badge: 'VIP',
    description: '무대와 가장 가까운 프리미엄 구역',
  },
  {
    id: '1xx',
    title: '1xx',
    badge: '1층',
    description: '시야가 안정적인 1층 좌석',
  },
  {
    id: '2xx',
    title: '2xx',
    badge: '2층',
    description: '가성비 좋은 2층 좌석',
  },
  {
    id: '3xx',
    title: '3xx',
    badge: '3층',
    description: '상층부 좌석 (시야 확인 필요)',
  },
  {
    id: '4xx',
    title: '4xx+',
    badge: '4층 이상',
    description: '최상층 좌석 (경사 및 거리 주의)',
  },
  {
    id: 'other',
    title: '기타',
    badge: 'ETC',
    description: '패턴을 알 수 없는 기타 구역',
  },
];

export interface TicketWatcherSettings {
  baseDelay: number;
  jitter: number;
  autoSelect: boolean;
  blockFilters: BlockId[];
}

export const DEFAULT_SETTINGS: TicketWatcherSettings = {
  baseDelay: 2000,
  jitter: 1500,
  autoSelect: true,
  blockFilters: BLOCK_GROUPS.map((group) => group.id),
};

export type TicketWatcherStatusMap = Record<string, unknown>;

export function sanitizeSettings(raw: Partial<TicketWatcherSettings> | undefined | null): TicketWatcherSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SETTINGS };
  }

  const sanitized: TicketWatcherSettings = {
    baseDelay: Number(raw.baseDelay ?? DEFAULT_SETTINGS.baseDelay),
    jitter: Number(raw.jitter ?? DEFAULT_SETTINGS.jitter),
    autoSelect: typeof raw.autoSelect === 'boolean' ? raw.autoSelect : DEFAULT_SETTINGS.autoSelect,
    blockFilters: Array.isArray(raw.blockFilters)
      ? raw.blockFilters.filter((id): id is BlockId => DEFAULT_SETTINGS.blockFilters.includes(id as BlockId))
      : [...DEFAULT_SETTINGS.blockFilters],
  };

  sanitized.baseDelay = Number.isFinite(sanitized.baseDelay)
    ? Math.max(0, sanitized.baseDelay)
    : DEFAULT_SETTINGS.baseDelay;
  sanitized.jitter = Number.isFinite(sanitized.jitter) ? Math.max(0, sanitized.jitter) : DEFAULT_SETTINGS.jitter;

  if (!sanitized.blockFilters.length) {
    sanitized.blockFilters = [...DEFAULT_SETTINGS.blockFilters];
  }

  return sanitized;
}

export async function loadSettings(): Promise<TicketWatcherSettings> {
  try {
    const stored = await chrome.storage.sync.get(SETTINGS_STORAGE_KEY);
    const sanitized = sanitizeSettings(stored?.[SETTINGS_STORAGE_KEY] as Partial<TicketWatcherSettings> | undefined);
    if (sanitized) {
      return sanitized;
    }
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.sync에서 설정을 불러오지 못했습니다.', error);
  }

  try {
    const fallback = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
    return sanitizeSettings(fallback?.[SETTINGS_STORAGE_KEY] as Partial<TicketWatcherSettings> | undefined);
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.local에서 설정을 불러오지 못했습니다.', error);
  }

  return { ...DEFAULT_SETTINGS };
}

export async function saveSettings(settings: Partial<TicketWatcherSettings>): Promise<TicketWatcherSettings> {
  const sanitized = sanitizeSettings(settings);

  try {
    await chrome.storage.sync.set({ [SETTINGS_STORAGE_KEY]: sanitized });
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.sync에 설정을 저장하지 못했습니다.', error);
  }

  try {
    await chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: sanitized });
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.local에 설정을 저장하지 못했습니다.', error);
  }

  return sanitized;
}

export async function loadStatusMap(): Promise<TicketWatcherStatusMap> {
  try {
    const stored = await chrome.storage.local.get(STATUS_STORAGE_KEY);
    const map = stored?.[STATUS_STORAGE_KEY];
    if (map && typeof map === 'object') {
      return map as TicketWatcherStatusMap;
    }
  } catch (error) {
    console.warn('[TicketRecatcher] chrome.storage.local에서 상태를 읽지 못했습니다.', error);
  }
  return {};
}
