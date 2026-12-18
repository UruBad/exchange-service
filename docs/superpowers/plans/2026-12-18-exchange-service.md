# Обмен с внешней системой: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** сервис, который надёжно передаёт задания во внешнюю систему, показывает настоящий исход и даёт оператору безопасные действия при сбоях.

**Architecture:** NestJS-приложение в двух процессах (`api`, `worker`) с очередью в PostgreSQL; отдельный эмулятор со своей PostgreSQL; обмен только по HTTP. Все внешние факты проходят через одну функцию `applyFact` под замком строки `operations`.

**Tech Stack:** Node 24, TypeScript, NestJS 12, React 19 + Vite 8, PostgreSQL 17, `pg` без ORM, Vitest 5, Testcontainers, Playwright, Biome, k6, Docker Compose.

**Spec:** `docs/spec.md`, `docs/decisions.md`, `docs/architecture/target-design.md`. Исполнитель читает все три.

## Global Constraints

- ИНВ-1...ИНВ-7 из спеки важнее скорости. Нужно нарушить инвариант или изменить решение: остановиться и сообщить.
- Тест сначала падает по ожидаемой причине, затем проходит. Оба вывода приложить к отчёту.
- Интеграционные тесты: настоящая PostgreSQL 17 (Testcontainers) и настоящий процесс эмулятора. Подменять их запрещено. Расписания в тестах отключены (`SCHEDULES=off`), циклы запускаются явно.
- Любое изменение операции начинается с `lockOperation`. `execution` пишет только `applyFact`. История пишется в той же транзакции.
- `apps/api` и `apps/emulator` не импортируют друг друга и не имеют общего пакета.
- Порты на `127.0.0.1`: приложение 3100, эмулятор 3200, `app-db` 55432, `emulator-db` 55433.
- Зависимости Nest внедряются явно через `@Inject(TOKEN)`; на метаданные декораторов не опираемся.
- Текст интерфейса русский, идентификаторы и комментарии в коде английские. Версии в `package.json` точные, lock-файл в Git.
- Платных сервисов и реальных персональных данных нет.
- Одна задача, один коммит (исправления после ревью отдельным коммитом). В сообщении строка `Session-Id: 6ff93671-f98f-421d-a67b-915593620af3`. Push запрещён.
- Перед завершением задачи: `npm run check` (Biome, `tsc --noEmit`, все тесты) без ошибок.

## Review Focus

1. Текст с символом `\u0000`: PostgreSQL его не хранит. Ждём 400 при создании задания и карантин для обратного вызова, не 500 (задачи 4, 6).
2. Сессия истекла, пока форма открыта: после входа черновик и ключ на месте, второго задания нет (задача 7).
3. БД приложения недоступна и вернулась: 503 во время сбоя, затем работа без перезапуска процессов (задача 9).
4. Два процесса `worker` одновременно: у операции не бывает двух параллельных отправок (задача 6).
5. Список листают, пока добавляются задания: без повторов и пропусков прежних строк (задача 4).

## Файлы

```
apps/api/src/    main.ts worker.ts app.module.ts config.ts
  db/            pool.ts tx.ts migrate.ts
  auth/          вход, сессии, guard ролей
  tasks/         создание, списки, отчёт, initiator-status.ts
  exchange/      fact.ts apply-fact.ts lock.ts audit.ts backoff.ts external-client.ts deliver.ts events.controller.ts
  operator/      queue.ts actions.ts operator.controller.ts
  reconcile/     reconcile.ts scheduler.ts
apps/api/migrations/*.sql
apps/emulator/src/   main.ts operations.ts executor.ts event-sender.ts failure-modes.ts control.controller.ts panel/
apps/emulator/migrations/*.sql
apps/web/src/    api.ts pages/initiator/* pages/operator/* components/*
tests/           support/stack.ts support/proxy.ts *.test.ts e2e/*.spec.ts
load/            seed.ts k6.js report.md
compose.yaml  Dockerfile  .env.example
```

## Общие типы (`apps/api/src/exchange/fact.ts`, `lock.ts`, `audit.ts`)

