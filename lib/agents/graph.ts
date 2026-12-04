import { END, START, StateGraph } from "@langchain/langgraph";
import { AgentState, traced, type State } from "./state";
import { classify } from "./nodes/classify";
import { retrieve } from "./nodes/retrieve";
import { grade } from "./nodes/grade";
import { answer } from "./nodes/answer";
import { safety } from "./nodes/safety";
import { research } from "./research/agent";

/**
 * Main responder (adaptive RAG):
 *
 *   START → classify ─┬─ life-threatening → safety → END
 *                     ├─ small talk ─────────────────────────────→ answer → END
 *                     └─ otherwise → retrieve → grade ─┬─ gap none/minor ──────────→ answer → END
 *                                                      └─ gap live/core, or nothing → research → answer → END
 *
 * research = ReAct agent over live sources (GDACS, ReliefWeb, allow-listed pages);
 * its findings are cited immediately and auto-ingested into the knowledge base.
 */
const RESEARCH_ENABLED = process.env.RESEARCH_DISABLED !== "true";

function afterGrade(s: State) {
  // The grader decides (live data needed, or the core of the question missing);
  // a minor gap is answered from the knowledge base with the gap noted.
  return RESEARCH_ENABLED && s.verdict?.research?.run && !s.researched ? "research" : "answer";
}

function buildGraph() {
  return new StateGraph(AgentState)
    .addNode("classify", traced("classify", classify))
    .addNode("safety", traced("safety", safety))
    .addNode("retrieve", traced("retrieve", retrieve))
    .addNode("grade", traced("grade", grade))
    .addNode("research", traced("research", research))
    .addNode("answer", traced("answer", answer))
    .addEdge(START, "classify")
    .addConditionalEdges(
      "classify",
      (s: State) => (s.route === "safety" ? "safety" : s.route === "direct" ? "answer" : "retrieve"),
      ["safety", "answer", "retrieve"],
    )
    .addEdge("retrieve", "grade")
    .addConditionalEdges("grade", afterGrade, ["research", "answer"])
    .addEdge("research", "answer")
    .addEdge("answer", END)
    .addEdge("safety", END)
    .compile({ name: "disaster-responder" });
}

const g = globalThis as unknown as { __graph?: ReturnType<typeof buildGraph> };
export function getGraph() {
  return (g.__graph ??= buildGraph());
}

/** Mermaid source for the Agent Graph view. */
export async function graphMermaid(): Promise<string> {
  return (await getGraph().getGraphAsync()).drawMermaid();
}
