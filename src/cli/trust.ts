/**
 * The question asked on first entering a non-empty folder. What the review does with the
 * answer is in host/trust.ts.
 */
import type { TrustState } from "../config/config.ts"
import { homePath } from "../fs/workspace.ts"
import { t, uiText } from "../i18n/index.ts"
import { choose, type Form } from "./form.ts"

/**
 * The gate on first entering a non-empty folder.
 *
 * ★ The default cursor lands on "review first", not "allow directly". Enter is the key
 *   most easily pressed without thinking in a terminal; it must not be equivalent to
 *   letting an unknown repository's text into the system prompt.
 * ⚠ This only returns the decision and doesn't persist it; the caller must call
 *   rememberFolder before going on to assemble the system prompt.
 */
export async function firstFolderReview(form: Form, root: string): Promise<TrustState> {
  const choice = await choose(
    form,
    `${t.folderSetupTitle(homePath(root))} — ${t.folderSetupTrust}`,
    [
      {
        value: "review",
        label: t.folderSetupTrustCheck,
        description: `${t.folderSetupTrustCheckHint} ${t.folderSetupTrustWhy.join(" ")}`,
      },
      {
        value: "allow",
        label: t.folderSetupTrustYes,
        description: t.folderSetupTrustYesHint,
      },
    ],
    "review",
    { receipt: false, cancelHint: uiText("Esc exit alfa", "Esc 退出 alfa", "Esc で alfa を終了") },
  )
  return choice === "allow" ? "trusted" : "checking"
}
