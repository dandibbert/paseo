import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "@/i18n/i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AdaptiveModalSheet, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { FormTextInput } from "@/components/ui/form-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import type { AgentModelDefinition, AgentProvider } from "@getpaseo/protocol/agent-types";
import {
  ProviderProfileModelSchema,
  type ProviderProfileModel,
} from "@getpaseo/protocol/provider-config";

import type { ProviderModelMutation } from "./provider-model-settings";

type EditableModel = ProviderProfileModel | AgentModelDefinition;
type OptionalBoolean = boolean | undefined;

interface ProviderModelEditorSheetProps {
  provider: string;
  serverId: string;
  visible: boolean;
  model?: EditableModel | null;
  originalModelId?: string | null;
  mutation: ProviderModelMutation;
  onClose: () => void;
  refresh: (providers?: AgentProvider[]) => Promise<void>;
}

interface ModelDraft {
  id: string;
  label: string;
  description: string;
  contextWindow: string;
  aliases: string;
  isDefault: OptionalBoolean;
  isSelectable: OptionalBoolean;
  defaultThinkingOptionId: string;
  thinkingOptionsJson: string;
  metadataJson: string;
}

function createModelDraft(model: EditableModel | null | undefined): ModelDraft {
  return {
    id: model?.id ?? "",
    label: model?.label ?? "",
    description: model?.description ?? "",
    contextWindow:
      model?.contextWindowMaxTokens != null ? String(model.contextWindowMaxTokens) : "",
    aliases: model?.aliases?.join(", ") ?? "",
    isDefault: model?.isDefault,
    isSelectable: model?.isSelectable,
    defaultThinkingOptionId: model?.defaultThinkingOptionId ?? "",
    thinkingOptionsJson: formatJson(model?.thinkingOptions),
    metadataJson: formatJson(model?.metadata),
  };
}

function parseAliases(value: string): string[] | undefined {
  const aliases = Array.from(
    new Set(
      value
        .split(/[\n,]/u)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  );
  return aliases.length > 0 ? aliases : undefined;
}

function parseOptionalJson(value: string, expected: "object" | "array"): unknown | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed: unknown = JSON.parse(trimmed);
  if (expected === "array" && !Array.isArray(parsed)) {
    throw new Error(i18n.t("settings.providers.models.editor.errorThinkingArray"));
  }
  if (
    expected === "object" &&
    (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
  ) {
    throw new Error(i18n.t("settings.providers.models.editor.errorMetadataObject"));
  }
  return parsed;
}

function formatJson(value: unknown): string {
  return value == null ? "" : JSON.stringify(value, null, 2);
}

function parseContextWindow(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(i18n.t("settings.providers.models.editor.errorContextWindow"));
  }
  return parsed;
}

function buildOptionalProfileFields(draft: ModelDraft): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const description = draft.description.trim();
  const aliases = parseAliases(draft.aliases);
  const contextWindowMaxTokens = parseContextWindow(draft.contextWindow);
  const defaultThinkingOptionId = draft.defaultThinkingOptionId.trim();
  const thinkingOptions = parseOptionalJson(draft.thinkingOptionsJson, "array");
  const metadata = parseOptionalJson(draft.metadataJson, "object");

  if (description) fields.description = description;
  if (aliases) fields.aliases = aliases;
  if (contextWindowMaxTokens !== undefined) {
    fields.contextWindowMaxTokens = contextWindowMaxTokens;
  }
  if (draft.isDefault !== undefined) fields.isDefault = draft.isDefault;
  if (draft.isSelectable !== undefined) fields.isSelectable = draft.isSelectable;
  if (defaultThinkingOptionId) {
    fields.defaultThinkingOptionId = defaultThinkingOptionId;
  }
  if (thinkingOptions !== undefined) fields.thinkingOptions = thinkingOptions;
  if (metadata !== undefined) fields.metadata = metadata;
  return fields;
}

function validateDefaultThinkingOption(model: ProviderProfileModel): void {
  if (!model.defaultThinkingOptionId || !model.thinkingOptions?.length) return;
  const optionExists = model.thinkingOptions.some(
    (option) => option.id === model.defaultThinkingOptionId,
  );
  if (!optionExists) {
    throw new Error(i18n.t("settings.providers.models.editor.errorDefaultThinking"));
  }
}

