# DSH compatibility

## Release channels

Npm tags observed on 2026-12-24:

| Channel | DSH | `dsh-subagent-audit` | Status |
|---|---|---|---|
| `latest` | `0.3.0-rc.4` | `0.1.2-rc.1` | Unpublished candidate; installed and booted in an isolated profile |
| `next` | `0.3.0-rc.5` | `0.1.2-rc.1` | Unpublished candidate; installed and booted in an isolated profile |
| Published baseline | `0.2.2-rc.5` | `0.1.1` | Published |

The upstream tags tracked by the watcher are recorded in [`compatibility.json`](compatibility.json). At that snapshot, `@deepseek-ai/dsh` has `latest=0.3.0-rc.4`, `next=0.3.0-rc.5`, and `alpha=0.4.0-alpha.1`; `@deepseek-ai/dsh-subagent-codex` has `latest=0.0.1-rc.1`, `next=0.3.0-rc.5`, and `alpha=0.4.0-alpha.1`. The upstream Codex adapter at `0.3.0-rc.5` pins `@openai/codex@0.153.4`. This audit plugin does not depend on that adapter or inspect its internal runtime; Phase 2 remains a separate project step.

## Candidate requirements and package metadata

Candidate `0.1.2-rc.1` declares DSH `0.2.2-rc.5`, `0.3.0-rc.4`, and `0.3.0-rc.5` through `engines.dsh`. It adopts the DSH 0.3 line's Node.js requirement: `^24.22.3 || >=26.13.1`. No runtime dependency or peer dependency is added: this is a host-only bundle, the code imports no DSH package at runtime, and its services are injected by the host. In particular, the audit plugin does not use `@deepseek-ai/dsh-error`; adding that peer would be misleading.

## API review

The `0.3.0-rc.4` and `0.3.0-rc.5` package sources and applicable upgrade guides were checked against the plugin's actual extension points:

- Both `@deepseek-ai/dsh-subagent` versions declare `subagent/start` and `subagent/end` with the run identity and outcome fields used by the recorder.
- Both DSH versions retain `ctx.tools.register`, the `tools/execute` pipeline, and the injected `tools` service used by the plugin.
- Both retain `ctx.sessionQuery.readSession()` for the session header and event log used by the indexer. The removed `inspectSession()` API is not used.
- Reviewed the applicable tool-registry, session-query, and managed-subagent migration guides. The plugin consumes lifecycle and session services; it does not create subagent activations or rely on old delegation-tool result variants.
- The Cordis listener-removal guide does not affect this plugin: its listeners are removed on plugin disposal, not by another listener during the same dispatch.
- No relevant 0.3.0-rc.4/rc.5 change requires a plugin-code migration; the host-only design and Phase 2 boundary remain unchanged.

## Verification status

The candidate installed and its profile booted under Node `24.22.3` on both DSH `0.3.0-rc.4` (`latest`) and `0.3.0-rc.5` (`next`). The full test suite, coverage thresholds, syntax check, and secret/local-path hygiene passed. This verifies installation and host startup; the live tool catalog was not inspected, and no model-driven invocation of `subagent_audit` was made.

The isolated profiles had no model credentials available, and no runtime inspection tool was available for the live tool catalog; credentials were not copied from a live profile. `compatibility.json` records these limits. No npm publish, GitHub Release, merge, or PR was performed.

## Watcher

Run `npm run check:upstream`, or use `node tools/check-upstream-releases.mjs --json`. The watcher reads the tracked package/tag pairs in `compatibility.json`, fetches npm registry metadata, and returns:

- `0` — no tracked dist-tag drift;
- `1` — one or more tracked dist-tags changed or a tag was added/removed;
- `2` — invalid input or registry/network failure.

`--report <path>` writes a Markdown report; `--matrix <path>` can select another matrix for a local check. The check is metadata-only and does not establish API compatibility.

---

# Совместимость с DSH

## Каналы релизов

Теги npm, проверенные 2026-12-24:

