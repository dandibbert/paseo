import EyeOff from "lucide-react-native/icons/eye-off";
import Pencil from "lucide-react-native/icons/pencil";
import Plus from "lucide-react-native/icons/plus";
import Trash2 from "lucide-react-native/icons/trash";
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { AgentModelDefinition } from "@getpaseo/protocol/agent-types";
import type { ProviderProfileModel } from "@getpaseo/protocol/provider-config";
import { compareMatchScores, scoreTextFields } from "@getpaseo/protocol/search/text-match";
import { ProviderModelEditorSheet } from "@/components/provider-model-editor-sheet";
import {
  createProviderModelMutation,
  type ProviderModelChange,
} from "@/components/provider-model-settings";

import {
  SettingsIconButton,
  SettingsIconButtons,
  SettingsRow,
  SettingsSection,
} from "@/components/settings";
import { Button } from "@/components/ui/button";
import { CheckboxRow } from "@/components/ui/checkbox";
import { bySizing, TOUCH_TARGET } from "@/components/ui/control-geometry";
import { IndependentScrollBoundary } from "@/components/ui/independent-scroll-boundary";
import { ToolbarButton, paneContentToolbarIconSize } from "@/components/ui/pane-content-toolbar";
import { SearchField } from "@/components/ui/search-field";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { CODE_SURFACE_DATASET } from "@/styles/code-surface";
import { settingsStyles } from "@/styles/settings";
import type { Theme } from "@/styles/theme";
import {
  resolveProviderDiscoveredModels,
  resolveProviderManualModels,
  type ProviderDiscoveredModelsCache,
  type ProviderManualModel,
} from "./discovered-models";
import type { ProviderEntry } from "./provider-config";
import { ProviderRefreshButton, useCheckedLabel, type ProviderRefresh } from "./provider-refresh";
import { arrangeShownFirst, countShownModels } from "./shown-models";
import { useShownModelsEditor, type ShownModelsEditor } from "./use-shown-models";

const ThemedTrash = withUnistyles(Trash2);
const ThemedPencil = withUnistyles(Pencil);
const ThemedEyeOff = withUnistyles(EyeOff);
const destructiveColorMapping = (theme: Theme) => ({ color: theme.colors.destructive });
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

function rankModels<T>(items: T[], query: string, fields: (item: T) => string[]): T[] {
  if (!query) return items;
  const scored = items
    .map((item) => ({ item, score: scoreTextFields(query, fields(item)) }))
    .filter(
      (entry): entry is { item: T; score: NonNullable<typeof entry.score> } => entry.score !== null,
    );
  scored.sort((a, b) => compareMatchScores(a.score, b.score));
  return scored.map((entry) => entry.item);
}

/**
 * Keeps the model list at its browsing height while it is searched. A list that shrinks to its
 * matches can leave the page shorter than its scroll position, which slides the search box out
 * from under the cursor.
 */
function useHeightHeldWhileSearching(searching: boolean) {
  const [height, setHeight] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    setHeight(event.nativeEvent.layout.height);
  }, []);
  return { style: searching ? { minHeight: height } : null, onLayout };
}

/**
 * A provider's models: search, the ones it reports, and the ones added by hand. The caller decides
 * whether it appears and whether the provider's own models are listed.
 */
