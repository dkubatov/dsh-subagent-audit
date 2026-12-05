# План: плагин аудита субагентов DSH

Статус: **phase 1 реализована; R1–R11 независимого security-ревью внесены** (100 unit-тестов, `node --check`). Плагин не установлен в живой профиль и не проверен на реальной сессии — установка требует отдельного разрешения. Daybreak Security Review нового HEAD — обязательный gate, результат фиксируется в PR. UI-изменения не нужны; обогащение — только в экспорте логов для анализа. Решение пользователя от 2026-12-05.

## Цель

Host-only bundle `dsh-subagent-audit`, который дополняет session log и Trajectory:

- восстанавливает дерево субагентов по сохранённым сессиям;
- даёт полную трассу нативных детей: reasoning, assistant-текст, tool calls/results;
- фиксирует внешних детей на границе DSH: входные параметры, provider/model/effort (если известны), время, stop reason, финальный ответ;
- честно помечает недоступность внутренней трассы внешнего провайдера;
- экспортирует audit-бандл для анализа: raw/enriched JSONL + Markdown;
- не меняет UI и не добавляет новых session event types.

## Подтверждённые API DSH 0.2.2-rc.5

Host events:

- `subagent/start(info: SubagentRunInfo)` — `runId`, `provider`, `parentSessionId`, `id`, `local`;
- `subagent/end(info: SubagentRunEndInfo)` — те же поля + `stopReason`, `lastAssistantMessage?`;
- `tools/execute(exec, next)` — waterfall вокруг вызова инструмента; даёт `name`, `arguments`, `callId`, `agent`.

Session events (хранятся в логах, доступны через `sessionQuery.readSession`):

- `subagent/catalog` в логе родителя — `childId`, `childCreatedAt`, `mode` (`one-shot`/`continuable`/`external`/`unknown`), `label?`, `name?`;
- `subagent/descriptor` в логе нативного ребёнка — `provider`, `mode`, `label?`, `agentProvider?`, `agentModel?`, `agentReasoningEffort?`;
- settlement-сообщение в логе родителя (`user/message` с `source.kind = "subagent-settled"`) — `senderSessionId`, `stopReason`, summary и closing text.

Сервисы:

- `sessionQuery.readSession(sessionId)` — полный лог сессии;
- `sessionQuery.traceSession(sessionId)` — родословная; доступна как fallback, phase 1 строит дерево по `subagent/catalog`;
- `subagents.listDescendants(rootSessionId)` — live-дерево; не требуется для offline-экспорта.

Важно: `subagent/catalog` — не Host event, а session event. Внешние дети не имеют локальной сессии, поэтому их внутренняя трасса недоступна по определению.

## Phase 1 — аудит по логам + граница внешних (реализована)

1. Host-only bundle: `package.json` с `dsh.bundle.patch`, `cordis.patch.yml`, `index.js`, `lib/`, `locale/`, `icon.svg`, docs.
2. Live recorder: `subagent/start`/`subagent/end` + корреляция с `tools/execute`; JSONL в `$DSH_HOME/state/subagent-audit`.
3. Offline indexer: `subagent/catalog` + `tool/call` родителя; для нативных детей — `sessionQuery.readSession(childId)`; для внешних — settlement + live record, без фейковой трассы.
4. Tool `subagent_audit`:
   - `tree` — дерево субагентов и статусы;
   - `read` — транскрипт одного ребёнка (нативный) или граница (внешний);
   - `export` — audit-бандл в каталог внутри cwd.
5. Export: каждый раз новый каталог; `manifest.json`, `.gitignore`, `parent.raw.jsonl`, `parent.enriched.jsonl`, `parent.chat.md`, `subagents.jsonl` с историей `runs`, `subagents/<id>.raw.jsonl`, `subagents/<id>.chat.md`.
6. Тесты: parsing/matching, workspace scoping, новый каталог/отказ перезаписи, symlink/parallel export, fork-суффикс/циклы, ALS-корреляция, runId-история, лимиты/отмена, отсутствие скрытой обрезки, private modes, corrupt data.
7. Установка локального bundle через Plugins → Add plugin — только после отдельного разрешения пользователя.

## Формат экспорта

`parent.enriched.jsonl` — те же события родителя, что и в raw, плюс необязательное поле `audit`:

- на `tool/call`: `{ runId, childId, name, mode, local }`;
- на `subagent/catalog`: `{ childId, name, mode, label }`;
- на settlement-сообщении: `{ childId, stopReason }`.

`subagents.jsonl` — одна запись на ребёнка: входные параметры, финальный ответ, stop reason, наличие трассы и путь к ней.

`parent.chat.md` — читаемый лог чата; вызовы субагентов раскрыты inline (input/output/link на трассу). `subagents/<id>.chat.md` — читаемая трасса нативного ребёнка. Внешние дети получают явную пометку «internal trace unavailable».

## Phase 2 — глубокий аудит внешних провайдеров

Инструментировать конкретный внешний runtime (например, `dsh-subagent-codex-next`) и передавать reasoning/assistant/tool-call/tool-result в plugin-owned store. API инструмента не меняется; добавляется provider hook `ctx.subagentAudit.recordFrame()`. Требует форка/патча runtime и проверки протокола.

## Definition of Done

Задача закрывается только после прохождения обязательного gate — Daybreak
Security Review в режиме diff с отсутствием открытых находок Critical/High.
Правила: `AGENTS.md` (Definition of Done), `docs/SECURITY-GATE.md`, `SECURITY.md`.

## Ограничения

- Не изменять DSH core, живой профиль и `dsh-subagents-plugin`.
- Не добавлять новые session event types; audit store — plugin-owned данные.
- Внешние внутренние reasoning/tool calls недоступны до phase 2; вывод это явно показывает.
- Экспорт только в новый каталог внутри cwd; существующий каталог, абсолютные пути, `..` и symlink-побег отклоняются.
- Workspace-scoping: `session_id` и каждая дочерняя сессия проверяются по записанному `cwd` вызывающей сессии (сам каталог или подпапка); чужие сессии не читаются, дочерние вне воркспейса показываются без содержимого. Live-записи проверяются по `parentSessionId`/`runId`; без `cwd` у вызывающей сессии аудит невозможен.
- Ошибки сервиса сессий не попадают в контекст модели в сыром виде (только безопасные коди), полный текст — в лог.
- Live-store ограничен по размеру/числу записей, создаётся с правами `0600`/`0700`; экспорт — `0600`/`0700` плюс `.gitignore`. Лимиты сессий/событий/экспорта и отмена сигналом документированы в README.
- Нет Client UI в phase 1; результат — model-facing tool + audit files. Windows ACL не проверялся (NOT RUN).
- Не устанавливать плагин в живой профиль без отдельного разрешения.
