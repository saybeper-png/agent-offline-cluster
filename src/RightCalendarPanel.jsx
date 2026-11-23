import React, { useState, useEffect, useMemo } from 'react';
import { getRuDayInfo } from './utils/ruCalendar.js';

const WEEKDAYS_RU = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

function toDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function parseDateKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function getMondayOfWeek(date) {
  const copy = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = copy.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  copy.setDate(copy.getDate() + diff);
  return copy;
}

export function RightCalendarPanel({
  isOpen = true,
  activeNotebook,
  notebooks = [],
  tasks = [],
  onAddTask,
  onToggleTask,
  onDeleteTask,
  onSendTaskToAgent,
  onPlanDayWithAI
}) {
  const [now, setNow] = useState(() => new Date());
  const [viewMode, setViewMode] = useState('month'); // 'month' | 'week' | 'day'
  const [selectedDateKey, setSelectedDateKey] = useState(() => toDateKey(new Date()));
  const [cursorDate, setCursorDate] = useState(() => new Date());
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [newTaskTime, setNewTaskTime] = useState('12:00');
  const [filterOnlyActiveNb, setFilterOnlyActiveNb] = useState(false);
  const [notifEnabled, setNotifEnabled] = useState(() => {
    try {
      return localStorage.getItem('aoc_task_notif') === '1' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
    } catch (_e) {
      return false;
    }
  });
  const [notifiedKeys, setNotifiedKeys] = useState({});

  const toggleNotifications = async () => {
    if (typeof Notification === 'undefined') {
      window.alert('Ваш браузер не поддерживает системные уведомления.');
      return;
    }
    if (notifEnabled) {
      setNotifEnabled(false);
      try { localStorage.setItem('aoc_task_notif', '0'); } catch (_e) {}
      return;
    }
    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    if (perm === 'granted') {
      setNotifEnabled(true);
      try { localStorage.setItem('aoc_task_notif', '1'); } catch (_e) {}
      try {
        new Notification('Agent Offline Cluster', {
          body: 'Уведомления включены: напомним за 10 минут до каждой задачи.',
          icon: '/icon.svg'
        });
      } catch (_e) {}
    } else {
      window.alert('Разрешите уведомления для https://agent-254e3.web.app в настройках браузера.');
    }
  };

  // Check every 30s for tasks due within 10 minutes today
  useEffect(() => {
    if (!notifEnabled) return;
    const checkReminders = () => {
      const current = new Date();
      const todayStr = toDateKey(current);
      const nowMins = current.getHours() * 60 + current.getMinutes();

      for (const t of tasks) {
        if (t.done || t.date !== todayStr || !t.time) continue;
        const parts = t.time.split(':').map(Number);
        if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) continue;
        const taskMins = parts[0] * 60 + parts[1];
        const diff = taskMins - nowMins;
        const uniqueKey = t.id + '_' + t.date + '_' + t.time;

        if (diff >= 0 && diff <= 10 && !notifiedKeys[uniqueKey]) {
          setNotifiedKeys((prev) => ({ ...prev, [uniqueKey]: true }));
          try {
            new Notification('⏰ Скоро задача (' + t.time + ')', {
              body: t.title + (diff === 0 ? ' — пора начинать!' : ' — через ' + diff + ' мин.'),
              icon: '/icon.svg'
            });
          } catch (_e) {}
        }
      }
    };

    checkReminders();
    const id = setInterval(checkReminders, 30000);
    return () => clearInterval(id);
  }, [notifEnabled, notifiedKeys, tasks]);

  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, []);

  const todayKey = toDateKey(now);
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const minuteAngle = minutes * 6;
  const hourAngle = ((hours % 12) + minutes / 60) * 30;
  const timeStr = new Intl.DateTimeFormat('ru-RU', {
    hour: '2-digit',
    minute: '2-digit'
  }).format(now);
  const fullDateStr = new Intl.DateTimeFormat('ru-RU', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  }).format(now);

  const notebookTitleById = useMemo(() => {
    const map = {};
    for (const nb of notebooks) map[nb.id] = nb.title;
    return map;
  }, [notebooks]);

  const visibleTasks = useMemo(() => {
    if (!filterOnlyActiveNb || !activeNotebook) return tasks;
    return tasks.filter((t) => t.notebookId === activeNotebook.id);
  }, [activeNotebook, filterOnlyActiveNb, tasks]);

  const tasksByDate = useMemo(() => {
    const map = {};
    for (const t of visibleTasks) {
      const k = t.date || todayKey;
      if (!map[k]) map[k] = [];
      map[k].push(t);
    }
    return map;
  }, [todayKey, visibleTasks]);

  // Build 42-day grid for Month view (Monday-first)
  const monthDays = useMemo(() => {
    const year = cursorDate.getFullYear();
    const month = cursorDate.getMonth();
    const firstOfMonth = new Date(year, month, 1);
    const startMonday = getMondayOfWeek(firstOfMonth);
    const days = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(startMonday.getFullYear(), startMonday.getMonth(), startMonday.getDate() + i);
      days.push({
        date: d,
        key: toDateKey(d),
        inMonth: d.getMonth() === month
      });
    }
    return days;
  }, [cursorDate]);

  // Build 7-day list for Week view
  const weekDays = useMemo(() => {
    const sel = parseDateKey(selectedDateKey);
    const monday = getMondayOfWeek(sel);
    const arr = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i);
      arr.push({
        date: d,
        key: toDateKey(d),
        label: new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' }).format(d)
      });
    }
    return arr;
  }, [selectedDateKey]);

  const shiftPeriod = (dir) => {
    if (viewMode === 'month') {
      setCursorDate((prev) => new Date(prev.getFullYear(), prev.getMonth() + dir, 1));
    } else if (viewMode === 'week') {
      const sel = parseDateKey(selectedDateKey);
      sel.setDate(sel.getDate() + dir * 7);
      setSelectedDateKey(toDateKey(sel));
      setCursorDate(sel);
    } else {
      const sel = parseDateKey(selectedDateKey);
      sel.setDate(sel.getDate() + dir);
      setSelectedDateKey(toDateKey(sel));
      setCursorDate(sel);
    }
  };

  const jumpToToday = () => {
    const d = new Date();
    setCursorDate(d);
    setSelectedDateKey(toDateKey(d));
  };

  const handleTriggerAIPlan = () => {
    if (!onPlanDayWithAI) return;
    const selDate = parseDateKey(selectedDateKey);
    const ruInfo = getRuDayInfo(selDate, selectedDateKey);
    const dayOpen = selectedDayTasks.filter((t) => !t.done);
    const dayDone = selectedDayTasks.filter((t) => t.done);

    const lines = [
      'Составь оптимальный, реалистичный план дня на ' + selectedDateKey + ' (' + ruInfo.label + ').',
      'Учти, что это ' + (ruInfo.isOff ? 'выходной/праздничный день' : 'рабочий день') + ' по производственному календарю РФ.'
    ];

    if (dayOpen.length > 0) {
      lines.push('\nАктивные задачи на этот день:');
      for (const t of dayOpen) {
        const nbName = notebookTitleById[t.notebookId] || 'Общий блокнот';
        lines.push('- [' + (t.time || 'без времени') + '] ' + t.title + ' (блокнот: ' + nbName + ')');
      }
    } else {
      lines.push('\nНа этот день пока не добавлено конкретных задач — предложи сбалансированную структуру дня с фокусом на текущий блокнот «' + (activeNotebook?.title || 'Общий блокнот') + '».');
    }

    if (dayDone.length > 0) {
      lines.push('\nУже выполнено сегодня: ' + dayDone.map((t) => t.title).join(', '));
    }

    lines.push('\nРасставь приоритеты, заложи короткие перерывы и выдели 1-2 главные цели дня.');
    onPlanDayWithAI(lines.join('\n'));
  };

  const handleCreateTask = (e) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title || !onAddTask) return;
    onAddTask({
      notebookId: activeNotebook?.id || 'nb_default',
      title,
      date: selectedDateKey,
      time: newTaskTime || ''
    });
    setNewTaskTitle('');
  };

  const selectedDayTasks = (tasksByDate[selectedDateKey] || []).sort((a, b) =>
    (a.time || '').localeCompare(b.time || '')
  );

  const periodTitle =
    viewMode === 'month'
      ? new Intl.DateTimeFormat('ru-RU', { month: 'long', year: 'numeric' }).format(cursorDate)
      : viewMode === 'week'
      ? weekDays[0].label + ' – ' + weekDays[6].label
      : new Intl.DateTimeFormat('ru-RU', { weekday: 'short', day: 'numeric', month: 'long' }).format(
          parseDateKey(selectedDateKey)
        );

  return (
    <aside className={'right-sidebar' + (isOpen ? '' : ' collapsed')}>
      {/* 1. Round Analog System Clock (Hour & Minute hands, no second hand) */}
      <div className="widget-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <span style={{ fontSize: 'calc(11px * var(--font-scale))', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
            Время
          </span>
          <button type="button" className="icon-btn" onClick={jumpToToday} title="Перейти на сегодня">
            Сегодня
          </button>
        </div>

        <div className="analog-clock-wrap">
          <svg className="analog-clock-svg" viewBox="0 0 120 120" aria-label={'Время ' + timeStr}>
            <circle cx="60" cy="60" r="56" fill="var(--bg-subtle)" stroke="var(--border-strong)" strokeWidth="2.5" />
            {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => {
              const isMajor = i % 3 === 0;
              return (
                <line
                  key={i}
                  x1="60"
                  y1={isMajor ? '9' : '11'}
                  x2="60"
                  y2={isMajor ? '17' : '15'}
                  stroke={isMajor ? 'var(--text-primary)' : 'var(--text-muted)'}
                  strokeWidth={isMajor ? '2.4' : '1.4'}
                  strokeLinecap="round"
                  transform={'rotate(' + (i * 30) + ' 60 60)'}
                />
              );
            })}
            {/* Hour hand */}
            <line
              x1="60"
              y1="60"
              x2="60"
              y2="31"
              stroke="var(--text-primary)"
              strokeWidth="4.2"
              strokeLinecap="round"
              transform={'rotate(' + hourAngle + ' 60 60)'}
            />
            {/* Minute hand */}
            <line
              x1="60"
              y1="60"
              x2="60"
              y2="19"
              stroke="var(--text-secondary)"
              strokeWidth="2.8"
              strokeLinecap="round"
              transform={'rotate(' + minuteAngle + ' 60 60)'}
            />
            <circle cx="60" cy="60" r="4.5" fill="var(--accent)" />
          </svg>
          <div className="clock-digital-sub">{timeStr}</div>
          <div className="clock-date" style={{ textAlign: 'center' }}>{fullDateStr}</div>
        </div>
      </div>

      {/* 2. Calendar (Month / Week / Day) */}
      <div className="widget-card">
        <div className="cal-mode-tabs">
          <button
            type="button"
            className={'cal-tab' + (viewMode === 'month' ? ' active' : '')}
            onClick={() => setViewMode('month')}
          >
            Месяц
          </button>
          <button
            type="button"
            className={'cal-tab' + (viewMode === 'week' ? ' active' : '')}
            onClick={() => setViewMode('week')}
          >
            Неделя
          </button>
          <button
            type="button"
            className={'cal-tab' + (viewMode === 'day' ? ' active' : '')}
            onClick={() => setViewMode('day')}
          >
            День
          </button>
        </div>

        <div className="cal-nav">
          <button type="button" className="icon-btn" onClick={() => shiftPeriod(-1)}>◀</button>
          <span style={{ textTransform: 'capitalize', textAlign: 'center', fontSize: '12px' }}>
            {periodTitle}
          </span>
          <button type="button" className="icon-btn" onClick={() => shiftPeriod(1)}>▶</button>
        </div>

        {viewMode === 'month' && (
          <>
            <div className="cal-weekdays">
              {WEEKDAYS_RU.map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div className="cal-grid">
              {monthDays.map((cell) => {
                const hasTasks = (tasksByDate[cell.key] || []).length > 0;
                const ruInfo = getRuDayInfo(cell.date, cell.key);
                const cls =
                  'cal-day' +
                  (!cell.inMonth ? ' outside' : '') +
                  (ruInfo.isOff ? ' ru-off' : '') +
                  (ruInfo.type === 'preholiday' ? ' ru-preholiday' : '') +
                  (cell.key === todayKey ? ' today' : '') +
                  (cell.key === selectedDateKey ? ' selected' : '');
                return (
                  <button
                    key={cell.key}
                    type="button"
                    className={cls}
                    title={ruInfo.label}
                    onClick={() => {
                      setSelectedDateKey(cell.key);
                      setCursorDate(cell.date);
                    }}
                  >
                    <span>{cell.date.getDate()}</span>
                    {hasTasks && <span className="cal-dot" />}
                  </button>
                );
              })}
            </div>
          </>
        )}

        {viewMode === 'week' && (
          <div className="week-list">
            {weekDays.map((day) => {
              const dayItems = tasksByDate[day.key] || [];
              return (
                <div
                  key={day.key}
                  className={'week-row' + (day.key === selectedDateKey ? ' selected' : '')}
                  onClick={() => {
                    setSelectedDateKey(day.key);
                    setViewMode('day');
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 'calc(12px * var(--font-scale))', fontWeight: 700 }}>
                    <span style={{ textTransform: 'capitalize', color: getRuDayInfo(day.date, day.key).isOff ? '#E11D48' : 'inherit' }}>
                      {day.label} {day.key === todayKey ? '• сегодня' : ''}
                    </span>
                    <span style={{ fontSize: '10px', color: getRuDayInfo(day.date, day.key).isOff ? '#E11D48' : 'var(--accent)' }}>
                      {getRuDayInfo(day.date, day.key).type === 'holiday' ? getRuDayInfo(day.date, day.key).label : (dayItems.length > 0 ? dayItems.length : '')}
                    </span>
                  </div>
                  {dayItems.slice(0, 2).map((t) => (
                    <div key={t.id} style={{ fontSize: '11px', color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {t.time ? t.time + ' ' : ''}{t.done ? '✓ ' : '• '}{t.title}
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        )}

        {viewMode === 'day' && (() => {
          const selInfo = getRuDayInfo(parseDateKey(selectedDateKey), selectedDateKey);
          return (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <span className={'ru-day-pill ' + (selInfo.isOff ? 'off' : 'work')}>
                {selInfo.isOff ? '🔴 ' : '💼 '}{selInfo.label}
              </span>
              <div style={{ fontSize: 'calc(12px * var(--font-scale))', color: 'var(--text-secondary)' }}>
                Выбран день: <strong>{selectedDateKey}</strong> ({selectedDayTasks.length} задач)
              </div>
            </div>
          );
        })()}
      </div>

      {/* Selected day RU status summary */}
      {viewMode === 'month' && (() => { const info = getRuDayInfo(parseDateKey(selectedDateKey), selectedDateKey); return (<div style={{ display: 'flex', justifyContent: 'center' }}><span className={'ru-day-pill ' + (info.isOff ? 'off' : 'work')}>{info.isOff ? '🔴 ' : '💼 '}{info.label}</span></div>); })()}

      {/* 3. Notebook Tasks for Selected Day */}
      <div className="widget-card" style={{ flex: 1 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 'calc(12px * var(--font-scale))', fontWeight: 700 }}>
            Задачи ({selectedDateKey})
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <button
              type="button"
              className={'icon-btn'}
              onClick={toggleNotifications}
              title={notifEnabled ? 'Уведомления за 10 мин ВКЛЮЧЕНЫ (нажмите, чтобы выключить)' : 'Включить системные уведомления за 10 мин до задач'}
              style={{ color: notifEnabled ? 'var(--accent)' : 'var(--text-muted)', fontWeight: 700 }}
            >
              {notifEnabled ? '🔔' : '🔕'}
            </button>
            <label style={{ fontSize: 'calc(11px * var(--font-scale))', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: '4px', cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={filterOnlyActiveNb}
                onChange={(e) => setFilterOnlyActiveNb(e.target.checked)}
              />
              Блокнот
            </label>
          </div>
        </div>

        {onPlanDayWithAI && (
          <button
            type="button"
            className="btn-ghost"
            onClick={handleTriggerAIPlan}
            style={{ width: '100%', textAlign: 'center', fontWeight: 700 }}
            title="Отправить список задач и статус дня агенту для составления расписания"
          >
            ✨ Спланировать день с ИИ
          </button>
        )}

        <form onSubmit={handleCreateTask} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <input
            type="text"
            className="search-ctrl"
            value={newTaskTitle}
            onChange={(e) => setNewTaskTitle(e.target.value)}
            placeholder={'Задача в «' + (activeNotebook?.title || 'блокнот') + '»...'}
          />
          <div className="task-time-row">
            <input
              type="time"
              className="search-ctrl task-time-input"
              value={newTaskTime}
              onChange={(e) => setNewTaskTime(e.target.value)}
              aria-label="Время задачи"
            />
            <button type="submit" className="btn-primary task-add-btn" disabled={!newTaskTitle.trim()}>
              + Задача
            </button>
          </div>
        </form>

        <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
          {selectedDayTasks.length === 0 && (
            <div style={{ fontSize: '12px', color: 'var(--text-muted)', textAlign: 'center', padding: '10px 0' }}>
              На этот день задач нет.
            </div>
          )}
          {selectedDayTasks.map((t) => (
            <div key={t.id} className={'task-row' + (t.done ? ' done' : '')}>
              <input
                type="checkbox"
                checked={Boolean(t.done)}
                onChange={() => onToggleTask?.(t.id)}
                style={{ marginTop: '2px' }}
              />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ wordBreak: 'break-word', fontWeight: 500 }}>
                  {t.time ? <span style={{ color: 'var(--accent)', marginRight: '4px' }}>{t.time}</span> : null}
                  {t.title}
                </div>
                <div style={{ fontSize: '10px', color: 'var(--text-muted)' }}>
                  📓 {notebookTitleById[t.notebookId] || 'Общий блокнот'}
                </div>
              </div>
              <div style={{ display: 'flex', gap: '2px' }}>
                {onSendTaskToAgent && (
                  <button
                    type="button"
                    className="icon-btn"
                    title="Отправить задачу агенту в текущий чат"
                    onClick={() => onSendTaskToAgent(t.title)}
                  >
                    ➤
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  title="Удалить задачу"
                  onClick={() => onDeleteTask?.(t.id)}
                >
                  ✕
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </aside>
  );
}