export function ProviderModels({
  serverId,
  entry,
  refresh,
}: {
  serverId: string;
  entry: ProviderEntry;
  /**
   * Lists the models the provider reports, with search and the way to ask for them again. Null for
   * a provider that is not running, which reports none.
   */
  refresh: ProviderRefresh | null;
}) {
  const { t } = useTranslation();
  const provider = entry.provider;
  const discovered = refresh !== null;
  const { config, patchConfig } = useDaemonConfig(serverId);
  const [query, setQuery] = useState("");
  const { refresh: refreshSnapshot } = useProvidersSnapshot(serverId);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingModel, setEditingModel] = useState<
    ProviderProfileModel | AgentModelDefinition | null
  >(null);
  const [editingOriginalModelId, setEditingOriginalModelId] = useState<string | null>(null);
  const [modelMutation] = useState(createProviderModelMutation);
  const mutationState = useSyncExternalStore(modelMutation.subscribe, modelMutation.getState);
  const savingModelId = mutationState.status === "saving" ? mutationState.modelId : null;
  const mutationDisabled = savingModelId !== null || config === null;

  const additionalModels = useMemo(
    () => config?.providers?.[provider]?.additionalModels ?? [],
    [config?.providers, provider],
  );
  const loading = entry.status === "loading";
  // A refresh briefly empties the snapshot's models; keep the last list on screen meanwhile.
  const discoveredCacheRef = useRef<ProviderDiscoveredModelsCache | null>(null);
  const { models: discoveredModels, cache } = resolveProviderDiscoveredModels({
    serverId,
    provider,
    providerConfig: config?.providers?.[provider],
    currentModels: entry.models,
    additionalModels,
    providerSnapshotRefreshing: loading,
    previousCache: discoveredCacheRef.current,
  });
  discoveredCacheRef.current = cache;

  // Search shows only beside the provider's own models; a query typed then must not hide custom ones.
  const q = discovered ? query.trim() : "";
  const heldList = useHeightHeldWhileSearching(q !== "");

  // COMPAT(providerShownModels): added in v0.18.1, remove gate after 2027-05-28.
  const curationSupported = useHostFeature(serverId, "providerShownModels");
  const curating = discovered && curationSupported && config !== null;
  const shownEditor = useShownModelsEditor({ provider, config, patchConfig });
  // Shown models list first, but a check never moves a row under the pointer: the order is taken
  // when the page opens, a search ends, or the list is reset, and holds while the user checks.
  const arrangementKey = `${q === "" ? "browse" : "search"}:${curating}:${shownEditor.revision}`;
  const [arrangement, setArrangement] = useState({
    key: arrangementKey,
    shownModels: shownEditor.shownModels,
  });
  if (arrangement.key !== arrangementKey) {
    setArrangement({ key: arrangementKey, shownModels: shownEditor.shownModels });
  }
  const filteredDiscovered = useMemo(
    () =>
      q === "" && curating
        ? arrangeShownFirst(discoveredModels, arrangement.shownModels)
        : rankModels(discoveredModels, q, (m) => [m.label, m.id, m.description ?? ""]),
    [arrangement.shownModels, curating, discoveredModels, q],
  );
  const filteredCustom = useMemo(
    () =>
      rankModels(resolveProviderManualModels(additionalModels, entry.models), q, ({ model }) => [
        model.label,
        model.id,
      ]),
    [additionalModels, entry.models, q],
  );

  const openEditor = useCallback(
    (model: ProviderProfileModel | AgentModelDefinition | null) => {
      modelMutation.clearError();
      setEditingModel(model);
      setEditingOriginalModelId(model?.id ?? null);
      setEditorOpen(true);
    },
    [modelMutation],
  );
  const handleOpenAddSheet = useCallback(() => openEditor(null), [openEditor]);
  const handleCloseEditor = useCallback(() => setEditorOpen(false), []);
  // A provider's own model is edited through a custom entry with the same id, which overrides it.
  const handleEditDiscovered = useCallback(
    (model: AgentModelDefinition) =>
      openEditor(additionalModels.find((custom) => custom.id === model.id) ?? model),
    [additionalModels, openEditor],
  );
  const applyModelChange = useCallback(
    (change: ProviderModelChange) => {
      if (!config) return;
      void modelMutation.run({
        provider,
        additionalModels,
        change,
        patchConfig,
        refresh: refreshSnapshot,
        fallbackError: t("settings.providers.models.failedToSave"),
        disconnectedError: t("workspace.terminal.hostDisconnected"),
      });
    },
    [additionalModels, config, modelMutation, patchConfig, provider, refreshSnapshot, t],
  );
  const handleDeleteCustom = useCallback(
    (modelId: string) => applyModelChange({ type: "remove", modelId }),
    [applyModelChange],
  );
  const handleHideDiscovered = useCallback(
    (model: AgentModelDefinition) =>
      applyModelChange({
        type: "save",
        model: { id: model.id, label: model.label, isSelectable: false },
        originalModelId: model.id,
      }),
    [applyModelChange],
  );

  const customTrailing = useMemo(
    () => (
      <View style={styles.headerTrailing}>
        {additionalModels.length > 0 ? (
          <Text style={settingsStyles.sectionHeaderTitle}>{additionalModels.length}</Text>
        ) : null}
        <SettingsIconButtons>
          <SettingsIconButton
            icon={Plus}
            label={t("settings.providers.models.addModel")}
            onPress={handleOpenAddSheet}
            disabled={mutationDisabled}
            testID="provider-add-model"
          />
        </SettingsIconButtons>
      </View>
    ),
    [additionalModels.length, handleOpenAddSheet, mutationDisabled, t],
  );

  const discoveredTrailing = useMemo(
    () =>
      refresh ? <DiscoveredTrailing count={discoveredModels.length} refresh={refresh} /> : null,
    [discoveredModels.length, refresh],
  );

  return (
    <View testID="provider-models">
      <SettingsSection
        title={t("settings.providers.models.custom")}
        trailing={customTrailing}
        testID="provider-custom-models"
      >
        <View style={settingsStyles.card}>
          <CustomModelsList
            totalCount={additionalModels.length}
            filtered={filteredCustom}
            mutationDisabled={mutationDisabled}
            savingModelId={savingModelId}
            onEdit={openEditor}
            onDelete={handleDeleteCustom}
          />
        </View>
      </SettingsSection>
      {discovered ? (
        <SettingsSection
          title={t("settings.providers.models.title")}
          trailing={discoveredTrailing}
          info={curating ? t("settings.providers.models.shownInfo") : undefined}
          testID="provider-model-list"
        >
          <View style={styles.searchRow}>
            <SearchField
              value={query}
              onChangeText={setQuery}
              placeholder={t("settings.providers.models.searchPlaceholder")}
              clearAccessibilityLabel={t("providerCatalog.clearSearch")}
              fullWidth
              testID="provider-settings-search"
            />
          </View>
          <View style={settingsStyles.card}>
            {curating && discoveredModels.length > 0 ? (
              <ShownModelsBar
                count={countShownModels(discoveredModels, shownEditor.shownModels)}
                onReset={shownEditor.reset}
              />
            ) : null}
            {/* A provider can report hundreds of models; the rest of the page stays in reach. */}
            <IndependentScrollBoundary activateOnStart={false}>
              <ScrollView
                // Android scrolls a ScrollView nested in the page or the sheet only with this flag.
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                style={[
                  styles.discoveredList,
                  curating && settingsStyles.rowBorder,
                  heldList.style,
                ]}
                onLayout={heldList.onLayout}
                testID="provider-discovered-models"
              >
                <DiscoveredModelsList
                  discoveredCount={discoveredModels.length}
                  filtered={filteredDiscovered}
                  loading={loading}
                  curating={curating}
                  shownModels={shownEditor.shownModels}
                  onToggleShown={shownEditor.toggle}
                  mutationDisabled={mutationDisabled}
                  savingModelId={savingModelId}
                  onEdit={handleEditDiscovered}
                  onHide={handleHideDiscovered}
                />
              </ScrollView>
            </IndependentScrollBoundary>
          </View>
        </SettingsSection>
      ) : null}
      {mutationState.status === "error" && !editorOpen ? (
        <Text style={styles.errorText} accessibilityRole="alert">
          {mutationState.message}
        </Text>
      ) : null}
      <ProviderModelEditorSheet
        provider={provider}
        serverId={serverId}
        visible={editorOpen}
        model={editingModel}
        originalModelId={editingOriginalModelId}
        mutation={modelMutation}
        onClose={handleCloseEditor}
        refresh={refreshSnapshot}
      />
    </View>
  );
}

