import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  outDir: 'dist',
  manifest: {
    name: 'Ticket Recatcher',
    description: 'Interpark 예매 팝업에서 잔여 좌석을 자동으로 감지하고 알림과 사운드를 제공합니다.',
    version: '1.1.0',
    minimum_chrome_version: '114',
    icons: {
      128: 'icon/128.png',
    },
    action: {
      default_title: 'Ticket Recatcher',
      default_popup: 'popup/index.html',
    },
    options_ui: {
      page: 'options/index.html',
      open_in_tab: true,
    },
    permissions: ['notifications', 'storage', 'tabs', 'activeTab', 'scripting', 'cookies'],
    host_permissions: ['*://*/*', '<all_urls>'],
    commands: {
      'start-watching': {
        suggested_key: {
          default: 'Alt+Shift+S',
        },
        description: '좌석 조회 시작',
      },
      'stop-watching': {
        suggested_key: {
          default: 'Alt+Shift+X',
        },
        description: '좌석 조회 중단',
      },
    },
  },
});
