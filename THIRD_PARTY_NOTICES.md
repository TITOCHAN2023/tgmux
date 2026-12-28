# Third-party notices

## botmux

tgmux reimplements [botmux](https://github.com/deepcoldy/botmux) for Telegram. The files under
`src/botmux/` are ported from botmux (CLI transcript / protocol parsing for the thinking side
channel and the runtime labels); each file names the botmux source it comes from. Lark-specific
code and botmux daemon globals were removed; the parsing logic is kept.

- `src/botmux/antigravity-transcript.ts` → re-exports `src/adapters/services/antigravity-transcript.ts`
- `src/botmux/antigravity-usage.ts` ← `src/services/antigravity-usage.ts` (subset)
- `src/botmux/claude-transcript.ts` ← `src/services/claude-transcript.ts` (subset: CoT reader, serving model, submit-fingerprint search)
- `src/botmux/codex-app-cot.ts` ← `src/services/codex-app-cot.ts`
- `src/botmux/cot-subject.ts` ← `src/services/cot-subject.ts`
- `src/botmux/jsonl-cursor.ts` ← `src/services/jsonl-cursor.ts`
- `src/botmux/md-card.ts` ← `src/im/lark/md-card.ts` (subset)
- `src/botmux/types.ts` ← `src/types.ts` (subset)

### CLI adapters (`src/adapters/`)

The downstream layer that drives the agent CLIs (adapters, tmux backend, idle / turn detection,
startup blockers, launch environment, hooks and statusline) is ported from botmux with botmux's
file names, mirrored under `src/adapters/` (botmux `src/X` → `src/adapters/X`). Each file starts
with a header naming its source. "stub" files keep only the types and functions the ported code
needs from botmux modules that are not ported (Lark, the daemon, vendor-internal services);
`src/adapters/glue/` is tgmux's own code mapping the adapters onto tgmux runners.

- `src/adapters/backend/critical-control-key.ts` ← `src/adapters/backend/critical-control-key.ts`
- `src/adapters/backend/tmux-pipe-backend.ts` ← `src/adapters/backend/tmux-pipe-backend.ts` (partial)
- `src/adapters/backend/types.ts` ← `src/adapters/backend/types.ts` (stub)
- `src/adapters/cli/aiden.ts` ← `src/adapters/cli/aiden.ts`
- `src/adapters/cli/antigravity-models.ts` ← `src/adapters/cli/antigravity-models.ts`
- `src/adapters/cli/antigravity.ts` ← `src/adapters/cli/antigravity.ts`
- `src/adapters/cli/backend-liveness.ts` ← `src/adapters/cli/backend-liveness.ts`
- `src/adapters/cli/claude-code.ts` ← `src/adapters/cli/claude-code.ts`
- `src/adapters/cli/claude-model-catalog.ts` ← `src/adapters/cli/claude-model-catalog.ts`
- `src/adapters/cli/coco.ts` ← `src/adapters/cli/coco.ts` (adapted)
- `src/adapters/cli/codebuddy.ts` ← `src/adapters/cli/codebuddy.ts`
- `src/adapters/cli/codem.ts` ← `src/adapters/cli/codem.ts`
- `src/adapters/cli/codex-family-trust.ts` ← `src/adapters/cli/codex-family-trust.ts` (adapted)
- `src/adapters/cli/codex.ts` ← `src/adapters/cli/codex.ts`
- `src/adapters/cli/copilot.ts` ← `src/adapters/cli/copilot.ts`
- `src/adapters/cli/cursor.ts` ← `src/adapters/cli/cursor.ts`
- `src/adapters/cli/display-names.ts` ← `src/adapters/cli/display-names.ts`
- `src/adapters/cli/doubao-screen.ts` ← `src/adapters/cli/doubao-screen.ts`
- `src/adapters/cli/doubao.ts` ← `src/adapters/cli/doubao.ts`
- `src/adapters/cli/dsh-tui.ts` ← `src/adapters/cli/dsh-tui.ts`
- `src/adapters/cli/ebsd-input.ts` ← `src/adapters/cli/ebsd-input.ts` (adapted)
- `src/adapters/cli/ebsd.ts` ← `src/adapters/cli/ebsd.ts`
- `src/adapters/cli/executable-inspection.ts` ← `src/adapters/cli/executable-inspection.ts`
- `src/adapters/cli/genius.ts` ← `src/adapters/cli/genius.ts`
- `src/adapters/cli/grok-model-catalog.ts` ← `src/adapters/cli/grok-model-catalog.ts`
- `src/adapters/cli/grok.ts` ← `src/adapters/cli/grok.ts`
- `src/adapters/cli/hermes.ts` ← `src/adapters/cli/hermes.ts`
- `src/adapters/cli/kimi-session.ts` ← `src/adapters/cli/kimi-session.ts`
- `src/adapters/cli/kimi.ts` ← `src/adapters/cli/kimi.ts`
- `src/adapters/cli/kiro-cli.ts` ← `src/adapters/cli/kiro-cli.ts`
- `src/adapters/cli/mimocode.ts` ← `src/adapters/cli/mimocode.ts`
- `src/adapters/cli/model-catalog-json.ts` ← `src/adapters/cli/model-catalog-json.ts`
- `src/adapters/cli/model-choices.ts` ← `src/adapters/cli/model-choices.ts`
- `src/adapters/cli/mtr.ts` ← `src/adapters/cli/mtr.ts`
- `src/adapters/cli/nca.ts` ← `src/adapters/cli/nca.ts`
- `src/adapters/cli/oh-my-pi.ts` ← `src/adapters/cli/oh-my-pi.ts`
- `src/adapters/cli/opencode.ts` ← `src/adapters/cli/opencode.ts`
- `src/adapters/cli/opencode2.ts` ← `src/adapters/cli/opencode2.ts`
- `src/adapters/cli/pi-initial-prompt-extension-data.ts` ← `src/adapters/cli/pi-initial-prompt-extension-data.ts`
- `src/adapters/cli/pi-initial-prompt-extension.ts` ← `src/adapters/cli/pi-initial-prompt-extension.ts`
- `src/adapters/cli/pi-initial-prompt.ts` ← `src/adapters/cli/pi-initial-prompt.ts`
- `src/adapters/cli/pi-local-models.ts` ← `src/adapters/cli/pi-local-models.ts`
- `src/adapters/cli/pi-model.ts` ← `src/adapters/cli/pi-model.ts`
- `src/adapters/cli/pi-turn-boundary-extension-data.ts` ← `src/adapters/cli/pi-turn-boundary-extension-data.ts`
- `src/adapters/cli/pi-turn-boundary-extension.ts` ← `src/adapters/cli/pi-turn-boundary-extension.ts`
- `src/adapters/cli/pi.ts` ← `src/adapters/cli/pi.ts`
- `src/adapters/cli/reasonix.ts` ← `src/adapters/cli/reasonix.ts`
- `src/adapters/cli/registry.ts` ← `src/adapters/cli/registry.ts`
- `src/adapters/cli/relay.ts` ← `src/adapters/cli/relay.ts`
- `src/adapters/cli/runner-input.ts` ← `src/adapters/cli/runner-input.ts`
- `src/adapters/cli/seed.ts` ← `src/adapters/cli/seed.ts`
- `src/adapters/cli/shared-hints.ts` ← `src/adapters/cli/shared-hints.ts` (adapted: tgmux's routing prompt)
- `src/adapters/cli/traex-footer.ts` ← `src/adapters/cli/traex-footer.ts`
- `src/adapters/cli/traex-version.ts` ← `src/adapters/cli/traex-version.ts`
- `src/adapters/cli/traex.ts` ← `src/adapters/cli/traex.ts`
- `src/adapters/cli/tui-input.ts` ← `src/adapters/cli/tui-input.ts`
- `src/adapters/cli/types.ts` ← `src/adapters/cli/types.ts`
- `src/adapters/cli/zcode.ts` ← `src/adapters/cli/zcode.ts` (adapted)
- `src/adapters/core/ask-types.ts` ← `src/core/ask-types.ts` (stub)
- `src/adapters/core/assistant-mode.ts` ← `src/core/assistant-mode.ts`
- `src/adapters/core/botmux-wrapper.ts` ← `src/core/botmux-wrapper.ts` (stub)
- `src/adapters/core/cli-config-dir.ts` ← `src/core/cli-config-dir.ts`
- `src/adapters/core/cli-launch-mode.ts` ← `src/core/cli-launch-mode.ts` (stub)
- `src/adapters/core/cli-startup-blocker.ts` ← `src/core/cli-startup-blocker.ts`
- `src/adapters/core/codex-browser-config.ts` ← `src/core/codex-browser-config.ts` (stub)
- `src/adapters/core/data-dir.ts` ← `src/core/data-dir.ts` (stub)
- `src/adapters/core/decision-board/model.ts` ← `src/core/decision-board/model.ts` (stub)
- `src/adapters/core/per-bot-env.ts` ← `src/core/per-bot-env.ts`
- `src/adapters/core/plugins/mcp/gateway-installer.ts` ← `src/core/plugins/mcp/gateway-installer.ts` (stub)
- `src/adapters/core/program-status-gate.ts` ← `src/core/program-status-gate.ts`
- `src/adapters/core/self-spawn.ts` ← `src/core/self-spawn.ts` (stub)
- `src/adapters/core/session-discovery.ts` ← `src/core/session-discovery.ts` (stub)
- `src/adapters/core/traex-native-continuation.ts` ← `src/core/traex-native-continuation.ts` (stub)
- `src/adapters/dsh-question-bridge.ts` ← `src/adapters/dsh-question-bridge.ts` (stub)
- `src/adapters/hook-command.ts` ← `src/adapters/hook-command.ts`
- `src/adapters/hook-installer.ts` ← `src/adapters/hook-installer.ts`
- `src/adapters/i18n/index.ts` ← `src/i18n/index.ts` (stub)
- `src/adapters/im/lark/streaming-card-buttons.ts` ← `src/im/lark/streaming-card-buttons.ts` (partial)
- `src/adapters/services/antigravity-acp-state.ts` ← `src/services/antigravity-acp-state.ts` (stub)
- `src/adapters/services/antigravity-discovery.ts` ← `src/services/antigravity-discovery.ts`
- `src/adapters/services/antigravity-live-binary.ts` ← `src/services/antigravity-live-binary.ts`
- `src/adapters/services/antigravity-session-fork.ts` ← `src/services/antigravity-session-fork.ts`
- `src/adapters/services/antigravity-submit-ledger.ts` ← `src/services/antigravity-submit-ledger.ts`
- `src/adapters/services/antigravity-transcript.ts` ← `src/services/antigravity-transcript.ts`
- `src/adapters/services/bridge-fallback-gate.ts` ← `src/services/bridge-fallback-gate.ts` (stub)
- `src/adapters/services/bridge-turn-journal.ts` ← `src/services/bridge-turn-journal.ts` (stub)
- `src/adapters/services/claude-advisor-session.ts` ← `src/services/claude-advisor-session.ts`
- `src/adapters/services/claude-mcp-isolation-policy.ts` ← `src/services/claude-mcp-isolation-policy.ts`
- `src/adapters/services/claude-native-wake.ts` ← `src/services/claude-native-wake.ts`
- `src/adapters/services/claude-transcript.ts` → re-exports `src/botmux/claude-transcript.ts`
- `src/adapters/services/cli-credential-source.ts` ← `src/services/cli-credential-source.ts`
- `src/adapters/services/coco-paths.ts` ← `src/services/coco-paths.ts`
- `src/adapters/services/coco-transcript.ts` ← `src/services/coco-transcript.ts`
- `src/adapters/services/codebuddy-transcript.ts` ← `src/services/codebuddy-transcript.ts`
- `src/adapters/services/codex-app-cot.ts` ← `src/services/codex-app-cot.ts` (stub)
- `src/adapters/services/codex-bridge-queue.ts` ← `src/services/codex-bridge-queue.ts` (stub)
- `src/adapters/services/codex-composer-state.ts` ← `src/services/codex-composer-state.ts`
- `src/adapters/services/codex-paths.ts` ← `src/services/codex-paths.ts`
- `src/adapters/services/codex-reasoning-effort.ts` ← `src/services/codex-reasoning-effort.ts`
- `src/adapters/services/codex-service-tier-catalog.ts` ← `src/services/codex-service-tier-catalog.ts` (adapted: wrapper launchers not ported)
- `src/adapters/services/codex-service-tier.ts` ← `src/services/codex-service-tier.ts`
- `src/adapters/services/codex-session-meta.ts` ← `src/services/codex-session-meta.ts`
- `src/adapters/services/codex-terminal-session.ts` ← `src/services/codex-terminal-session.ts`
- `src/adapters/services/codex-transcript-input.ts` ← `src/services/codex-transcript-input.ts`
- `src/adapters/services/codex-transcript.ts` ← `src/services/codex-transcript.ts`
- `src/adapters/services/cursor-footer-run.ts` ← `src/services/cursor-footer-run.ts`
- `src/adapters/services/cursor-transcript.ts` ← `src/services/cursor-transcript.ts`
- `src/adapters/services/doubao-export-json.ts` ← `src/services/doubao-export-json.ts`
- `src/adapters/services/doubao-transcript.ts` ← `src/services/doubao-transcript.ts`
- `src/adapters/services/ebsd-transcript.ts` ← `src/services/ebsd-transcript.ts`
- `src/adapters/services/grok-folder-trust.ts` ← `src/services/grok-folder-trust.ts`
- `src/adapters/services/grok-paths.ts` ← `src/services/grok-paths.ts`
- `src/adapters/services/grok-transcript.ts` ← `src/services/grok-transcript.ts`
- `src/adapters/services/hermes-transcript.ts` ← `src/services/hermes-transcript.ts`
- `src/adapters/services/mimocode-paths.ts` ← `src/services/mimocode-paths.ts`
- `src/adapters/services/native-goal-state.ts` ← `src/services/native-goal-state.ts`
- `src/adapters/services/native-reasoning-observation.ts` ← `src/services/native-reasoning-observation.ts`
- `src/adapters/services/native-session-index.ts` ← `src/services/native-session-index.ts`
- `src/adapters/services/nca-session-v2.ts` ← `src/services/nca-session-v2.ts`
- `src/adapters/services/nca-transcript.ts` ← `src/services/nca-transcript.ts`
- `src/adapters/services/omp-transcript.ts` ← `src/services/omp-transcript.ts`
- `src/adapters/services/opencode-paths.ts` ← `src/services/opencode-paths.ts`
- `src/adapters/services/pi-family-content.ts` ← `src/services/pi-family-content.ts`
- `src/adapters/services/pi-transcript.ts` ← `src/services/pi-transcript.ts`
- `src/adapters/services/prompt-cache-policy.ts` ← `src/services/prompt-cache-policy.ts` (stub)
- `src/adapters/services/qoder-model-catalog.ts` ← `src/services/qoder-model-catalog.ts`
- `src/adapters/services/resumable-session-discovery.ts` ← `src/services/resumable-session-discovery.ts` (stub)
- `src/adapters/services/sqlite-compat.ts` ← `src/services/sqlite-compat.ts`
- `src/adapters/services/statusline-command.ts` ← `src/services/statusline-command.ts`
- `src/adapters/services/statusline-snapshot.ts` ← `src/services/statusline-snapshot.ts`
- `src/adapters/services/terminal-effort-choice.ts` ← `src/services/terminal-effort-choice.ts`
- `src/adapters/services/traex-model-access.ts` ← `src/services/traex-model-access.ts`
- `src/adapters/services/traex-paths.ts` ← `src/services/traex-paths.ts` (adapted)
- `src/adapters/services/traex-quota.ts` ← `src/services/traex-quota.ts`
- `src/adapters/services/traex-skill-input.ts` ← `src/services/traex-skill-input.ts`
- `src/adapters/services/traex-terminal-session.ts` ← `src/services/traex-terminal-session.ts`
- `src/adapters/services/traex-tool-image-recovery.ts` ← `src/services/traex-tool-image-recovery.ts` (stub)
- `src/adapters/services/traex-transcript.ts` ← `src/services/traex-transcript.ts`
- `src/adapters/services/trigger-user-auth.ts` ← `src/services/trigger-user-auth.ts` (stub)
- `src/adapters/services/whiteboard-store.ts` ← `src/services/whiteboard-store.ts` (stub)
- `src/adapters/services/zcode-models.ts` ← `src/services/zcode-models.ts`
- `src/adapters/services/zcode-session-hook.ts` ← `src/services/zcode-session-hook.ts` (adapted)
- `src/adapters/services/zcode-session.ts` ← `src/services/zcode-session.ts` (adapted)
- `src/adapters/setup/cli-availability.ts` ← `src/setup/cli-availability.ts` (stub)
- `src/adapters/skills/claude-wake-mod.ts` ← `src/skills/claude-wake-mod.ts` (stub)
- `src/adapters/skills/injection-mode.ts` ← `src/skills/injection-mode.ts` (stub)
- `src/adapters/skills/lead-only-guard.ts` ← `src/skills/lead-only-guard.ts` (stub)
- `src/adapters/skills/workflow-node-plugin-dir.ts` ← `src/skills/workflow-node-plugin-dir.ts` (stub)
- `src/adapters/skills/zero-injection.ts` ← `src/skills/zero-injection.ts`
- `src/adapters/types.ts` ← `src/types.ts` (stub)
- `src/adapters/utils/antigravity-blocking-page.ts` ← `src/utils/antigravity-blocking-page.ts`
- `src/adapters/utils/atomic-write.ts` ← `src/utils/atomic-write.ts`
- `src/adapters/utils/busy-probe.ts` ← `src/utils/busy-probe.ts`
- `src/adapters/utils/claude-prompt-suggestion.ts` ← `src/utils/claude-prompt-suggestion.ts`
- `src/adapters/utils/claude-switch-confirm.ts` ← `src/utils/claude-switch-confirm.ts`
- `src/adapters/utils/cli-usage-limit.ts` ← `src/utils/cli-usage-limit.ts`
- `src/adapters/utils/codex-choice-modal.ts` ← `src/utils/codex-choice-modal.ts`
- `src/adapters/utils/codex-composer-border.ts` ← `src/utils/codex-composer-border.ts`
- `src/adapters/utils/codex-effort-menu.ts` ← `src/utils/codex-effort-menu.ts`
- `src/adapters/utils/codex-model-migration-dialog.ts` ← `src/utils/codex-model-migration-dialog.ts`
- `src/adapters/utils/codex-update-dialog.ts` ← `src/utils/codex-update-dialog.ts`
- `src/adapters/utils/composer-text-key.ts` ← `src/utils/composer-text-key.ts`
- `src/adapters/utils/crash-log.ts` ← `src/utils/crash-log.ts`
- `src/adapters/utils/exec-limits.ts` ← `src/utils/exec-limits.ts`
- `src/adapters/utils/executable.ts` ← `src/utils/executable.ts`
- `src/adapters/utils/file-flock.ts` ← `src/utils/file-flock.ts`
- `src/adapters/utils/file-lock.ts` ← `src/utils/file-lock.ts` (stub)
- `src/adapters/utils/idle-detector.ts` ← `src/utils/idle-detector.ts`
- `src/adapters/utils/kimi-cache-expiry-menu.ts` ← `src/utils/kimi-cache-expiry-menu.ts`
- `src/adapters/utils/logger.ts` ← `src/utils/logger.ts` (stub)
- `src/adapters/utils/process-alive.ts` ← `src/utils/process-alive.ts`
- `src/adapters/utils/process-identity.ts` ← `src/utils/process-identity.ts` (stub)
- `src/adapters/utils/process-open-files.ts` ← `src/utils/process-open-files.ts`
- `src/adapters/utils/program-status-parser.ts` ← `src/utils/program-status-parser.ts`
- `src/adapters/utils/prompt-display-strip.ts` ← `src/utils/prompt-display-strip.ts`
- `src/adapters/utils/session-rename-text.ts` ← `src/utils/session-rename-text.ts`
- `src/adapters/utils/stuck-detector.ts` ← `src/utils/stuck-detector.ts`
- `src/adapters/utils/terminal-cells.ts` ← `src/utils/terminal-cells.ts`
- `src/adapters/utils/timing.ts` ← `src/utils/timing.ts`
- `src/adapters/utils/traex-question-page.ts` ← `src/utils/traex-question-page.ts`
- `src/adapters/utils/working-dir.ts` ← `src/utils/working-dir.ts`
- `src/adapters/workflows/v3/contract.ts` ← `src/workflows/v3/contract.ts` (stub)
- `test/adapters-antigravity-discovery.test.ts` ← `test/antigravity-discovery.test.ts`
- `test/adapters-antigravity-idle-composer.test.ts` ← `test/antigravity-idle-composer.test.ts`
- `test/adapters-antigravity-input-write-abort.test.ts` ← `test/antigravity-input-write-abort.test.ts`
- `test/adapters-antigravity-live-binary.test.ts` ← `test/antigravity-live-binary.test.ts`
- `test/adapters-antigravity-submit-ledger.test.ts` ← `test/antigravity-submit-ledger.test.ts`
- `test/adapters-antigravity-submit-ownership.test.ts` ← `test/antigravity-submit-ownership.test.ts`
- `test/adapters-antigravity-submit.test.ts` ← `test/antigravity-submit.test.ts`
- `test/adapters-cli-startup-blocker.test.ts` ← `test/cli-startup-blocker.test.ts`
- `test/adapters-cli-usage-limit-relative-reset.test.ts` ← `test/cli-usage-limit-relative-reset.test.ts`
- `test/adapters-coco-transcript.test.ts` ← `test/coco-transcript.test.ts`
- `test/adapters-codex-composer-state.test.ts` ← `test/codex-composer-state.test.ts`
- `test/adapters-codex-family-trust.test.ts` ← `test/codex-family-trust.test.ts`
- `test/adapters-codex-history-lookup.test.ts` ← `test/codex-history-lookup.test.ts`
- `test/adapters-codex-reasoning-effort.test.ts` ← `test/codex-reasoning-effort.test.ts`
- `test/adapters-codex-service-tier.test.ts` ← `test/codex-service-tier.test.ts`
- `test/adapters-cursor-transcript.test.ts` ← `test/cursor-transcript.test.ts`
- `test/adapters-doubao-pty-submit.test.ts` ← `test/doubao-pty-submit.test.ts`
- `test/adapters-doubao-screen.test.ts` ← `test/doubao-screen.test.ts`
- `test/adapters-ebsd-transcript.test.ts` ← `test/ebsd-transcript.test.ts`
- `test/adapters-grok-adapter-submit.test.ts` ← `test/grok-adapter-submit.test.ts`
- `test/adapters-grok-paths.test.ts` ← `test/grok-paths.test.ts`
- `test/adapters-grok-transcript.test.ts` ← `test/grok-transcript.test.ts`
- `test/adapters-kimi-session-resume.test.ts` ← `test/kimi-session-resume.test.ts`
- `test/adapters-nca-session-v2.test.ts` ← `test/nca-session-v2.test.ts`
- `test/adapters-omp-transcript.test.ts` ← `test/omp-transcript.test.ts`
- `test/adapters-opencode-first-prompt-quiescence.test.ts` ← `test/opencode-first-prompt-quiescence.test.ts`
- `test/adapters-pi-cot.test.ts` ← `test/pi-cot.test.ts`
- `test/adapters-pi-family-content.test.ts` ← `test/pi-family-content.test.ts`
- `test/adapters-pi-install-change.test.ts` ← `test/pi-install-change.test.ts`
- `test/adapters-pi-model.test.ts` ← `test/pi-model.test.ts`
- `test/adapters-pi-transcript-locate.test.ts` ← `test/pi-transcript-locate.test.ts`
- `test/adapters-pi-transcript.test.ts` ← `test/pi-transcript.test.ts`
- `test/adapters-program-status-parser.test.ts` ← `test/program-status-parser.test.ts`
- `test/adapters-reasonix-adapter.test.ts` ← `test/reasonix-adapter.test.ts`
- `test/adapters-traex-adapter-submit.test.ts` ← `test/traex-adapter-submit.test.ts` (adapted)
- `test/adapters-traex-footer.test.ts` ← `test/traex-footer.test.ts`
- `test/adapters-traex-submit-enter-guard.test.ts` ← `test/traex-submit-enter-guard.test.ts`
- `test/adapters-traex-transcript.test.ts` ← `test/traex-transcript.test.ts` (adapted)
- `test/adapters-zcode-idle-anchors.test.ts` ← `test/zcode-idle-anchors.test.ts`
- `test/adapters-zcode-session.test.ts` ← `test/zcode-session.test.ts` (adapted)
- `test/fixtures/startup-blockers/` ← `test/fixtures/startup-blockers/` (a folder name replaced)

```
MIT License

Copyright (c) 2026 botmux contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Fonts of the dashboard

In `web/dashboard/fonts/`, under the SIL Open Font License 1.1 (`OFL.txt` there): Inter, Excalifont,
and a subset of Xiaolai (`hand-cjk.woff2`, rebuilt by `scripts/fonts.mts`).
