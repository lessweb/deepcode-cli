import { writeUserApiKey, type ResolvedDeepcodingSettings, type SettingsTrace } from "./settings";
import {
  checkPlusSubscription,
  getPlusApiKeyRegion,
  normalizePlusApiKey,
  resolveEffectivePlusSettings,
  resolveOpenAIConnection,
  writeDeepcodePlusApiKey,
  type SubscriptionPlan,
} from "./common/plus-subscription";

export type ApiKeySetup = {
  baseURL: string;
  subscriptionPlan: SubscriptionPlan;
  regularKeyOverride?: string;
};

export function resolveApiKeySetup(settings: ResolvedDeepcodingSettings, trace: SettingsTrace): ApiKeySetup | null {
  const plus = resolveEffectivePlusSettings(settings);
  if (resolveOpenAIConnection(settings, plus.apiKey, plus.subscriptionPlan).apiKey) return null;
  // A blank higher-priority value can hide an existing user key. Don't overwrite it.
  const source = trace.sources["env.API_KEY"]?.[0];
  const regularKeyOverride =
    source === "environment.API_KEY"
      ? "DEEPCODE_API_KEY"
      : source === "project.env.API_KEY"
        ? "env.API_KEY in the project settings"
        : undefined;
  return { baseURL: settings.baseURL, subscriptionPlan: plus.subscriptionPlan, regularKeyOverride };
}

export function submitApiKey(
  setup: ApiKeySetup,
  input: string
): { step: "input"; error: string } | { step: "confirm"; cn: boolean; question: string } | { step: "done" } {
  const key = input.trim();
  if (!key) return { step: "input", error: "Enter an API Key." };
  if (/[\p{Cc}\u2028\u2029]/u.test(key)) return { step: "input", error: "Paste a single API Key." };
  const region = getPlusApiKeyRegion(key);
  if (region) {
    if (setup.subscriptionPlan === "off") {
      return {
        step: "input",
        error: 'Plus is disabled. Change subscriptionPlan in ~/.deepcode-plus/settings.json to "default".',
      };
    }
    const cn = region === "cn";
    return {
      step: "confirm",
      cn,
      question: cn
        ? "即将启用DeepCode Plus订阅套餐API Key，是否继续？"
        : "You're about to enable a DeepCode Plus subscription API Key. Do you want to continue?",
    };
  }
  if (setup.subscriptionPlan === "on") {
    return { step: "input", error: 'subscriptionPlan is "on". Enter a DeepCode Plus API Key.' };
  }
  if (setup.regularKeyOverride) {
    return {
      step: "input",
      error: `Remove the empty override in ${setup.regularKeyOverride} and restart to use a user API Key.`,
    };
  }
  try {
    writeUserApiKey(key);
    return { step: "done" };
  } catch {
    return { step: "input", error: "Unable to save the API Key. Check ~/.deepcode/settings.json and its permissions." };
  }
}

export type PlusSetupDependencies = {
  checkSubscription?: typeof checkPlusSubscription;
  saveKey?: (apiKey: string) => void;
};

export async function verifyAndSavePlusKey(
  answer: string,
  signal: AbortSignal,
  dependencies: PlusSetupDependencies = {}
): Promise<string | undefined> {
  let key: string;
  try {
    key = normalizePlusApiKey(answer)!;
  } catch {
    return "Invalid API Key format.";
  }

  const status = await (dependencies.checkSubscription ?? checkPlusSubscription)(key, signal);
  signal.throwIfAborted();
  if (status !== "full ability") {
    return status === "api only"
      ? "This API Key cannot use DeepCode Plus."
      : "Unable to verify the API Key. Please try again later.";
  }
  try {
    (dependencies.saveKey ?? writeDeepcodePlusApiKey)(key);
  } catch {
    return "Unable to save the API Key. Check ~/.deepcode-plus/settings.json and its permissions.";
  }
  return undefined;
}
