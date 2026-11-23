import React from 'react';

export function SidebarNotebooks({
  isOpen,
  notebooks,
  activeNotebookId,
  activeChatId,
  messages,
  tasks = [],
  onQuickAddNotebookTask,
  onSelectChat,
  onCreateNotebook,
  onOpenNotebookSettings,
  onRenameNotebook,
  onDeleteNotebook,
  onCreateChat,
  onRenameChat,
  onDeleteChat,
  onOpenGlobalSearch,
  onExportChat,
  onExportNotebook,
  onExportAll
}) {
  const countMessagesInChat = (chatId) =>
    messages.filter((m) => (m.chatId || 'chat_default') === chatId).length;

  return (
    <aside className={'sidebar' + (isOpen ? '' : ' collapsed')}>
      <div className="sidebar-header">
        <div className="sidebar-title-row">
          <span>Блокноты и чаты</span>
          <button
            type="button"
            className="btn-ghost"
            onClick={onCreateNotebook}
            title="Создать новый блокнот"
          >
            + Блокнот
          </button>
        </div>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button
            type="button"
            className="btn-primary"
            onClick={() => onCreateChat(activeNotebookId)}
            style={{ flex: 1 }}
            title="Новый чат (Alt + N)"
          >
            + Новый чат
          </button>
          <button
            type="button"
            className="btn-ghost"
            onClick={onOpenGlobalSearch}
            title="Глобальный поиск (Ctrl + K)"
          >
            🔍 Ctrl+K
          </button>
        </div>
      </div>

      <div className="sidebar-scroll">
        {notebooks.map((nb) => {
          const isNbActive = nb.id === activeNotebookId;
          const activeNotesCount = (nb.contextNotes || []).filter((n) => n.enabled).length;
          const hasRole = Boolean(nb.systemPrompt && nb.systemPrompt.trim());
          const openTasksCount = tasks.filter((t) => t.notebookId === nb.id && !t.done).length;

          return (
            <div key={nb.id} className="notebook-block">
              <div
                className={'notebook-header' + (isNbActive ? ' active' : '')}
                onClick={() => {
                  if (nb.chats.length > 0) onSelectChat(nb.id, nb.chats[0].id);
                }}
              >
                <div style={{ flex: 1, overflow: 'hidden', display: 'flex', alignItems: 'center', gap: '5px' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    📓 {nb.title}
                  </span>
                  {(hasRole || activeNotesCount > 0 || openTasksCount > 0) && (
                    <span className="notebook-badge" title="Задана роль или источники контекста">
                      {hasRole ? 'Роль' : ''}{hasRole && activeNotesCount > 0 ? '+' : ''}{activeNotesCount > 0 ? activeNotesCount + ' ист.' : ''}{openTasksCount > 0 ? ((hasRole || activeNotesCount > 0 ? ' • ' : '') + '✓' + openTasksCount) : ''}
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', gap: '1px' }} onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Роль и Заметки-источники блокнота"
                    onClick={() => onOpenNotebookSettings(nb.id)}
                  >
                    ⚙
                  </button>
                  {onQuickAddNotebookTask && (
                    <button type="button" className="icon-btn" title="Добавить задачу к этому блокноту" onClick={() => onQuickAddNotebookTask(nb.id)}>✓</button>
                  )}
                  <button
                    type="button"
                    className="icon-btn"
                    title="Новый чат в этом блокноте"
                    onClick={() => onCreateChat(nb.id)}
                  >
                    +
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Экспортировать весь блокнот (.md)"
                    onClick={() => onExportNotebook(nb.id)}
                  >
                    ⬇
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="Переименовать блокнот"
                    onClick={() => onRenameNotebook(nb.id)}
                  >
                    ✎
                  </button>
                  {notebooks.length > 1 && (
                    <button
                      type="button"
                      className="icon-btn"
                      title="Удалить блокнот"
                      onClick={() => onDeleteNotebook(nb.id)}
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>

              <div className="chat-list">
                {nb.chats.map((chat) => {
                  const isChatActive = chat.id === activeChatId;
                  const msgCount = countMessagesInChat(chat.id);
                  return (
                    <div
                      key={chat.id}
                      className={'chat-item' + (isChatActive ? ' active' : '')}
                      onClick={() => onSelectChat(nb.id, chat.id)}
                    >
                      <span className="chat-item-title" title={chat.title}>
                        💬 {chat.title}
                      </span>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                        {msgCount > 0 ? msgCount : ''}
                      </span>
                      <div style={{ display: 'flex', gap: '1px' }} onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="icon-btn"
                          title="Экспортировать этот чат (.md)"
                          onClick={() => onExportChat(nb.id, chat.id)}
                        >
                          ⬇
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="Переименовать чат"
                          onClick={() => onRenameChat(nb.id, chat.id)}
                        >
                          ✎
                        </button>
                        {nb.chats.length > 1 && (
                          <button
                            type="button"
                            className="icon-btn"
                            title="Удалить чат"
                            onClick={() => onDeleteChat(nb.id, chat.id)}
                          >
                            ✕
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      <div style={{ padding: '10px 12px', borderTop: '1px solid var(--border)' }}>
        <button
          type="button"
          className="btn-ghost"
          onClick={onExportAll}
          style={{ width: '100%' }}
        >
          ⬇ Экспорт всех блокнотов (.md)
        </button>
      </div>
    </aside>
  );
}