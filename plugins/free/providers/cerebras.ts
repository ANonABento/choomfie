import { defineProvider } from "@choomfie/apibrain";

/** Cerebras: very fast big open models. Free tier keeps prompts short. */
export default defineProvider({
  id: "cerebras",
  label: "Cerebras",
  baseURL: "https://api.cerebras.ai/v1",
  keyEnv: "CEREBRAS_API_KEY",
  signup: "https://cloud.cerebras.ai/platform",
  note: "very fast; new accounts get a one-time $5 credit and need a card",
  contextTokens: 7_000,
  limits: { rpm: 30 },
  limitScope: "model",
});
