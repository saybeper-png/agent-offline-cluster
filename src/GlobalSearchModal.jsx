import React, { useState, useEffect, useRef } from 'react';

export function GlobalSearchModal({ notebooks, messages, pinnedIds, onSelectResult, onClose }) {
  const [query, setQuery] = useState('');
  const [onlyPinned, setOnlyPinned] = useState(false);
  const inputRef = useRef(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const chatLookup = {};
  for (const nb of notebooks) {
    for (const ch of nb.chats) {
      chatLookup[ch.id] = { nbId: nb.id, nbTitle: nb.title, chatId: ch.id, chatTitle: ch.title };
    }
  }

  const q = query.trim().toLowerCase();
  const results = [...messages]
    .reverse()
    .filter((m) => {
      if (onlyPinned && !pinnedIds.includes(m.tempId)) return false;
      if (!q) return true;
      return (
        (m.text || '').toLowerCase().includes(q) ||
        (m.agentResponse || '').toLowerCase().includes(q)
      );
    })
    .slice(0, 30);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>🔍 Глобальный поиск по всем блокнотам (Ctrl + K)</span>
          <button type="button" className="icon-btn" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">
          <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
            <input
              ref={inputRef}
              type="search"
              className="search-ctrl"
              style={{ flex: 1, padding: '8px 12px', fontSize: '14px' }}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Введите слово из вопроса или ответа..."
            />
            <button
              type="button"
              className={'btn-ghost' + (onlyPinned ? ' active-filter' : '')}
              onClick={() => setOnlyPinned((v) => !v)}
            >
              ★ Избранное
            </button>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {results.length === 0 && (
              <div style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)', fontSize: '13px' }}>
                Совпадений не найдено.
              </div>
            )}
            {results.map((m) => {
              const meta = chatLookup[m.chatId || 'chat_default'] || {
                nbId: notebooks[0].id,
                nbTitle: notebooks[0].title,
                chatId: notebooks[0].chats[0].id,
                chatTitle: notebooks[0].chats[0].title
              };
              const isPinned = pinnedIds.includes(m.tempId);
              return (
                <div
                  key={m.tempId}
                  className="search-result-item"
                  onClick={() => {
                    onSelectResult(meta.nbId, meta.chatId);
                    onClose();
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--text-muted)' }}>
                    <span>📓 {meta.nbTitle} / 💬 {meta.chatTitle}</span>
                    <span>{isPinned ? '★ Закреплено' : ''}</span>
                  </div>
                  <div style={{ fontSize: '13px', fontWeight: 600 }}>
                    {(m.text || '').slice(0, 120)}
                  </div>
                  {m.agentResponse && (
                    <div style={{ fontSize: '12px', color: 'var(--text-secondary)' }}>
                      {m.agentResponse.slice(0, 160)}...
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}