import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { StyleSheet } from "react-native-unistyles";
import type { AntigravityAccountsStatus } from "@getpaseo/protocol/messages";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useFetchQuery } from "@/data/query";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";

type Account = AntigravityAccountsStatus["accounts"][number];
type AccountItem = Account["items"][number];
type Operation = "sync" | "set-excluded" | "use-shared-binary";

interface AccountsRequest {
  operation: Operation;
  provider?: string;
  item?: string;
  excluded?: boolean;
}

/** Item states that the next sync changes. */
const PENDING_STATES = new Set(["missing", "outdated", "removed", "error"]);

function useAntigravityAccounts(serverId: string) {
  const { t } = useTranslation();
  const supported = useHostFeature(serverId, "antigravityAccountTools");
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const queryClient = useQueryClient();
  const queryKey = ["antigravity-accounts", serverId];
  const status = useFetchQuery({
    queryKey,
    enabled: supported && connected,
    dataShape: "value",
    staleTimeMs: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
    queryFn: async () => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.antigravityAccounts({ operation: "status" });
    },
  });
  const change = useMutation({
    mutationKey: queryKey,
    mutationFn: async (request: AccountsRequest) => {
      if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
      return client.antigravityAccounts(request);
    },
    onSuccess: (next) => queryClient.setQueryData(queryKey, next),
  });
  return { supported, status, change };
}

function describeBinary(t: ReturnType<typeof useTranslation>["t"], account: Account["binary"]) {
  if (!account.path)
    return `${account.command} · ${t("settings.providers.antigravity.accounts.agyMissing")}`;
  return `${account.path} · ${account.version ?? t("settings.providers.antigravity.accounts.agyUnknownVersion")}`;
}

