import { execFile } from "node:child_process";
import { useEffect, useMemo, useState } from "react";
import { formatPromptFooter } from "../core/prompt-footer";

export function usePromptFooter(projectRoot: string, busy: boolean, width: number, agentName?: string): string {
  const [git, setGit] = useState<{ root: string; branch: string }>();

  useEffect(() => {
    if (busy) return;

    const controller = new AbortController();
    execFile(
      "git",
      ["branch", "--show-current"],
      { cwd: projectRoot, signal: controller.signal, timeout: 2000, windowsHide: true },
      (error, stdout) => {
        if (controller.signal.aborted) return;
        setGit({ root: projectRoot, branch: error ? "" : stdout.trim() });
      }
    );
    return () => controller.abort();
  }, [projectRoot, busy]);

  const branch = git?.root === projectRoot ? git.branch : "";
  return useMemo(
    () => formatPromptFooter(projectRoot, branch, width, agentName),
    [projectRoot, branch, width, agentName]
  );
}
