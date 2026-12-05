# dsh-subagent-audit

Host-only плагин DSH для аудита субагентов. Дополняет session log и Trajectory:

- восстанавливает дерево локальных и внешних субагентов по сохранённым сессиям;
- показывает полную трассу нативных детей: reasoning, assistant-ответы, tool calls/results;
- логирует внешних детей на границе DSH: входные параметры, provider/model/effort (если известны), время, stop reason, финальный ответ;
- честно помечает недоступность внутренней трассы внешнего провайдера;
- экспортирует audit-бандл JSONL + Markdown, обогащая лог чата сведениями из сессий субагентов.

UI не изменяется: обогащение доступно только в экспорте для анализа.

## Статус

**Phase 1 реализована и покрыта тестами.** Плагин ещё не установлен в живой профиль DSH и не проверен на реальной сессии — установка требует отдельного разрешения. План и границы фаз — [PLAN.md](PLAN.md).

## Репозиторий

Публичный: [github.com/dkubatov/dsh-subagent-audit](https://github.com/dkubatov/dsh-subagent-audit). Отдельный от `dsh-subagents-plugin` (fork Codex-провайдера); зависимости от его кода нет.

## Установка

Локальный bundle ставится через **Plugins → Add plugin** с указанием каталога этого репозитория. Установка меняет профиль DSH и выполняется только с разрешения пользователя.

## Использование

После активации плагина модель получает tool `subagent_audit`:

- `tree` — дерево субагентов для сессии (по умолчанию текущей);
- `read` — транскрипт нативного ребёнка либо граница внешнего;
- `export` — audit-бандл в каталог внутри cwd.

Примеры запросов:

```text
subagent_audit action=tree
subagent_audit action=read name=agent-1
subagent_audit action=export out_dir=audit/run-1
```

### Формат экспорта

```text
manifest.json
parent.raw.jsonl
parent.enriched.jsonl
parent.chat.md
subagents.jsonl
subagents/<childId>.raw.jsonl   # только нативные
subagents/<childId>.chat.md     # только нативные
```

- `parent.raw.jsonl` — исходный лог родителя без изменений.
- `parent.enriched.jsonl` — те же события плюс `audit`-ссылки на дочерний запуск у `tool/call`, `subagent/catalog` и settlement-сообщений.
- `parent.chat.md` — читаемый лог чата; вызовы субагентов раскрыты inline (input, output, ссылка на трассу).
- `subagents.jsonl` — одна машиночитаемая запись на ребёнка: вход, выход, статус, доступность трассы.

### Live-запись

Lifecycle-события `subagent/start`/`subagent/end` и точная корреляция с вызовом инструмента через `tools/execute` пишутся в:

```text
$DSH_HOME/state/subagent-audit/runs.jsonl
```

Экспорт работает и по одним сохранённым сессиям; live-записи добавляют точную привязку input к child и fallback для финального ответа.

## Структура

```text
package.json
cordis.patch.yml
index.js
lib/
  catalog.js    # parsing session events + matching
  config.js
  export.js     # audit bundle + path safety
  indexer.js    # tree/model builder
  recorder.js   # live subagent lifecycle recording
  render.js     # Markdown rendering
  store.js      # append-only JSONL
  tool.js       # subagent_audit tool
  util.js
tests/
locale/
docs/DETAIL.md
icon.svg
```

## Проверки

```bash
npm test
npm run check
```

`npm test` — 22 unit-теста (parsing/matching, tree, export, path safety, recorder, corrupt data). `npm run check` — `node --check` для всех модулей и тестов.

## Ограничения

- Внутренние reasoning/tool calls внешних провайдеров DSH не получает. Phase 1 фиксирует их границу и финальный результат; глубокий перехват конкретного runtime — phase 2.
- Экспорт разрешён только внутри cwd; абсолютные пути и выход за пределы рабочего каталога отклоняются.
- Новые session event types не добавляются; audit store — plugin-owned данные.
- Нет Client UI.
