import React, { useState } from 'react';
import { MODELS, MODEL_COST_WEIGHTS } from '../shared/constants.js';

export const MODEL_META = {
  [MODELS.DIGEST_LITE]: { label: 'G3.5 Flash-Lite (Digest)', family: 'G3', color: '#10B981' },
  [MODELS.G3_FLASH]: { label: 'Gemini 3.8 Flash', family: 'G3', color: '#059669' },
  [MODELS.G3_PRO_RESEARCH]: { label: 'Gemini 3.1 Pro', family: 'G3', color: '#0D9488' },
  [MODELS.G4_HYDROGEN]: { label: 'Gemini 4 Hydrogen', family: 'G4', color: '#3B82F6' },
  [MODELS.G4_ARGON]: { label: 'Gemini 4 Argon', family: 'G4', color: '#2563EB' },
  [MODELS.G4_CARBON]: { label: 'Gemini 4 Carbon', family: 'G4', color: '#1D4ED8' }
};

const ACCENT_OPTIONS = [
  { id: 'pinterest', color: '#E60023', label: 'Pinterest Red' },
  { id: 'blue', color: '#2563EB', label: 'Синий' },
  { id: 'emerald', color: '#059669', label: 'Изумрудный' },
  { id: 'violet', color: '#7C3AED', label: 'Фиолетовый' },
  { id: 'amber', color: '#D97706', label: 'Янтарный' },
  { id: 'rose', color: '#E11D48', label: 'Розовый' }
];

// Значение, заданное через командную строку, тоже должно отображаться в списке
const limitOptions = (preset, current) => [...new Set([...preset, current])].sort((a, b) => a - b);

