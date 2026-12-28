# dsh-subagent-audit — DeepSeek Harness (DSH) subagent audit plugin

> See Russian README below.

**Audit what your subagents actually did.** `dsh-subagent-audit` is a host-only plugin for DeepSeek Harness (DSH) that turns native session traces and external-agent boundaries into one auditable tree, correlates parent tool calls with child run history, and exports a bounded JSONL/Markdown audit bundle.

## Why this plugin

Native DSH subagents already write session logs, but a multi-agent session is spread across separate child logs, parent tool calls, catalog rows, and settlement messages. External agents do not create a local child session at all: DSH sees only the delegation boundary and final result.

This plugin closes the audit gap:

- **One tree instead of scattered logs** — reconstruct nested subagent structure, labels, names, statuses, and activations.
- **Run-level correlation** — connect parent delegation calls to native child sessions and external runs; keep repeated activations of continuable children separate.
- **External-agent visibility** — record provider, requested model/effort, prompt, status, stop reason, and final answer where DSH exposes them.
- **Reproducible handoff** — export raw and enriched parent logs, a readable chat, per-child traces, and a machine-readable subagent index in one bundle.
- **Audit safety** — workspace scoping, canonical path checks, bounded processing, explicit incompleteness markers, and descriptor-relative export on Linux.

The plugin does not invent additional native reasoning or tool calls. It makes the data DSH already records usable for audit, review, and incident analysis, and adds the boundary data that external providers otherwise leave out.

### Who it is for

- Debugging multi-agent and subagent delegations.
- Reviewing which child agent produced a result and under which run/activation.
- Incident analysis and audit handoff with a self-contained bundle.
- Tracking external and non-native agents alongside native DSH sessions.

## Features

- Host-only DSH bundle with no UI changes and no new session event types.
- Tool `subagent_audit` with `tree`, `read`, and `export` actions.
- Native child trace access: user/assistant messages, reasoning, tool calls/results, descriptors, and inherited-prefix accounting.
- External-agent boundary records when no local child session exists.
- Live lifecycle recording (`subagent/start`, `subagent/end`) with exact tool-call correlation through `AsyncLocalStorage` when available.
- Workspace-scoped authorization using canonical real paths; unavailable or ambiguous children fail closed.
- Structured limits for sessions, events, fields, store size, nodes, correlation work, and export size, with explicit truncation/degradation reporting.
- Linux descriptor-relative export with `O_NOFOLLOW`, identity checks, private permissions, and a `.gitignore` in every bundle.

## Installation

