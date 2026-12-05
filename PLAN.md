# План: плагин аудита субагентов DSH

Статус: **черновик, не утверждён**. Реализация начинается после подтверждения пользователем.

## Цель

Создать Host-only bundle `dsh-subagent-audit`, который дополняет session log и Trajectory:

- восстанавливает дерево субагентов по сохранённым сессиям;
- даёт полную трассу локальных детей: reasoning, assistant-текст, tool calls/results;
- логирует внешних детей на границе DSH: prompt, provider/model/effort (если известны), время, stop reason, финальный ответ;
- помечает недоступность внутренней трассы внешнего провайдера;
- экспортирует audit-бандл JSONL + Markdown;
- предоставляет hook для будущего глубокого аудита внешних провайдеров.

## Фаза 1 — аудит по существующим логам + границы внешних

1. Host-only bundle: `package.json` с `dsh.bundle.patch`, `cordis.patch.yml`, `index.js`, locale/icon/README.
2. Live recorder: подписка на `subagent/start`/`subagent/end`, JSONL store в `$DSH_HOME/state/subagent-audit`.
3. Indexer: parent events (`subagent/catalog`, tool calls/results, settlement notices), `sessionQuery.traceSession` для локальных детей.
4. Transcript reader: локальные child sessions читаются полностью; внешние — boundary metadata + final answer.
5. Tool `subagent_audit`:
   - `tree` — дерево субагентов;
   - `read` — транскрипт одного ребёнка;
   - `export` — manifest/runs/transcripts.
6. Provider hook `ctx.subagentAudit.recordFrame()` — API и формат для будущей deep-инструментации; текущие провайдеры его не вызывают.
7. Тесты: parsing, matching, authorization, export, live recorder, external unavailable, corrupt data.
8. Установка локального bundle через Plugins → Add plugin; проверка в новой сессии.

## Фаза 2 — глубокий аудит внешних провайдеров

Отдельный этап: инструментировать конкретный внешний runtime (например, Codex subscription) и передавать reasoning/assistant/tool-call/tool-result через `ctx.subagentAudit.recordFrame()`. Требует форка/патча runtime и проверки протокола; API инструмента не меняется.

## Ограничения

- Не изменять DSH core, существующий профиль и `dsh-subagents-plugin`.
- Не добавлять новые session event types; audit store — plugin-owned данные.
- Внешние внутренние reasoning/tool calls недоступны до фазы 2; UI/вывод должен явно это показывать.
- Экспорт только внутри cwd; cross-workspace доступ запрещён.
- Нет Client UI в фазе 1; результат — model-facing tool + audit files.