function DiscoveredModelsList({
  discoveredCount,
  filtered,
  loading,
  curating,
  shownModels,
  onToggleShown,
  mutationDisabled,
  savingModelId,
  onEdit,
  onHide,
}: {
  discoveredCount: number;
  filtered: AgentModelDefinition[];
  loading: boolean;
  curating: boolean;
  shownModels: readonly string[];
  onToggleShown: ShownModelsEditor["toggle"];
  mutationDisabled: boolean;
  savingModelId: string | null;
  onEdit: (model: AgentModelDefinition) => void;
  onHide: (model: AgentModelDefinition) => void;
}) {
  const { t } = useTranslation();
  if (discoveredCount === 0) {
    return (
      <MutedRow>
        {loading
          ? t("settings.providers.models.loading")
          : t("settings.providers.models.noneDetected")}
      </MutedRow>
    );
  }
  if (filtered.length === 0) {
    return <MutedRow>{t("settings.providers.models.noSearchMatches")}</MutedRow>;
  }
  return filtered.map((model, index) =>
    curating ? (
      <ShownModelRow
        key={model.id}
        model={model}
        first={index === 0}
        checked={shownModels.includes(model.id)}
        onToggle={onToggleShown}
        disabled={mutationDisabled}
        saving={savingModelId === model.id}
        onEdit={onEdit}
        onHide={onHide}
      />
    ) : (
      <DiscoveredModelRow
        key={model.id}
        model={model}
        first={index === 0}
        disabled={mutationDisabled}
        saving={savingModelId === model.id}
        onEdit={onEdit}
        onHide={onHide}
      />
    ),
  );
}

