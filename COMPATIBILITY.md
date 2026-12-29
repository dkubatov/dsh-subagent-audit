# DSH compatibility

## Release channels

Npm tags observed on 2026-12-29:

| Channel | DSH | `dsh-subagent-audit` | Status |
|---|---|---|---|
| `latest` | `0.4.0-rc.2` | `0.1.4` | Published; installed and enabled in the live DSH web profile |
| `next` | `0.4.0-rc.2` | `0.1.4` | Published; installed and enabled in the live DSH web profile |
| Published baseline | `0.4.0-rc.2` | `0.1.4` | Current published artifact |

The upstream tags tracked by the watcher are recorded in [`compatibility.json`](compatibility.json). At that snapshot, `@deepseek-ai/dsh` has `latest=0.4.0-rc.2`, `next=0.4.0-rc.2`, `alpha=0.4.1-alpha.1`, and `stage=0.0.0-stage.1`; `@deepseek-ai/dsh-subagent-codex` has `latest=0.4.0-rc.2`, `next=0.4.0-rc.2`, `alpha=0.4.1-alpha.1`, and `stage=0.0.0-stage.1`. The upstream Codex adapter at `0.4.0-rc.2` pins `@openai/codex@0.153.4`. This audit plugin does not depend on that adapter or inspect its internal runtime; Phase 2 remains a separate project step.

## Published requirements and package metadata