```ts
type ExternalStatus = 'accepted' | 'running' | 'succeeded' | 'failed';
type Fact = { operationId: string; version: number; status: ExternalStatus;
  result: { summary: string; reference: string } | null; error: { code: string; message: string } | null };
type FactSource = 'send_response' | 'callback' | 'state_query' | 'reconciliation';
type Disposition = 'applied' | 'stale' | 'duplicate' | 'conflict';
type Actor = { kind: 'user'; id: string } | { kind: 'system'; name: 'worker' | 'callback' | 'reconciler' };
type Delivery = 'pending' | 'retry_wait' | 'accepted' | 'rejected' | 'needs_help';
type Execution = 'unconfirmed' | 'running' | 'succeeded' | 'failed';
type Control = 'active' | 'released';
type DiscrepancyKind = 'missed_update' | 'missing_externally' | 'unknown_to_us' | 'contradiction' | 'content_mismatch' | 'result_overdue';
```

---

## Этап 2. Каркас

### Task 1: Каркас, базы, запуск одной командой

**Files:** корневые `package.json`, `tsconfig.base.json`, `biome.json`, `vitest.config.ts`, `compose.yaml`, `Dockerfile`, `.env.example`; `apps/api/src/{main,worker,app.module,config}.ts`, `apps/api/src/db/*`, `apps/emulator/src/main.ts`, `apps/web` (пустая страница); первая миграция в каждой БД; `tests/support/stack.ts`, `tests/skeleton.test.ts`.

**Interfaces — Produces:**
- `withTx<T>(pool: Pool, fn: (tx: PoolClient) => Promise<T>): Promise<T>`; `migrate(ownerUrl: string, dir: string): Promise<string[]>` (имена применённых файлов, таблица `schema_migrations`, advisory lock).
- `startStack(opts?: { emulator?: boolean }): Promise<Stack>`; `Stack = { appDb: Pool; appOwnerDb: Pool; emulatorDb: Pool; apiUrl: string; emulatorUrl: string; spawnWorker(): Promise<Proc>; killEmulator(): Promise<void>; startEmulator(): Promise<void>; stop(): Promise<void> }`; `Proc = { pid: number; kill(signal): Promise<void> }`. Процессы запускаются через `child_process`, чтобы их можно было убить.
- Все таблицы приложения из раздела 3 архитектуры создаются здесь. Роли БД: `app_owner` (миграции) и `app_runtime`; у `audit_log` для `app_runtime` только `INSERT, SELECT`.

- [ ] **Тесты (красные):**
  - `health/ready отвечает 200 у api и emulator и 503 без БД`
  - `повторный запуск migrate ничего не применяет`: второй вызов возвращает `[]`
  - `app_runtime не может изменить audit_log`: `UPDATE` и `DELETE` падают с кодом `42501`
  - `T-12`: `UPDATE operations SET execution='succeeded'` без `result`, `external_version` или `confirmed_at` падает с `23514`
- [ ] Убедиться, что падают; реализовать; убедиться, что проходят.
- [ ] `docker compose up --build --wait` с пустыми томами; `curl` готовности обоих сервисов отвечает 200; `docker compose down -v`.
- [ ] Коммит `feat: project skeleton with two databases`.

### Task 2: Вход и роли

**Files:** `apps/api/src/auth/*`, `apps/api/src/db/demo-users.ts`, `tests/auth.test.ts`.

**Interfaces — Produces:** `POST /api/auth/login {login,password}` → 204 и cookie `sid` (`HttpOnly; SameSite=Strict; Path=/`), `POST /api/auth/logout` → 204, `GET /api/me` → `{id, name, role}`. Декораторы `@Roles('initiator'|'operator')`, `@Public()`, `@CurrentUser()`. Guard глобальный: маршрут без `@Roles` и `@Public` отвечает 403. Пользователи: `anna`, `boris` (initiator), `olga`, `oleg` (operator), пароль `demo`. Помощник тестов `loginAs(stack, login): Promise<Client>`.

- [ ] **Тесты:** неверный пароль и неизвестный логин дают одинаковый 401; нет cookie — 401; чужая роль — 403; после выхода прежняя cookie даёт 401; истёкшая сессия (`expires_at` в прошлом) — 401; `POST` с `Content-Type: text/plain` — 415; маршрут без декоратора — 403.
- [ ] Красный прогон, реализация (scrypt, `timingSafeEqual`, в БД хеш токена сессии, срок 12 часов), зелёный прогон, коммит `feat: demo login and server-side roles`.

## Этап 3. Основной путь

### Task 3: Ядро эмулятора

**Files:** `apps/emulator/src/{operations,executor,event-sender}.ts`, миграция, `tests/emulator-core.test.ts`.