function CustomModelsList({
  totalCount,
  filtered,
  mutationDisabled,
  savingModelId,
  onEdit,
  onDelete,
}: {
  totalCount: number;
  filtered: ProviderManualModel[];
  mutationDisabled: boolean;
  savingModelId: string | null;
  onEdit: (model: ProviderProfileModel) => void;
  onDelete: (modelId: string) => void;
}) {
  const { t } = useTranslation();
  if (totalCount === 0) {
    return <MutedRow>{t("settings.providers.models.noCustom")}</MutedRow>;
  }
  if (filtered.length === 0) {
    return <MutedRow>{t("settings.providers.models.noSearchMatches")}</MutedRow>;
  }
  return filtered.map(({ model, status }, index) => (
    <CustomModelRow
      key={model.id}
      model={model}
      status={status}
      first={index === 0}
      disabled={mutationDisabled}
      deleting={savingModelId === model.id}
      onEdit={onEdit}
      onDelete={onDelete}
    />
  ));
}

/** How many models the provider reports, when it last reported them, and the way to ask again. */
function DiscoveredTrailing({ count, refresh }: { count: number; refresh: ProviderRefresh }) {
  const checked = useCheckedLabel(refresh.checkedAt);
  const facts = [count > 0 ? String(count) : null, checked].filter(Boolean).join(" · ");
  return (
    <View style={styles.headerTrailing}>
      {facts ? (
        <Text style={[settingsStyles.sectionHeaderTitle, styles.headerFacts]} numberOfLines={1}>
          {facts}
        </Text>
      ) : null}
      <SettingsIconButtons>
        <ProviderRefreshButton refresh={refresh} />
      </SettingsIconButtons>
    </View>
  );
}

function MutedRow({ children }: { children: string }) {
  return (
    <View style={styles.modelRow}>
      <Text style={settingsStyles.sectionHeaderTitle}>{children}</Text>
    </View>
  );
}

function DiscoveredModelRow({
  model,
  first,
  disabled,
  saving,
  onEdit,
  onHide,
}: {
  model: AgentModelDefinition;
  first: boolean;
  disabled: boolean;
  saving: boolean;
  onEdit: (model: AgentModelDefinition) => void;
  onHide: (model: AgentModelDefinition) => void;
}) {
  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <ModelRowText model={model} />
      <DiscoveredModelActions
        model={model}
        disabled={disabled}
        saving={saving}
        onEdit={onEdit}
        onHide={onHide}
      />
    </View>
  );
}

/** How many models pickers show first, and the way back to showing all of them. */
function ShownModelsBar({ count, onReset }: { count: number; onReset: () => void }) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      label={
        count > 0
          ? t("settings.providers.models.shownCount", { count })
          : t("settings.providers.models.allShown")
      }
      testID="provider-shown-models-bar"
    >
      {/* Always drawn, so the first check does not move the list below. */}
      <Button
        variant="secondary"
        onPress={onReset}
        disabled={count === 0}
        accessibilityLabel={t("settings.providers.models.resetShownLabel")}
        testID="provider-shown-models-reset"
      >
        {t("settings.providers.models.resetShown")}
      </Button>
    </SettingsRow>
  );
}

function ShownModelRow({
  model,
  first,
  checked,
  onToggle,
  disabled,
  saving,
  onEdit,
  onHide,
}: {
  model: AgentModelDefinition;
  first: boolean;
  checked: boolean;
  onToggle: ShownModelsEditor["toggle"];
  disabled: boolean;
  saving: boolean;
  onEdit: (model: AgentModelDefinition) => void;
  onHide: (model: AgentModelDefinition) => void;
}) {
  const handleToggle = useCallback(() => onToggle(model.id), [model.id, onToggle]);
  return (
    <View style={[styles.shownRowContainer, !first && settingsStyles.rowBorder]}>
      <CheckboxRow
        checked={checked}
        onToggle={handleToggle}
        accessibilityLabel={model.label}
        style={[styles.modelRow, styles.shownModelRow, styles.shownModelToggle]}
        testID={`provider-shown-model-${model.id}`}
      >
        <ModelRowText model={model} />
      </CheckboxRow>
      <View style={styles.shownRowActions}>
        <DiscoveredModelActions
          model={model}
          disabled={disabled}
          saving={saving}
          onEdit={onEdit}
          onHide={onHide}
        />
      </View>
    </View>
  );
}