| Канал | DSH | `dsh-subagent-audit` | Статус |
|---|---|---|---|
| `latest` | `0.3.0-rc.4` | `0.1.2-rc.1` | Неопубликованный кандидат; установлен и запущен в изолированном профиле |
| `next` | `0.3.0-rc.5` | `0.1.2-rc.1` | Неопубликованный кандидат; установлен и запущен в изолированном профиле |
| Опубликованная база | `0.2.2-rc.5` | `0.1.1` | Опубликован |

Отслеживаемые upstream-теги записаны в [`compatibility.json`](compatibility.json). На момент снимка `@deepseek-ai/dsh`: `latest=0.3.0-rc.4`, `next=0.3.0-rc.5`, `alpha=0.4.0-alpha.1`; `@deepseek-ai/dsh-subagent-codex`: `latest=0.0.1-rc.1`, `next=0.3.0-rc.5`, `alpha=0.4.0-alpha.1`. Upstream Codex-адаптер `0.3.0-rc.5` закрепляет `@openai/codex@0.153.4`. Плагин аудита не зависит от этого адаптера и не инспектирует его внутренний runtime; Phase 2 остаётся отдельным этапом.

## Требования кандидата и package metadata

Кандидат `0.1.2-rc.1` объявляет DSH `0.2.2-rc.5`, `0.3.0-rc.4` и `0.3.0-rc.5` через `engines.dsh`. Требование к Node.js совпадает с линией DSH 0.3: `^24.22.3 || >=26.13.1`. Runtime- и peer-зависимости не добавлены: это host-only bundle, код не импортирует DSH-пакеты во время выполнения, сервисы предоставляет host. В частности, плагин аудита не использует `@deepseek-ai/dsh-error`; такой peer создавал бы неверное впечатление о зависимости.

## Проверка API

Исходники `0.3.0-rc.4` и `0.3.0-rc.5` и применимые upgrade guides сверены с используемыми extension points:

- В обеих версиях `@deepseek-ai/dsh-subagent` объявляет `subagent/start` и `subagent/end` с полями запуска и результата, которые использует recorder.
- Обе версии DSH сохраняют `ctx.tools.register`, pipeline `tools/execute` и внедрённый `tools` service, которые использует плагин.
- В обеих доступен `ctx.sessionQuery.readSession()` для заголовка сессии и журнала событий, используемых indexer. Удалённый API `inspectSession()` не используется.
- Проверены применимые migration guides по tool registry, session query и managed subagent activations. Плагин читает lifecycle/session-сервисы, но сам не создаёт subagent activations и не зависит от старых вариантов результата delegation-tool.
- Изменение Cordis, пропускающее listener, удалённый во время активного dispatch, не влияет на плагин: его listeners удаляются при остановке плагина, а не другим listener в той же dispatch.
- Между DSH `0.3.0-rc.4` и `0.3.0-rc.5` не обнаружено изменений, требующих миграции кода плагина; host-only архитектура и граница Phase 2 сохранены.

## Статус проверки

Кандидат установлен, а изолированные профили запущены под Node `24.22.3` на DSH `0.3.0-rc.4` (`latest`) и `0.3.0-rc.5` (`next`). Полный набор тестов, пороги покрытия, проверка синтаксиса и проверка секретов/локальных путей прошли. Это подтверждает установку и запуск host; live tool catalog не инспектировался, а вызов `subagent_audit` через модель не выполнялся.

В изолированных профилях не было credentials для модели и не было runtime-инструмента инспекции каталога; credentials из живого профиля не копировались. Эти ограничения отражены в `compatibility.json`. Пакет не опубликован; merge и PR не выполнялись.

## Watcher

Запустите `npm run check:upstream` или `node tools/check-upstream-releases.mjs --json`. Watcher читает пары package/tag из `compatibility.json`, запрашивает метаданные npm и возвращает:

- `0` — отслеживаемые dist-tags не изменились;
- `1` — изменился один или несколько dist-tags либо tag добавлен/удалён;
- `2` — неверные входные данные или ошибка сети/реестра.

`--report <путь>` сохраняет Markdown-отчёт; `--matrix <путь>` позволяет проверить другую локальную матрицу. Проверка только читает метаданные и не доказывает совместимость API.
