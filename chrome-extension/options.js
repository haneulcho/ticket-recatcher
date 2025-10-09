import {
  BLOCK_GROUPS,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  sanitizeSettings,
  SETTINGS_STORAGE_KEY,
} from './shared/settings.js';

const dom = {
  baseDelay: document.getElementById('baseDelay'),
  jitter: document.getElementById('jitter'),
  autoSelect: document.getElementById('autoSelect'),
  selectAllBlocks: document.getElementById('selectAllBlocks'),
  blockList: document.getElementById('blockList'),
  resetDefaults: document.getElementById('resetDefaults'),
  saveStatus: document.getElementById('saveStatus'),
  openShortcuts: document.getElementById('openShortcuts'),
};

const blockCheckboxMap = new Map();

let currentSettings = { ...DEFAULT_SETTINGS };
let saveTimerId = null;

init().catch((error) => {
  console.error('[TicketRecatcher] 옵션 페이지 초기화 실패', error);
  updateSaveStatus('설정을 불러오지 못했습니다.', true);
});

function init() {
  renderBlockList();
  bindEvents();
  return refreshSettings();
}

function bindEvents() {
  dom.baseDelay.addEventListener('input', scheduleSave);
  dom.jitter.addEventListener('input', scheduleSave);
  dom.autoSelect.addEventListener('change', scheduleSave);
  dom.selectAllBlocks.addEventListener('click', handleSelectAllBlocks);
  dom.resetDefaults.addEventListener('click', restoreDefaults);
  dom.openShortcuts.addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  blockCheckboxMap.forEach((checkbox) => {
    checkbox.addEventListener('change', scheduleSave);
  });

  chrome.storage.onChanged.addListener(handleStorageChange);
}

async function refreshSettings() {
  updateSaveStatus('설정 불러오는 중…');
  currentSettings = await loadSettings();
  applySettings(currentSettings);
  updateSaveStatus('저장됨');
}

function handleStorageChange(changes, areaName) {
  if (areaName !== 'sync' && areaName !== 'local') return;
  const change = changes?.[SETTINGS_STORAGE_KEY];
  if (!change || typeof change.newValue === 'undefined') return;

  const incoming = sanitizeSettings(change.newValue);
  if (!isSameSettings(incoming, currentSettings)) {
    currentSettings = incoming;
    applySettings(currentSettings);
    updateSaveStatus('다른 창에서 업데이트됨');
  }
}

function renderBlockList() {
  dom.blockList.innerHTML = '';
  BLOCK_GROUPS.forEach((group) => {
    const id = `block-${group.id}`;
    const wrapper = document.createElement('label');
    wrapper.className = 'block-item';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = id;
    checkbox.dataset.blockId = group.id;

    const content = document.createElement('div');
    const title = document.createElement('span');
    title.className = 'block-title';
    title.textContent = `${group.title} · ${group.badge}`;

    const desc = document.createElement('span');
    desc.className = 'block-desc';
    desc.textContent = group.description;

    content.appendChild(title);
    content.appendChild(desc);
    wrapper.appendChild(checkbox);
    wrapper.appendChild(content);

    dom.blockList.appendChild(wrapper);
    blockCheckboxMap.set(group.id, checkbox);
  });
}

function applySettings(settings) {
  dom.baseDelay.value = settings.baseDelay;
  dom.jitter.value = settings.jitter;
  dom.autoSelect.checked = Boolean(settings.autoSelect);

  const selected = new Set(settings.blockFilters || []);
  blockCheckboxMap.forEach((input, id) => {
    input.checked = selected.has(id);
  });
}

function collectSettingsFromForm() {
  const baseDelay = Number(dom.baseDelay.value);
  const jitter = Number(dom.jitter.value);
  const autoSelect = dom.autoSelect.checked;
  const blockFilters = [...blockCheckboxMap.entries()].filter(([, checkbox]) => checkbox.checked).map(([id]) => id);

  return sanitizeSettings({
    baseDelay,
    jitter,
    autoSelect,
    blockFilters,
  });
}

function scheduleSave() {
  if (saveTimerId) {
    clearTimeout(saveTimerId);
  }
  saveTimerId = setTimeout(async () => {
    saveTimerId = null;
    const nextSettings = collectSettingsFromForm();

    if (isSameSettings(nextSettings, currentSettings)) {
      updateSaveStatus('저장됨');
      return;
    }

    currentSettings = await saveSettings(nextSettings);
    updateSaveStatus('저장 완료!');
  }, 250);
}

function handleSelectAllBlocks() {
  blockCheckboxMap.forEach((checkbox) => {
    checkbox.checked = true;
  });
  scheduleSave();
}

function restoreDefaults() {
  applySettings(DEFAULT_SETTINGS);
  scheduleSave();
}

function updateSaveStatus(text, isError = false) {
  dom.saveStatus.textContent = text;
  dom.saveStatus.style.background = isError ? 'rgba(248, 113, 113, 0.18)' : 'rgba(59, 130, 246, 0.12)';
  dom.saveStatus.style.color = isError ? '#b91c1c' : '#1d4ed8';
}

function isSameSettings(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
