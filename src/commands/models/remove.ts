import { confirm, isCancel, select } from "@clack/prompts";
import { logConfigUpdated } from "../../config/logging.js";
import { toAgentModelListLike } from "../../config/model-input.js";
import type { CoreBlowConfig } from "../../config/config.js";
import type { RuntimeEnv } from "../../runtime.js";
import { loadModelsConfig } from "./load-config.js";
import { updateConfig } from "./shared.js";

export type RemovableModelKind = "model" | "fallback" | "image-fallback" | "alias";

export type RemovableModelItem = {
  id: string;
  kind: RemovableModelKind;
  value: string;
  label: string;
  hint: string;
  isPrimary?: boolean;
};

export function listRemovableModelItems(cfg: CoreBlowConfig): RemovableModelItem[] {
  const items: RemovableModelItem[] = [];
  const defaults = cfg.agents?.defaults;
  const primaryModel = toAgentModelListLike(defaults?.model)?.primary;
  const fallbacks = toAgentModelListLike(defaults?.model)?.fallbacks ?? [];
  const imageFallbacks = toAgentModelListLike(defaults?.imageModel)?.fallbacks ?? [];
  const models = defaults?.models ?? {};

  for (const [key, entry] of Object.entries(models)) {
    const isPrimary = primaryModel === key;
    const aliasSuffix = entry?.alias?.trim() ? ` (alias: ${entry.alias.trim()})` : "";
    items.push({
      id: `model:${key}`,
      kind: "model",
      value: key,
      label: `${key}${aliasSuffix}`,
      hint: isPrimary ? "Saved model (currently active primary)" : "Saved model",
      isPrimary,
    });
  }

  for (const fb of fallbacks) {
    items.push({
      id: `fallback:${fb}`,
      kind: "fallback",
      value: fb,
      label: fb,
      hint: "Fallback model",
    });
  }

  for (const fb of imageFallbacks) {
    items.push({
      id: `image-fallback:${fb}`,
      kind: "image-fallback",
      value: fb,
      label: fb,
      hint: "Image fallback model",
    });
  }

  for (const [key, entry] of Object.entries(models)) {
    const alias = entry?.alias?.trim();
    if (alias) {
      items.push({
        id: `alias:${alias}`,
        kind: "alias",
        value: alias,
        label: `${alias} -> ${key}`,
        hint: "Model alias",
      });
    }
  }

  return items;
}

export function resolveRemovableModelMatches(
  items: readonly RemovableModelItem[],
  rawTarget: string,
): RemovableModelItem[] {
  const target = rawTarget.trim();
  if (!target) {
    return [];
  }
  const exactId = items.filter((item) => item.id === target);
  if (exactId.length > 0) {
    return exactId;
  }
  const lower = target.toLowerCase();
  return items.filter(
    (item) => item.value.toLowerCase() === lower || item.id.toLowerCase() === lower,
  );
}

