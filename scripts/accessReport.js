// Разбор состояния доступа: чистые функции без обращения к Firebase.
export const isAnonymousUser = (user) => !user.providerData || user.providerData.length === 0;

export function parseAllowArgs(argv) {
  const flags = argv.filter((a) => a.startsWith('--'));
  const rest = argv.filter((a) => !a.startsWith('--'));
  if (flags.some((f) => !['--list', '--remove', '--admin', '--member'].includes(f)) || flags.length > 1) return null;
  if (flags[0] === '--list') return rest.length === 0 ? { action: 'list' } : null;
  if (rest.length !== 1 || rest[0].includes('/')) return null;
  if (flags[0] === '--remove') return { action: 'remove', target: rest[0] };
  const role = flags[0] ? flags[0].slice(2) : null;
  return { action: 'add', target: rest[0], ...(role ? { role } : {}) };
}

// npm run set-limit -- <email|UID> <токены> | --team <токены> | --default <токены> | --timezone <пояс>
export function parseLimitArgs(argv) {
  if (argv.length !== 2) return null;
  const [target, raw] = argv;
  if (target === '--timezone') {
    return Intl.supportedValuesOf('timeZone').includes(raw) ? { scope: 'timezone', value: raw } : null;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 5000) return null;
  if (target === '--team') return value <= 10000000 ? { scope: 'team', value } : null;
  if (value > 250000) return null;
  if (target === '--default') return { scope: 'default', value };
  return target.startsWith('--') || target.includes('/') ? null : { scope: 'user', target, value };
}

// users — записи Firebase Auth, allowed — UID из allowed_users, anonymousEnabled — true/false/null (неизвестно)
export function analyzeAccess({ users, allowed, admins = null, anonymousEnabled }) {
  const allowedSet = new Set(allowed);
  const byUid = new Map(users.map((u) => [u.uid, u]));
  const problems = [];
  const warnings = [];

  if (anonymousEnabled === true) problems.push('Анонимный вход включен. Отключите его: Authentication → Sign-in method.');
  if (anonymousEnabled === null) warnings.push('Не удалось узнать, включен ли анонимный вход. Проверьте в консоли.');
  if (allowedSet.size === 0) problems.push('Список allowed_users пуст: после деплоя правил никто не получит доступ.');

  if (admins && allowedSet.size > 0 && admins.length === 0) {
    problems.push('Нет ни одного администратора: выполните npm run allow-user -- --admin <email>.');
  }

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
