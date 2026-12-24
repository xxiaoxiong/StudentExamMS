import type { ModelProfile } from '../../shared/contracts/ai';
import type { RunHost } from './orchestrator';
import { runModelOrchestration } from './orchestrator';
import type { RunRecord } from './types';
import { runLangChainAgent } from './framework-engine';

export type AIRuntimeEngine = 'langchain' | 'legacy';

/**
 * Agent runtime boundary (V2-402): three engines are isolated behind one interface.
 * - local-deterministic is dispatched earlier by AIManager (offline, no model).
 * - langchain: default model-type main path using createAgent + tools + middleware.
 * - legacy: explicit compatibility/rollback and JSON-plan fallback for profiles without native tool support.
 * The two model tool loops never run in parallel for one run.
 */
export interface AgentRuntime {
  readonly name: AIRuntimeEngine;
  run(host: RunHost, run: RunRecord, profile: ModelProfile): Promise<void>;
}

export class LangChainAgentRuntime implements AgentRuntime {
  readonly name = 'langchain' as const;
  async run(host: RunHost, run: RunRecord, profile: ModelProfile): Promise<void> {
    await runLangChainAgent(host, run, profile);
  }
}

export class LegacyAgentRuntime implements AgentRuntime {
  readonly name = 'legacy' as const;
  async run(host: RunHost, run: RunRecord, profile: ModelProfile): Promise<void> {
    await runModelOrchestration(host, run, profile);
  }
}

export function selectAgentRuntime(configured: AIRuntimeEngine, profile: ModelProfile): AgentRuntime {
  // Profiles explicitly configured without native tool support stay on the explicit legacy JSON-plan protocol.
  if (configured === 'legacy' || profile.allowTools === false) return new LegacyAgentRuntime();
  return new LangChainAgentRuntime();
}
