import { ChangeEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import './floating.css';
import {
  formatDelaySummary,
  getCurrentSnapshot,
  openOptionsPage,
  setAutoSelect,
  startWatching,
  stopWatching,
  subscribeContentStatus,
} from './controller';

const ROOT_ID = 'ticket-recatcher-floating-root';

type Snapshot = ReturnType<typeof getCurrentSnapshot>;

const statusTitleFromState = (value: Snapshot['status']['status']): string => {
  switch (value) {
    case 'running':
      return '좌석 조회 중';
    case 'unavailable':
      return '탭 미지원';
    case 'idle':
    default:
      return '대기 중';
  }
};

const formatSeatSummary = (summary: Snapshot['status']['lastSeatSummary']): string | null => {
  if (!summary) return null;
  const blockLabel = summary.block || '블록 미정';
  const category = summary.blockCategory ? ` (${summary.blockCategory.toUpperCase()})` : '';
  const grade = summary.seatGradeName || summary.seatGrade || '';
  const remain = `${summary.remainCnt}석 남음`;
  const label = grade ? `${blockLabel}${category} / ${grade}` : `${blockLabel}${category}`;
  return `${label} · ${remain}`;
};

const formatPlaySeq = (playSeq?: string): string | null => {
  if (!playSeq) return null;
  const parts = playSeq.split(' ');
  if (parts.length >= 2) {
    return `${parts[0]} ${parts[1]}`;
  }
  return playSeq;
};

const ContentPanel = () => {
  const [snapshot, setSnapshot] = useState<Snapshot>(() => getCurrentSnapshot());
  const [isBusy, setIsBusy] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(false);

  useEffect(() => {
    const unsubscribe = subscribeContentStatus(setSnapshot);
    return () => {
      unsubscribe();
    };
  }, []);

  const { status, settings } = snapshot;
  const isRunning = status.status === 'running';
  const progressPercent = Math.max(0, Math.min(100, status.progressPercent ?? 0));

  const toggleWatching = useCallback(async () => {
    setIsBusy(true);
    try {
      if (isRunning) {
        await stopWatching();
      } else {
        await startWatching();
      }
    } finally {
      setIsBusy(false);
    }
  }, [isRunning]);

  const handleAutoSelectChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      setIsBusy(true);
      try {
        await setAutoSelect(event.target.checked);
      } finally {
        setIsBusy(false);
      }
    },
    []
  );

  const delaySummary = useMemo(() => formatDelaySummary(settings), [settings]);
  const message = status.message || delaySummary;
  const seatSummary = useMemo(() => formatSeatSummary(status.lastSeatSummary), [status.lastSeatSummary]);
  const playSeqLabel = useMemo(() => formatPlaySeq(status.lastSeatSummary?.playSeq), [status.lastSeatSummary?.playSeq]);

  const toggleButtonLabel = isRunning ? '중단' : '좌석 조회 시작';

  const className = ['ticket-recatcher-floating', isCollapsed ? 'is-collapsed' : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={className} data-busy={isBusy ? 'true' : 'false'}>
      <div className="tr-floating-header">
        <span className="tr-floating-title">Ticket Recatcher</span>
        <div className="tr-floating-actions">
          <button type="button" className="tr-floating-icon" title="설정 열기" onClick={openOptionsPage}>
            ⚙️
          </button>
          <button
            type="button"
            className="tr-floating-icon"
            title={isCollapsed ? '펼치기' : '접기'}
            aria-expanded={!isCollapsed}
            onClick={() => setIsCollapsed((prev) => !prev)}
          >
            {isCollapsed ? '^' : 'v'}
          </button>
        </div>
      </div>

      {!isCollapsed && (
        <div className="tr-floating-body">
          <div className="tr-floating-status">{statusTitleFromState(status.status)}</div>
          <div className="tr-floating-message">{message}</div>
          <button
            type="button"
            className="tr-floating-toggle"
            data-state={status.status}
            disabled={isBusy}
            onClick={toggleWatching}
          >
            {toggleButtonLabel}
          </button>
          <label className="tr-floating-autoselect">
            <input
              type="checkbox"
              checked={settings.autoSelect}
              onChange={handleAutoSelectChange}
              disabled={isBusy}
            />
            자동 선택
          </label>
          <div className="tr-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progressPercent}>
            <div className="tr-progress-bar" style={{ width: `${progressPercent}%` }} />
          </div>
          {(seatSummary || playSeqLabel) && (
            <div className="tr-floating-footer">
              <span>{playSeqLabel ?? '최근 좌석'}</span>
              <span className="tr-seats">{seatSummary}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default defineContentScript({
  matches: ['https://poticket.interpark.com/Book/BookMain.asp*'],
  allFrames: true,
  runAt: 'document_end',
  main() {
    // 컨텐츠 스크립트가 여러 번 실행되어도 한 번만 마운트되도록 보장
    if (document.getElementById(ROOT_ID)) {
      return;
    }

    const mount = document.createElement('div');
    mount.id = ROOT_ID;
    mount.className = 'ticket-recatcher-floating-root';
    document.body.appendChild(mount);

    const reactRoot = createRoot(mount);
    reactRoot.render(<ContentPanel />);
  },
});
