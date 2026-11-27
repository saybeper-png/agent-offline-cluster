// Разбор состояния доступа: чистые функции без обращения к Firebase.
export const isAnonymousUser = (user) => !user.providerData || user.providerData.length === 0;

export function parseAllowArgs(argv) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  if (flags.some((f) => !['--list', '--remove'].includes(f)) || flags.length > 1) return null;
  if (flags[0] === '--list') return rest.length === 0 ? { action: 'list' } : null;
  if (rest.length !== 1 || rest[0].includes('/')) return null;
  return { action: flags[0] === '--remove' ? 'remove' : 'add', target: rest[0] };
}

// users — записи Firebase Auth, allowed — UID из allowed_users, anonymousEnabled — true/false/null (неизвестно)
export function analyzeAccess({ users, allowed, anonymousEnabled }) {
  const allowedSet = new Set(allowed);
  const byUid = new Map(users.map((u) => [u.uid, u]));
  const problems = [];
  const warnings = [];

  if (anonymousEnabled === true) problems.push('Анонимный вход включен. Отключите его: Authentication → Sign-in method.');
  if (anonymousEnabled === null) warnings.push('Не удалось узнать, включен ли анонимный вход. Проверьте в консоли.');
  if (allowedSet.size === 0) problems.push('Список allowed_users пуст: после деплоя правил никто не получит доступ.');

  for (const uid of allowedSet) {
    const user = byUid.get(uid);
    if (!user) problems.push('В списке есть UID без учетной записи: ' + uid);
    else if (isAnonymousUser(user)) problems.push('Доступ выдан анонимной учетной записи: ' + uid);
  }

  const others = users.filter((u) => !allowedSet.has(u.uid));
  const anonymous = others.filter(isAnonymousUser).length;
  if (others.length > 0) {
    warnings.push('Учетных записей без доступа: ' + others.length + ' (из них анонимных: ' + anonymous + '). Проверьте и удалите незнакомые.');
  }
  return { problems, warnings };
}
