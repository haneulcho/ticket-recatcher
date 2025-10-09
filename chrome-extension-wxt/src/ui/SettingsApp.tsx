import { ChangeEvent, useEffect, useMemo, useRef, useState } from 'react';

import {
  BLOCK_GROUPS,
  DEFAULT_SETTINGS,
  SETTINGS_STORAGE_KEY,
  BlockId,
  TicketWatcherSettings,
  saveSettings,
  sanitizeSettings,
  loadSettings,
} from '../shared/settings';

interface SaveStatus {
  message: string;
  isError: boolean;
}

const SAVE_DEBOUNCE_MS = 250;

function isSameSettings(a: TicketWatcherSettings, b: TicketWatcherSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const SettingsApp = () => {
  const [settings, setSettings] = useState<TicketWatcherSettings>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>({ message: '설정 불러오는 중…', isError: false });
  const saveTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const loaded = await loadSettings();
        if (!mounted) return;
        setSettings(loaded);
        setSaveStatus({ message: '저장됨', isError: false });
      } catch (error) {
        console.error('[TicketRecatcher] 옵션 로드 실패', error);
        if (!mounted) return;
        setSaveStatus({ message: '설정을 불러오지 못했습니다.', isError: true });
      } finally {
        if (mounted) setLoading(false);
      }
    })();

    const handleStorageChange = (
      changes: { [key: string]: chrome.storage.StorageChange },
      areaName: 'sync' | 'local' | 'managed'
    ) => {
      if (areaName !== 'sync' && areaName !== 'local') return;
      const change = changes?.[SETTINGS_STORAGE_KEY];
      if (!change || typeof change.newValue === 'undefined') return;
      const incoming = sanitizeSettings(change.newValue as TicketWatcherSettings);
      setSettings((prev) => {
        if (isSameSettings(prev, incoming)) {
          return prev;
        }
        setSaveStatus({ message: '다른 창에서 업데이트됨', isError: false });
        return incoming;
      });
    };

    chrome.storage.onChanged.addListener(handleStorageChange);

    return () => {
      mounted = false;
      chrome.storage.onChanged.removeListener(handleStorageChange);
      if (saveTimerRef.current) {
        clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
    };
  }, []);

  const debounceSave = (next: TicketWatcherSettings) => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
    }
    setIsSaving(true);
    setSaveStatus({ message: '저장 대기 중…', isError: false });
    saveTimerRef.current = window.setTimeout(async () => {
      try {
        setSaveStatus({ message: '저장 중…', isError: false });
        const saved = await saveSettings(next);
        setSettings(saved);
        setSaveStatus({ message: '저장 완료!', isError: false });
      } catch (error) {
        console.error('[TicketRecatcher] 설정 저장 실패', error);
        setSaveStatus({ message: '설정을 저장하지 못했습니다.', isError: true });
      } finally {
        setIsSaving(false);
        saveTimerRef.current = null;
      }
    }, SAVE_DEBOUNCE_MS);
  };

  const applySettings = (updater: (prev: TicketWatcherSettings) => TicketWatcherSettings) => {
    setSettings((prev) => {
      const next = sanitizeSettings(updater(prev));
      debounceSave(next);
      return next;
    });
  };

  const handleNumberField = (key: 'baseDelay' | 'jitter') =>
    (event: ChangeEvent<HTMLInputElement>) => {
      const value = Number(event.target.value);
      applySettings((prev) => ({ ...prev, [key]: Number.isFinite(value) ? value : prev[key] }));
    };

  const handleAutoSelectToggle = (event: ChangeEvent<HTMLInputElement>) => {
    const checked = event.target.checked;
    applySettings((prev) => ({ ...prev, autoSelect: checked }));
  };

  const toggleBlock = (blockId: string) => (event: ChangeEvent<HTMLInputElement>) => {
    const checked = event.target.checked;
    applySettings((prev) => {
      const has = prev.blockFilters.includes(blockId as BlockId);
      if (checked && !has) {
        return { ...prev, blockFilters: [...prev.blockFilters, blockId as BlockId] };
      }
      if (!checked && has) {
        return { ...prev, blockFilters: prev.blockFilters.filter((id) => id !== blockId) };
      }
      return prev;
    });
  };

  const handleSelectAllBlocks = () => {
    applySettings((prev) => ({ ...prev, blockFilters: [...DEFAULT_SETTINGS.blockFilters] }));
  };

  const handleRestoreDefaults = () => {
    applySettings(() => ({ ...DEFAULT_SETTINGS }));
  };

  const openShortcutsPage = () => {
    void chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  };

  const blockSelection = useMemo(() => new Set(settings.blockFilters), [settings.blockFilters]);
  const isAllBlocksSelected = blockSelection.size === DEFAULT_SETTINGS.blockFilters.length;

  return (
    <main>
      <header>
        <span className={`status-pill${saveStatus.isError ? ' error' : ''}`}>{saveStatus.message}</span>
        <h1>Ticket Recatcher 설정</h1>
        <p className="hint">
          Interpark 예매 팝업에서 좌석 조회 간격, 자동 선택 여부, 선호 구역을 설정할 수 있습니다.
        </p>
      </header>

      <section>
        <h2>조회 속도</h2>
        <div className="grid grid--two">
          <label className="field">
            기본 지연(ms)
            <input
              type="number"
              min={0}
              step={10}
              value={settings.baseDelay}
              disabled={loading || isSaving}
              onChange={handleNumberField('baseDelay')}
            />
          </label>
          <label className="field">
            지터(ms)
            <input
              type="number"
              min={0}
              step={10}
              value={settings.jitter}
              disabled={loading || isSaving}
              onChange={handleNumberField('jitter')}
            />
          </label>
        </div>
        <p className="hint">지터를 함께 지정하면 요청 타이밍이 분산되어 차단 가능성을 낮출 수 있습니다.</p>
      </section>

      <section>
        <h2>자동 처리</h2>
        <div className="toggle-row">
          <div>
            <div>좌석 자동 선택</div>
            <p className="hint">잔여 좌석을 발견하면 예매 팝업에서 지정된 좌석을 자동으로 선택합니다.</p>
          </div>
          <label className="switch">
            <input
              type="checkbox"
              checked={settings.autoSelect}
              disabled={loading || isSaving}
              onChange={handleAutoSelectToggle}
            />
            <span>{settings.autoSelect ? '사용' : '중지'}</span>
          </label>
        </div>
      </section>

      <section>
        <h2>선호 구역</h2>
        <div className="actions">
          <button type="button" className="primary" disabled={loading || isSaving || isAllBlocksSelected} onClick={handleSelectAllBlocks}>
            전체 선택
          </button>
          <button type="button" className="secondary" disabled={loading || isSaving} onClick={handleRestoreDefaults}>
            기본값 복원
          </button>
          <button type="button" className="secondary" onClick={openShortcutsPage}>
            단축키 관리 열기
          </button>
        </div>
        <div className="block-list">
          {BLOCK_GROUPS.map((group) => {
            const checked = blockSelection.has(group.id);
            return (
              <label key={group.id} className="block-item">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={loading || isSaving}
                  onChange={toggleBlock(group.id)}
                />
                <div>
                  <span className="block-title">
                    {group.title} · {group.badge}
                  </span>
                  <span className="block-desc">{group.description}</span>
                </div>
              </label>
            );
          })}
        </div>
      </section>
    </main>
  );
};

export default SettingsApp;
