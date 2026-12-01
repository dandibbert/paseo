import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Field, FormTextInput } from "@/components/ui/form-field";
import { SelectField } from "@/components/ui/select-field";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient } from "@/runtime/host-runtime";
import { settingsStyles } from "@/styles/settings";
import { openExternalUrl } from "@/utils/open-external-url";

type Method = "oauth-personal" | "oauth-business" | "gemini-api-key" | "agent-platform";

export function AntigravityAccountForm({
  serverId,
  onCreated,
}: {
  serverId: string;
  onCreated(provider: string): void;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const { refresh } = useProvidersSnapshot(serverId);
  const [label, setLabel] = useState("");
  const [method, setMethod] = useState<Method>("oauth-personal");
  const [apiKey, setApiKey] = useState("");
  const [project, setProject] = useState("");
  const [location, setLocation] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const methods = useMemo(() => {
    const values: Record<Method, string> = {
      "oauth-personal": t("settings.providers.antigravity.personal"),
      "oauth-business": t("settings.providers.antigravity.enterprise"),
      "gemini-api-key": t("settings.providers.antigravity.apiKey"),
      "agent-platform": t("settings.providers.antigravity.platform"),
    };
    return Object.keys(values).map((id) => ({
      id,
      value: id as Method,
      label: values[id as Method],
    }));
  }, [t]);
  const showKey = method === "gemini-api-key" || method === "agent-platform";
  const showCloud = method === "oauth-business" || method === "agent-platform";

  const save = useCallback(async () => {
    if (!client || pending || !label.trim()) return;
    setPending(true);
    setError(null);
    try {
      const result = await client.configureAntigravityAccount({
        operation: "create",
        label,
        method,
        apiKey: showKey ? apiKey : undefined,
        project: showCloud ? project : undefined,
        location: showCloud ? location : undefined,
      });
      if (result.error || !result.provider)
        throw new Error(result.error ?? t("settings.providers.antigravity.failed"));
      setApiKey("");
      await refresh([result.provider]).catch(() => undefined);
      onCreated(result.provider);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.providers.antigravity.failed"));
    } finally {
      setPending(false);
    }
  }, [
    apiKey,
    client,
    label,
    location,
    method,
    onCreated,
    pending,
    project,
    refresh,
    showCloud,
    showKey,
    t,
  ]);

  return (
    <View style={styles.form}>
      <Field label={t("settings.providers.antigravity.name")}>
        <FormTextInput
          initialValue={label}
          onChangeText={setLabel}
          maxLength={96}
          editable={!pending}
        />
      </Field>
      <SelectField
        label={t("settings.providers.antigravity.method")}
        value={method}
        selectedDisplay={methods.find((option) => option.value === method) ?? null}
        options={methods}
        onChange={setMethod}
        placeholder={t("settings.providers.antigravity.method")}
        emptyText={t("common.empty.noResults")}
        disabled={pending}
      />
      {showKey ? (
        <Field label={t("settings.providers.antigravity.apiKey")}>
          <FormTextInput
            initialValue={apiKey}
            onChangeText={setApiKey}
            secureTextEntry
            autoCapitalize="none"
            editable={!pending}
          />
        </Field>
      ) : null}
      {showCloud ? (
        <>
          <Field label={t("settings.providers.antigravity.project")}>
            <FormTextInput
              initialValue={project}
              onChangeText={setProject}
              autoCapitalize="none"
              editable={!pending}
            />
          </Field>
          <Field label={t("settings.providers.antigravity.location")}>
            <FormTextInput
              initialValue={location}
              onChangeText={setLocation}
              autoCapitalize="none"
              editable={!pending}
            />
          </Field>
        </>
      ) : null}
      <Button
        variant="default"
        onPress={save}
        loading={pending}
        disabled={!client || !label.trim()}
      >
        {t("common.actions.save")}
      </Button>
      {error ? <Alert variant="error" description={error} /> : null}
    </View>
  );
}

interface LoginChallenge {
  id: string;
  url: string;
}

export function AntigravityAccountSignIn({
  serverId,
  provider,
}: {
  serverId: string;
  provider: string;
}) {
  const supported = useHostFeature(serverId, "antigravityAccounts");
  const supportsApiKey = useHostFeature(serverId, "antigravityAccountApiKey");
  const { config } = useDaemonConfig(serverId);
  const entry = config?.providers?.[provider];
  const env = entry?.env as Record<string, unknown> | undefined;
  if (!supported || entry?.extends !== "antigravity" || !env?.GEMINI_HOME) return null;
  const method = env.PASEO_AGY_AUTH_METHOD;
  if (method === "gemini-api-key" || method === "agent-platform") {
    return supportsApiKey ? (
      <AccountApiKey key={provider} serverId={serverId} provider={provider} method={method} />
    ) : null;
  }
  const enterprise = method === "oauth-business";
  if (!enterprise && method !== "oauth-personal" && env.PASEO_AGY_IMPORTED_PROFILE !== "1")
    return null;
  return (
    <GoogleSignIn key={provider} serverId={serverId} provider={provider} enterprise={enterprise} />
  );
}

function AccountApiKey({
  serverId,
  provider,
  method,
}: {
  serverId: string;
  provider: string;
  method: "gemini-api-key" | "agent-platform";
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const { refresh } = useProvidersSnapshot(serverId);
  const [apiKey, setApiKey] = useState("");
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => {
    setApiKey("");
    setError(null);
    setOpen(false);
  }, []);
  const save = useCallback(async () => {
    if (!client || pending || !apiKey.trim()) return;
    setPending(true);
    setError(null);
    try {
      const result = await client.configureAntigravityAccount({
        operation: "save-api-key",
        provider,
        apiKey,
      });
      if (result.error) throw new Error(result.error);
      close();
      setSaved(true);
      void refresh([provider]).catch(() => undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.providers.antigravity.failed"));
    } finally {
      setPending(false);
    }
  }, [apiKey, client, close, pending, provider, refresh, t]);
  const label = t(
    method === "gemini-api-key"
      ? "settings.providers.antigravity.apiKey"
      : "settings.providers.antigravity.googleCloudApiKey",
  );
  return (
    <SettingsSection title={t("settings.providers.antigravity.method")}>
      <SettingsCard>
        <SettingsRow
          label={label}
          hint={saved ? t("settings.providers.antigravity.keySaved") : undefined}
        >
          {open ? null : (
            <Button variant="outline" onPress={show} disabled={!client}>
              {t("settings.providers.antigravity.setKey")}
            </Button>
          )}
        </SettingsRow>
        {open ? (
          <View style={styles.form}>
            <Field label={label}>
              <FormTextInput
                initialValue=""
                onChangeText={setApiKey}
                secureTextEntry
                autoCapitalize="none"
                editable={!pending}
              />
            </Field>
            <Button variant="default" onPress={save} loading={pending} disabled={!apiKey.trim()}>
              {t("common.actions.save")}
            </Button>
            <Button variant="ghost" onPress={close} disabled={pending}>
              {t("common.actions.cancel")}
            </Button>
          </View>
        ) : null}
        {error ? <Text style={settingsStyles.rowError}>{error}</Text> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

function GoogleSignIn({
  serverId,
  provider,
  enterprise,
}: {
  serverId: string;
  provider: string;
  enterprise: boolean;
}) {
  const { t } = useTranslation();
  const client = useHostRuntimeClient(serverId);
  const { refresh } = useProvidersSnapshot(serverId);
  const [challenge, setChallenge] = useState<LoginChallenge | null>(null);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef<{ mounted: boolean; flowId?: string }>({ mounted: true });
  useEffect(() => {
    const lifetime = { mounted: true, flowId: undefined as string | undefined };
    live.current = lifetime;
    return () => {
      lifetime.mounted = false;
      if (lifetime.flowId) {
        void client
          ?.configureAntigravityAccount({ operation: "cancel", flowId: lifetime.flowId })
          .catch(() => undefined);
      }
    };
  }, [client]);

  const signIn = useCallback(async () => {
    if (!client || pending) return;
    const lifetime = live.current;
    setPending(true);
    setError(null);
    try {
      const result = await client.configureAntigravityAccount(
        challenge
          ? { operation: "submit", provider, flowId: challenge.id, code }
          : { operation: "start", provider },
      );
      if (!lifetime.mounted) {
        if (result.flowId)
          await client.configureAntigravityAccount({ operation: "cancel", flowId: result.flowId });
        return;
      }
      if (result.error) throw new Error(result.error);
      if (result.authorizationUrl && result.flowId) {
        lifetime.flowId = result.flowId;
        setChallenge({ id: result.flowId, url: result.authorizationUrl });
      } else if (result.signedIn) {
        lifetime.flowId = undefined;
        setChallenge(null);
        setCode("");
        setSignedIn(true);
        void refresh([provider]).catch(() => undefined);
      }
    } catch (cause) {
      if (lifetime.mounted)
        setError(
          cause instanceof Error ? cause.message : t("settings.providers.antigravity.failed"),
        );
    } finally {
      if (lifetime.mounted) setPending(false);
    }
  }, [challenge, client, code, pending, provider, refresh, t]);

  const openGoogle = useCallback(() => {
    if (!challenge) return;
    void openExternalUrl(challenge.url).catch(() =>
      setError(t("settings.providers.antigravity.failed")),
    );
  }, [challenge, t]);
  const cancel = useCallback(() => {
    if (!challenge) return;
    const { id } = challenge;
    live.current.flowId = undefined;
    setChallenge(null);
    setCode("");
    setError(null);
    void client
      ?.configureAntigravityAccount({ operation: "cancel", flowId: id })
      .catch(() => undefined);
  }, [challenge, client]);

  return (
    <SettingsSection title={t("settings.providers.antigravity.method")}>
      <SettingsCard>
        <SettingsRow
          label={t(
            enterprise
              ? "settings.providers.antigravity.enterprise"
              : "settings.providers.antigravity.personal",
          )}
          hint={signedIn ? t("settings.providers.antigravity.signedIn") : undefined}
        >
          {challenge ? null : (
            <Button variant="outline" onPress={signIn} loading={pending} disabled={!client}>
              {t("settings.providers.antigravity.signIn")}
            </Button>
          )}
        </SettingsRow>
        {challenge ? (
          <View style={styles.form}>
            <Button variant="outline" onPress={openGoogle}>
              {t("settings.providers.antigravity.openGoogle")}
            </Button>
            <Field label={t("settings.providers.antigravity.code")}>
              <FormTextInput
                initialValue={code}
                onChangeText={setCode}
                autoCapitalize="none"
                editable={!pending}
              />
            </Field>
            <Button variant="default" onPress={signIn} loading={pending} disabled={!code.trim()}>
              {t("settings.providers.antigravity.verify")}
            </Button>
            <Button variant="ghost" onPress={cancel}>
              {t("common.actions.cancel")}
            </Button>
          </View>
        ) : null}
        {error ? <Text style={settingsStyles.rowError}>{error}</Text> : null}
      </SettingsCard>
    </SettingsSection>
  );
}

const styles = StyleSheet.create((theme) => ({
  form: { padding: theme.spacing[4], gap: theme.spacing[3] },
}));
