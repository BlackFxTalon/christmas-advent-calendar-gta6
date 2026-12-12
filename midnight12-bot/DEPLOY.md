# Деплой Telegram-бота «12 дней до полуночи»

> На FirstVDS включён [long polling через systemd](bot/README.md#получение-команд-на-firstvds). Команды регистрации Telegram webhook ниже предназначены для отдельного развёртывания в режиме webhook. Регистрация webhook остановит получение команд через getUpdates.

Контекст сборки Docker — папка `midnight12-bot/`, так как сервер (`bot/server.mjs`) читает карточки улик из `public/evidence/*.png`.

---

## 1. Подготовка БД (Supabase)

Под административной ролью в Supabase SQL Editor убедитесь, что применены миграции `001`–`006` из `bot/migrations/`:
- `001_player_progress.sql` … `004_update_idempotency_and_advisor_hardening.sql` (уже применены);
- `005_evidence_views.sql` (отметки «новое» в архиве);
- `006_access_passes.sql` (одноразовые токены доступа).

Бот в продакшене должен подключаться строго под ролью `bot_app` (с `?sslmode=require`), а не под `postgres`.

---

## 2. Переменные окружения в production

```env
TELEGRAM_BOT_TOKEN=<токен от BotFather>
TELEGRAM_WEBHOOK_SECRET=<случайная строка 32–64 символа из A-Za-z0-9_->
DATABASE_URL=postgresql://bot_app.<project-ref>:<url-encoded-password>@<pooler-host>:5432/postgres?sslmode=require
BOT_TIME_ZONE=Europe/Moscow
BOT_PREVIEW_MODE=0
BOT_REQUIRE_ACCESS=1
PAYMENT_URL=https://<ваш-лендинг-или-страница-оплаты>
PORT=8080
```

Сгенерировать `TELEGRAM_WEBHOOK_SECRET`:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

---

## 3. Запуск контейнера

### Вариант 1: PaaS (Timeweb Cloud Apps / Railway / Render / Fly.io)
1. Подключите репозиторий и укажите **Root Directory / Build Context**: `midnight12-bot`.
2. Выберите сборку по `Dockerfile` (`midnight12-bot/Dockerfile`).
3. Задайте переменные окружения из раздела 2.
4. Настройте Healthcheck path: `/health`, порт: `8080`.
5. После деплоя получите публичный HTTPS-домен (например `https://midnight12-bot.example.com`) и проверьте `GET https://<домен>/health` → `{"ok":true,"service":"12-days-telegram-bot"}`.

### Вариант 2: Свой VPS (Docker Compose + Caddy)
На сервере с Docker и доменом, указывающим A-записью на IP сервера:

1. Создайте `midnight12-bot/bot/.env` с переменными из раздела 2 (`chmod 600 bot/.env`).
2. Запустите контейнер (он слушает только `127.0.0.1:8080` в read-only режиме):
   ```bash
   cd midnight12-bot
   docker compose up -d --build
   docker compose ps
   ```
3. В `/etc/caddy/Caddyfile` добавьте автоматический HTTPS-прокси (Let's Encrypt):
   ```caddyfile
   bot.example.com {
       reverse_proxy 127.0.0.1:8080
   }
   ```
   И перезагрузите Caddy (`sudo systemctl reload caddy`).

---

## 4. Регистрация Telegram webhook и меню команд

Выполните локально или на сервере (с переменными `TELEGRAM_BOT_TOKEN` и `TELEGRAM_WEBHOOK_SECRET` в окружении или в `bot/.env`):

```bash
cd midnight12-bot/bot
node --env-file=.env scripts/set-webhook.mjs set --url https://bot.example.com
node --env-file=.env scripts/set-webhook.mjs info
```

Команда `set` автоматически:
- пропишет `https://bot.example.com/telegram/webhook`;
- передаст `secret_token` (`TELEGRAM_WEBHOOK_SECRET`);
- ограничит `allowed_updates` только `["message", "callback_query"]`;
- обновит меню команд бота (`/today`, `/archive`, `/progress`, `/activate`, `/help`).

В `info` проверьте, что `url` совпадает и `last_error_message` равен `null`.

---

## 5. Выпуск партии кодов доступа (Вариант A)

С админским подключением (`DATABASE_URL_ADMIN`, не `bot_app`):

```bash
cd midnight12-bot/bot
DATABASE_URL_ADMIN="postgresql://..." pnpm run codes:generate -- --count 100 --tier standard --bot <bot_username> --out access-codes.csv
```

В БД записываются только SHA-256 хэши; готовые ссылки `https://t.me/<bot>?start=p_...` сохраняются в `access-codes.csv` для загрузки в платёжную витрину. Файл `*.csv` игнорируется `.gitignore` — не добавляйте его в репозиторий.

---

## 6. Чек-лист проверки на живом боте

1. `GET https://<домен>/health` → `200 OK`.
2. В Telegram: `/start` → приходит приветствие с 3 кнопками.
3. Сгенерировать 1 тестовый код (`--count 1`) и проверить поток:
   - бесплатное дело №01 (или на тестовом инстансе с `BOT_PREVIEW_MODE=1`);
   - `/start p_<тестовый_код>` → «Доступ активирован»;
   - повторный `/start p_<тестовый_код>` тем же аккаунтом → «уже активирован на твоём аккаунте»;
   - `/archive` → открыть дело → открыть улику (приходит PNG) → нажать `← К делу` под фото → приходит текстовая карточка дела без ошибок.
4. `node --env-file=.env scripts/set-webhook.mjs info` → `pending_update_count: 0`, `last_error_message: null`.
