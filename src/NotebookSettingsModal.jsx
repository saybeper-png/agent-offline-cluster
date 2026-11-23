import React, { useState } from 'react';

export function NotebookSettingsModal({ notebook, onClose, onSave }) {
  const [rolePrompt, setRolePrompt] = useState(notebook.systemPrompt || '');
  const [notes, setNotes] = useState(Array.isArray(notebook.contextNotes) ? notebook.contextNotes : []);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteContent, setNoteContent] = useState('');

  const handleAddNote = () => {
    const content = noteContent.trim();
    if (!content) return;
    const next = {
      id: 'note_' + crypto.randomUUID().slice(0, 8),
      title: noteTitle.trim() || 'Заметка #' + (notes.length + 1),
      content,
      enabled: true
    };
    setNotes((prev) => [next, ...prev]);
    setNoteTitle('');
    setNoteContent('');
  };

  const toggleNote = (id) => {
    setNotes((prev) => prev.map((n) => (n.id === id ? { ...n, enabled: !n.enabled } : n)));
  };

  const deleteNote = (id) => {
    setNotes((prev) => prev.filter((n) => n.id !== id));
  };

  const handleSaveAll = () => {
    onSave({
      systemPrompt: rolePrompt.trim(),
      contextNotes: notes
    });
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <span>⚙ Настройки блокнота: {notebook.title}</span>
          <button type="button" className="icon-btn" onClick={onClose}>✕</button>
        </div>

        <div className="modal-body">
          <div>
            <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
              1. Системный промпт (Роль агента для всех чатов этого блокнота)
            </div>
            <textarea
              rows={3}
              value={rolePrompt}
              onChange={(e) => setRolePrompt(e.target.value)}
              placeholder="Например: Отвечай как Senior Node.js архитектор. Пиши лаконично, с примерами кода и указанием рисков."
              className="composer-textarea"
              style={{ width: '100%' }}
            />
          </div>

          <div>
            <div style={{ fontSize: '13px', fontWeight: 600, marginBottom: '6px' }}>
              2. Заметки-источники (Context Notes — как в NotebookLM)
            </div>
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '8px' }}>
              Включённые заметки автоматически передаются в контекст агента для всех чатов этого блокнота.
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginBottom: '10px' }}>
              <input
                type="text"
                className="search-ctrl"
                value={noteTitle}
                onChange={(e) => setNoteTitle(e.target.value)}
                placeholder="Название источника (например: Схема БД или ТЗ)"
              />
              <textarea
                rows={3}
                className="composer-textarea"
                value={noteContent}
                onChange={(e) => setNoteContent(e.target.value)}
                placeholder="Вставьте текст ТЗ, схему таблиц, конфиг или правила проекта..."
                style={{ width: '100%' }}
              />
              <button
                type="button"
                className="btn-ghost"
                onClick={handleAddNote}
                disabled={!noteContent.trim()}
                style={{ alignSelf: 'flex-start' }}
              >
                + Добавить источник в блокнот
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {notes.length === 0 && (
                <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>
                  Источников пока нет.
                </div>
              )}
              {notes.map((n) => (
                <div key={n.id} className="note-item">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '13px', fontWeight: 600, cursor: 'pointer' }}>
                      <input type="checkbox" checked={n.enabled} onChange={() => toggleNote(n.id)} />
                      {n.title}
                    </label>
                    <button type="button" className="icon-btn" onClick={() => deleteNote(n.id)}>✕</button>
                  </div>
                  <div style={{ fontSize: '12px', color: 'var(--text-secondary)', whiteSpace: 'pre-wrap', maxHeight: '80px', overflowY: 'auto' }}>
                    {n.content}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', borderTop: '1px solid var(--border)', paddingTop: '10px' }}>
            <button type="button" className="btn-ghost" onClick={onClose}>Отмена</button>
            <button type="button" className="btn-primary" onClick={handleSaveAll}>Сохранить настройки</button>
          </div>
        </div>
      </div>
    </div>
  );
}