export function ModelTelemetryDashboard({
  dailyLimit = 100000,
  todayUsedTokens = 0,
  isOnline = true,
  workerOnline = false,
  pendingQueueCount = 0,
  theme = 'light',
  accent = 'pinterest',
  fontScale = '100',
  onChangeFontScale,
  failedCount = 0,
  activeNotebookTitle = '',
  activeChatTitle = '',
  activeRoleAndNotesCount = 0,
  sidebarOpen = true,
  onToggleSidebar,
  rightPanelOpen = true,
  onToggleRightPanel,
  onOpenNotebookSettings,
  onOpenGlobalSearch,
  onChangeTheme,
  onChangeAccent,
  onExportChat,
  onExportNotebook,
  onExportAll,
  onBackupJson,
  onRestoreJsonClick,
  user = null,
  onGoogleSignIn,
  onSignOut,
  onClearFailed,
  onChangeDailyLimit,
  isAdmin = false,
  teamLimit = 500000,
  teamUsedTokens = 0,
  onChangeTeamLimit,
  pythonNetMode = 'none',
  pythonAllowedDomains = [],
  pythonNetFullUntil = 0,
  onChangePythonNetConfig,
  pythonSharedFiles = [],
  onChangeSharedFiles
}) {
  const [domainsModalOpen, setDomainsModalOpen] = useState(false);
  const [domainsDraft, setDomainsDraft] = useState('');
  const [sharedFilesModalOpen, setSharedFilesModalOpen] = useState(false);
  const [sharedFilesDraft, setSharedFilesDraft] = useState('');

  const fullRemainingMin =
    pythonNetMode === 'full' && pythonNetFullUntil > Date.now()
      ? Math.max(1, Math.ceil((pythonNetFullUntil - Date.now()) / 60000))
      : 0;

  const handleNetModeChange = (nextMode) => {
    if (!isAdmin || !onChangePythonNetConfig) return;
    if (nextMode === 'full') {
      const ok = window.confirm(
        'Включить ПОЛНУЮ сеть для песочницы Python на 30 минут?\n' +
          'Скрипты смогут обращаться к любым внешним сайтам. Через 30 минут режим автоматически вернётся в «Без сети».'
      );
      if (!ok) return;
    }
    onChangePythonNetConfig({ mode: nextMode });
  };

  const openDomainsEditor = () => {
    setDomainsDraft((pythonAllowedDomains || []).join('\n'));
    setDomainsModalOpen(true);
  };

  const saveDomainsEditor = () => {
    const parsed = domainsDraft
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    onChangePythonNetConfig?.({ mode: 'allowlist', allowedDomains: parsed });
    setDomainsModalOpen(false);
  };

  // Шаг B: по строке "url [имя]" — имя опционально, выводится из пути URL, если не задано.
  const openSharedFilesEditor = () => {
    setSharedFilesDraft((pythonSharedFiles || []).map((f) => f.url + (f.name ? ' ' + f.name : '')).join('\n'));
    setSharedFilesModalOpen(true);
  };

  const saveSharedFilesEditor = () => {
    const parsed = sharedFilesDraft
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const [url, name] = line.split(/\s+/);
        return { url, name };
      });
    onChangeSharedFiles?.(parsed);
    setSharedFilesModalOpen(false);
  };
  const ratio = dailyLimit > 0 ? Math.min(100, Math.round((todayUsedTokens / dailyLimit) * 100)) : 0;
  const barColor = ratio >= 95 ? '#DC2626' : ratio >= 70 ? '#D97706' : '#10B981';

  return (
    <div className="dash-bar">
      <div className="dash-row">
        <div className="dash-group">
          {onToggleSidebar && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onToggleSidebar}
              title={sidebarOpen ? 'Скрыть панель блокнотов' : 'Показать панель блокнотов'}
            >
              {sidebarOpen ? '☰' : '☰ Блокноты'}
            </button>
          )}
          <span style={{ fontSize: '13px', fontWeight: 600, color: 'var(--text-primary)' }}>
            {activeNotebookTitle} / {activeChatTitle}
          </span>
          {onOpenNotebookSettings && (
            <button
              type="button"
              className={'btn-ghost' + (activeRoleAndNotesCount > 0 ? ' active-filter' : '')}
              onClick={onOpenNotebookSettings}
              title="Задать системную роль и заметки-источники блокнота"
            >
              ⚙ Роль и контекст{activeRoleAndNotesCount > 0 ? ' (' + activeRoleAndNotesCount + ')' : ''}
            </button>
          )}
          <span
            style={{
              padding: '2px 8px',
              borderRadius: '999px',
              fontSize: '11px',
              fontWeight: 600,
              background: isOnline ? 'var(--online-bg)' : 'var(--offline-bg)',
              color: isOnline ? 'var(--online-text)' : 'var(--offline-text)'
            }}
          >
            {isOnline ? 'Сеть OK' : 'Офлайн (' + pendingQueueCount + ')'}
          </span>
          <span title={workerOnline ? 'Локальный воркер на связи и готов обрабатывать задачи' : 'Воркер не запущен — выполните npm run worker'} style={{ padding: '2px 8px', borderRadius: '999px', fontSize: '11px', fontWeight: 600, background: workerOnline ? 'var(--online-bg)' : 'var(--danger-bg)', color: workerOnline ? 'var(--online-text)' : 'var(--danger-text)' }}>{workerOnline ? '🟢 Воркер' : '🔴 Воркер выкл.'}</span>
        </div>

        <div className="dash-group">
          <label
            style={{ fontSize: '12px', color: 'var(--text-secondary)' }}
            title={isAdmin ? 'Ваш дневной лимит' : 'Лимит задает администратор'}
          >
            Лимит:{' '}
            <select
              className="select-ctrl daily-limit-select"
              value={dailyLimit}
              disabled={!isAdmin}
              onChange={(e) => onChangeDailyLimit?.(Number(e.target.value))}
            >
              {limitOptions([25000, 50000, 100000, 250000], dailyLimit).map((v) => (
                <option key={v} value={v}>{v.toLocaleString('ru-RU')}</option>
              ))}
            </select>
          </label>
          <span style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            <strong>{todayUsedTokens.toLocaleString('ru-RU')}</strong> /{' '}
            {dailyLimit.toLocaleString('ru-RU')} ({ratio}%)
          </span>
          <span className="team-usage" style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
            Команда: <strong>{teamUsedTokens.toLocaleString('ru-RU')}</strong> /{' '}
            {isAdmin ? (
              <select
                className="select-ctrl team-limit-select"
                title="Общий дневной лимит команды"
                value={teamLimit}
                onChange={(e) => onChangeTeamLimit?.(Number(e.target.value))}
              >
                {limitOptions([250000, 500000, 1000000, 2500000], teamLimit).map((v) => (
                  <option key={v} value={v}>{v.toLocaleString('ru-RU')}</option>
                ))}
              </select>
            ) : (
              teamLimit.toLocaleString('ru-RU')
            )}
          </span>


          <label
            style={{ fontSize: '12px', color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
            title={isAdmin ? 'Режим доступа в интернет для Docker-песочницы Python' : 'Режим сети Python задаёт администратор'}
          >
            Сеть Python:
            <select
              className="select-ctrl python-net-select"
              aria-label="Режим доступа в интернет для песочницы Python"
              value={pythonNetMode}
              disabled={!isAdmin}
              onChange={(e) => handleNetModeChange(e.target.value)}
            >
              <option value="none">🔒 Без сети (стандарт)</option>
              <option value="allowlist">🛡 Белый список ({pythonAllowedDomains.length})</option>
              <option value="full">🌐 Полная сеть (30 мин)</option>
            </select>
          </label>
          {isAdmin && pythonNetMode === 'allowlist' && (
            <button
              type="button"
              className="btn-ghost"
              aria-label="Настроить белый список доменов для Python"
              title="Настроить белый список доменов"
              onClick={openDomainsEditor}
            >
              ⚙ Домены
            </button>
          )}
          {pythonNetMode === 'full' && fullRemainingMin > 0 && (
            <span className="net-warn-badge" title="Режим полной сети автоматически отключится по таймеру">
              ⚠ Полная сеть: ~{fullRemainingMin} мин
            </span>
          )}
          {isAdmin && onChangeSharedFiles && (
            <button
              type="button"
              className="btn-ghost"
              aria-label="Настроить общий read-only volume с горячими файлами для Python"
              title="Файлы, заранее загруженные в /work/shared всех песочниц (без обращения в сеть из задачи)"
              onClick={openSharedFilesEditor}
            >
              ⚙ Файлы ({pythonSharedFiles.length})
            </button>
          )}

          {failedCount > 0 && onClearFailed && (
            <button type="button" className="btn-ghost" onClick={onClearFailed}>
              Очистить ошибки ({failedCount})
            </button>
          )}

          {onOpenGlobalSearch && (
            <button type="button" className="btn-ghost" onClick={onOpenGlobalSearch} title="Глобальный поиск (Ctrl + K)">
              🔍
            </button>
          )}

          <select
            className="select-ctrl"
            value=""
            onChange={(e) => {
              const mode = e.target.value;
              if (mode === 'chat') onExportChat?.();
              if (mode === 'notebook') onExportNotebook?.();
              if (mode === 'all') onExportAll?.();
              if (mode === 'backup_json') onBackupJson?.();
              if (mode === 'restore_json') onRestoreJsonClick?.();
            }}
          >
            <option value="" disabled>
              ⬇ Экспорт .md
            </option>
            <option value="chat">Текущий чат</option>
            <option value="notebook">Текущий блокнот</option>
            <option value="all">Все блокноты и чаты</option>
            <option value="backup_json">💾 Скачать бэкап (.json)</option>
            <option value="restore_json">📂 Восстановить бэкап (.json)</option>
          </select>

          <select
            className="select-ctrl"
            value={theme}
            onChange={(e) => onChangeTheme?.(e.target.value)}
            title="Выбрать цветовую тему"
          >
            <option value="light">☀ Светлая</option>
            <option value="light-gray">🌫 Светло-серая</option>
            <option value="dark-gray">🪨 Тёмно-серая</option>
            <option value="dark">🌙 Тёмная (Ночь)</option>
            <option value="sepia">📜 Сепия</option>
            <option value="nord">❄ Nord (Океан)</option>
          </select>

          {onToggleRightPanel && (<button type="button" className={'btn-ghost' + (rightPanelOpen ? ' active-filter' : '')} onClick={onToggleRightPanel} title="Показать/скрыть часы и календарь">📅</button>)}
          <select className="select-ctrl" value={fontScale} onChange={(e) => onChangeFontScale?.(e.target.value)} title="Размер шрифта и кнопок"><option value="90">90%</option><option value="100">100%</option><option value="110">110%</option><option value="120">120%</option><option value="130">130%</option></select>
                    {user && !user.isAnonymous ? (
            <button
              type="button"
              className="btn-ghost"
              onClick={onSignOut}
              title={'Вы вошли как ' + (user.email || user.displayName || 'Google') + '. Нажмите, чтобы выйти.'}
            >
              👤 {(user.displayName || user.email || 'Google').split(' ')[0]} ⏻
            </button>
          ) : (
            onGoogleSignIn && (
              <button
                type="button"
                className="btn-ghost"
                onClick={onGoogleSignIn}
                title="Войти через Google для синхронизации блокнотов, заметок и задач между ПК и телефоном"
              >
                🔐 Войти (Google)
              </button>
            )
          )}
          <div className="accent-dots" title="Цвет акцента кнопок">
            {ACCENT_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                className={'accent-dot' + (accent === opt.id ? ' selected' : '')}
                style={{ background: opt.color }}
                title={'Акцент: ' + opt.label}
                onClick={() => onChangeAccent?.(opt.id)}
              />
            ))}
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
        <div
          style={{
            flex: 1,
            height: '5px',
            background: 'var(--border)',
            borderRadius: '999px',
            overflow: 'hidden'
          }}
        >
          <div
            style={{
              width: ratio + '%',
              height: '100%',
              background: barColor,
              transition: 'width 0.3s ease, background 0.3s ease'
            }}
          />
        </div>
        <span style={{ fontSize: '11px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
          Flash={MODEL_COST_WEIGHTS[MODELS.G3_FLASH]}x • Pro={MODEL_COST_WEIGHTS[MODELS.G3_PRO_RESEARCH]}x • Carbon={MODEL_COST_WEIGHTS[MODELS.G4_CARBON]}x
        </span>
      </div>
    
      {domainsModalOpen && (
        <div className="net-modal-backdrop" role="dialog" aria-modal="true" aria-label="Белый список доменов Python">
          <div className="net-modal-card">
            <h3 style={{ margin: '0 0 8px', fontSize: '15px' }}>Белый список доменов песочницы (--internal)</h3>
            <p style={{ margin: '0 0 10px', fontSize: '12px', color: 'var(--text-muted)' }}>
              Укажите по одному домену в строке (до 30). Доступ разрешён только по портам 80/443; локальная сеть и приватные IP всегда заблокированы.
            </p>
            <textarea
              className="net-modal-textarea"
              rows={8}
              aria-label="Список разрешённых доменов"
              value={domainsDraft}
              onChange={(e) => setDomainsDraft(e.target.value)}
              placeholder={'www.cbr.ru\niss.moex.com\nquery1.finance.yahoo.com'}
            />
            <div className="net-modal-actions">
              <button type="button" className="btn-ghost" onClick={() => setDomainsModalOpen(false)}>
                Отмена
              </button>
              <button type="button" className="btn-primary" onClick={saveDomainsEditor}>
                Сохранить список
              </button>
            </div>
          </div>
        </div>
      )}

      {sharedFilesModalOpen && (
        <div className="net-modal-backdrop" role="dialog" aria-modal="true" aria-label="Общий read-only volume с горячими файлами">
          <div className="net-modal-card">
            <h3 style={{ margin: '0 0 8px', fontSize: '15px' }}>Горячие файлы песочницы (/work/shared, read-only)</h3>
            <p style={{ margin: '0 0 10px', fontSize: '12px', color: 'var(--text-muted)' }}>
              По одному файлу в строке: «https://адрес [необязательное-имя]» (до 12). Только https.
              Воркер скачивает их один раз в общий Docker-volume и монтирует read-only во все
              песочницы — задачам не нужна сеть, чтобы их прочитать, это работает даже при «Без сети».
            </p>
            <textarea
              className="net-modal-textarea"
              rows={8}
              aria-label="Список горячих файлов"
              value={sharedFilesDraft}
              onChange={(e) => setSharedFilesDraft(e.target.value)}
              placeholder={'https://example.com/data/reference.csv\nhttps://example.com/templates/report.xlsx report_template.xlsx'}
            />
            <div className="net-modal-actions">
              <button type="button" className="btn-ghost" onClick={() => setSharedFilesModalOpen(false)}>
                Отмена
              </button>
              <button type="button" className="btn-primary" onClick={saveSharedFilesEditor}>
                Сохранить список
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
}