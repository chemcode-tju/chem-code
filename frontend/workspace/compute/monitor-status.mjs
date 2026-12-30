import {t} from '../../components/i18n.mjs';

export function hostState(host) {
  if (host.error) return t(host.error);
  if (!host.checked) return t('等待采样');
  if (host.stale) return t('上次快照');
  return host.accounting === false ? t('记账不可用') : '';
}

/** Wake eligibility is narrower than queue visibility. Neither grants a project permission. */
export function wakeTargets(assistant) {
  if (!assistant?.installed || !assistant.running || assistant.paused || !assistant.wake_enabled) return [];
  return assistant.hosts.filter(host=>host.checked>0 && !host.error && !host.stale && host.accounting===true);
}

export function pollingState(assistant) {
  if (!assistant?.installed) return t('未安装助手');
  if (!assistant.running) return t('助手离线');
  if (assistant.paused) return t('采样已暂停');
  if (!assistant.hosts.length) return t('未选择监控服务器');
  if (assistant.hosts.every(host=>host.stale || host.error || !host.checked)) return t('等待采样');
  return t('助手在线');
}

export function assistantState({desktop,assistant}) {
  if (!desktop || (assistant?.running && !assistant.paused && !assistant.wake_enabled)) {
    return t('仅在平台运行时接续');
  }
  return pollingState(assistant);
}