function buildProfileModel(draft: ModelDraft): ProviderProfileModel {
  const id = draft.id.trim();
  if (!id) {
    throw new Error(i18n.t("settings.providers.models.editor.errorIdRequired"));
  }

  const parsed = ProviderProfileModelSchema.safeParse({
    id,
    label: draft.label.trim() || id,
    ...buildOptionalProfileFields(draft),
  });
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new Error(
      `${path}${issue?.message ?? i18n.t("settings.providers.models.editor.errorInvalid")}`,
    );
  }

  validateDefaultThinkingOption(parsed.data);
  return parsed.data;
}

function OptionalBooleanControl({
  value,
  onChange,
}: {
  value: OptionalBoolean;
  onChange: (value: OptionalBoolean) => void;
}) {
  const { t } = useTranslation();
  const handleInherit = useCallback(() => onChange(undefined), [onChange]);
  const handleYes = useCallback(() => onChange(true), [onChange]);
  const handleNo = useCallback(() => onChange(false), [onChange]);

  return (
    <View style={editorStyles.booleanRow}>
      <Button
        variant={value === undefined ? "default" : "secondary"}
        size="sm"
        onPress={handleInherit}
      >
        {t("settings.providers.models.editor.inherit")}
      </Button>
      <Button variant={value === true ? "default" : "secondary"} size="sm" onPress={handleYes}>
        {t("settings.providers.models.editor.yes")}
      </Button>
      <Button variant={value === false ? "default" : "secondary"} size="sm" onPress={handleNo}>
        {t("settings.providers.models.editor.no")}
      </Button>
    </View>
  );
}

function JsonFields({
  resetKey,
  defaultThinkingOptionId,
  thinkingOptionsJson,
  metadataJson,
  setDefaultThinkingOptionId,
  setThinkingOptionsJson,
  setMetadataJson,
}: {
  resetKey: string;
  defaultThinkingOptionId: string;
  thinkingOptionsJson: string;
  metadataJson: string;
  setDefaultThinkingOptionId: (value: string) => void;
  setThinkingOptionsJson: (value: string) => void;
  setMetadataJson: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <View style={editorStyles.field}>
        <Text style={editorStyles.label}>
          {t("settings.providers.models.editor.defaultThinking")}
        </Text>
        <FormTextInput
          initialValue={defaultThinkingOptionId}
          resetKey={`${resetKey}:default-thinking`}
          onChangeText={setDefaultThinkingOptionId}
          placeholder="e.g. high"
          autoCapitalize="none"
          autoCorrect={false}
          style={editorStyles.input}
        />
      </View>

      <View style={editorStyles.field}>
        <Text style={editorStyles.label}>
          {t("settings.providers.models.editor.thinkingOptions")}
        </Text>
        <FormTextInput
          initialValue={thinkingOptionsJson}
          resetKey={`${resetKey}:thinking-options`}
          onChangeText={setThinkingOptionsJson}
          multiline
          numberOfLines={8}
          placeholder='[{"id":"low","label":"Low"},{"id":"high","label":"High","isDefault":true}]'
          autoCapitalize="none"
          autoCorrect={false}
          style={[editorStyles.input, editorStyles.codeInput]}
        />
        <Text style={editorStyles.hint}>
          {t("settings.providers.models.editor.thinkingOptionsHint")}
        </Text>
      </View>

      <View style={editorStyles.field}>
        <Text style={editorStyles.label}>{t("settings.providers.models.editor.metadata")}</Text>
        <FormTextInput
          initialValue={metadataJson}
          resetKey={`${resetKey}:metadata`}
          onChangeText={setMetadataJson}
          multiline
          numberOfLines={6}
          placeholder="{}"
          autoCapitalize="none"
          autoCorrect={false}
          style={[editorStyles.input, editorStyles.codeInput]}
        />
      </View>
    </>
  );
}

export function ProviderModelEditorSheet(props: ProviderModelEditorSheetProps) {
  if (!props.visible) return null;
  return (
    <OpenProviderModelEditorSheet
      key={`${props.serverId}:${props.provider}:${props.originalModelId ?? "new"}`}
      {...props}
    />
  );
}

