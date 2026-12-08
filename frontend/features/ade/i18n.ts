'use client';

import { useCallback } from 'react';
import { useWorkspacePreferences, type AdeLanguage } from '@/lib/workspacePreferences';

const EN = {
  newChat: 'New chat',
  search: 'Search',
  newCloudMachine: 'New cloud machine',
  whatDoYouWant: 'What do you want to do today?',
  askPlaceholder: 'Ask PuppyOne…',
  files: 'Files',
  screen: 'Screen',
  browser: 'Browser',
  history: 'History',
  access: 'Access',
  settings: 'Settings',
  signOut: 'Sign out',
  takeControl: 'Take control',
  releaseControl: 'Release control',
  screenshot: 'Screenshot',
  activateScreen: 'Activate Screen',
  emptyFolder: 'This folder is empty',
  save: 'Save',
  cancel: 'Cancel',
  delete: 'Delete',
  retry: 'Retry',
} as const;

export type AdeMessageKey = keyof typeof EN;

const ZH: Record<AdeMessageKey, string> = {
  newChat: '新建对话',
  search: '搜索',
  newCloudMachine: '新建云电脑',
  whatDoYouWant: '今天想做点什么？',
  askPlaceholder: '向 PuppyOne 提问…',
  files: '文件',
  screen: '屏幕',
  browser: '浏览器',
  history: '历史',
  access: '访问权限',
  settings: '设置',
  signOut: '退出登录',
  takeControl: '接管控制',
  releaseControl: '释放控制',
  screenshot: '截图',
  activateScreen: '启用屏幕',
  emptyFolder: '此文件夹为空',
  save: '保存',
  cancel: '取消',
  delete: '删除',
  retry: '重试',
};

export function translateAde(lang: AdeLanguage, key: AdeMessageKey): string {
  return lang === 'zh' ? ZH[key] : EN[key];
}

export function useAdeI18n() {
  const { adeLanguage } = useWorkspacePreferences();
  const t = useCallback((key: AdeMessageKey) => translateAde(adeLanguage, key), [adeLanguage]);
  return { lang: adeLanguage, t };
}
