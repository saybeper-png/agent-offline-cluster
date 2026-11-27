// Чистая логика хранения рабочей области: один блокнот и одна заметка — один документ.
// Ключи карты: "root:pinnedIds", "root:notebookTasks", "notebooks/<id>", "notes/<id>".

export const MAX_DOC_BYTES = 950000;

function stable(value) {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => JSON.stringify(k) + ':' + stable(value[k])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

export function hashValue(value) {
  const s = stable(value);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return s.length + ':' + (h >>> 0).toString(16);
}

export function hashMap(map) {
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, hashValue(v)]));
}

export function docSizeBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

export function toMap({ notebooks = [], pinnedIds = [], notebookTasks = [] }) {
  const map = { 'root:pinnedIds': pinnedIds, 'root:notebookTasks': notebookTasks };
  notebooks.forEach((nb, order) => {
    const { contextNotes = [], order: _o, noteIds: _n, ...rest } = nb;
    map['notebooks/' + nb.id] = { ...rest, order, noteIds: contextNotes.map((n) => n.id) };
    for (const note of contextNotes) {
      map['notes/' + note.id] = { ...note, notebookId: nb.id };
    }
  });
  return map;
}

export function fromMap(map) {
  const notebooks = Object.entries(map)
    .filter(([k]) => k.startsWith('notebooks/'))
    .map(([, v]) => v)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.id).localeCompare(String(b.id)))
    .map(({ order: _o, noteIds = [], ...nb }) => {
      const notes = Object.entries(map)
        .filter(([k, v]) => k.startsWith('notes/') && v.notebookId === nb.id)
        .map(([, v]) => v);
      const position = (n) => {
        const i = noteIds.indexOf(n.id);
        return i === -1 ? noteIds.length : i;
      };
      notes.sort((a, b) => position(a) - position(b));
      return { ...nb, contextNotes: notes.map(({ notebookId: _nb, ...note }) => note) };
    });
  return {
    notebooks,
    pinnedIds: map['root:pinnedIds'] || [],
    notebookTasks: map['root:notebookTasks'] || []
  };
}

// Трехстороннее слияние: base — хэши последнего согласованного состояния.
export function mergeMaps(base, local, remote) {
  const merged = {};
  for (const key of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const known = base[key];
    const l = local[key];
    const r = remote[key];
    let value;
    if (l === undefined) {
      // Удалено локально, только если на сервере документ с тех пор не менялся
      value = known !== undefined && hashValue(r) === known ? undefined : r;
    } else if (r === undefined) {
      // Удалено на сервере, только если локально документ не менялся
      value = known !== undefined && hashValue(l) === known ? undefined : l;
    } else {
      value = known !== undefined && hashValue(l) !== known ? l : r;
    }
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

export function diffMaps(remote, local) {
  const sets = Object.keys(local).filter((k) => remote[k] === undefined || hashValue(remote[k]) !== hashValue(local[k]));
  const deletes = Object.keys(remote).filter((k) => local[k] === undefined);
  return { sets, deletes };
}