**Interfaces — Produces:** контракт раздела 4 архитектуры с `Authorization: Bearer $EMULATOR_TOKEN`; `GET /control/executions?reference=` → `{reference, operation_id, executed_at}[]`; `GET /control/operations` → в том числе `post_count`. Настройки: `EXECUTION_DELAY_MS`, `CALLBACK_URL`, `CALLBACK_SECRET`.

- [ ] **Тесты:**
  - `повтор с тем же содержанием` → 200, тот же исход, `executions` = 1
  - `тот же ID, другое содержание` → 409; `OBJ-0000` → 422 и `GET` даёт 404; `OBJ-1099` → итог `failed`
  - `известный ID с неверным содержанием` → 409, не 422
  - `T-19`: 20 одновременных POST одной операции → одно исполнение по `reference`
  - `T-18a`: `SIGKILL` между 202 и исполнением, запуск → `succeeded`, одно исполнение
  - `обратный вызов повторяется`, пока получатель отвечает 503, затем доставлен один раз
  - `GET /operations` с `limit=2` по 5 операциям отдаёт 5 разных ID
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: external system emulator with durable executor`.

### Task 4: Создание и чтение заданий

**Files:** `apps/api/src/tasks/*`, `apps/api/src/exchange/audit.ts`, `tests/tasks.test.ts`.

**Interfaces — Produces:**
- `POST /api/tasks {idempotency_key: uuid, title ≤200, object_code ≤50, instructions ≤4000, confirm_similar?, corrects_task_id?}` → 201 новое, 200 то же; 409 с `code`: `KEY_REUSED {task_id}`, `SIMILAR_EXISTS {tasks}`, `NOT_CORRECTABLE`, `ALREADY_CORRECTED`; 400 — поля.
- `GET /api/tasks?cursor&limit&q&state`, `GET /api/tasks/:id`, `GET /api/report?from&to&cursor`.
- `initiatorStatus(op): { code, text, action: 'none'|'create_corrected'|'contact_operator', tone }` — таблица раздела 3 спеки, первая подходящая строка.
- `writeAudit(tx, { actor: Actor, entity: string, entityId: string, event: string, reason?: string, before?: unknown, after?: unknown }): Promise<void>`.
- `contentHash(input): string` — SHA-256 от полей после NFC и обрезки пробелов по краям.

- [ ] **Тесты:**
  - `T-01`: 20 одновременных запросов с одним ключом → один 201, остальные 200, один `task_id`, по одной строке в `operations` и `outbox`; другой текст → `KEY_REUSED` с тем же `task_id`
  - одинаковый ключ у двух авторов → два задания
  - `T-02`: новый ключ, то же содержание → `SIMILAR_EXISTS`; с `confirm_similar` и тем же ключом → 201; чужое похожее задание не раскрывается
  - `T-22a`: исправление активного → `NOT_CORRECTABLE`, снятого с контроля → `NOT_CORRECTABLE`, чужого → 404, второе одновременное → `ALREADY_CORRECTED`
  - чужое задание → 404 в карточке, в списке и отчёте отсутствует
  - `\u0000` в любом поле → 400
  - листание по 2 строки с добавлением между страницами: прежние строки без повторов и пропусков
  - `initiatorStatus`: по случаю на каждую строку таблицы
- [ ] Красный прогон, реализация (одна транзакция по разделу 5 архитектуры), зелёный прогон, коммит `feat: idempotent task creation`.

### Task 5: Применение внешнего факта

**Files:** `apps/api/src/exchange/{fact,lock,apply-fact,discrepancies}.ts`, `tests/apply-fact.test.ts`.

**Interfaces — Produces:**
- `parseFact(input: unknown): Fact | null` — `null`, если нет обязательных полей, версия не целая ≥ 1, у `succeeded` нет результата или у `failed` нет причины.
- `lockOperation(tx, id): Promise<OperationRow | null>` (`FOR NO KEY UPDATE`).
- `applyFact(tx, op: OperationRow, fact: Fact, ctx: { source: FactSource; actor: Actor }): Promise<Disposition>`.
- `openDiscrepancy(tx, { externalOperationId, kind: DiscrepancyKind, ours, theirs }): Promise<'opened' | 'exists'>` — уникальность (внешний ID, вид, отпечаток).

- [ ] **Тесты (на БД):** каждая строка таблиц «Доставка» и «Исполнение» спеки отдельным случаем, включая:
  - `T-06`: версия 3 `succeeded`, затем 2 `running` → `stale`, операция не изменилась
  - `T-16`: `succeeded` v3, затем `failed` v4 → `conflict`, операция прежняя, одно расхождение; снятая операция возвращается в `active` с записью от системы
  - факт по `rejected` → `accepted` и расхождение
  - факт по `needs_help` → `accepted`, строки `outbox` нет
  - `released` и поздний `succeeded` → `succeeded`, контроль `released`
  - повторный факт не увеличивает `row_version`
  - случайный порядок и повторы событий v1..v3 (200 перестановок) → всегда итог v3
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: single entry point for external facts`.

### Task 6: Отправка и приём результата

**Files:** `apps/api/src/exchange/{external-client,backoff,deliver,events.controller}.ts`, `worker.ts`, `tests/delivery.test.ts`, `tests/events.test.ts`.

**Interfaces — Produces:**
- `sendOperation(op, attemptId): Promise<SendOutcome>`; `SendOutcome = { kind: 'fact'; fact: Fact } | { kind: 'transient' | 'malformed' | 'id_conflict' | 'refused' ; detail: string } | { kind: 'rejected'; code: string; message: string }`.
- `nextDelayMs(attempt: number, cfg, random: () => number): number` — 5 с × 2^(n−1), не больше 600 с, ±20%.
- `deliverOnce(deps): Promise<'sent' | 'idle' | 'exhausted'>` — протокол раздела 5 архитектуры: лимит 10, аренда 30 с, таймаут 10 с.
- `POST /api/integration/events` по таблице раздела 4 архитектуры.

- [ ] **Тесты:**
  - `сквозной путь`: создать → `deliverOnce` → обратный вызов → `GET /api/tasks/:id` «Выполнено» с результатом, в отчёте есть
  - `T-03`: до результата «Принято, выполняется», в отчёте нет
  - результат раньше ответа на отправку → итог сохраняется
  - `T-05`: одно событие три раза, в том числе одновременно → один `applied`, три строки
  - `T-17`: неверная и отсутствующая подпись → 401, `inbox_events` пуст
  - не JSON, `\u0000`, неизвестная операция, `succeeded` без результата → 202 и `quarantined`
  - тело больше 64 КБ → 413
  - два `worker` и 50 операций → нет пересекающихся по времени попыток одной операции, 50 исполнений
  - `nextDelayMs`: границы для n = 1, 8, 10
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: deliver operations and receive results`.

### Task 7: Экраны инициатора

**Files:** `apps/web/src/*`, раздача статики из `api`, `tests/e2e/initiator.spec.ts`.

**Interfaces — Consumes:** маршруты задач 2 и 4. **Produces:** `useDraft()` (ключ и поля в `sessionStorage`, очистка только после 200/201), компоненты `StatusBadge`, `DataTable`, `Layout` для задачи 12.

- [ ] **Тесты (Playwright, полный стек):**
  - двойное нажатие при задержке ответа → одно задание в списке
  - обновление страницы во время зависшей отправки, повторная отправка → то же задание
  - 401 при отправке → вход → черновик на месте, одно задание
  - похожее задание → предупреждение со ссылкой → «Это другое поручение, создать» → два
  - `OBJ-0000` → «Отклонено внешней системой» → «Создать исправленное» с прежними данными → «Выполнено»
  - зелёная отметка есть только у «Выполнено»
  - `<img onerror>` в теме выводится текстом
- [ ] Красный прогон, реализация (обновление раз в 3 с, состояния загрузки, пустого списка и ошибки, доступ с клавиатуры), зелёный прогон, снимки экранов просмотреть, коммит `feat: initiator screens`.

**Контрольная точка 24 ч: 19.12 19:37.**

## Этап 4. Сбои и восстановление

### Task 8: Режимы сбоев и повторы

**Files:** `apps/emulator/src/{failure-modes,control.controller}.ts`, `tests/failures.test.ts`.

**Interfaces — Produces:** `PUT /control/failure-modes/:kind {enabled, remaining: number | null, params?}`, `GET /control/failure-modes`, `DELETE /control/failure-modes`. Виды: `unavailable`, `lose_response_after_execution`, `duplicate_event`, `delay_event {ms}`, `reorder_events`, `drop_event`, `malformed_response`, `malformed_event`, `hold_response {ms}`.

- [ ] **Тесты:**
  - `T-04`: потеря ответа + `delay_event`, затем повтор → `post_count` ≥ 2, у попыток разные `attempt_id`, одно исполнение **по `reference`**, «Выполнено»
  - порча для `T-04`: временно выдавать новый `operation_id` при повторе → тест падает; вывод приложить, порчу убрать
  - `T-07`: `unavailable` дольше лимита → `needs_help` после ровно 10 попыток
  - `T-08`: 422, `malformed_response`, `malformed_event` → второй попытки нет, причина сохранена
  - `T-21`: запись исхода падает каждый раз (триггер на `delivery_attempts`, ставит тест) → после лимита `needs_help`
  - `reorder_events`, `duplicate_event` → итог верный, лишние записаны
  - режимы сохраняются после перезапуска эмулятора
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: failure modes and bounded retries`.

### Task 9: Остановка процессов

**Files:** `tests/support/proxy.ts`, `tests/crash.test.ts`.

**Interfaces — Produces:** `startProxy(target): Promise<{ url; holdBeforeForward(): void; holdResponse(): void; release(): void; waitHeld(): Promise<void>; close() }>` — TCP-прокси.

- [ ] **Тесты:**
  - `T-11a`: `SIGKILL` `worker`, запрос удержан до эмулятора → новый `worker` → одно исполнение, попытка `abandoned`
  - `T-11b`: то же, удержан ответ после исполнения → `post_count` = 2, одно исполнение
  - `T-18b`: `SIGKILL` эмулятора после исполнения до ответа → то же
  - `SIGKILL` `api` сразу после 201 → задание есть и исполнено
  - `app-db` остановлена и запущена: `api` 503, затем 200; `worker` продолжает; процессы те же
  - 100 заданий, случайные `SIGKILL` `worker` и эмулятора 60 секунд → все завершены, по одному исполнению на `reference`
- [ ] Для T-11 красный прогон получить, временно отключив возврат аренды. Исправить найденное, зелёный прогон, коммит `test: survive process kills during exchange`.

## Этап 5. Работа оператора

### Task 10: Действия и очередь

**Files:** `apps/api/src/operator/*`, `tests/operator.test.ts`.

**Interfaces — Produces:**
- `GET /api/operator/queue?kind&cursor` → `{ type: 'operation'|'discrepancy'|'inbox', id, operation_id, reason, since, recommended_action, row_version }[]`; `GET /api/operator/operations?delivery&execution&control&q&cursor`; `GET /api/operator/operations/:id` (признаки, попытки, события, действия, история, `allowed_actions`).
- `POST /api/operator/operations/:id/{retry|query-state|release|return} {row_version, reason?}`; `POST /api/operator/operations/retry-batch {items: {id,row_version}[] ≤100}` → результат по каждой; `POST /api/operator/{discrepancies|inbox}/:id/close {row_version, reason}`.
- 409 `STALE {changed_by, changed_at, current}`, 409 `NOT_ALLOWED {current}`, 400 `REASON_REQUIRED`.

- [ ] **Тесты:**
  - `T-09`: снять → «не подтверждено», в очереди нет → поздний результат → «Выполнено»; каждое действие по отдельности не меняет `execution` и `external_version`
  - `T-13`: `release` и `retry` одновременно, 20 повторов → всегда одно 200 и одно 409 с именем
  - `T-14`: каждый переход и действие оставляет запись с автором, временем и причиной; число записей сверяется с числом изменений
  - `T-22b`: повтор `accepted` и `released` → `NOT_ALLOWED`
  - `T-07b`: `retry` после восстановления → тот же `operation_id`, «Выполнено»
  - `query-state`: 200 применяет факт, 404 пишет историю, недоступность → 502 и доставка прежняя
  - попытка `worker` во время сбоя не меняет `row_version`, если признаки прежние
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: operator queue and actions`.

### Task 11: Сверка

**Files:** `apps/api/src/reconcile/*`, `tests/reconcile.test.ts`.

**Interfaces — Produces:** `runReconciliation(deps, trigger: { actor: Actor }): Promise<{ runId; compared; fixed; opened; status: 'completed'|'failed' }>`; `POST /api/operator/reconciliation/runs` → 202 или 409 `ALREADY_RUNNING`; `GET /api/operator/reconciliation/runs`; `GET /api/operator/discrepancies?state&kind&cursor`; `GET /api/operator/metrics` → `{queue_size, oldest_unsent_at, last_successful_run_at}`.

- [ ] **Тесты:**
  - `T-15a`, `T-15b`: `drop_event`, затем только `query-state` / только сверка → «Выполнено»
  - `T-20`: по случаю на каждый `DiscrepancyKind`; повторный запуск новых не добавляет; закрытое не возвращается, с новыми данными возвращается; обрыв на второй странице → `failed`, `missing_externally` нет
  - операция принята после начала запуска → `missing_externally` нет
  - потерянный ответ при `needs_help` → сверка переводит в `accepted`
  - два запуска одновременно → один 409
- [ ] Красный прогон, реализация (advisory lock, страницы по 500, замок на каждую операцию отдельно), зелёный прогон, коммит `feat: reconciliation and discrepancies`.

### Task 12: Экраны оператора

**Files:** `apps/web/src/pages/operator/*`, `tests/e2e/operator.spec.ts`.

- [ ] **Тесты (Playwright):** для каждого сбоя — потеря ответа, долгая недоступность, неразборчивый ответ, неразборчивое событие, противоречие, потерянный результат — оператор проходит от очереди до понятного итога; снятие без причины невозможно; у второго оператора видно «запись уже изменил(а) …» и свежее состояние; групповой повтор показывает итог по каждой; адреса инициатора оператору недоступны, и наоборот.
- [ ] Красный прогон, реализация, зелёный прогон, снимки просмотреть, коммит `feat: operator screens`.

### Task 13: Панель эмулятора, права, демонстрационные данные

**Files:** `apps/emulator/src/panel/*`, `scripts/demo-seed.ts`, `tests/access-matrix.test.ts`, `tests/architecture.test.ts`.

- [ ] **Тесты:**
  - `T-10`: список маршрутов берётся из самого приложения; для каждого задана ожидаемая роль, новый маршрут без строки в таблице роняет тест; гость 401, чужая роль 403, чужое задание 404
  - `архитектура`: импортов между `apps/api` и `apps/emulator` нет; `execution =` в SQL есть только в `apply-fact.ts`; строки подключения к БД эмулятора в `apps/api` нет
  - панель: включить режим, увидеть число исполнений по `reference`
  - `npm run demo:seed` дважды подряд даёт один набор: по примеру каждого состояния через настоящий обмен
- [ ] Красный прогон, реализация, зелёный прогон, коммит `feat: emulator panel, demo data and access matrix`.

**Контрольная точка 44 ч: 20.12 15:37.**

## Этап 6. Проверка

### Task 14: 5000 заданий и 20 пользователей

**Files:** `load/{seed.ts,k6.js,check.ts,report.md}`, при необходимости миграция индексов.

- [ ] `load/seed.ts`: 5000 заданий со смесью состояний у 20 пользователей.
- [ ] `load/k6.js`: 20 VU, 10 минут, списки 60%, карточки 25%, создание 10%, действия оператора 5%; пороги p95 чтения < 300 мс, записи < 500 мс, ошибок < 1%. Ожидаемый 409 ошибкой не считается, но считается отдельно.
- [ ] `load/check.ts` после остановки нагрузки и опустошения очереди: потерянных 0, дважды исполненных по `reference` 0.
- [ ] Прогон на Compose. `report.md`: машина, версии, команда, полные цифры, в том числе неудачные прогоны, для какой работы этого достаточно. Коммит `test: load profile and report`.

### Task 15: Ревью и чистый запуск

- [ ] `/code-review` всего диапазона. Каждая подтверждённая ошибка: сначала падающий тест, затем исправление, отдельный коммит.
- [ ] Клон в новую папку, пустые тома, только команды README: запуск, данные, `npm run check`, e2e. Вывод сохранить в `docs/verification.md`.

**Контрольная точка 60 ч: 21.12 07:37, новых функций больше нет.**

## Этап 7. Сдача

### Task 16: Документы и архив

**Files:** `README.md`, `docs/demo.md`, `scripts/agent-sessions/pack.mjs` и тест.

- [ ] README: проблема, запуск, доступы, решения по D01-D08, проверки, ограничения, открытые вопросы. `docs/demo.md`: сценарий по каждому сбою с ожидаемым экраном.
- [ ] `pack.mjs`: реестр, копии журналов, `interventions.md`, инструкция, хеш коммита, список очисток. Тесты: секреты и cookie заменены метками, email и ID учётной записи удалены, связи `sessionId`/`agentId` целы, исходные журналы не изменены, архив от другого коммита не собирается.
- [ ] Показать кандидату состав архива и итоговый хеш. Публикация только после согласия.

## Порядок сокращения

Групповой «Повторить» (A-07) → панель эмулятора до API → оформление отчёта → сверка только вручную. Инварианты и тесты не сокращаем.
