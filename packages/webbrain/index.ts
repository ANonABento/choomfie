/**
 * @choomfie/webbrain — make any chat website a Choomfie brain.
 *
 * Write a `SiteAdapter` (how to send one message and read the answer on that
 * site), wrap it with `defineWebBrain`, and export the result as a plugin.
 * See docs/webbrain.md.
 */

export { defineWebBrain, defineWebBrains, framePrompt, modePrompt, originalName, attachmentNames, answerText, type WebBrainOptions } from "./define.ts";
export {
  LoginRequiredError,
  LayoutChangedError,
  pagePath,
  type SiteAdapter,
  type SiteTerms,
  type SiteMode,
  type TurnInput,
  type TurnContext,
  type TurnResult,
  type LateResult,
  type Human,
  type Locator,
  type Page,
} from "./adapter.ts";
export { QuotaReachedError, parseResetAt } from "@choomfie/shared";
export { isLookOnly, runCalls, toolGuide, type CodeBlock } from "./local-tools.ts";
export { pageFetch, pageFetchBytes, pageFetchOk, signedIn, type PageFetchResult } from "./page-fetch.ts";
export { checkedLoginError, outlinePage, saveFailure, type PageOutline } from "./failures.ts";
export { waitForSettledText, type SettleOptions } from "./settle.ts";
export { launchContext, type EngineName } from "./engine/launch.ts";
export { siteDir, profileDir, outboxDir, profileInUse, copyProfile } from "./paths.ts";
export { TabPool } from "./tabs.ts";
export { LateWatch } from "./watch.ts";