function OpenProviderModelEditorSheet({
  provider,
  serverId,
  visible,
  model,
  originalModelId,
  mutation: modelMutation,
  onClose,
  refresh,
}: ProviderModelEditorSheetProps) {
  const { t } = useTranslation();
  const { config, patchConfig } = useDaemonConfig(serverId);

  const [initialDraft] = useState(() => createModelDraft(model));
  const [modelId, setModelId] = useState(initialDraft.id);
  const [label, setLabel] = useState(initialDraft.label);
  const [description, setDescription] = useState(initialDraft.description);
  const [contextWindow, setContextWindow] = useState(initialDraft.contextWindow);
  const [aliases, setAliases] = useState(initialDraft.aliases);
  const [isDefault, setIsDefault] = useState<OptionalBoolean>(initialDraft.isDefault);
  const [isSelectable, setIsSelectable] = useState<OptionalBoolean>(initialDraft.isSelectable);
  const [defaultThinkingOptionId, setDefaultThinkingOptionId] = useState(
    initialDraft.defaultThinkingOptionId,
  );
  const [thinkingOptionsJson, setThinkingOptionsJson] = useState(initialDraft.thinkingOptionsJson);
  const [metadataJson, setMetadataJson] = useState(initialDraft.metadataJson);
  const [error, setError] = useState<string | null>(null);
  const mutationState = useSyncExternalStore(modelMutation.subscribe, modelMutation.getState);
  const saving = mutationState.status === "saving";
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const additionalModels = useMemo(
    () => config?.providers?.[provider]?.additionalModels ?? [],
    [config?.providers, provider],
  );

  const resetKey = `${visible ? "open" : "closed"}:${originalModelId ?? "new"}:${model?.id ?? ""}`;
  const editingExisting = Boolean(model);
  const editingDiscovered = Boolean(model && "provider" in model);

  const handleSave = useCallback(() => {
    if (saving || !config) return;
    setError(null);

    let nextModel: ProviderProfileModel;
    try {
      nextModel = buildProfileModel({
        id: modelId,
        label,
        description,
        contextWindow,
        aliases,
        isDefault,
        isSelectable,
        defaultThinkingOptionId,
        thinkingOptionsJson,
        metadataJson,
      });
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : i18n.t("settings.providers.models.editor.errorInvalid"),
      );
      return;
    }

    const duplicate = additionalModels.some(
      (entry) => entry.id === nextModel.id && entry.id !== originalModelId,
    );
    if (duplicate) {
      setError(t("settings.providers.models.editor.errorDuplicate", { id: nextModel.id }));
      return;
    }

    void modelMutation
      .run({
        provider,
        additionalModels,
        change: { type: "save", model: nextModel, originalModelId: originalModelId ?? null },
        patchConfig,
        refresh,
        fallbackError: t("settings.providers.models.failedToSave"),
        disconnectedError: t("workspace.terminal.hostDisconnected"),
        // Close once the model is saved; a slow or failing refresh reports on the page.
        onConfigSaved: () => {
          if (mounted.current) onClose();
        },
      })
      .then((saved) => {
        if (saved && mounted.current) onClose();
        return saved;
      });
  }, [
    additionalModels,
    aliases,
    config,
    contextWindow,
    defaultThinkingOptionId,
    description,
    isDefault,
    isSelectable,
    label,
    metadataJson,
    modelId,
    modelMutation,
    onClose,
    originalModelId,
    patchConfig,
    provider,
    refresh,
    saving,
    t,
    thinkingOptionsJson,
  ]);

  const header = useMemo<SheetHeader>(() => {
    if (editingDiscovered) return { title: t("settings.providers.models.editOverrideTitle") };
    if (editingExisting) return { title: t("settings.providers.models.editCustomTitle") };
    return { title: t("settings.providers.models.addCustomTitle") };
  }, [editingDiscovered, editingExisting, t]);

  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      desktopMaxWidth={620}
      snapPoints={EDITOR_SNAP_POINTS}
      testID="provider-model-editor-sheet"
    >
      <View style={editorStyles.form}>
        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>{t("settings.providers.models.modelId")}</Text>
          <FormTextInput
            initialValue={modelId}
            resetKey={`${resetKey}:id`}
            onChangeText={setModelId}
            editable={!editingDiscovered}
            placeholder={t("settings.providers.models.modelIdPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            style={[editorStyles.input, editingDiscovered && editorStyles.readOnly]}
          />
          <Text style={editorStyles.hint}>{t("settings.providers.models.editor.idHint")}</Text>
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>
            {t("settings.providers.models.editor.displayLabel")}
          </Text>
          <FormTextInput
            initialValue={label}
            resetKey={`${resetKey}:label`}
            onChangeText={setLabel}
            placeholder={t("settings.providers.models.editor.displayLabelPlaceholder")}
            style={editorStyles.input}
          />
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>
            {t("settings.providers.models.editor.description")}
          </Text>
          <FormTextInput
            initialValue={description}
            resetKey={`${resetKey}:description`}
            onChangeText={setDescription}
            placeholder={t("settings.providers.models.editor.optional")}
            style={editorStyles.input}
          />
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>
            {t("settings.providers.models.editor.contextWindow")}
          </Text>
          <FormTextInput
            initialValue={contextWindow}
            resetKey={`${resetKey}:context`}
            onChangeText={setContextWindow}
            placeholder="e.g. 500000"
            keyboardType="number-pad"
            autoCapitalize="none"
            autoCorrect={false}
            style={editorStyles.input}
          />
          <Text style={editorStyles.hint}>
            {t("settings.providers.models.editor.contextWindowHint")}
          </Text>
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>{t("settings.providers.models.editor.aliases")}</Text>
          <FormTextInput
            initialValue={aliases}
            resetKey={`${resetKey}:aliases`}
            onChangeText={setAliases}
            placeholder={t("settings.providers.models.editor.aliasesPlaceholder")}
            autoCapitalize="none"
            autoCorrect={false}
            style={editorStyles.input}
          />
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>
            {t("settings.providers.models.editor.defaultModel")}
          </Text>
          <OptionalBooleanControl value={isDefault} onChange={setIsDefault} />
        </View>

        <View style={editorStyles.field}>
          <Text style={editorStyles.label}>{t("settings.providers.models.editor.selectable")}</Text>
          <OptionalBooleanControl value={isSelectable} onChange={setIsSelectable} />
        </View>

        <JsonFields
          resetKey={resetKey}
          defaultThinkingOptionId={defaultThinkingOptionId}
          thinkingOptionsJson={thinkingOptionsJson}
          metadataJson={metadataJson}
          setDefaultThinkingOptionId={setDefaultThinkingOptionId}
          setThinkingOptionsJson={setThinkingOptionsJson}
          setMetadataJson={setMetadataJson}
        />

        {error || mutationState.status === "error" ? (
          <Text style={editorStyles.error} accessibilityRole="alert">
            {error ?? (mutationState.status === "error" ? mutationState.message : null)}
          </Text>
        ) : null}

        <View style={editorStyles.actions}>
          <Button variant="secondary" size="sm" onPress={onClose} disabled={saving}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant="default"
            size="sm"
            onPress={handleSave}
            disabled={!config}
            loading={saving}
          >
            {saving
              ? t("settings.providers.models.editor.saving")
              : t("settings.providers.models.editor.save")}
          </Button>
        </View>
      </View>
    </AdaptiveModalSheet>
  );
}

const editorStyles = StyleSheet.create((theme) => ({
  form: {
    gap: theme.spacing[4],
    paddingBottom: theme.spacing[6],
  },
  field: {
    gap: theme.spacing[2],
  },
  label: {
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  hint: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  input: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[3],
    color: theme.colors.foreground,
    borderWidth: 1,
    borderColor: theme.colors.border,
    fontSize: theme.fontSize.base,
  },
  codeInput: {
    minHeight: 112,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    textAlignVertical: "top",
  },
  readOnly: {
    opacity: 0.65,
  },
  booleanRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  error: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
  },
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
}));

const EDITOR_SNAP_POINTS = ["72%", "94%"];