Published npm package: [`dsh-subagent-audit`](https://www.npmjs.com/package/dsh-subagent-audit).

Install it through DSH Plugin Manager using the bundle target `dsh-subagent-audit`, or install a local checkout with **Plugins → Add plugin** and select the repository directory. Installing changes the DSH profile and requires user permission.

## Compatibility

The published `0.1.1` package is paired with DSH `0.2.2-rc.5`. Branch `next` carries the unpublished `0.1.2-rc.1` candidate for DSH `0.3.0-rc.4`, `0.3.0-rc.5`, and `0.4.0-rc.1` (`latest` and `next` now point to `0.4.0-rc.1`); the candidate requires Node.js `^24.22.3 || >=26.13.1`. It installed and booted in isolated profiles on all three versions; in the DSH `0.4.0-rc.1` profile the registered `subagent_audit` tool was invoked directly for `tree` and `export`, while model-driven invocation was not run. See [COMPATIBILITY.md](COMPATIBILITY.md) for the full verification status. The candidate is not published.

Check upstream npm dist-tags with `npm run check:upstream` (or `node tools/check-upstream-releases.mjs --json`). Exit codes are `0` for no drift, `1` for tracked tag drift, and `2` for invalid input or registry failure. Add `--report <path>` to write a Markdown report. The watcher detects release metadata changes; it does not prove plugin compatibility or update the matrix automatically.

## Usage

After activation, the model receives the `subagent_audit` tool:

```text
subagent_audit action=tree
subagent_audit action=read name=agent-1
subagent_audit action=export out_dir=audit/run-1
```

- `tree` — show the subagent tree for the current or selected session.
- `read` — show a native child transcript or an external-agent boundary.
- `export` — write a new audit bundle inside the caller's working directory.

Audit access is limited to the caller's workspace and subdirectories. Export requires a new directory and the safe Linux `/proc/self/fd` mechanism; if descriptor-relative export is unavailable, export is refused before creating a bundle.

## Export bundle

```text
manifest.json
parent.raw.jsonl
parent.enriched.jsonl
parent.chat.md
subagents.jsonl
subagents/<childId>.raw.jsonl   # native child only
subagents/<childId>.chat.md     # native child only
```

- `parent.raw.jsonl` is the original parent event log.
- `parent.enriched.jsonl` adds audit links to delegation calls, catalog rows, and settled messages.
- `parent.chat.md` renders the parent conversation with subagent runs inline.
- `subagents.jsonl` contains one machine-readable record per child, including activation history where available.
- Native child raw logs preserve the source events; Markdown views are projections with inherited prefixes and truncation explicitly marked.
- External children have no internal trace by design: only the boundary request/result is recorded.

See [docs/DETAIL.md](docs/DETAIL.md) for the full data model and [SECURITY.md](SECURITY.md) for the security boundaries.

## Safety and limitations

- Raw logs and exported bundles are **not redacted** and may contain prompts, answers, tool arguments, and other sensitive data. Treat them as private.
- External providers do not expose internal reasoning or tool calls to DSH. Those fields remain unavailable; full external runtime tracing is a later phase.
- Native logs retain the detail already recorded by DSH. The plugin does not create a deeper native trace, and the visible Markdown is intentionally a bounded projection.
- Live recording is enabled by default and stores lifecycle metadata under the plugin data directory.
- Bounded processing can omit content when configured limits are reached; the result is marked incomplete rather than reported as a complete audit.
- Windows ACL behavior is not verified. On Linux, secure export needs `/proc/self/fd`.
- The published plugin was smoke-tested in a DSH web profile on a saved session. The unpublished `0.1.2-rc.1` candidate was installed and booted in isolated DSH `0.3.0-rc.4` and `0.3.0-rc.5` profiles on Node `24.22.3`, and in an isolated DSH `0.4.0-rc.1` profile on Node `24.24.0`; the live tool catalog was not inspected, and no model-driven call was made because the isolated profiles had no credentials.

## Verification

```bash
npm test
npm run coverage
npm run check
```

- `npm test` runs the test suite.
- `npm run coverage` enforces coverage thresholds for production files: at least 99% lines, 93% branches, and 100% functions.
- `npm run check` validates JavaScript/MJS syntax.

Project status and roadmap are documented in [PLAN.md](PLAN.md).

## Roadmap

1. **Phase 1 — current:** host-only audit plugin, native/external boundary capture, run correlation, hardened store, bounded export, npm distribution, and regression coverage.
2. **Phase 1 hardening:** isolated real-DSH integration tests, Windows-safe export support/ACL verification, and operational validation on large sessions.
3. **Phase 2:** instrument selected external runtimes so their internal reasoning and tool traces can be stored alongside the existing boundary records. This is a separate design and implementation effort.

**Topics / search terms:** DeepSeek Harness, DSH, DSH plugin, subagent audit, subagent tracing, agent observability, AI agent audit, session tree, chat export, audit log, external agents, trace export.

## License

MIT — see [LICENSE](LICENSE).

---

# dsh-subagent-audit — плагин аудита субагентов DeepSeek Harness (DSH)

**Аудит того, что реально сделали субагенты.** `dsh-subagent-audit` — host-only плагин DeepSeek Harness (DSH), который объединяет трассы нативных сессий и границы внешних агентов в одно аудируемое дерево, связывает родительские tool calls с историей запусков и экспортирует ограниченный JSONL/Markdown-бандл для проверки.

## Зачем нужен плагин

Нативные субагенты DSH уже пишут журналы сессий, но мультиагентная работа разнесена по дочерним логам, родительским вызовам, catalog-записям и settlement-сообщениям. У внешних агентов локальной дочерней сессии нет вообще: DSH видит только границу делегирования и итоговый ответ.

Плагин закрывает разрыв для аудита:

- **Одно дерево вместо разрозненных логов** — вложенная структура субагентов, имена, метки, статусы и активации.
- **Корреляция запусков** — связь родительского вызова с нативной сессией ребёнка или внешним запуском; повторные активации continuable-ребёнка не смешиваются.
- **Видимость внешних агентов** — provider, запрошенные model/effort, prompt, статус, stop reason и финальный ответ в пределах того, что отдаёт DSH.
- **Воспроизводимая передача** — raw/enriched-лог родителя, читаемый чат, трассы детей и машинный индекс субагентов в одном каталоге.
- **Безопасность аудита** — ограничение workspace, канонические проверки путей, лимиты обработки, явные признаки неполноты и descriptor-relative экспорт на Linux.

Плагин не создаёт дополнительных reasoning или tool calls для нативных агентов. Он делает уже записанные DSH данные пригодными для аудита, разбора и анализа инцидентов и добавляет границу запуска для внешних провайдеров.

### Для чего подходит

- Отладка мультиагентных и субагентских делегирований.
- Проверка, какой ребёнок и какая активация дали результат.
- Анализ инцидентов и передача самодостаточного audit-бандла.
- Учёт внешних и ненативных агентов наряду с нативными сессиями DSH.

## Возможности

- Host-only DSH bundle: без изменений UI и без новых типов событий сессии.
- Инструмент `subagent_audit` с действиями `tree`, `read` и `export`.
- Доступ к нативной трассе: сообщения, reasoning, tool calls/results, descriptors и учёт унаследованного префикса.
- Запись границы внешнего агента, когда локальной дочерней сессии нет.
- Live-запись lifecycle-событий (`subagent/start`, `subagent/end`) и точная корреляция tool calls через `AsyncLocalStorage`, когда она доступна.
- Авторизация в workspace по каноническим путям; недоступные и неоднозначные дети отклоняются безопасно.
- Лимиты на сессии, события, поля, размер store, число узлов, корреляцию и экспорт с явной маркировкой обрезки и деградации.
- Descriptor-relative экспорт на Linux с `O_NOFOLLOW`, проверкой identity, приватными правами и `.gitignore` в каждом bundle.

## Установка

Опубликованный npm-пакет: [`dsh-subagent-audit`](https://www.npmjs.com/package/dsh-subagent-audit).

Установите его через Plugin Manager DSH с target `dsh-subagent-audit` или укажите локальный каталог репозитория через **Plugins → Add plugin**. Установка меняет профиль DSH и требует разрешения пользователя.

## Совместимость

Опубликованный пакет `0.1.1` сопоставлен с DSH `0.2.2-rc.5`. Ветка `next` содержит неопубликованный кандидат `0.1.2-rc.1` для DSH `0.3.0-rc.4`, `0.3.0-rc.5` и `0.4.0-rc.1` (`latest` и `next` теперь указывают на `0.4.0-rc.1`); кандидату нужен Node.js `^24.22.3 || >=26.13.1`. Он установлен и запущен в изолированных профилях всех трёх версий; в профиле DSH `0.4.0-rc.1` зарегистрированный инструмент `subagent_audit` был напрямую вызван для `tree` и `export`, а вызов через модель не проверялся. Полный статус — в [COMPATIBILITY.md](COMPATIBILITY.md). Кандидат не опубликован.

Проверить npm dist-tags upstream можно командой `npm run check:upstream` (или `node tools/check-upstream-releases.mjs --json`). Коды завершения: `0` — drift нет, `1` — изменился отслеживаемый tag, `2` — ошибка входных данных или реестра. `--report <путь>` сохраняет Markdown-отчёт. Проверка замечает изменения метаданных релиза, но не доказывает совместимость плагина и не обновляет матрицу автоматически.

## Использование

После активации модель получает инструмент `subagent_audit`:

```text
subagent_audit action=tree
subagent_audit action=read name=agent-1
subagent_audit action=export out_dir=audit/run-1
```

- `tree` — дерево субагентов для текущей или выбранной сессии.
- `read` — трасса нативного ребёнка либо граница внешнего агента.
- `export` — новый audit-бандл внутри рабочего каталога вызывающей сессии.

Аудит ограничен рабочим каталогом и его подпапками. Экспорт создаёт новый каталог и требует безопасного Linux-механизма `/proc/self/fd`; если descriptor-relative экспорт недоступен, операция отклоняется до создания bundle.

## Экспортный bundle

```text
manifest.json
parent.raw.jsonl
parent.enriched.jsonl
parent.chat.md
subagents.jsonl
subagents/<childId>.raw.jsonl   # только нативный ребёнок
subagents/<childId>.chat.md     # только нативный ребёнок
```

- `parent.raw.jsonl` — исходный журнал родителя.
- `parent.enriched.jsonl` — audit-ссылки на вызовы делегирования, catalog-записи и settlement-сообщения.
- `parent.chat.md` — читаемый чат с встроенными запусками субагентов.
- `subagents.jsonl` — машинный индекс детей и истории активаций.
- Raw-логи нативных детей сохраняют исходные события; Markdown-представления явно отмечают унаследованный префикс и обрезку.
- У внешних детей внутренней трассы нет: сохраняется только граница запроса и результата.

Подробная модель данных — в [docs/DETAIL.md](docs/DETAIL.md), security-границы — в [SECURITY.md](SECURITY.md).

## Безопасность и ограничения

- Raw-логи и экспортированные bundle **не редактируются** и могут содержать prompt, ответы, аргументы инструментов и другие чувствительные данные. Храните их приватно.
- Внешние провайдеры не отдают DSH внутренние reasoning и tool calls. Эти поля недоступны; полная трассировка внешних runtime — следующий этап.
- Нативные логи сохраняют детализацию, уже записанную DSH. Плагин не создаёт более глубокую нативную трассу; Markdown — намеренно ограниченное представление.
- Live-запись включена по умолчанию и сохраняет lifecycle-metadata в каталоге данных плагина.
- При достижении лимитов часть данных может быть пропущена; результат помечается как неполный, а не выдаётся за полный аудит.
- Windows ACL не проверялся. На Linux безопасный экспорт требует `/proc/self/fd`.
- Опубликованный плагин smoke-проверен в web-профиле DSH на сохранённой сессии. Неопубликованный кандидат `0.1.2-rc.1` установлен и запущен в изолированных профилях DSH `0.3.0-rc.4` и `0.3.0-rc.5` под Node `24.22.3`, а также в изолированном профиле DSH `0.4.0-rc.1` под Node `24.24.0`; live tool catalog не инспектировался, а вызов через модель не проверялся из-за отсутствия credentials в изолированных профилях.

## Проверки

```bash
npm test
npm run coverage
npm run check
```

- `npm test` запускает набор тестов.
- `npm run coverage` проверяет пороги production-файлов: не менее 99% строк, 93% ветвей и 100% функций.
- `npm run check` проверяет синтаксис JavaScript/MJS.

План и направление развития — в [PLAN.md](PLAN.md).

## Вектор развития

1. **Phase 1 — текущее состояние:** host-only плагин, границы нативных и внешних агентов, корреляция запусков, защищённый store, ограниченный экспорт, npm-дистрибуция и регрессионное покрытие.
2. **Усиление Phase 1:** изолированное интеграционное тестирование в реальном DSH, Windows-совместимый экспорт/ACL и проверка больших сессий.
3. **Phase 2:** инструментация выбранных внешних runtime, чтобы сохранять их внутренние reasoning и tool calls рядом с границей запуска. Это отдельный этап проектирования и реализации.

**Ключевые слова:** аудит субагентов, DeepSeek Harness, DSH, DSH plugin, трассировка субагентов, наблюдаемость агентов, аудит ИИ-агентов, дерево сессий, экспорт чата, audit log, внешние агенты, JSONL, Markdown.

## Лицензия

MIT — см. [LICENSE](LICENSE).
