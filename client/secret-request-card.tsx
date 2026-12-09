import {
  openExternalUrl,
  useComposers,
  useRpc,
  type PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type TextInput as NativeTextInput } from "react-native";
import {
  answerSecretRequestRpc,
  buildSecretRequestAnswerInput,
  formatManualSecretComposerSnippet,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyNote,
  secretRequestValue,
  type SecretRequestInputSpec,
  type SecretRequestReply,
  type SecretRequestTimelineData,
} from "../shared/secret-request";

/**
 * Inline timeline card for private secret entry. Typed values live only in local component state
 * and the single RPC payload: they are never logged, stored in chat history, or retained after
 * submission.
 */
export function SecretRequestCard({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<SecretRequestTimelineData>) {
  const data = item.data;
  const display = secretRequestDisplay(data);

  if (display.kind === "pending") {
    return (
      <PendingSecretRequestForm
        agentId={agentId}
        data={data}
        theme={theme}
        compact={layout.compact}
      />
    );
  }

  const iconName = display.outcome === "saved" ? "Check" : "Minus";
  const iconColor =
    display.outcome === "saved" ? theme.colors.statusSuccess : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingVertical: 6,
        paddingHorizontal: 4,
      }}
    >
      <Icon name={iconName} size={14} color={iconColor} />
      <Text
        style={{
          flex: 1,
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          lineHeight: 18,
        }}
        numberOfLines={2}
      >
        {data.label} · {display.label}
      </Text>
    </View>
  );
}

interface PendingSecretRequestFormProps {
  readonly agentId: string;
  readonly data: SecretRequestTimelineData;
  readonly theme: PluginTimelineItemProps<SecretRequestTimelineData>["theme"];
  readonly compact: boolean;
}