/** One isolated account: which agy it runs, and what it carries from the default account. */
export function AntigravityAccountSharing({
  serverId,
  provider,
}: {
  serverId: string;
  provider: string;
}) {
  const { t } = useTranslation();
  const { config } = useDaemonConfig(serverId);
  const entry = config?.providers?.[provider];
  const env = entry?.env as Record<string, unknown> | undefined;
  const isAccount = entry?.extends === "antigravity" && typeof env?.GEMINI_HOME === "string";
  const { supported, status, change } = useAntigravityAccounts(serverId);
  const account = status.data?.accounts.find((candidate) => candidate.provider === provider);
  const run = change.mutate;
  const useShared = useCallback(
    () => run({ operation: "use-shared-binary", provider }),
    [provider, run],
  );
  const syncNow = useCallback(() => run({ operation: "sync", provider }), [provider, run]);
  if (!supported || !isAccount) return null;
  if (status.error)
    return (
      <View style={settingsStyles.section}>
        <Alert variant="error" description={t("settings.providers.antigravity.accounts.failed")} />
      </View>
    );
  if (!account) return null;

  return (
    <>
      <SettingsSection title={t("settings.providers.antigravity.accounts.agy")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.providers.antigravity.accounts.agy")}
            hint={describeBinary(t, account.binary)}
            testID="antigravity-account-agy"
          >
            {account.binary.shared ? null : (
              <Button
                variant="outline"
                onPress={useShared}
                loading={change.isPending && change.variables?.operation === "use-shared-binary"}
                disabled={change.isPending}
                testID="antigravity-account-use-shared-agy"
              >
                {t("settings.providers.antigravity.accounts.useShared")}
              </Button>
            )}
          </SettingsRow>
          {account.binary.shared ? null : (
            <Text style={styles.note}>{t("settings.providers.antigravity.accounts.pinned")}</Text>
          )}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection
        title={t("settings.providers.antigravity.accounts.sharedTitle")}
        info={t("settings.providers.antigravity.accounts.sharedHint")}
      >
        <SettingsCard>
          {account.items.length === 0 ? (
            <Text style={styles.note}>
              {t("settings.providers.antigravity.accounts.nothingShared")}
            </Text>
          ) : (
            account.items.map((item) => (
              <SharedItemRow
                key={item.key}
                item={item}
                provider={provider}
                busy={change.isPending}
                onChange={run}
              />
            ))
          )}
        </SettingsCard>
        <View style={styles.actions}>
          <Button
            variant="outline"
            size="sm"
            onPress={syncNow}
            loading={change.isPending && change.variables?.operation === "sync"}
            disabled={change.isPending}
            testID="antigravity-account-sync"
          >
            {t("settings.providers.antigravity.accounts.syncNow")}
          </Button>
        </View>
        {change.error ? <Alert variant="error" description={change.error.message} /> : null}
      </SettingsSection>
    </>
  );
}

function SharedItemRow({
  item,
  provider,
  busy,
  onChange,
}: {
  item: AccountItem;
  provider: string;
  busy: boolean;
  onChange(request: AccountsRequest): void;
}) {
  const { t } = useTranslation();
  const toggle = useCallback(
    (included: boolean) =>
      onChange({ operation: "set-excluded", provider, item: item.key, excluded: !included }),
    [item.key, onChange, provider],
  );
  const kind = t(`settings.providers.antigravity.accounts.kind.${item.kind}`, {
    defaultValue: item.kind,
  });
  const state = t(`settings.providers.antigravity.accounts.state.${item.state}`, {
    defaultValue: item.state,
    error: item.error ?? "",
  });
  if (item.state === "removed")
    return <SettingsRow label={item.name} hint={`${kind} · ${state}`} />;
  return (
    <SettingsSwitch
      label={item.name}
      hint={`${kind} · ${state}`}
      value={item.state !== "excluded"}
      onValueChange={toggle}
      disabled={busy}
      testID={`antigravity-shared-${item.key}`}
    />
  );
}

/** On the default account: every isolated account at a glance, and one button to sync them all. */
export function AntigravityAccountsOverview({
  serverId,
  provider,
}: {
  serverId: string;
  provider: string;
}) {
  const { t } = useTranslation();
  const { supported, status, change } = useAntigravityAccounts(serverId);
  const run = change.mutate;
  const syncAll = useCallback(() => run({ operation: "sync" }), [run]);
  const accounts = status.data?.accounts ?? [];
  if (!supported || provider !== "antigravity" || accounts.length === 0) return null;
  const shared = status.data?.sharedBinary;

  return (
    <SettingsSection
      title={t("settings.providers.antigravity.accounts.accountsTitle")}
      info={t("settings.providers.antigravity.accounts.accountsHint")}
    >
      <SettingsCard>
        {shared ? (
          <SettingsRow
            label={t("settings.providers.antigravity.accounts.sharedAgy")}
            hint={describeBinary(t, {
              command: "agy",
              path: shared.path,
              version: shared.version,
              shared: true,
            })}
          />
        ) : null}
        {accounts.map((account) => {
          const pending = account.items.filter((item) => PENDING_STATES.has(item.state)).length;
          const content = pending
            ? t("settings.providers.antigravity.accounts.toSync", { count: pending })
            : t("settings.providers.antigravity.accounts.upToDate");
          const agy = account.binary.shared
            ? (account.binary.version ??
              t("settings.providers.antigravity.accounts.agyUnknownVersion"))
            : describeBinary(t, account.binary);
          return (
            <SettingsRow
              key={account.provider}
              label={account.label}
              hint={`${agy} · ${content}`}
              testID={`antigravity-account-summary-${account.provider}`}
            />
          );
        })}
      </SettingsCard>
      <View style={styles.actions}>
        <Button
          variant="outline"
          size="sm"
          onPress={syncAll}
          loading={change.isPending}
          testID="antigravity-accounts-sync-all"
        >
          {t("settings.providers.antigravity.accounts.syncAll")}
        </Button>
      </View>
      {change.error ? <Alert variant="error" description={change.error.message} /> : null}
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: {
    flexDirection: "row",
    justifyContent: "flex-end",
    paddingTop: theme.spacing[2],
  },
  note: {
    paddingHorizontal: theme.spacing[4],
    paddingBottom: theme.spacing[3],
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
}));
