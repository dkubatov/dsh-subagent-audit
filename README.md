# dsh-subagent-audit

Host-only плагин DSH для аудита субагентов. Дополняет session log и Trajectory:

- восстанавливает дерево локальных и внешних субагентов по сохранённым сессиям;
- показывает полную трассу нативных детей: reasoning, assistant-ответы, tool calls/results;
- логирует внешних детей на границе DSH: входные параметры, provider/model/effort (если известны), время, stop reason, финальный ответ;
- честно помечает недоступность внутренней трассы внешнего провайдера;
- экспортирует audit-бандл JSONL + Markdown, обогащая лог чата сведениями из сессий субагентов.

UI не изменяется: обогащение доступно только в экспорте для анализа.

## Статус

**Phase 1 реализована, покрыта тестами и прошла security-review (замечания из PR #1 исправлены).** Плагин ещё не установлен в живой профиль DSH и не проверен на реальной сессии — установка требует отдельного разрешения. План и границы фаз — [PLAN.md](PLAN.md).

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

- `.gitignore` — игнорирует весь каталог экспорта, чтобы сырые логи не попали в коммит.
- `parent.raw.jsonl` — исходный лог родителя без изменений.
- `parent.enriched.jsonl` — те же события плюс `audit`-ссылки на дочерний запуск у `tool/call`, `subagent/catalog` и settlement-сообщений.
- `parent.chat.md` — читаемый лог чата; вызовы субагентов раскрыты inline (input, output, ссылка на трассу).
- `subagents.jsonl` — одна машиночитаемая запись на ребёнка: вход, выход, статус, доступность трассы.

### Live-запись

Lifecycle-события `subagent/start`/`subagent/end` и точная корреляция с вызовом инструмента через `tools/execute` пишутся в:

```text
$DSH_HOME/state/subagent-audit/runs.jsonl
```

Экспорт работает и по одним сохранённым сессиям; live-записи добавляют точную привязку input к child и fallback для финального ответа. Файл создаётся с правами `0600` (каталог — `0700`): записи содержат промпты и ответы субагентов всех воркспейсов профиля.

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
docs/SECURITY-GATE.md
SECURITY.md
icon.svg
```

## Проверки

```bash
npm test
npm run check
```

`npm test` — 73 unit-теста (parsing/matching, tree, export, path safety, workspace scoping, recorder, corrupt data); по `node --test --experimental-test-coverage` все модули `lib/` покрыты по строкам на 100 %. `npm run check` — `node --check` для всех модулей и тестов.

### Daybreak Security Review — обязательный gate

Definition of Done этого репозитория требует security-review в режиме diff для
диапазона PR и отсутствия открытых находок Critical/High. Процедура, формат
доказательств в PR и порядок работы с находками — [docs/SECURITY-GATE.md](docs/SECURITY-GATE.md);
политика безопасности и инварианты — [SECURITY.md](SECURITY.md).

## Ограничения

- Внутренние reasoning/tool calls внешних провайдеров DSH не получает. Phase 1 фиксирует их границу и финальный результат; глубокий перехват конкретного runtime — phase 2.
- Аудит ограничен воркспейсом вызывающей сессии: доступны только сессии, чей записанный `cwd` совпадает с рабочим каталогом вызывающей сессии или лежит внутри него. `session_id` из другого воркспейса — ошибка; дочерняя сессия вне воркспейса показывается без содержимого (`trace.reason = "unauthorized"`), live-записи такого ребёнка не используются. У вызывающей сессии без записанного `cwd` аудит невозможен.
- Экспорт разрешён только внутри cwd; абсолютные пути и выход за пределы рабочего каталога отклоняются. Существующий каталог допускается, только если это предыдущий экспорт (`manifest.json` с `format: dsh-subagent-audit/v1`), иначе файлы проекта не перезаписываются.
- Ошибки чтения сессий доходят до модели в виде безопасных кодов (`session log is unavailable`, `session target is outside the caller workspace`); полный текст пишется в лог оператора.
- Новые session event types не добавляются; audit store — plugin-owned данные.
- Нет Client UI.