export async function applyModelItemRemoval(item: RemovableModelItem): Promise<string> {
  await updateConfig((cfg) => {
    const defaults = cfg.agents?.defaults ?? {};

    if (item.kind === "alias") {
      const nextModels = { ...defaults.models };
      for (const [key, entry] of Object.entries(nextModels)) {
        if (entry?.alias?.trim() === item.value) {
          const rest = { ...entry };
          delete rest.alias;
          nextModels[key] = rest;
          break;
        }
      }
      return {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...defaults,
            models: nextModels,
          },
        },
      };
    }

    if (item.kind === "fallback" || item.kind === "image-fallback") {
      const field = item.kind === "fallback" ? "model" : "imageModel";
      const existing = toAgentModelListLike(defaults[field]);
      const nextFallbacks = (existing?.fallbacks ?? []).filter((entry) => entry !== item.value);
      return {
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...defaults,
            [field]: {
              ...existing,
              fallbacks: nextFallbacks,
            },
          },
        },
      };
    }

    // item.kind === "model"
    const nextModels = { ...defaults.models };
    delete nextModels[item.value];
    const existingModel = toAgentModelListLike(defaults.model);
    const nextFallbacks = existingModel?.fallbacks?.filter((entry) => entry !== item.value);
    const clearPrimary = existingModel?.primary === item.value;

    const nextModelConfig =
      existingModel && (clearPrimary || nextFallbacks !== undefined)
        ? {
            ...(clearPrimary ? {} : existingModel.primary ? { primary: existingModel.primary } : {}),
            ...(nextFallbacks && nextFallbacks.length > 0 ? { fallbacks: nextFallbacks } : {}),
          }
        : defaults.model;

    return {
      ...cfg,
      agents: {
        ...cfg.agents,
        defaults: {
          ...defaults,
          ...(nextModelConfig && typeof nextModelConfig === "object" && Object.keys(nextModelConfig).length === 0
            ? { model: undefined }
            : nextModelConfig !== undefined
              ? { model: nextModelConfig }
              : {}),
          models: Object.keys(nextModels).length > 0 ? nextModels : undefined,
        },
      },
    };
  });

  if (item.kind === "alias") {
    return `Removed alias "${item.value}".`;
  }
  if (item.kind === "fallback") {
    return `Removed fallback model "${item.value}".`;
  }
  if (item.kind === "image-fallback") {
    return `Removed image fallback model "${item.value}".`;
  }
  return item.isPrimary
    ? `Removed saved model "${item.value}" and cleared it as active primary model.`
    : `Removed saved model "${item.value}".`;
}

export async function modelsRemoveCommand(
  opts: { target?: string; yes?: boolean; isTTY?: boolean },
  runtime: RuntimeEnv,
): Promise<void> {
  const cfg = await loadModelsConfig({ commandName: "models remove", runtime });
  const items = listRemovableModelItems(cfg);

  if (items.length === 0) {
    runtime.log("No saved models, fallbacks, or aliases found in coreblow.json.");
    return;
  }

  const interactive = opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let selected: RemovableModelItem | undefined;

  if (opts.target?.trim()) {
    const matches = resolveRemovableModelMatches(items, opts.target);
    if (matches.length === 0) {
      throw new Error(
        `No saved model, fallback, or alias matching "${opts.target.trim()}". Run \`coreblow models list\` to see configured models.`,
      );
    }
    if (matches.length === 1) {
      selected = matches[0];
    } else if (interactive) {
      const picked = await select({
        message: `Multiple entries match "${opts.target.trim()}". Select which one to remove:`,
        options: matches.map((item) => ({
          value: item.id,
          label: item.label,
          hint: item.hint,
        })),
      });
      if (isCancel(picked)) {
        runtime.log("Cancelled.");
        return;
      }
      selected = matches.find((item) => item.id === String(picked));
    } else {
      throw new Error(
        `Multiple entries match "${opts.target.trim()}" (${matches.map((m) => m.id).join(", ")}). Pass the exact qualified id (e.g. model:<id>, fallback:<id>, alias:<name>).`,
      );
    }
  } else {
    if (!interactive) {
      throw new Error(
        "Missing target in non-interactive mode. Pass a model id, fallback, or alias (and --yes).",
      );
    }
    const picked = await select({
      message: "Select a saved model, fallback, or alias to remove",
      options: items.map((item) => ({
        value: item.id,
        label: item.label,
        hint: item.hint,
      })),
    });
    if (isCancel(picked)) {
      runtime.log("Cancelled.");
      return;
    }
    selected = items.find((item) => item.id === String(picked));
  }

  if (!selected) {
    return;
  }

  if (!opts.yes) {
    if (!interactive) {
      throw new Error(
        `Refusing to remove ${selected.id} without confirmation in non-interactive mode. Pass --yes.`,
      );
    }
    const message = selected.isPrimary
      ? `"${selected.value}" is currently your active primary model. Remove it anyway?`
      : `Remove ${selected.hint.toLowerCase()} "${selected.label}"?`;
    const ok = await confirm({
      message,
      initialValue: false,
    });
    if (isCancel(ok) || !ok) {
      runtime.log("Cancelled.");
      return;
    }
  }

  const summary = await applyModelItemRemoval(selected);
  logConfigUpdated(runtime);
  runtime.log(summary);
  if (selected.isPrimary) {
    runtime.log("Run `coreblow model` to choose a new default model.");
  }
}
