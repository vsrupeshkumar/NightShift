export type DeliveryResult = "sent" | "skipped" | `failed: ${string}`;

export interface DeliveryTargets {
  readonly slack: string | null;
  readonly discord: string | null;
}

export function deliveryTargets(env: NodeJS.ProcessEnv, slackEnv: string, discordEnv: string): DeliveryTargets {
  const pick = (name: string): string | null => {
    const value = env[name]?.trim();
    return value && /^https:\/\//.test(value) ? value : null;
  };
  return { slack: pick(slackEnv), discord: pick(discordEnv) };
}

async function post(url: string, payload: unknown): Promise<DeliveryResult> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    // The webhook URL is a secret: the result names the status only, never the URL.
    return response.ok ? "sent" : `failed: HTTP ${response.status}`;
  } catch (error) {
    return `failed: ${(error as Error).name}`;
  }
}

/** Posts the handover summary to Slack and Discord webhooks that are configured. Each is tried once. */
export async function deliverSummary(targets: DeliveryTargets, text: string): Promise<{ slack: DeliveryResult; discord: DeliveryResult }> {
  const slack = targets.slack ? await post(targets.slack, { text: text.slice(0, 39_000) }) : "skipped";
  const discordText = text.length > 1_990 ? `${text.slice(0, 1_970)}\n… (full report in runs/)` : text;
  const discord = targets.discord ? await post(targets.discord, { content: discordText, allowed_mentions: { parse: [] } }) : "skipped";
  return { slack, discord };
}
