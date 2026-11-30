import type { AgentInteractionRequest, AgentInteractionResponse } from "@valethq/sdk";

export const ASK_USER_QUESTION = "AskUserQuestion";

/** The questions in an AskUserQuestion call as interaction requests, or undefined when the input carries none. */
export function questionsOf(input: Record<string, unknown>): AgentInteractionRequest[] | undefined {
  const raw = input.questions;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const requests: AgentInteractionRequest[] = [];
  for (const q of raw) {
    if (typeof q !== "object" || q === null || Array.isArray(q)) continue;
    const question = (q as Record<string, unknown>).question;
    if (typeof question !== "string" || question === "") continue;
    const rawOptions = (q as Record<string, unknown>).options;
    const options = Array.isArray(rawOptions)
      ? rawOptions
          .map((o) =>
            typeof o === "object" && o !== null ? (o as Record<string, unknown>).label : undefined,
          )
          .filter((l): l is string => typeof l === "string" && l !== "")
      : [];
    requests.push({
      kind: "question",
      title: question,
      summary: question,
      detail: q,
      // spec-gap: a multiSelect question has no interaction shape; its options are single-choice here
      // and picking several means typing them as free text.
      ...(options.length > 0 && {
        options: options.map((label) => ({ id: label, label, tone: "neutral" as const })),
      }),
    });
  }
  return requests.length > 0 ? requests : undefined;
}

/** The answer an interaction response carries: the picked option's label, or the typed text. A deny means the question went unanswered. */
export function answerOf(response: AgentInteractionResponse): string | undefined {
  if (response.type === "text") return response.text;
  if (response.type === "values") return JSON.stringify(response.values);
  return response.optionId === "deny" ? undefined : response.optionId;
}