Published `0.1.4` declares DSH `0.2.2-rc.5`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2` through `engines.dsh`. It adopts the DSH 0.4 line's Node.js requirement: `^24.22.3 || >=26.13.1`. No runtime dependency or peer dependency is added: this is a host-only bundle, the code imports no DSH package at runtime, and its services are injected by the host. In particular, the audit plugin does not use `@deepseek-ai/dsh-error`; adding that peer would be misleading.

## API review

The `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1`, and `0.4.0-rc.2` package sources and applicable upgrade guides were checked against the plugin's actual extension points:

- All four `@deepseek-ai/dsh-subagent` versions declare `subagent/start` and `subagent/end` with the run identity and outcome fields used by the recorder.
- All four DSH versions retain `ctx.tools.register`, the `tools/execute` pipeline, and the injected `tools` service used by the plugin.
- All four retain `ctx.sessionQuery.readSession()` for the session header and event log used by the indexer. The removed `inspectSession()` API is not used.
- Reviewed the applicable tool-registry, session-query, managed-subagent, Cordis event-option, associated-service-key, and workspace-environment migration guides. The plugin consumes lifecycle and session services; it does not create subagent activations or rely on old delegation-tool result variants.
- DSH 0.4 removes `outputSchema`/`structured` subagent results and `parentAgentOptionsForDelegation`, and changes workspace environment storage; the plugin uses none of those surfaces. The new `environment/change` event is preserved by raw-log export and ignored by the audit parsers.
- The Cordis listener-removal and event-options guides do not affect this plugin: its listeners are removed on plugin disposal, it passes no boolean `prepend` argument, and it uses no dotted associated service keys.
- No relevant 0.3.0-rc.4/rc.5 or 0.4.0-rc.1/rc.2 change requires a plugin-code migration; the host-only design and Phase 2 boundary remain unchanged.

## Verification status

The package installed and is enabled in the live DSH web profile under Node `24.24.0` on DSH `0.4.0-rc.2` (`latest` and `next`); the registered `subagent_audit` tool was invoked directly for `tree` and `export` on a real DSH session. Earlier isolated verification of `0.1.3` covered DSH `0.4.0-rc.1`; earlier candidate `0.1.2-rc.1` covered DSH `0.3.0-rc.4` and `0.3.0-rc.5`. The full test suite, coverage thresholds, syntax check, and secret/local-path hygiene passed.

The verification did not run a new subagent delegation. `compatibility.json` records these limits. The release was published as `dsh-subagent-audit@0.1.4` and GitHub release `v0.1.4`; the live web profile was updated from blocked `0.1.3` to enabled `0.1.4`.

## Watcher

Run `npm run check:upstream`, or use `node tools/check-upstream-releases.mjs --json`. The watcher reads the tracked package/tag pairs in `compatibility.json`, fetches npm registry metadata, and returns:

- `0` — no tracked dist-tag drift;
- `1` — one or more tracked dist-tags changed or a tag was added/removed;
- `2` — invalid input or registry/network failure.

`--report <path>` writes a Markdown report; `--matrix <path>` can select another matrix for a local check. The check is metadata-only and does not establish API compatibility.

---

# Совместимость с DSH

## Каналы релизов

Теги npm, проверенные 2026-12-29:

| Канал | DSH | `dsh-subagent-audit` | Статус |
|---|---|---|---|
| `latest` | `0.4.0-rc.2` | `0.1.4` | Опубликован; установлен и включён в живом web-профиле DSH |
| `next` | `0.4.0-rc.2` | `0.1.4` | Опубликован; установлен и включён в живом web-профиле DSH |
| Опубликованная база | `0.4.0-rc.2` | `0.1.4` | Текущий опубликованный артефакт |

Отслеживаемые upstream-теги записаны в [`compatibility.json`](compatibility.json). На момент снимка `@deepseek-ai/dsh`: `latest=0.4.0-rc.2`, `next=0.4.0-rc.2`, `alpha=0.4.1-alpha.1`, `stage=0.0.0-stage.1`; `@deepseek-ai/dsh-subagent-codex`: `latest=0.4.0-rc.2`, `next=0.4.0-rc.2`, `alpha=0.4.1-alpha.1`, `stage=0.0.0-stage.1`. Upstream Codex-адаптер `0.4.0-rc.2` закрепляет `@openai/codex@0.153.4`. Плагин аудита не зависит от этого адаптера и не инспектирует его внутренний runtime; Phase 2 остаётся отдельным этапом.

## Требования опубликованной версии и package metadata

Опубликованный `0.1.4` объявляет DSH `0.2.2-rc.5`, `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1` и `0.4.0-rc.2` через `engines.dsh`. Требование к Node.js совпадает с линией DSH 0.4: `^24.22.3 || >=26.13.1`. Runtime- и peer-зависимости не добавлены: это host-only bundle, код не импортирует DSH-пакеты во время выполнения, сервисы предоставляет host. В частности, плагин аудита не использует `@deepseek-ai/dsh-error`; такой peer создавал бы неверное впечатление о зависимости.

## Проверка API

Исходники `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1` и `0.4.0-rc.2` и применимые upgrade guides сверены с используемыми extension points:

- Во всех четырёх версиях `@deepseek-ai/dsh-subagent` объявляет `subagent/start` и `subagent/end` с полями запуска и результата, которые использует recorder.
- Все четыре версии DSH сохраняют `ctx.tools.register`, pipeline `tools/execute` и внедрённый `tools` service, которые использует плагин.
- Во всех четырёх доступен `ctx.sessionQuery.readSession()` для заголовка сессии и журнала событий, используемых indexer. Удалённый API `inspectSession()` не используется.
- Проверены применимые migration guides по tool registry, session query, managed subagent activations, Cordis event options и associated service keys, а также workspace environments. Плагин читает lifecycle/session-сервисы, но сам не создаёт subagent activations и не зависит от старых вариантов результата delegation-tool.
- DSH 0.4 удаляет `outputSchema`/`structured` из результатов субагентов и `parentAgentOptionsForDelegation`, а также меняет хранение environment рабочего пространства; плагин не использует эти поверхности. Новое событие `environment/change` сохраняется в raw-логах и игнорируется audit-парсерами.
- Изменения Cordis, пропускающие listener во время active dispatch, и новые event options не влияют на плагин: его listeners удаляются при остановке плагина, он не передаёт boolean `prepend` и не использует dotted associated service keys.
- Между DSH `0.3.0-rc.4`, `0.3.0-rc.5`, `0.4.0-rc.1` и `0.4.0-rc.2` не обнаружено изменений, требующих миграции кода плагина; host-only архитектура и граница Phase 2 сохранены.

## Статус проверки

Пакет установлен и включён в живом web-профиле DSH под Node `24.24.0` на DSH `0.4.0-rc.2` (`latest` и `next`); зарегистрированный инструмент `subagent_audit` был напрямую вызван для `tree` и `export` на реальной сессии DSH. Ранее изолированная проверка `0.1.3` покрывала DSH `0.4.0-rc.1`; кандидат `0.1.2-rc.1` покрывал DSH `0.3.0-rc.4` и `0.3.0-rc.5`. Полный набор тестов, пороги покрытия, проверка синтаксиса и проверка секретов/локальных путей прошли.

Во время проверки новая делегация субагента не запускалась. Эти ограничения отражены в `compatibility.json`. Релиз опубликован как `dsh-subagent-audit@0.1.4` и GitHub release `v0.1.4`; живой web-профиль обновлён с заблокированного `0.1.3` на включённый `0.1.4`.

## Watcher

Запустите `npm run check:upstream` или `node tools/check-upstream-releases.mjs --json`. Watcher читает пары package/tag из `compatibility.json`, запрашивает метаданные npm и возвращает:

- `0` — отслеживаемые dist-tags не изменились;
- `1` — изменился один или несколько dist-tags либо tag добавлен/удалён;
- `2` — неверные входные данные или ошибка сети/реестра.

`--report <путь>` сохраняет Markdown-отчёт; `--matrix <путь>` позволяет проверить другую локальную матрицу. Проверка только читает метаданные и не доказывает совместимость API.