function DiscoveredModelActions({
  model,
  disabled,
  saving,
  onEdit,
  onHide,
}: {
  model: AgentModelDefinition;
  disabled: boolean;
  saving: boolean;
  onEdit: (model: AgentModelDefinition) => void;
  onHide: (model: AgentModelDefinition) => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const handleEdit = useCallback(() => onEdit(model), [model, onEdit]);
  const handleHide = useCallback(() => onHide(model), [model, onHide]);
  return (
    <>
      <ToolbarButton
        label={t("settings.providers.models.editModel", { id: model.id })}
        onPress={handleEdit}
        disabled={disabled}
        compact={compact}
      >
        <ThemedPencil size={paneContentToolbarIconSize(compact)} uniProps={mutedColorMapping} />
      </ToolbarButton>
      <ToolbarButton
        label={t("settings.providers.models.hideModel", { id: model.id })}
        onPress={handleHide}
        disabled={disabled || saving}
        compact={compact}
      >
        <ThemedEyeOff size={paneContentToolbarIconSize(compact)} uniProps={mutedColorMapping} />
      </ToolbarButton>
    </>
  );
}

function ModelRowText({ model }: { model: AgentModelDefinition }) {
  return (
    <>
      <Text style={[styles.modelTitle, styles.customModelText]} numberOfLines={1}>
        {model.label}
      </Text>
      <Text
        style={[styles.monoHint, styles.customModelText]}
        numberOfLines={1}
        selectable
        dataSet={CODE_SURFACE_DATASET}
      >
        {model.id}
      </Text>
      {model.description ? (
        <Text style={[styles.descriptionInline, styles.customModelText]} numberOfLines={1}>
          {model.description}
        </Text>
      ) : (
        <View style={styles.modelRowFiller} />
      )}
    </>
  );
}

function CustomModelRow({
  model,
  status,
  first,
  disabled,
  deleting,
  onEdit,
  onDelete,
}: {
  model: ProviderProfileModel;
  status: ProviderManualModel["status"];
  first: boolean;
  disabled: boolean;
  deleting: boolean;
  onEdit: (model: ProviderProfileModel) => void;
  onDelete: (modelId: string) => void;
}) {
  const { t } = useTranslation();
  const compact = useIsCompactFormFactor();
  const handleEdit = useCallback(() => onEdit(model), [model, onEdit]);
  const handleDelete = useCallback(() => onDelete(model.id), [model.id, onDelete]);

  return (
    <View style={[styles.modelRow, !first && settingsStyles.rowBorder]}>
      <Text style={[styles.modelTitle, styles.customModelText]} numberOfLines={1}>
        {model.label}
      </Text>
      <Text
        style={[styles.monoHint, styles.customModelText]}
        numberOfLines={1}
        selectable
        dataSet={CODE_SURFACE_DATASET}
      >
        {model.id}
      </Text>
      {status === "available" ? null : (
        <Text style={styles.statusText} numberOfLines={1}>
          {status === "disabled"
            ? t("settings.providers.statuses.disabled")
            : t("providerSelection.unavailable")}
        </Text>
      )}
      <View style={styles.modelRowFiller} />
      <ToolbarButton
        label={t("settings.providers.models.editModel", { id: model.id })}
        onPress={handleEdit}
        disabled={disabled}
        compact={compact}
      >
        <ThemedPencil size={paneContentToolbarIconSize(compact)} uniProps={mutedColorMapping} />
      </ToolbarButton>
      <ToolbarButton
        label={t("settings.providers.models.removeModel", { id: model.id })}
        onPress={handleDelete}
        disabled={disabled || deleting}
        compact={compact}
      >
        <ThemedTrash
          size={paneContentToolbarIconSize(compact)}
          uniProps={destructiveColorMapping}
        />
      </ToolbarButton>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // The search field sizes itself along a row.
  searchRow: {
    flexDirection: "row",
  },
  // Nine rows and part of a tenth, so a longer list visibly continues.
  discoveredList: {
    maxHeight: 320,
  },
  headerTrailing: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  // The facts give way before the button does.
  headerFacts: {
    flexShrink: 1,
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    gap: theme.spacing[3],
  },
  // A touch-sized hit area; the row's text keeps its rails.
  shownModelRow: {
    minHeight: bySizing({ touch: TOUCH_TARGET, pointer: 0 }),
  },
  shownRowContainer: {
    flexDirection: "row",
    alignItems: "center",
  },
  shownModelToggle: {
    flex: 1,
    minWidth: 0,
    paddingRight: theme.spacing[2],
  },
  shownRowActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingRight: theme.spacing[4],
  },
  modelTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    flexShrink: 0,
  },
  monoHint: {
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.code,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  descriptionInline: {
    flex: 1,
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
  },
  customModelText: {
    flexShrink: 1,
    minWidth: 0,
  },
  statusText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.foregroundMuted,
    flexShrink: 0,
  },
  modelRowFiller: {
    flex: 1,
  },
  errorText: {
    fontSize: theme.fontSize.sm,
    color: theme.colors.destructive,
    marginTop: theme.spacing[2],
  },
}));
