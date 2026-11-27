# Порядок действий по безопасности

Выполняется вручную владельцем проекта, по порядку.

1. Остановить все воркеры: закрыть `npm run worker`, выполнить `pm2 delete agent-offline-worker`.
2. Задеплоить новые правила: `firebase deploy --only firestore:rules --project <ID>`.
3. Firebase Console → Authentication → Sign-in method: отключить **Anonymous**, включить **Google**.
4. Один раз войти в приложение через Google, затем выполнить `npm run allow-user -- --admin <email или UID>`.
   Приложение показывает UID после входа, если доступа еще нет.
   Список: `npm run allow-user -- --list`. Отзыв: `npm run allow-user -- --remove <email или UID>`.
   Проверка результата: `npm run check:access` (только чтение).
5. Проверить старые запуски: `node --env-file-if-exists=.env scripts/auditPythonRuns.js`.
   Проверить список пользователей в Authentication и удалить незнакомых.
6. Если воркер работал со старыми правилами, заменить ключи:
   - Gemini: создать новый ключ в Google AI Studio, удалить старый, обновить `.env`
     и секрет Functions (`firebase functions:secrets:set GEMINI_API_KEY`).
   - Сервисный аккаунт: Google Cloud Console → IAM → Service Accounts → Keys:
     создать новый ключ, удалить старый, заменить `serviceAccountKey.json`.
   - Заменить все прочие секреты, которые лежали на этом компьютере и были доступны пользователю ОС.
   - Если есть признаки чужого кода, проверить компьютер: автозагрузку, планировщик задач, антивирус.

## Запуск Python

По умолчанию выключен. Включение:

1. Установить и запустить Docker, выполнить `docker pull python:3.12-slim`.
2. Выполнить `npm run check:python` — все проверки должны пройти.
3. Добавить `PYTHON_RUNNER=docker` в `.env` и перезапустить воркер.

Контейнер работает без сети и не от root, с лимитами памяти, CPU, процессов и размера одного
файла (10 МБ). Одновременно выполняется не больше двух скриптов, каждый не дольше 30 секунд.
Общий объем нескольких файлов в рабочей папке не ограничен. Для графиков нужен свой образ с matplotlib
(`PYTHON_SANDBOX_IMAGE`).
