import React, { useState } from "react";
import { useStdout } from "ink";
import { resolveCurrentSettings, resolveApiKeySetup, type SettingsTrace } from "@vegamo/deepcode-core";
import { ApiKeySetupPrompt } from "./ApiKeySetupPrompt";
import { AppContext } from "../contexts";
import App from "./App";
import { RawModeProvider } from "../contexts";

const AppContainer: React.FC<{
  projectRoot: string;
  settingsFile?: string;
  version: string;
  initialPrompt: string | undefined;
  resumeSessionId: string | true | undefined;
  forkSessionId: string | undefined;
  onRestart: (root: string) => void;
}> = ({ version, projectRoot, settingsFile, initialPrompt, resumeSessionId, forkSessionId, onRestart }) => {
  const { stdout } = useStdout();
  const [setup, setSetup] = useState(() => {
    if (!stdout.isTTY) return null;
    const trace: SettingsTrace = { sources: {}, ignored: [] };
    const settings = resolveCurrentSettings(projectRoot, settingsFile, trace);
    try {
      return resolveApiKeySetup(settings, trace);
    } catch {
      // Let App report an invalid existing Plus configuration as usual.
      return null;
    }
  });

  return (
    <AppContext.Provider value={{ version: version }}>
      <RawModeProvider>
        <App
          apiKeySetup={setup ? <ApiKeySetupPrompt {...setup} onDone={() => setSetup(null)} /> : null}
          initialPrompt={initialPrompt}
          resumeSessionId={resumeSessionId}
          forkSessionId={forkSessionId}
          projectRoot={projectRoot}
          settingsFile={settingsFile}
          onRestart={onRestart}
        />
      </RawModeProvider>
    </AppContext.Provider>
  );
};

export default AppContainer;