function PendingSecretRequestForm({
  agentId,
  data,
  theme,
  compact,
}: PendingSecretRequestFormProps) {
  const answerRequest = useRpc(answerSecretRequestRpc);
  const composers = useComposers({ agentId });

  const inputs = useMemo(() => secretRequestInputs(data), [data]);
  const multiple = data.fields !== undefined;
  const link = useMemo(() => secretRequestLink(data), [data]);

  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [revealed, setRevealed] = useState<Readonly<Record<string, boolean>>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Pressing Enter and tapping Save can fire before a re-render; keep a synchronous lock.
  const inFlight = useRef(false);
  const inputRefs = useRef<Array<NativeTextInput | null>>([]);

  const canSave = buildSecretRequestAnswerInput(agentId, data, { type: "save", values }) !== null;

  const styles = useMemo(
    () => ({
      card: {
        marginVertical: 4,
        padding: compact ? 14 : 16,
        gap: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      header: {
        gap: 4,
      },
      title: {
        color: theme.colors.foreground,
        fontSize: 15,
        fontWeight: "600" as const,
        lineHeight: 20,
      },
      reason: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      linkBlock: {
        gap: 6,
      },
      linkButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      linkButtonText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      linkUrl: {
        color: theme.colors.foregroundMuted,
        fontSize: 11,
        lineHeight: 16,
      },
      inlineRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      fieldList: {
        gap: 10,
      },
      fieldGroup: {
        gap: 5,
      },
      fieldLabel: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      inputWrap: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: error !== null ? theme.colors.statusDanger : theme.colors.border,
        backgroundColor: theme.colors.surface2,
      },
      input: {
        flex: 1,
        minHeight: 38,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        fontSize: 14,
      },
      revealButton: {
        paddingHorizontal: 10,
        paddingVertical: 8,
        justifyContent: "center" as const,
        alignItems: "center" as const,
      },
      saveButton: {
        minHeight: 38,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        justifyContent: "center" as const,
        alignItems: "center" as const,
      },
      saveButtonDisabled: {
        opacity: 0.45,
      },
      saveButtonText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 17,
      },
      footer: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
        flexWrap: "wrap" as const,
        gap: 8,
      },
      privacyRow: {
        flex: 1,
        minWidth: 180,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      privacyText: {
        flex: 1,
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 16,
      },
      footerActions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      declineButton: {
        paddingHorizontal: 8,
        paddingVertical: 6,
        borderRadius: 6,
      },
      declineButtonText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        fontWeight: "500" as const,
      },
    }),
    [theme, compact, error],
  );

  const send = async (reply: SecretRequestReply) => {
    const payload = buildSecretRequestAnswerInput(agentId, data, reply);
    if (payload === null || inFlight.current) return;

    inFlight.current = true;
    setSubmitting(true);
    setError(null);

    try {
      const result = await answerRequest(payload);
      if (result.ok) {
        setValues({});
        setRevealed({});
        if (result.status === "saved" && result.mode === "manual" && result.file !== undefined) {
          const composer = composers[0];
          if (composer !== undefined) {
            const snippet = formatManualSecretComposerSnippet(result.label, result.file);
            const prefix = composer.prompt.length > 0 && !/\s$/.test(composer.prompt) ? "\n" : "";
            composer.insertText(`${prefix}${snippet}\n`);
            void composer.focus().catch(() => {});
          }
        }
        return;
      }
      setError(secretRequestFailureMessage(result));
    } catch {
      // Never surface raw transport or serialization errors that might include typed input.
      setError(secretRequestFailureMessage(null));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  const renderFieldInput = (input: SecretRequestInputSpec, index: number) => {
    const isLast = index === inputs.length - 1;
    const isRevealed = Object.hasOwn(revealed, input.key) && revealed[input.key] === true;
    const value = secretRequestValue(values, input.key);

    return (
      <View style={styles.inputWrap}>
        <TextInput
          ref={(node) => {
            inputRefs.current[index] = node;
          }}
          style={styles.input}
          accessibilityLabel={multiple ? input.label : data.label}
          placeholder={input.placeholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          value={value}
          onChangeText={(next) => {
            setValues((current) => ({ ...current, [input.key]: next }));
            if (error !== null) setError(null);
          }}
          editable={!submitting}
          secureTextEntry={input.secret && !isRevealed}
          autoCorrect={false}
          autoCapitalize="none"
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          spellCheck={false}
          returnKeyType={isLast ? "done" : "next"}
          onSubmitEditing={() => {
            if (isLast) {
              void send({ type: "save", values });
            } else {
              inputRefs.current[index + 1]?.focus();
            }
          }}
        />
        {input.secret ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isRevealed ? `Hide ${input.label}` : `Show ${input.label}`}
            accessibilityState={{ disabled: submitting }}
            disabled={submitting}
            hitSlop={6}
            style={styles.revealButton}
            onPress={() =>
              setRevealed((current) => ({
                ...current,
                [input.key]: !isRevealed,
              }))
            }
          >
            <Icon
              name={isRevealed ? "EyeOff" : "Eye"}
              size={15}
              color={theme.colors.foregroundMuted}
            />
          </Pressable>
        ) : null}
      </View>
    );
  };

  const saveDisabled = submitting || !canSave;
  const saveButton = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Save securely"
      accessibilityState={{ disabled: saveDisabled }}
      disabled={saveDisabled}
      style={[styles.saveButton, saveDisabled ? styles.saveButtonDisabled : null]}
      onPress={() => void send({ type: "save", values })}
    >
      <Text style={styles.saveButtonText}>Save securely</Text>
    </Pressable>
  );

  const declineLabel = data.mode === "manual" ? "Cancel" : "Decline";

  return (
    <View style={styles.card}>
      <View style={styles.header}>
        <Text style={styles.title}>{data.label}</Text>
        {data.reason.trim().length > 0 ? (
          <Text selectable style={styles.reason}>
            {data.reason}
          </Text>
        ) : null}
      </View>

      {link !== null ? (
        <View style={styles.linkBlock}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Open ${link.host}`}
            style={styles.linkButton}
            onPress={() => {
              void openExternalUrl(link.href).catch(() => {});
            }}
          >
            <Icon name="ExternalLink" size={14} color={theme.colors.foreground} />
            <Text style={styles.linkButtonText}>Open {link.host}</Text>
          </Pressable>
          {data.url !== undefined ? (
            <Text selectable style={styles.linkUrl}>
              {data.url}
            </Text>
          ) : null}
        </View>
      ) : null}

      {multiple ? (
        <View style={styles.fieldList}>
          {inputs.map((input, index) => (
            <View key={input.key} style={styles.fieldGroup}>
              <Text style={styles.fieldLabel}>{input.label}</Text>
              {renderFieldInput(input, index)}
            </View>
          ))}
        </View>
      ) : compact ? (
        <View style={styles.fieldList}>
          {renderFieldInput(inputs[0]!, 0)}
          {saveButton}
        </View>
      ) : (
        <View style={styles.inlineRow}>
          <View style={{ flex: 1 }}>{renderFieldInput(inputs[0]!, 0)}</View>
          {saveButton}
        </View>
      )}

      {multiple && compact ? saveButton : null}

      {error !== null ? (
        <Text accessibilityRole="alert" style={styles.errorText}>
          {error}
        </Text>
      ) : null}

      <View style={styles.footer}>
        <View style={styles.privacyRow}>
          <Icon name="ShieldCheck" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.privacyText}>{secretRequestPrivacyNote(data)}</Text>
        </View>
        <View style={styles.footerActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={declineLabel}
            accessibilityState={{ disabled: submitting }}
            disabled={submitting}
            hitSlop={6}
            style={[styles.declineButton, submitting ? styles.saveButtonDisabled : null]}
            onPress={() => void send({ type: "decline" })}
          >
            <Text style={styles.declineButtonText}>{declineLabel}</Text>
          </Pressable>
          {multiple && !compact ? saveButton : null}
        </View>
      </View>
    </View>
  );
}
