# DSH compatibility

## Release channels

Npm tags observed on 2026-12-24:

| Channel | DSH | `dsh-subagent-audit` | Status |
|---|---|---|---|
| `latest` | `0.3.0-rc.4` | — | Not verified; published `0.1.1` targets DSH `0.2.2-rc.5` |
| `next` | `0.3.0-rc.5` | `0.1.2-rc.1` | Unpublished candidate |
| Published baseline | `0.2.2-rc.5` | `0.1.1` | Published |

The upstream tags tracked by the watcher are recorded in [`compatibility.json`](compatibility.json). At that snapshot, `@deepseek-ai/dsh` has `latest=0.3.0-rc.4`, `next=0.3.0-rc.5`, and `alpha=0.4.0-alpha.1`; `@deepseek-ai/dsh-subagent-codex` has `latest=0.0.1-rc.1`, `next=0.3.0-rc.5`, and `alpha=0.4.0-alpha.1`. The upstream Codex adapter at `0.3.0-rc.5` pins `@openai/codex@0.153.4`. This audit plugin does not depend on that adapter or inspect its internal runtime; Phase 2 remains a separate project step.

## Candidate requirements and package metadata

Candidate `0.1.2-rc.1` declares the DSH versions reviewed for this branch (`0.2.2-rc.5` and `0.3.0-rc.5`) through `engines.dsh`. It adopts DSH `0.3.0-rc.5`'s Node.js requirement: `^24.22.3 || >=26.13.1`. No runtime dependency or peer dependency is added: this is a host-only bundle, the code imports no DSH package at runtime, and its services are injected by the host. In particular, the audit plugin does not use `@deepseek-ai/dsh-error`; adding that peer would be misleading.

## API review

The `0.3.0-rc.5` package sources and adjacent upgrade guides were checked against the plugin's actual extension points:

- The plugin listens to `tools/execute`, `subagent/start`, and `subagent/end`; the target `@deepseek-ai/dsh-subagent` still declares the lifecycle pair and the fields used for correlation.
- `ctx.tools.register` and the injected `tools` service remain the tool-registration surface. The plugin is host-only and does not use provider hooks, Client slots, UI settings, or `ctx.on()` listener options.
- `ctx.sessionQuery.readSession()` remains available and returns the `session` header and `events` log used by the indexer. The removed `inspectSession()` API is not used.
- The Cordis change that skips listeners disposed during an active dispatch does not affect this plugin: listeners are removed on plugin disposal, not from another callback in the same dispatch.
- The `0.3.0-rc.5` tool-registry and managed-subagent migration guides were reviewed; the plugin consumes lifecycle and session services but does not create subagent activations or depend on the old delegation tool result variants.

No plugin-code change was justified by these API differences. The Phase 2 design and existing audit behavior are preserved.

## Verification status

`compatibility.json` records the current status of the isolated install, plugin load, test suite, hygiene checks, and live-model check. The API review, isolated install/boot, tests, coverage thresholds, syntax check, and secret/local-path hygiene passed; no live-model request was made. An upstream tag change is only a review signal: it must not automatically advance the compatibility matrix or publish a candidate.

The live-model check is intentionally separate. It must not copy credentials from a live profile; it can be run only if credentials are explicitly available in the isolated test profile. No npm publish, GitHub Release, or PR is performed by this compatibility work.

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
| `latest` | `0.3.0-rc.4` | — | Не проверен; опубликованный `0.1.1` рассчитан на DSH `0.2.2-rc.5` |
| `next` | `0.3.0-rc.5` | `0.1.2-rc.1` | Неопубликованный кандидат |
| Опубликованная база | `0.2.2-rc.5` | `0.1.1` | Опубликован |

Отслеживаемые upstream-теги записаны в [`compatibility.json`](compatibility.json). На момент снимка `@deepseek-ai/dsh`: `latest=0.3.0-rc.4`, `next=0.3.0-rc.5`, `alpha=0.4.0-alpha.1`; `@deepseek-ai/dsh-subagent-codex`: `latest=0.0.1-rc.1`, `next=0.3.0-rc.5`, `alpha=0.4.0-alpha.1`. Upstream Codex-адаптер `0.3.0-rc.5` закрепляет `@openai/codex@0.153.4`. Плагин аудита не зависит от этого адаптера и не инспектирует его внутренний runtime; Phase 2 остаётся отдельным этапом.

## Требования кандидата и package metadata

Кандидат `0.1.2-rc.1` объявляет проверенные для этой ветки версии DSH (`0.2.2-rc.5` и `0.3.0-rc.5`) через `engines.dsh`. Требование к Node.js совпадает с DSH `0.3.0-rc.5`: `^24.22.3 || >=26.13.1`. Runtime- и peer-зависимости не добавлены: это host-only bundle, код не импортирует DSH-пакеты во время выполнения, сервисы предоставляет host. В частности, плагин аудита не использует `@deepseek-ai/dsh-error`; такой peer создавал бы неверное впечатление о зависимости.

## Проверка API

Исходники пакетов `0.3.0-rc.5` и смежные upgrade guides сверены с используемыми extension points:

- Плагин слушает `tools/execute`, `subagent/start` и `subagent/end`; целевой `@deepseek-ai/dsh-subagent` по-прежнему объявляет пару lifecycle-событий и поля корреляции.
- `ctx.tools.register` и внедрённый сервис `tools` остаются поверхностью регистрации инструмента. Плагин host-only и не использует provider hooks, Client slots, UI-настройки или опции listener для `ctx.on()`.
- `ctx.sessionQuery.readSession()` остаётся доступным и возвращает используемые indexer поля `session` и `events`. Удалённый API `inspectSession()` не используется.
- Изменение Cordis, пропускающее listener, удалённый во время активной dispatch, плагину не мешает: listeners удаляются при остановке плагина, а не другим callback в той же dispatch.
- Проверены migration guides `0.3.0-rc.5` про tool registry и managed subagent activations. Плагин читает lifecycle/session-сервисы, но сам не создаёт subagent activations и не зависит от старых вариантов результата delegation-tool.

Изменения API не требуют правок кода плагина. Функции аудита и план Phase 2 сохранены.

## Статус проверки

Текущий статус изолированной установки, загрузки плагина, тестов, hygiene-проверок и live-model проверки отражён в `compatibility.json`. API-ревью, изолированная установка/запуск, тесты, пороги покрытия, проверка синтаксиса и проверка секретов/локальных путей прошли; live-model запросы не выполнялись. Изменение upstream tag — только сигнал для ревью: нельзя автоматически менять матрицу совместимости или публиковать кандидата.

Проверка на live-модели отделена намеренно. Нельзя копировать credentials из живого профиля; запуск возможен, только если credentials явно доступны в изолированном тестовом профиле. Эта работа не выполняет npm publish, GitHub Release или создание PR.

## Watcher

Запустите `npm run check:upstream` или `node tools/check-upstream-releases.mjs --json`. Watcher читает пары package/tag из `compatibility.json`, запрашивает метаданные npm и возвращает:

- `0` — отслеживаемые dist-tags не изменились;
- `1` — изменился один или несколько dist-tags либо tag добавлен/удалён;
- `2` — неверные входные данные или ошибка сети/реестра.

`--report <путь>` сохраняет Markdown-отчёт; `--matrix <путь>` позволяет проверить другую локальную матрицу. Проверка только читает метаданные и не доказывает совместимость API.
