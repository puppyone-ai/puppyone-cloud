/** "Your computers" strings — the desktop's `hosts.catalog.*` / `hosts.settings.*` wording. */
export const HOSTS_EN = {
  'hosts.title': 'Your computers',
  'hosts.online': 'Online',
  'hosts.offline': 'Offline',
  'hosts.lastSeen': 'Last online {time}',
  'hosts.editable': 'Can edit',
  'hosts.readOnly': 'View only',
  'hosts.noFolders': 'Share a folder from Homepage.',
  'hosts.folderCountOne': '1 folder shared',
  'hosts.folderCount': '{count} folders shared',
  'hosts.openDesktop': 'Open in the desktop app',
  'hosts.desktopHint': 'Its folders and Agents open in PuppyOne on a computer.',
  'hosts.unavailable': 'Couldn’t load your computers.',
} as const;

export type HostsMessageKey = keyof typeof HOSTS_EN;

export const HOSTS_ZH: Record<HostsMessageKey, string> = {
  'hosts.title': '你的电脑',
  'hosts.online': '在线',
  'hosts.offline': '离线',
  'hosts.lastSeen': '最后在线 {time}',
  'hosts.editable': '可编辑',
  'hosts.readOnly': '仅查看',
  'hosts.noFolders': '从首页共享文件夹。',
  'hosts.folderCountOne': '已共享 1 个文件夹',
  'hosts.folderCount': '已共享 {count} 个文件夹',
  'hosts.openDesktop': '在桌面版里打开',
  'hosts.desktopHint': '它的文件夹和 Agent 在电脑上的 PuppyOne 里打开。',
  'hosts.unavailable': '暂时无法加载你的电脑。',
};
