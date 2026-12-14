/** Message catalog: i18n (the /lang command and language names). zh-TW is the source of truth. */
export const zhTW = {
  'i18n.lang.current': '這個聊天的語言：{locale}（設定：{setting}）',
  'i18n.lang.inherit': '跟隨 bot／全域設定',
  'i18n.lang.usage': '用法：/lang en | zh-TW | auto | reset',
  'i18n.lang.unknown': '不支援的語言：{value}',
  'i18n.lang.set': '這個聊天的語言已設為 {locale}。',
  'i18n.lang.reset': '已清除這個聊天的語言設定，改用 bot／全域設定（目前：{locale}）。',
  'i18n.menu.lang': '介面語言：en / zh-TW / auto',
} satisfies Record<string, string>;

export const en: Record<keyof typeof zhTW, string> = {
  'i18n.lang.current': 'Language of this chat: {locale} (setting: {setting})',
  'i18n.lang.inherit': 'inherit from bot / global config',
  'i18n.lang.usage': 'Usage: /lang en | zh-TW | auto | reset',
  'i18n.lang.unknown': 'Unsupported language: {value}',
  'i18n.lang.set': 'Language of this chat set to {locale}.',
  'i18n.lang.reset': 'Cleared this chat\'s language; using the bot / global config (now: {locale}).',
  'i18n.menu.lang': 'Interface language: en / zh-TW / auto',
};
