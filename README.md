# dsh-subagent-audit

Host-only плагин DSH для аудита субагентов. Дополняет session log и Trajectory:

- восстанавливает дерево локальных и внешних субагентов по сохранённым сессиям;
- показывает полную трассу нативных детей: reasoning, assistant-ответы, tool calls/results;
- логирует внешних детей на границе DSH: входные параметры, provider/model/effort (если известны), время, stop reason, финальный ответ;
- честно помечает недоступность внутренней трассы внешнего провайдера;
- экспортирует audit-бандл JSONL + Markdown, обогащая лог чата сведениями из сессий субагентов.

UI не изменяется: обогащение доступно только в экспорте для анализа.

## Статус

**Phase 1 реализована; исправления независимого security-ревью R1–R11 внесены.** Плагин не установлен в живой профиль DSH и не проверен на реальной сессии — установка и интеграционные проверки требуют отдельного разрешения. Daybreak Security Review нового HEAD — обязательный gate; его результат фиксируется в PR, а не в этом файле. План и границы фаз — [PLAN.md](PLAN.md).

## Репозиторий

Публичный: [github.com/dkubatov/dsh-subagent-audit](https://github.com/dkubatov/dsh-subagent-audit). Отдельный от `dsh-subagents-plugin` (fork Codex-провайдера); зависимости от его кода нет.

## Установка

Локальный bundle ставится через **Plugins → Add plugin** с указанием каталога этого репозитория. Установка меняет профиль DSH и выполняется только с разрешения пользователя.

## Использование

После активации плагина модель получает tool `subagent_audit`:

- `tree` — дерево субагентов для сессии (по умолчанию текущей);
- `read` — транскрипт нативного ребёнка либо граница внешнего;
- `export` — audit-бандл в новый каталог внутри cwd.

Примеры запросов:

```text
subagent_audit action=tree
subagent_audit action=read name=agent-1
subagent_audit action=export out_dir=audit/run-1
```

### Workspace scoping

Аудит доступен только для сессий, чей записанный `cwd` совпадает с `cwd` вызывающей сессии или лежит внутри него. Это проверяется для корневой сессии и для каждого ребёнка. Чужой корень — ошибка; чужой ребёнок показывается без prompt/output/tool args/route и без trace-файлов. Вызывающая сессия без записанного `cwd` не может аудировать ничего. Эффективный `cwd` экспорта также обязан лежать внутри авторизованного workspace.

### Формат экспорта

Каждый `export` создаёт **новый** каталог; существующий каталог, включая предыдущий audit-бандл, не переиспользуется. Абсолютные `out_dir`, `..`, symlink-родители за пределами workspace и symlink-цели отклоняются. Каталог создаётся эксклюзивно, файлы — через `wx` (не перезаписывают чужие файлы и не следуют symlink). При ошибке удаляются только созданные этим экспортом пути.

```text
manifest.json
.gitignore
parent.raw.jsonl
parent.enriched.jsonl
parent.chat.md
subagents.jsonl
subagents/<childId>.raw.jsonl   # только нативные
subagents/<childId>.chat.md     # только нативные
```

- `.gitignore` (`*`) — дополнительный барьер, не контроль доступа.
- `parent.raw.jsonl` — исходный лог родителя без изменений.
- `parent.enriched.jsonl` — те же события плюс `audit`-ссылки на дочерний запуск у `tool/call`, `subagent/catalog` и settlement-сообщений.
- `parent.chat.md` — читаемый лог чата; вызовы субагентов раскрыты inline (input, output, ссылка на трассу). Блоки не обрезаются.
- `subagents.jsonl` — одна запись на ребёнка с историей `runs` (runId, input, output, status), входом, выходом, статусом и доступностью трассы. Для continuable-ребёнка старые запуски не смешиваются с новым: верхние поля относятся к последнему запуску, история — в `runs`.
- Для fork-ребёнка учитывается `inheritedEventCount`: catalog/tool calls/settlement/descriptor берутся только из собственного суффикса; унаследованный префикс не создаёт ложных детей.

### Live-запись

Lifecycle-события `subagent/start`/`subagent/end` и корреляция с вызовом инструмента через `tools/execute` пишутся в:

```text
$DSH_HOME/state/subagent-audit/runs.jsonl
```

Корреляция использует `AsyncLocalStorage` вокруг dispatch, поэтому перекрывающиеся асинхронные делегирования не забирают input друг друга. Если надёжного frame нет, `input = null`; плагин не выдаёт догадку за exact. Собственный `subagent_audit` и `excludedToolNames` не считаются делегированиями. Запуски связываются по `runId` и проверенному `parentSessionId`.

Файл создаётся с правами `0600`, каталог — `0700` (POSIX). Записи содержат промпты и ответы субагентов профиля; автоматической ротации нет. При достижении лимита новые записи не пишутся, старые не удаляются; `runs.jsonl` нужно архивировать/ротировать вручную.

### Лимиты

| Настройка | По умолчанию | Поведение |
|---|---:|---|
| `maxDepth` | 12 | глубже — `limits.depthTruncated` |
| `maxSessions` | 200 | превышение — model-safe `limit-exceeded` |
| `maxEventsPerSession` | 200000 | превышение — `limit-exceeded`, без частичного аудита |
| `maxStoreBytes` | 10 MiB | чтение/запись store ограничены; `limits.liveStoreTruncated` |
| `maxStoreRecords` | 50000 | чтение store ограничено |
| `maxExportBytes` | 50 MiB | экспорт отклоняется без записи файлов |
| `maxReadChars` | 20000 | `read` обрезает результат и помечает это |

## Структура

```text
package.json
cordis.patch.yml
index.js
lib/
  catalog.js    # parsing session events + matching
  config.js     # limits and defaults
  export.js     # new-directory bundle + path safety
  indexer.js    # tree/model builder + run history
  recorder.js   # ALS lifecycle recording
  render.js     # full Markdown rendering
  store.js      # bounded, private JSONL
  tool.js       # subagent_audit tool
  util.js
  workspace.js  # cwd normalization/scoping
scripts/check.mjs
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

`npm test` — 100 unit-тестов: workspace scoping, export path safety, symlink/parallel export, fork inheritance/cycles, ALS correlation, runId history, limits/cancellation, truncation, private modes, corrupt data. `npm run check` — переносимый Node.js-скрипт `node --check` для всех JS/MJS-файлов.

Проверено на Linux (Node.js 24.21.0). Windows-прогон **NOT RUN**; Windows ACL для `0600/0700` не эквивалентен POSIX mode и требует отдельной проверки.

### Daybreak Security Review — обязательный gate

Definition of Done требует security-review в режиме diff для диапазона PR и отсутствия открытых находок Critical/High. Процедура, формат доказательств в PR и порядок работы с находками — [docs/SECURITY-GATE.md](docs/SECURITY-GATE.md); политика безопасности и инварианты — [SECURITY.md](SECURITY.md).

## Ограничения

- Внутренние reasoning/tool calls внешних провайдеров DSH не получает. Phase 1 фиксирует их границу и финальный ответ; глубокий перехват конкретного runtime — phase 2.
- Аудит ограничен воркспейсом вызывающей сессии; чужие сессии не читаются, чужие дети показываются без содержимого (`trace.reason = "unauthorized"`).
- Экспорт — только в новый каталог внутри cwd; существующие каталоги и абсолютные пути отклоняются.
- Ошибки чтения сессий доходят до модели только безопасными кодами; полный текст — в лог оператора.
- Markdown-экспорт содержит исходный текст сессий; redaction не выполняется, публиковать raw logs нельзя.
- Новые session event types не добавляются; audit store — plugin-owned данные.
- Нет Client UI.
