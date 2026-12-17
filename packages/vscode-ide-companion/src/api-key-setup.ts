import {
  DEFAULT_BASE_URL,
  resolveApiKeySetup,
  submitApiKey,
  verifyAndSavePlusKey,
  type ApiKeySetup,
  type ResolvedDeepcodingSettings,
  type SettingsTrace,
} from "@vegamo/deepcode-core";

type SetupState = ReturnType<typeof submitApiKey> | { step: "input"; endpoint?: string | null } | { step: "verifying" };

// One instance per chat view. Never put a key in a webview response or session state.
export class ApiKeySetupController {
  private setup: ApiKeySetup | null = null;
  private pendingKey?: string;
  private verification?: AbortController;
  private skipped = false;

  constructor(
    private readonly settings: (trace: SettingsTrace) => ResolvedDeepcodingSettings,
    private readonly post: (message: { type: "apiKeySetup" } & SetupState) => void,
    private readonly verify = verifyAndSavePlusKey
  ) {}

  private readSetup() {
    const trace: SettingsTrace = { sources: {}, ignored: [] };
    return resolveApiKeySetup(this.settings(trace), trace);
  }

  start(): boolean {
    this.dispose();
    if (this.skipped) return false;
    try {
      this.setup = this.readSetup();
    } catch {
      // Preserve the existing error path for invalid configurations.
      return false;
    }
    return this.setup !== null;
  }

  private showInput({ baseURL }: ApiKeySetup) {
    let endpoint: string | null = null;
    if (baseURL !== DEFAULT_BASE_URL) {
      try {
        endpoint = new URL(baseURL).origin;
      } catch {
        endpoint = "invalid URL";
      }
    }
    this.post({ type: "apiKeySetup", step: "input", endpoint });
  }

  private cancelVerification() {
    this.verification?.abort();
    this.verification = undefined;
    this.pendingKey = undefined;
  }

  dispose() {
    this.cancelVerification();
    this.setup = null;
  }

  private finish() {
    this.dispose();
    this.post({ type: "apiKeySetup", step: "done" });
  }

  async handle(message: Record<string, unknown>) {
    if (!this.setup) return;
    if (message.action === "ready") {
      // VS Code can recreate the page after the sidebar has been hidden.
      this.cancelVerification();
      this.showInput(this.setup);
      return;
    }
    if (message.action === "skip") {
      this.skipped = true;
      this.finish();
      return;
    }
    if (message.action === "back") {
      this.cancelVerification();
      this.post({ type: "apiKeySetup", step: "input" });
      return;
    }
    if (this.verification) return;

    const confirming = message.action === "confirm" && this.pendingKey;
    const submitting = message.action === "submit" && !this.pendingKey && typeof message.key === "string";
    if (!confirming && !submitting) return;

    // Settings can change while the sidebar is open, e.g. after CLI setup.
    let current;
    try {
      current = this.readSetup();
    } catch {
      this.pendingKey = undefined;
      this.post({ type: "apiKeySetup", step: "input", error: "Unable to read settings. Check your configuration." });
      return;
    }
    if (!current) return this.finish();
    if (current.baseURL !== this.setup.baseURL || current.subscriptionPlan !== this.setup.subscriptionPlan) {
      this.pendingKey = undefined;
      this.setup = current;
      this.showInput(current);
      return;
    }
    if (!confirming) {
      const key = String(message.key).trim();
      const result = submitApiKey(current, key);
      if (result.step === "done") return this.finish();
      if (result.step === "confirm") this.pendingKey = key;
      this.post({ type: "apiKeySetup", ...result });
      return;
    }

    const key = confirming;
    this.pendingKey = undefined;
    const controller = new AbortController();
    this.verification = controller;
    this.post({ type: "apiKeySetup", step: "verifying" });
    const error = await this.verify(key, controller.signal).catch(
      () => "Unable to verify the API Key. Please try again later."
    );
    if (controller.signal.aborted) return;
    this.verification = undefined;
    if (!error) return this.finish();
    this.post({ type: "apiKeySetup", step: "input", error });
  }
}
