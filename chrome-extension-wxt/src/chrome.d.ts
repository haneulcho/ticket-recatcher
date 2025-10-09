export {};

declare global {
  namespace chrome {
    namespace storage {
      interface StorageChange {
        oldValue?: unknown;
        newValue?: unknown;
      }

      interface StorageArea {
        get(keys?: string | string[] | Record<string, unknown>): Promise<Record<string, unknown>>;
        set(items: Record<string, unknown>): Promise<void>;
      }

      interface OnChangedEvent {
        addListener(
          callback: (changes: Record<string, StorageChange>, areaName: 'sync' | 'local' | 'managed') => void,
        ): void;
        removeListener(
          callback: (changes: Record<string, StorageChange>, areaName: 'sync' | 'local' | 'managed') => void,
        ): void;
      }

      const sync: StorageArea;
      const local: StorageArea;
      const onChanged: OnChangedEvent;
    }

    namespace runtime {
      interface MessageSender {
        tab?: tabs.Tab;
      }

      interface OnMessageEvent {
        addListener(
          callback: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => boolean | void,
        ): void;
        removeListener(
          callback: (message: unknown, sender: MessageSender, sendResponse: (response?: unknown) => void) => boolean | void,
        ): void;
      }

      const onMessage: OnMessageEvent;
      function sendMessage(message: unknown): Promise<unknown>;
      function openOptionsPage(): Promise<void>;
    }

    namespace tabs {
      interface Tab {
        id?: number;
        active?: boolean;
      }

      function query(queryInfo: { url?: string | string[] }): Promise<Tab[]>;
      function sendMessage(tabId: number, message: unknown): Promise<unknown>;
      function create(createProperties: { url: string }): Promise<void>;

      interface OnRemovedEvent {
        addListener(callback: (tabId: number, removeInfo?: { windowId?: number; isWindowClosing?: boolean }) => void): void;
      }

      const onRemoved: OnRemovedEvent;
    }

    namespace commands {
      interface OnCommandEvent {
        addListener(callback: (command: string) => void): void;
      }

      const onCommand: OnCommandEvent;
    }

    namespace action {
      function setBadgeText(details: { tabId: number; text: string }): Promise<void>;
      function setBadgeBackgroundColor(details: { tabId: number; color: string }): Promise<void>;
    }

    namespace notifications {
      function create(
        notificationId: string,
        options: {
          type: 'basic';
          iconUrl?: string;
          title: string;
          message: string;
          contextMessage?: string;
          priority?: number;
        },
      ): Promise<void>;
    }
  }

  const chrome: {
    storage: {
      sync: chrome.storage.StorageArea;
      local: chrome.storage.StorageArea;
      onChanged: chrome.storage.OnChangedEvent;
    };
    runtime: {
      onMessage: chrome.runtime.OnMessageEvent;
      sendMessage: typeof chrome.runtime.sendMessage;
      openOptionsPage: typeof chrome.runtime.openOptionsPage;
    };
    tabs: {
      query: typeof chrome.tabs.query;
      sendMessage: typeof chrome.tabs.sendMessage;
      create: typeof chrome.tabs.create;
      onRemoved: chrome.tabs.OnRemovedEvent;
    };
    notifications: {
      create: typeof chrome.notifications.create;
    };
    action: {
      setBadgeText: typeof chrome.action.setBadgeText;
      setBadgeBackgroundColor: typeof chrome.action.setBadgeBackgroundColor;
    };
    commands: {
      onCommand: chrome.commands.OnCommandEvent;
    };
  };
}
